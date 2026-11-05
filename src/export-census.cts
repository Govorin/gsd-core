/**
 * Export census — the exports a change ADDS, and the ones nobody declared (TC-5, "invented types").
 *
 * A plan that creates a type lists it in its `## Artifacts this phase produces` section (ADR-22,
 * "New vs. existing"). An executor that invents a second copy of a type the project already has
 * writes the export and not the line; this module sets the two apart: the exports a diff added,
 * against the names the section declared. Pure — no filesystem, no git, no config: the gate that
 * reads the diff (`src/gate-mn-undeclared-exports.cts`) and a future contract freeze both call
 * `undeclaredExports(added, declared)`, which takes any list of added exports and any declared set.
 *
 * Exports are read by the existing parser (`exportedNames`, src/code-graph.cts) for TS/JS, with the
 * re-exports taken out: `export { X } from './x'` and `export * from './x'` add a way to reach a name
 * that exists, never a new one. Rust (`pub struct|enum|trait|union|type`, and a top-level
 * `pub fn`) has its own recognizer here. Every other language is not read — an absence of findings
 * for it means "not measured", and `exportLangOf` is how a caller tells the two apart.
 *
 * Not census material: tests and fixtures, declaration files (`*.d.ts` describe a shape, they do
 * not create it), build output, and the planning tree.
 */

import path from 'node:path';
import { exportedNames } from './code-graph.cjs';
import { lex, languageOf } from './symbol-index.cjs';

export type ExportLang = 'ts' | 'rust';
/** `type`: a name that is a shape (interface, type alias, enum, class; Rust struct/enum/trait/union/type). */
export type ExportKind = 'type' | 'value';

export interface ExportedSymbol {
  name: string;
  kind: ExportKind;
}

export interface AddedExport extends ExportedSymbol {
  file: string;
}

export interface UndeclaredExport extends AddedExport {
  /** The plan declares this file's path (a new file) but not this name. */
  fileDeclared: boolean;
  /** Other files of the same change that add the same name — the copy signature. */
  duplicateIn: string[];
}

export interface DeclaredArtifacts {
  /** Every identifier the section spells (`Class.method` yields both halves). */
  identifiers: ReadonlySet<string>;
  /** Every path-looking token the section spells, `./`-stripped. */
  paths: readonly string[];
}

const RUST_EXT = '.rs';

/** The language a file's exports are read in, or null when the census does not read it. */
export function exportLangOf(file: string): ExportLang | null {
  if (path.extname(file).toLowerCase() === RUST_EXT) return 'rust';
  return languageOf(file) === 'ts' ? 'ts' : null;
}

const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
const TEST_FILE_RE = /(?:\.(?:spec|test)\.[cm]?[jt]sx?$|_test\.rs$|(?:^|\/)test_[^/]+\.rs$)/i;
const NON_CENSUS_DIR_RE = /(?:^|\/)(?:node_modules|dist|build|target|coverage|\.planning|__tests__|__mocks__|tests?|e2e|fixtures?)\//i;

/** Is `file` (root-relative, either separator) a source whose exports the census counts? */
export function isCensusPath(file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  if (exportLangOf(normalized) === null) return false;
  if (DECLARATION_FILE_RE.test(normalized) || TEST_FILE_RE.test(normalized)) return false;
  return !NON_CENSUS_DIR_RE.test(normalized);
}

// ─── TS / JS ─────────────────────────────────────────────────────────────────

const REEXPORT_FROM_RE = /(?<![\w$.])export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s*as\s+[\w$]+)?)\s*from\b[^;\n]*/g;
const TYPE_DECL_RE = /(?<![\w$.])export\s+(?:declare\s+)?(?:abstract\s+)?(?:interface|type(?!\s*\{)|enum|class)\s+([\w$]+)/g;

/** Same-length blanking: offsets and line numbers survive. */
function blank(match: string): string {
  return match.replace(/[^\n]/g, ' ');
}

function tsSymbols(text: string): ExportedSymbol[] {
  const code = lex(text, 'ts').code.replace(REEXPORT_FROM_RE, blank);
  const typeNames = new Set([...code.matchAll(TYPE_DECL_RE)].map((m) => m[1]));
  // `default` is an export with no name of its own: there is nothing to declare it under.
  return exportedNames(code)
    .filter((name) => name !== 'default')
    .map((name) => ({ name, kind: typeNames.has(name) ? 'type' : 'value' }));
}

// ─── Rust ────────────────────────────────────────────────────────────────────

/** Comments and string literals in one pass, so a `//` inside a string and a `"` inside a comment both read right. */
const RUST_NOISE_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\[\s\S])*"/g;
const RUST_TYPE_RE = /^[ \t]*(?:#\[[^\]\n]*\][ \t]*)*pub[ \t]+(?:unsafe[ \t]+)?(struct|enum|trait|union|type)[ \t]+([A-Za-z_]\w*)/gm;
/** Top level only: an indented `pub fn` is a method of an impl or a trait, not an export. */
const RUST_FN_RE = /^(?:#\[[^\]\n]*\][ \t]*)*pub[ \t]+(?:(?:const|async|unsafe)[ \t]+)*(?:extern[ \t]+)?fn[ \t]+([A-Za-z_]\w*)/gm;

function rustSymbols(text: string): ExportedSymbol[] {
  const code = text.replace(RUST_NOISE_RE, blank);
  const out = new Map<string, ExportedSymbol>();
  for (const m of code.matchAll(RUST_TYPE_RE)) out.set(m[2], { name: m[2], kind: 'type' });
  for (const m of code.matchAll(RUST_FN_RE)) if (!out.has(m[1])) out.set(m[1], { name: m[1], kind: 'value' });
  return [...out.values()];
}

// ─── Census ──────────────────────────────────────────────────────────────────

/** The exports `text` declares, in the language of `file`; [] for a language the census does not read. */
export function exportedSymbols(file: string, text: string): ExportedSymbol[] {
  const lang = exportLangOf(file);
  if (lang === 'ts') return tsSymbols(text);
  if (lang === 'rust') return rustSymbols(text);
  return [];
}

/**
 * The exports `tip` has that `base` did not (`base` null: the file is new, every export is). A name
 * that kept its place is not new, and neither is one that only moved within the file; a renamed
 * export is a new name — the old one is gone and the plan never declared the new one.
 */
export function addedExports(file: string, base: string | null, tip: string): AddedExport[] {
  if (!isCensusPath(file)) return [];
  const had = new Set(base === null ? [] : exportedSymbols(file, base).map((s) => s.name));
  return exportedSymbols(file, tip)
    .filter((s) => !had.has(s.name))
    .map((s) => ({ file, ...s }));
}

// ─── Declared set ────────────────────────────────────────────────────────────

const IDENTIFIER_RE = /[A-Za-z_$][\w$]*/g;
const PATH_TOKEN_RE = /(?:[\w@.-]+\/)+[\w@.-]+|[\w-]+\.[A-Za-z]{1,5}\b/g;

/**
 * The names and paths an `## Artifacts this phase produces` section spells. The section is free text
 * (bullets, nested bullets, tables), so it is read as words rather than as one bullet grammar: a name
 * the section never writes is not declared, whatever its shape.
 */
export function declaredArtifacts(section: string): DeclaredArtifacts {
  const identifiers = new Set(section.match(IDENTIFIER_RE) ?? []);
  const paths = (section.match(PATH_TOKEN_RE) ?? []).map((p) => p.replace(/^\.\//, ''));
  return { identifiers, paths: [...new Set(paths)] };
}

function pathDeclared(file: string, paths: readonly string[]): boolean {
  const normalized = file.replace(/\\/g, '/');
  return paths.some((p) => normalized === p || normalized.endsWith(`/${p}`));
}

/**
 * The added exports whose name the declared set does not hold — the single comparison the wave
 * check and a contract freeze share. Order follows `added`; a name added in several files is
 * reported once per file with the other files in `duplicateIn`.
 */
export function undeclaredExports(added: readonly AddedExport[], declared: DeclaredArtifacts): UndeclaredExport[] {
  const filesByName = new Map<string, string[]>();
  for (const a of added) filesByName.set(a.name, [...(filesByName.get(a.name) ?? []), a.file]);
  return added
    .filter((a) => !declared.identifiers.has(a.name))
    .map((a) => ({
      ...a,
      fileDeclared: pathDeclared(a.file, declared.paths),
      duplicateIn: (filesByName.get(a.name) ?? []).filter((f) => f !== a.file).sort(),
    }));
}
