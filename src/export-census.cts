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
 * that exists, never a new one. The keys of a `module.exports = { … }` / `export = { … }` object are
 * not declarations and are not counted. Rust has its own scanner: a public `struct|enum|trait|union|type`
 * or `fn` at module level (the file's, or a `pub mod` inline), never inside an impl, a function body,
 * a private module or `#[cfg(test)]`. Every other language is not read — `exportLangOf` and
 * `isUnparsedCode` tell "not measured" from "clean".
 *
 * Known boundary (TS/JS): `export const { a, b } = obj` (destructuring) declares names this parser
 * does not list; a name declared only that way is not seen.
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
  /** The plan declares this file's path (a new file) but not this name. A fact, never a suppression. */
  fileDeclared: boolean;
  /** The plan's own text told the executor to reuse this name, and the change exports it anew. */
  plannedReuse: boolean;
  /** Other files of the same change that add the same name — the copy signature. */
  duplicateIn: string[];
}

export interface DeclaredArtifacts {
  /** Names the section declares: backticked tokens and the first column of a table, minus reuse lines. */
  identifiers: ReadonlySet<string>;
  /** Names the section mentions on a line that says not to create them (reuse / existing / do not). */
  reuse: ReadonlySet<string>;
  /** Every declared path, `./`-stripped. */
  paths: readonly string[];
}

const RUST_EXT = '.rs';

/** The language a file's exports are read in, or null when the census does not read it. */
export function exportLangOf(file: string): ExportLang | null {
  if (path.extname(file).toLowerCase() === RUST_EXT) return 'rust';
  return languageOf(file) === 'ts' ? 'ts' : null;
}

const UNPARSED_CODE_EXT: ReadonlySet<string> = new Set([
  '.py', '.pyi', '.go', '.java', '.kt', '.kts', '.scala', '.groovy', '.cs', '.fs', '.swift', '.m', '.mm',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.rb', '.php', '.dart', '.ex', '.exs', '.erl', '.lua', '.zig',
]);

/** A source file in a code language the census has no parser for: "not measured", unlike a `.md` or `.json`. */
export function isUnparsedCode(file: string): boolean {
  return UNPARSED_CODE_EXT.has(path.extname(file).toLowerCase()) && !NON_CENSUS_DIR_RE.test(file.replace(/\\/g, '/'));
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
const CONST_ENUM_RE = /(?<![\w$.])(export\s+(?:declare\s+)?)const\s+enum\b/g;
const TYPE_LIST_RE = /(?<![\w$.])export\s+type\s*\{([^}]*)\}/g;
const VAR_EXPORT_RE = /(?<![\w$.])export\s+(?:declare\s+)?(?:const|let|var)\s+/g;
const CJS_OBJECT_START_RE = /(?<![\w$.])(?:module\s*\.\s*exports|export)\s*=(?!=)\s*(?=\{)/g;

/** Same-length blanking: offsets and line numbers survive. */
function blank(match: string): string {
  return match.replace(/[^\n]/g, ' ');
}

/** Blank the balanced `{ … }` opening at `open` (strings and comments are already gone). */
function blankBalanced(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return code.slice(0, open) + blank(code.slice(open, i + 1)) + code.slice(i + 1);
  }
  return code;
}

function dropObjectExports(code: string): string {
  let out = code;
  for (const m of [...code.matchAll(CJS_OBJECT_START_RE)]) out = blankBalanced(out, m.index + m[0].length);
  return out;
}

/** Work left for a scan, in characters stepped over. A scan that runs out stops and keeps what it found. */
export interface ScanBudget {
  steps: number;
}

/**
 * The names of `export const a = 1, b = 2` (the first declarator is `exportedNames`'s too). One pass:
 * a declaration is followed to its end in a single sweep, and the next search starts after it, so a
 * text with thousands of unclosed `export const x = (` lines costs its length, not its length squared.
 * `budget` bounds the work (default: eight steps per character); an exhausted budget returns the
 * names found so far.
 */
export function declaratorNames(code: string, budget: ScanBudget = { steps: 8 * code.length + 1000 }): string[] {
  const names: string[] = [];
  const re = new RegExp(VAR_EXPORT_RE.source, 'g');
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    let partStart = m.index + m[0].length;
    let depth = 0;
    let content = false;
    let last = '';
    const take = (end: number): void => {
      const d = /^\s*([A-Za-z_$][\w$]*)\s*(?:[:=]|$)/.exec(code.slice(partStart, end));
      if (d !== null) names.push(d[1]);
    };
    let i = partStart;
    for (; i < code.length; i++) {
      if (--budget.steps < 0) return names;
      const c = code[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (depth === 0 && c === ',') {
        take(i);
        partStart = i + 1;
        content = false;
        last = '';
        continue;
      } else if (depth === 0 && (c === ';' || (c === '\n' && content && !/[,=(+\-*/&|?:]/.test(last)))) break;
      if (depth < 0) break;
      if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') {
        content = true;
        last = c;
      }
    }
    take(i);
    re.lastIndex = Math.max(i, re.lastIndex);
  }
  return names;
}

function tsSymbols(text: string): ExportedSymbol[] {
  const lexed = lex(text, 'ts').code.replace(REEXPORT_FROM_RE, blank).replace(CONST_ENUM_RE, '$1enum');
  const code = dropObjectExports(lexed);
  const typeNames = new Set([...code.matchAll(TYPE_DECL_RE)].map((m) => m[1]));
  for (const m of code.matchAll(TYPE_LIST_RE)) {
    for (const part of m[1].split(',')) {
      const words = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
      const exported = (words[1] ?? words[0]).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(exported)) typeNames.add(exported);
    }
  }
  // `default` is an export with no name of its own: there is nothing to declare it under.
  const names = new Set([...exportedNames(code), ...declaratorNames(code)]);
  names.delete('default');
  return [...names].sort().map((name) => ({ name, kind: typeNames.has(name) ? 'type' : 'value' }));
}

// ─── Rust ────────────────────────────────────────────────────────────────────

/** Comments (nested), string literals (raw too) and char literals blanked; a lifetime `'a` is left alone. */
function stripRust(text: string): string {
  const out = text.split('');
  const n = text.length;
  const wipe = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      wipe(i, j);
      i = j;
    } else if (c === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; }
        else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      wipe(i, j);
      i = j;
    } else if ((c === 'r' || (c === 'b' && next === 'r')) && !/[\w]/.test(text[i - 1] ?? ' ') && /^b?r#*"/.test(text.slice(i, i + 12))) {
      const hashes = /^b?r(#*)"/.exec(text.slice(i, i + 12));
      const close = `"${hashes === null ? '' : hashes[1]}`;
      const end = text.indexOf(close, i + (hashes?.[0].length ?? 1));
      const j = end === -1 ? n : end + close.length;
      wipe(i, j);
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      wipe(i, j + 1);
      i = j + 1;
    } else if (c === "'") {
      if (next === '\\') {
        const end = text.indexOf("'", i + 3);
        const j = end === -1 || end - i > 12 ? i + 1 : end + 1;
        wipe(i, j);
        i = j;
      } else if (text[i + 2] === "'") {
        wipe(i, i + 3);
        i += 3;
      } else i++;
    } else i++;
  }
  return out.join('');
}

const RUST_ATTR_RE = /#!?\[[^\]]*\]/g;
const RUST_TYPE_HEAD_RE = /^pub\s+(?:unsafe\s+)?(struct|enum|trait|union|type)\s+(?:r#)?([A-Za-z_]\w*)/;
const RUST_FN_HEAD_RE = /^pub\s+(?:(?:const|async|unsafe|extern)\s+)*fn\s+(?:r#)?([A-Za-z_]\w*)/;
const RUST_PUB_MOD_RE = /^pub\s+mod\s+(?:r#)?\w+\s*$/;

function rustSymbols(text: string): ExportedSymbol[] {
  const code = stripRust(text);
  const found = new Map<string, ExportedSymbol>();
  // One entry per open `{`: true when it is a public inline module, the only block exports live inside.
  const stack: boolean[] = [];
  let headStart = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c !== '{' && c !== ';' && c !== '}') continue;
    const raw = code.slice(headStart, i);
    const testOnly = raw.includes('cfg(test)');
    const head = raw.replace(RUST_ATTR_RE, ' ').trim();
    if ((c === '{' || c === ';') && !testOnly && stack.every(Boolean)) {
      const type = RUST_TYPE_HEAD_RE.exec(head);
      const fn = type === null ? RUST_FN_HEAD_RE.exec(head) : null;
      if (type !== null) found.set(type[2], { name: type[2], kind: 'type' });
      else if (fn !== null && !found.has(fn[1])) found.set(fn[1], { name: fn[1], kind: 'value' });
    }
    if (c === '{') stack.push(!testOnly && RUST_PUB_MOD_RE.test(head));
    else if (c === '}') stack.pop();
    headStart = i + 1;
  }
  return [...found.values()];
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

const IDENTIFIER_RE = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const PATH_TOKEN_RE = /(?:[\w@.-]+\/)+[\w@.-]+/g;
const FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|rs|md|json|py|go|sql|ya?ml|toml|css|html)$/i;
const NOT_LETTER = '(?<![\\p{L}\\p{N}_])';
const NOT_LETTER_AFTER = '(?![\\p{L}\\p{N}_])';
/** Words that say "this name already exists": every name after one is a reuse note, until a creation marker or a sentence end. */
const REUSE_MARK =
  'reuse[ds]?|reusing|use[ds]?|using|import(?:s|ed|ing)?|keep|instead\\s+of|вместо|(?:пере)?использ\\p{L}*|импортировать|' +
  '(?:do\\s+not|don\'t|dont|never|не)\\s+(?:re|пере)?(?:define|declare|duplicate|create|copy|определять|дублировать|создавать|копировать)';
/** Words that say "this is made here": they end a reuse run. */
const CREATE_MARK = 'create[ds]?|creating|new|add(?:ed|ing)?|define[ds]?|introduce[ds]?|созда\\p{L}*|нов\\p{L}*|добавить|добавл\\p{L}*';
const MARKER_RE = new RegExp(
  `${NOT_LETTER}(?:(?<reuse>${REUSE_MARK})|(?<create>${CREATE_MARK}))${NOT_LETTER_AFTER}|(?<stop>[.;](?=\\s|$))`,
  'giu',
);
/** A marker right AFTER a name: "`X` already exists", "`X` уже существует". */
const REUSE_AFTER_RE = new RegExp(`^\\s*[—–:,-]?\\s*(?:уже\\s+существует|already\\s+exists|exists\\s+already|is\\s+reused|переиспользуется)${NOT_LETTER_AFTER}`, 'iu');
/** A creation marker right AFTER a name: "`X` is new", "`X` (new)", "`X` — новый", "`X` создаётся". It makes the NAME declared. */
const CREATE_AFTER_RE = new RegExp(
  `^\\s*(?:[—–:(-]\\s*)?(?:(?:is|will\\s+be|as)\\s+)?(?:new|created|added|нов\\p{L}*|создаётся|создается|создан\\p{L}*)${NOT_LETTER_AFTER}`,
  'iu',
);
/** A bullet's first word that is itself a marker ("Reuse:", "Create"): it opens a run, it declares nothing. */
const MARKER_WORD_RE = new RegExp(`^(?:${REUSE_MARK}|${CREATE_MARK})$`, 'iu');
/** A table cell that names the action: the row reuses what it lists. */
const REUSE_CELL_RE = /^(?:reuse[ds]?|existing|exists|(?:пере)?использ\p{L}*|существующ\p{L}*)$/iu;

function isPathToken(token: string): boolean {
  return token.includes('/') || FILE_EXT_RE.test(token);
}

/** Work left for the declared-set parse, in characters stepped over (see `ScanBudget`). */
function spend(budget: ScanBudget, n: number): boolean {
  budget.steps -= n;
  return budget.steps >= 0;
}

/**
 * `text` with everything inside parentheses (the parentheses too) blanked, same length: a remark in
 * parentheses neither is a marker nor stands between one and its name. One pass with a depth counter.
 */
function blankParentheses(text: string, budget: ScanBudget): string {
  if (!spend(budget, text.length)) return text;
  let depth = 0;
  let out = '';
  for (const c of text) {
    if (c === '(') depth++;
    out += depth > 0 && c !== '\n' ? ' ' : c;
    if (c === ')' && depth > 0) depth--;
  }
  return out;
}

interface Span {
  token: string;
  index: number;
  end: number;
}

interface DeclaringToken {
  token: string;
  /** The line says, about THIS name, to reuse it rather than create it. */
  reusing: boolean;
}

function ticksIn(text: string): Span[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((m) => ({ token: m[1], index: m.index, end: m.index + m[0].length }));
}

/**
 * Whether each span (in index order) stands in a reuse run of `whole`: the nearest marker before it
 * is a reuse marker ("Reuse: `A`, `B`", "reuse existing types `A` and `B`", "Переиспользуем `A` и `B`"),
 * not a creation marker, a sentence end or a semicolon, starting from `initial` (a parent line's run
 * carried onto its nested items). A name followed at once by a creation word ("`A` is new", "`A` (new)")
 * is declared whatever run it stands in. Markers in parentheses do not count. `end`: the run's state
 * when the line ends, for the lines nested under it.
 */
function reuseRuns(whole: string, spans: readonly Span[], budget: ScanBudget, initial: boolean): { flags: boolean[]; end: boolean } {
  const events = [...blankParentheses(whole, budget).matchAll(MARKER_RE)].map((m) => ({ index: m.index, reuse: m.groups?.reuse !== undefined }));
  const flags: boolean[] = [];
  let e = 0;
  let state = initial;
  for (const span of spans) {
    while (e < events.length && events[e].index < span.index) state = events[e++].reuse;
    const after = whole.slice(span.end, span.end + 40);
    flags.push(!CREATE_AFTER_RE.test(after) && (state || REUSE_AFTER_RE.test(after)));
  }
  while (e < events.length) state = events[e++].reuse;
  return { flags, end: state };
}

interface LineTokens {
  tokens: DeclaringToken[];
  /** The line ends inside a reuse run: the lines nested under it continue it. */
  endsReuse: boolean;
}

/**
 * The declaring tokens of one line: backticked spans; else a table's first cell (the table may have
 * no leading pipe); else a bullet's first word (bold allowed; a marker word like "Reuse:" is not a
 * name). Each carries whether the line speaks of that very name as one to reuse — in a reuse run
 * (including one inherited from the parent line), right before an "already exists", or, in a table,
 * with the row's action cell saying so. A marker word elsewhere in the line does not turn the name
 * into a reuse.
 */
function declaringTokens(line: string, budget: ScanBudget, initial: boolean): LineTokens {
  const trimmed = line.trim();
  const run = (text: string, spans: Span[]): LineTokens => {
    const { flags, end } = reuseRuns(text, spans, budget, initial);
    return { tokens: spans.map((t, i) => ({ token: t.token, reusing: flags[i] })), endsReuse: end };
  };
  if (!/^[-*+]\s/.test(trimmed) && trimmed.includes('|')) {
    if (/^[\s:|-]+$/.test(trimmed) && trimmed.includes('-')) return { tokens: [], endsReuse: false };
    const cells = trimmed.split('|').map((c) => c.trim()).filter((c) => c !== '');
    const first = cells[0] ?? '';
    const actionCell = cells.slice(1).some((c) => REUSE_CELL_RE.test(c.replace(/[`*_]/g, '')));
    const ticks = ticksIn(first);
    const spans = ticks.length > 0 ? ticks : [...first.matchAll(IDENTIFIER_RE)].map((m) => ({ token: m[0], index: m.index, end: m.index + m[0].length }));
    const { flags } = reuseRuns(first, spans, budget, false);
    return { tokens: spans.map((t, i) => ({ token: t.token, reusing: flags[i] || actionCell })), endsReuse: false };
  }
  const ticks = ticksIn(trimmed);
  if (ticks.length > 0) return run(trimmed, ticks);
  const bullet = /^[-*+]\s+(?:\*\*|__)?([\p{L}_$][\p{L}\p{N}_$]*)/u.exec(trimmed);
  if (bullet === null) return run(trimmed, []);
  const word = bullet[1];
  const index = trimmed.indexOf(word);
  return run(trimmed, MARKER_WORD_RE.test(word) ? [] : [{ token: word, index, end: index + word.length }]);
}

/**
 * The names and paths an `## Artifacts this phase produces` section declares. The section is free
 * text, so only its declaring positions count — backticked tokens, a table's first column, a plain
 * bullet's first word — and prose never declares: a `Config` or `Result` in a sentence does not
 * silence an export of that name. A name in a reuse run (a marker before it, English or Russian:
 * reuse / do not redefine / переиспользовать / не дублировать / вместо; the run covers the whole
 * enumeration, `: A, B and C`; or right after it: already exists / уже существует) declares nothing
 * and is kept as `reuse`. A remark in parentheses, or a marker word elsewhere in the line, does not
 * cancel a creation. `budget` bounds the work (default sixteen steps per character).
 */
export function declaredArtifacts(section: string, budget: ScanBudget = { steps: 16 * section.length + 1000 }): DeclaredArtifacts {
  const identifiers = new Set<string>();
  const reuse = new Set<string>();
  const paths = new Set<string>();
  // The reuse run of each open parent line, by indent: `- Reuse:` with its names on the nested lines.
  const parents: Array<{ indent: number; endsReuse: boolean }> = [];
  for (const line of section.split('\n')) {
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    while (parents.length > 0 && parents[parents.length - 1].indent >= indent) parents.pop();
    const { tokens, endsReuse } = declaringTokens(line, budget, parents.length > 0 && parents[parents.length - 1].endsReuse);
    parents.push({ indent, endsReuse });
    for (const { token, reusing } of tokens) {
      if (isPathToken(token)) {
        if (!reusing) paths.add(token.replace(/^\.\//, ''));
        continue;
      }
      for (const id of token.match(IDENTIFIER_RE) ?? []) (reusing ? reuse : identifiers).add(id);
    }
    if (!tokens.some((t) => t.reusing)) for (const p of line.match(PATH_TOKEN_RE) ?? []) paths.add(p.replace(/^\.\//, ''));
  }
  return { identifiers, reuse, paths: [...paths] };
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
      plannedReuse: declared.reuse.has(a.name),
      duplicateIn: (filesByName.get(a.name) ?? []).filter((f) => f !== a.file).sort(),
    }));
}
