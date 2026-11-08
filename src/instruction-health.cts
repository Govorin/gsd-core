/**
 * Instruction-file health — which statements of the files an agent reads as project rules no longer
 * hold, or never helped. Advisory: it lists CANDIDATES, each with the command that shows it, and
 * blocks nothing (Context Rot, 2026: such checks are right about two in three flags, so the owner
 * sees the proof, not a verdict).
 *
 * Files read: every instruction file `resolveInstructionFiles` lists (CLAUDE.md, .claude/CLAUDE.md,
 * AGENTS.md from the git root down, `claude_md_path`, nested ones), plus `.planning/PROJECT.md` and
 * `.planning/codebase/*.md`. Per file:
 *
 *   oversized           more than `MAX_INSTRUCTION_LINES` lines. A context file costs every run;
 *                       the research on whether longer files help splits, so this is a soft hint.
 *   dangling-path       an inline-code path that exists neither from the repository root nor from the
 *                       file's own directory (and is not git-ignored: build output is not dangling).
 *   dangling-command    `npm|pnpm|yarn|bun run <script>` naming a script no package.json on the way
 *                       from the file to the root defines; `make <target>` naming no Makefile target.
 *   dangling-symbol     an identifier-shaped inline-code token (`fooBar`, `FooBar`, `foo()`,
 *                       `Foo.bar()`) that the symbol index finds in no code file, and no tracked
 *                       non-markdown file spells either (`git grep -w`).
 *   stale               its last change is `STALE_AFTER_COMMITS` or more commits of code ago in its own
 *                       directory: the code moved, the file did not. Counted in commits, not days.
 *   restates-structure  a directory-tree block, or a "project structure" heading: a retelling of what
 *                       `ls` shows, which the agent can read for itself and which only ages.
 *   reported-conflict   an `instruction_conflicts` entry an agent wrote into a SUMMARY, VERIFICATION or
 *                       REVIEW of an active phase (the rule in `instruction-files.cts`): the agent's
 *                       own finding, with the command it gave.
 *
 * Not measured, said so in `not_measured`: tokens inside fenced blocks other than shell commands,
 * `gsd-tools` verbs and `/gsd-*` slash commands (what exists depends on the installed runtime), and
 * any file beyond the scan limits. A path or symbol in a code span can be a placeholder; the
 * candidate says what was looked for, the proof command says how to look again.
 *
 * The pure half (`scanInstructionText`) takes its oracles as arguments and touches nothing; the
 * filesystem and git half is `inspectInstructionHealth`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveInstructionFiles } from './instruction-files.cjs';
import { buildSymbolIndex, listProjectFiles, lookup } from './symbol-index.cjs';
import type { SymbolIndex } from './symbol-index.cjs';
import { execGit } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-locator.cjs is an export= CommonJS module
import phaseLocatorMod = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');

const { extractFrontmatter } = frontmatterMod;
const { planningDir } = planningWorkspace;
const { listActiveAndArchivedPhaseDirs } = phaseLocatorMod;
const { output } = ioMod;

export const MAX_INSTRUCTION_LINES = 150;
export const STALE_AFTER_COMMITS = 100;
/** Distinct identifier-shaped tokens judged per file; the rest are counted in `not_measured`. */
export const MAX_SYMBOLS_PER_FILE = 120;
/** Candidates listed per kind; the count beside it is the true one. */
export const MAX_LISTED_PER_KIND = 15;
/** Structure-tree glyph lines in a row that make a block a retelling of the tree. */
export const TREE_RUN_LINES = 6;
/** Files over this size are not read. */
export const MAX_INSTRUCTION_BYTES = 400 * 1024;

export const CANDIDATE_KIND = Object.freeze({
  OVERSIZED: 'oversized',
  DANGLING_PATH: 'dangling-path',
  DANGLING_COMMAND: 'dangling-command',
  DANGLING_SYMBOL: 'dangling-symbol',
  STALE: 'stale',
  RESTATES_STRUCTURE: 'restates-structure',
  REPORTED_CONFLICT: 'reported-conflict',
});
export type CandidateKind = (typeof CANDIDATE_KIND)[keyof typeof CANDIDATE_KIND];

export interface Candidate {
  kind: CandidateKind;
  /** Root-relative posix path of the file the statement is in (for a reported conflict, the file the agent named). */
  file: string;
  /** 1-based; null when the statement has no line. */
  line: number | null;
  /** What was looked for: the path, script, symbol, or the agent's quoted claim. */
  subject: string;
  evidence: string;
  /** A shell command, run from the repository root, that shows it; null only for a malformed agent report. */
  proof_cmd: string | null;
  confidence: 'structural' | 'heuristic' | 'agent';
}

export interface InstructionHealth {
  files: string[];
  candidates: Candidate[];
  /** Total per kind, before the per-kind listing cap. */
  counts: Record<string, number>;
  /** What this pass could not judge, in words. */
  not_measured: string[];
  /** One line for a phase start or end; null when there is nothing to say. */
  line: string | null;
}

/** What the pure scan asks about the world. */
export interface HealthOracles {
  /** Does `rel` exist from the repository root or from `fromDir`? Git-ignored output counts as existing. */
  pathExists(rel: string, fromDir: string): boolean;
  /** The scripts of the package.json files from `fromDir` up to the root; null when there is none. */
  scriptsFor(fromDir: string): { scripts: ReadonlySet<string>; manifest: string } | null;
  /** The root Makefile's targets; null when there is no Makefile. */
  makeTargets(): ReadonlySet<string> | null;
  /** Is this identifier-shaped token present in the project's code? `unjudged` when the budget ran out. */
  symbol(token: string): 'found' | 'absent' | 'unjudged';
}

// ─── Reading the text ────────────────────────────────────────────────────────

const FENCE_RE = /^\s*(```|~~~)\s*([\w-]*)/;
const SHELL_FENCES: ReadonlySet<string> = new Set(['', 'bash', 'sh', 'shell', 'zsh', 'console', 'terminal']);
const INLINE_SPAN_RE = /`([^`\n]+)`/g;
const TREE_GLYPH_RE = /[├└]──/;
const STRUCTURE_HEADING_RE = /^#{1,4}\s*(?:the\s+)?(?:project|repo(?:sitory)?|directory|folder|file|code(?:base)?)\s+(?:structure|layout|tree|overview)\b/i;
const RUN_RE = /^(?:\$\s*)?(?:npm|pnpm|yarn|bun)\s+(?:run|run-script)\s+([\w:.@/-]+)(.*)$/;
const WORKSPACE_FLAG_RE = /(?:^|\s)(?:-w|--workspace|--workspaces|--prefix|-C|--filter|-F|--cwd|-r|--recursive)(?:\s|=|$)/;
const MAKE_RE = /^(?:\$\s*)?make\s+([A-Za-z][\w.-]*)\s*$/;
const PATH_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|ya?ml|toml|sh|py|rs|go|java|kt|swift|css|scss|html|sql|prisma|txt|lock)$/i;
const BARE_NAME_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|sh|sql|prisma|ya?ml|toml)$/i;
const TOP_DIRS:ReadonlySet<string> = new Set([
  'src', 'lib', 'libs', 'app', 'apps', 'packages', 'pkg', 'docs', 'doc', 'scripts', 'tests', 'test', 'internal', 'cmd',
  'crates', 'services', 'tools', 'config', 'configs', 'infra', 'migrations', '.planning', '.claude', '.github',
]);
const GENERATED_ROOTS: ReadonlySet<string> = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.turbo', '.nx', '.git', '.venv', 'venv']);
const PLACEHOLDER_RE = /(?:^|[/_-])(?:NN|NNN|XX|YYYY|MM|DD|N|PHASE|your|example|foo|bar|baz)(?:[/_.-]|$)/;
/** Product and language names that are spelled like identifiers and live in no code. */
const NOT_SYMBOLS: ReadonlySet<string> = new Set([
  'TypeScript', 'JavaScript', 'GitHub', 'GitLab', 'PostgreSQL', 'MySQL', 'MongoDB', 'GraphQL', 'OpenAI', 'DevOps',
  'macOS', 'iOS', 'iPadOS', 'tvOS', 'watchOS', 'NodeJS', 'VSCode', 'IntelliJ', 'PyPI', 'LangChain', 'OpenRouter',
]);

interface Span {
  text: string;
  line: number;
  /** In a fenced block: only a shell command is judged. */
  fenced: boolean;
}

function spansOf(text: string): { spans: Span[]; fenceLines: Map<number, string> } {
  const spans: Span[] = [];
  const fenceLines = new Map<number, string>();
  let fence: { marker: string; lang: string } | null = null;
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const m = FENCE_RE.exec(raw);
    if (m !== null) {
      if (fence === null) fence = { marker: m[1], lang: (m[2]).toLowerCase() };
      else if (fence.marker === m[1]) fence = null;
      return;
    }
    if (fence !== null) {
      fenceLines.set(i + 1, raw);
      if (SHELL_FENCES.has(fence.lang)) spans.push({ text: raw.trim(), line: i + 1, fenced: true });
      return;
    }
    for (const s of raw.matchAll(INLINE_SPAN_RE)) spans.push({ text: (s[1]).trim(), line: i + 1, fenced: false });
  });
  return { spans, fenceLines };
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** A path the span names, or null when it is not path-shaped. */
function pathToken(span: string): string | null {
  const t = span.replace(/:\d+(?::\d+)?$/, '');
  if (/\s/.test(t) || t.length > 160) return null;
  if (/^(?:https?:|[a-z][a-z0-9+.-]*:\/\/|~|\$|<|-|@|#|\/|\.\.\.)/i.test(t)) return null;
  if (/[*?{}[\]()<>|=,;!"'$\\]/.test(t)) return null;
  if (PLACEHOLDER_RE.test(t)) return null;
  const clean = t.replace(/^\.\//, '').replace(/\/+$/, '');
  if (clean === '' || clean === '.' || clean === '..' || clean.startsWith('../')) return null;
  const segments = clean.split('/');
  if (segments.some((s) => !/^[\w.@+-]+$/.test(s))) return null;
  if (GENERATED_ROOTS.has(segments[0])) return null;
  // A bare file name is judged only when it names code or config: `REVIEW.md` and `SUMMARY.md` are
  // artifacts a run creates later, and a name in prose is not a claim that the file sits here.
  if (segments.length === 1 && !t.endsWith('/')) return BARE_NAME_EXT_RE.test(clean) && !/^[A-Z0-9_-]+\./.test(clean) ? clean : null;
  if (PATH_EXT_RE.test(clean)) return clean;
  if (t.endsWith('/') && segments.length >= 1) return clean;
  if (segments.length >= 2 && TOP_DIRS.has(segments[0])) return clean;
  return null;
}

/** An identifier-shaped token, as the bare name(s) to look for; null when the span is anything else. */
function symbolToken(span: string): string | null {
  const t = span.replace(/\(\)$/, '');
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,2}$/.test(t)) return null;
  const last = t.split('.').pop() as string;
  if (NOT_SYMBOLS.has(last) || NOT_SYMBOLS.has(t)) return null;
  const isCall = span.endsWith('()');
  const camel = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(last);
  const pascal = /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$/.test(last);
  const snake = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(last) && last.length >= 6;
  if (!(camel || pascal || snake || (isCall && last.length >= 4))) return null;
  return t;
}

function lineCount(text: string): number {
  const n = text.split(/\r?\n/).length;
  return text.endsWith('\n') ? n - 1 : n;
}

/** Candidates of one file's text. `file` is root-relative posix. */
export function scanInstructionText(
  text: string,
  file: string,
  oracles: HealthOracles,
  notMeasured: Set<string> = new Set(),
): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (c: Candidate): void => {
    const key = `${c.kind}\0${c.file}\0${c.subject}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  const fromDir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file);

  const lines = lineCount(text);
  if (lines > MAX_INSTRUCTION_LINES) {
    add({
      kind: CANDIDATE_KIND.OVERSIZED, file, line: null, subject: `${lines} lines`,
      evidence: `${lines} lines; a soft limit of ${MAX_INSTRUCTION_LINES} keeps the file cheap to load on every run`,
      proof_cmd: `wc -l '${file}'`, confidence: 'heuristic',
    });
  }

  const { spans, fenceLines } = spansOf(text);
  let symbolBudget = MAX_SYMBOLS_PER_FILE;
  let symbolsSkipped = 0;
  for (const span of spans) {
    const run = RUN_RE.exec(span.text);
    if (run !== null) {
      if (WORKSPACE_FLAG_RE.test(span.text)) continue;
      const found = oracles.scriptsFor(fromDir);
      const name = run[1];
      if (found !== null && !found.scripts.has(name)) {
        add({
          kind: CANDIDATE_KIND.DANGLING_COMMAND, file, line: span.line, subject: span.text,
          evidence: `no script "${name}" in ${found.manifest}`,
          proof_cmd: `node -e "console.log(require('./${found.manifest}').scripts?.['${name}'])"`,
          confidence: 'structural',
        });
      }
      continue;
    }
    const make = MAKE_RE.exec(span.text);
    if (make !== null) {
      const targets = oracles.makeTargets();
      const name = make[1];
      if (targets !== null && !targets.has(name)) {
        add({
          kind: CANDIDATE_KIND.DANGLING_COMMAND, file, line: span.line, subject: span.text,
          evidence: `no target "${name}" in Makefile`, proof_cmd: `grep -n '^${name}:' Makefile`, confidence: 'structural',
        });
      }
      continue;
    }
    if (span.fenced) continue;
    const rel = pathToken(span.text);
    if (rel !== null) {
      if (!oracles.pathExists(rel, fromDir)) {
        const nearby = fromDir === '' ? '' : ` -o -e '${fromDir}/${rel}'`;
        add({
          kind: CANDIDATE_KIND.DANGLING_PATH, file, line: span.line, subject: rel,
          evidence: `\`${rel}\` exists neither from the repository root${fromDir === '' ? '' : ` nor from ${fromDir}/`}`,
          proof_cmd: `test -e '${rel}'${nearby} || echo "missing: ${rel}"`, confidence: 'structural',
        });
      }
      continue;
    }
    const sym = symbolToken(span.text);
    if (sym !== null) {
      if (seen.has(`${CANDIDATE_KIND.DANGLING_SYMBOL}\0${file}\0${sym}`)) continue;
      if (symbolBudget <= 0) {
        symbolsSkipped += 1;
        continue;
      }
      symbolBudget -= 1;
      const verdict = oracles.symbol(sym);
      if (verdict === 'unjudged') notMeasured.add('symbols past the scan budget');
      if (verdict === 'absent') {
        const word = (sym.split('.').pop() as string);
        add({
          kind: CANDIDATE_KIND.DANGLING_SYMBOL, file, line: span.line, subject: sym,
          evidence: `\`${sym}\` is declared in no code file and no tracked source spells it`,
          proof_cmd: `git grep -n -w -F '${word}' -- . ':(exclude)*.md' ':(exclude).planning'`, confidence: 'structural',
        });
      }
    }
  }
  if (symbolsSkipped > 0) notMeasured.add(`${symbolsSkipped} identifier(s) in ${file} past the per-file limit of ${MAX_SYMBOLS_PER_FILE}`);

  // A directory tree: TREE_RUN_LINES glyph lines in a row, fenced or not.
  const all = text.split(/\r?\n/);
  let run = 0;
  let runStart = 0;
  for (let i = 0; i <= all.length; i++) {
    if (i < all.length && TREE_GLYPH_RE.test(all[i])) {
      if (run === 0) runStart = i + 1;
      run += 1;
      continue;
    }
    if (run >= TREE_RUN_LINES) {
      add({
        kind: CANDIDATE_KIND.RESTATES_STRUCTURE, file, line: runStart, subject: `directory tree, ${run} lines`,
        evidence: 'a directory tree the agent can read with ls, and which ages with every move',
        proof_cmd: `sed -n '${runStart},${runStart + run - 1}p' '${file}'`, confidence: 'heuristic',
      });
    }
    run = 0;
  }
  all.forEach((raw, i) => {
    if (fenceLines.has(i + 1) || !STRUCTURE_HEADING_RE.test(raw)) return;
    add({
      kind: CANDIDATE_KIND.RESTATES_STRUCTURE, file, line: i + 1, subject: raw.replace(/^#+\s*/, '').trim(),
      evidence: 'a section that retells the layout of the repository',
      proof_cmd: `sed -n '${i + 1},$((${i + 1}+12))p' '${file}'`, confidence: 'heuristic',
    });
  });

  return out;
}

// ─── Agent-reported conflicts ────────────────────────────────────────────────

const REPORT_SUFFIXES = ['-SUMMARY.md', '-VERIFICATION.md', '-REVIEW.md'] as const;

/** One `instruction_conflicts` entry: `<file>:<line> | <what it says> | <what the code shows> | <command>`. */
export function parseConflictEntry(entry: string, reportedIn: string): Candidate {
  const parts = entry.split('|').map((p) => p.trim());
  if (parts.length < 4 || parts[0] === '' || parts[1] === '') {
    return {
      kind: CANDIDATE_KIND.REPORTED_CONFLICT, file: reportedIn, line: null, subject: entry.trim().slice(0, 160),
      evidence: `malformed entry in ${reportedIn} (expected four parts separated by |)`, proof_cmd: null, confidence: 'agent',
    };
  }
  const loc = /^(.*?):(\d+)$/.exec(parts[0]);
  return {
    kind: CANDIDATE_KIND.REPORTED_CONFLICT,
    file: loc === null ? (parts[0]) : (loc[1]),
    line: loc === null ? null : Number(loc[2]),
    subject: parts[1],
    evidence: `${parts[2]} (reported in ${reportedIn})`,
    proof_cmd: (parts.slice(3).join(' | ')) === '' ? null : parts.slice(3).join(' | '),
    confidence: 'agent',
  };
}

function activePhaseDirs(cwd: string): string[] {
  try {
    const { targets } = listActiveAndArchivedPhaseDirs(planningDir(cwd), cwd);
    return targets.filter((t) => t.milestone === undefined).map((t) => t.fullPath);
  } catch {
    return [];
  }
}

/** The conflicts agents reported in the active phases' SUMMARY, VERIFICATION and REVIEW frontmatter. */
export function reportedConflicts(cwd: string): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const dir of activePhaseDirs(cwd)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (!REPORT_SUFFIXES.some((s) => name.endsWith(s))) continue;
      const full = path.join(dir, name);
      let fm: Record<string, unknown>;
      try {
        fm = extractFrontmatter(fs.readFileSync(full, 'utf8'), full);
      } catch {
        continue;
      }
      const raw = fm['instruction_conflicts'];
      const entries = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() !== '' ? [raw] : [];
      const reportedIn = toPosix(path.relative(cwd, full));
      for (const e of entries) {
        if (typeof e !== 'string' || e.trim() === '') continue;
        const c = parseConflictEntry(e, reportedIn);
        const key = `${c.file}\0${c.line}\0${c.subject}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(c);
      }
    }
  }
  return out;
}

// ─── The world ───────────────────────────────────────────────────────────────

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function git(root: string, args: string[]): { ok: boolean; out: string } {
  const r = execGit(args, { cwd: root, timeout: 30_000 });
  return { ok: r.exitCode === 0 && r.error === null && !r.timedOut, out: r.stdout };
}

function realOracles(root: string, files: readonly string[]): HealthOracles {
  const tracked = new Set(files);
  const dirs = new Set<string>();
  const basenames = new Set<string>();
  for (const f of files) {
    basenames.add(path.posix.basename(f));
    for (let d = path.posix.dirname(f); d !== '.' && d !== '' && !dirs.has(d); d = path.posix.dirname(d)) dirs.add(d);
  }
  const ignored = new Map<string, boolean>();
  const isIgnored = (rel: string): boolean => {
    const known = ignored.get(rel);
    if (known !== undefined) return known;
    const r = execGit(['check-ignore', '-q', '--', rel], { cwd: root, timeout: 10_000 });
    const value = r.exitCode === 0;
    ignored.set(rel, value);
    return value;
  };
  const exists = (rel: string): boolean => tracked.has(rel) || dirs.has(rel) || fs.existsSync(path.join(root, rel));

  let index: SymbolIndex | null = null;
  const getIndex = (): SymbolIndex => (index ??= buildSymbolIndex(root, { files: [...files] }));
  const grepChecks = { left: 40 };

  const makefile = ((): ReadonlySet<string> | null => {
    try {
      const text = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
      return new Set([...text.matchAll(/^([A-Za-z][\w.-]*)\s*:(?!=)/gm)].map((m) => m[1]));
    } catch {
      return null;
    }
  })();

  const scriptCache = new Map<string, { scripts: ReadonlySet<string>; manifest: string } | null>();
  return {
    pathExists(rel, fromDir) {
      if (exists(rel) || (fromDir !== '' && exists(`${fromDir}/${rel}`))) return true;
      if (!rel.includes('/') && basenames.has(rel)) return true;
      return isIgnored(rel) || (fromDir !== '' && isIgnored(`${fromDir}/${rel}`));
    },
    scriptsFor(fromDir) {
      const cached = scriptCache.get(fromDir);
      if (cached !== undefined) return cached;
      const scripts = new Set<string>();
      let manifest = '';
      for (let dir = fromDir; ; dir = path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir)) {
        const rel = dir === '' ? 'package.json' : `${dir}/package.json`;
        const pkg = readJson(path.join(root, rel));
        if (pkg !== null) {
          if (manifest === '') manifest = rel;
          const s = pkg['scripts'];
          if (s !== null && typeof s === 'object') for (const k of Object.keys(s)) scripts.add(k);
        }
        if (dir === '') break;
      }
      const value = manifest === '' ? null : { scripts, manifest };
      scriptCache.set(fromDir, value);
      return value;
    },
    makeTargets: () => makefile,
    symbol(token) {
      const words = token.split('.');
      for (const w of words) {
        if (lookup(getIndex(), w).verdict !== 'absent') continue;
        if (grepChecks.left <= 0) return 'unjudged';
        grepChecks.left -= 1;
        const hit = execGit(['grep', '-q', '-w', '-F', '-e', w, '--', '.', ':(exclude)*.md', ':(exclude).planning'], { cwd: root, timeout: 20_000 });
        // exit 0: a match; 1: none; anything else (error, timeout): cannot rule it out.
        if (hit.exitCode === 1 && hit.error === null) return 'absent';
      }
      return 'found';
    },
  };
}

// ─── Whole-project pass ──────────────────────────────────────────────────────

function staleCandidate(root: string, file: string, limit: number): Candidate | null {
  const last = git(root, ['log', '-1', '--format=%H', '--', file]);
  const sha = last.out.trim();
  if (!last.ok || sha === '') return null;
  const dir = path.posix.dirname(file) === '.' ? '.' : path.posix.dirname(file);
  const scope = [dir, ':(exclude).planning', ':(exclude)*.md'];
  const count = git(root, ['rev-list', '--count', `${sha}..HEAD`, '--', ...scope]);
  const n = Number.parseInt(count.out.trim(), 10);
  if (!count.ok || !Number.isFinite(n) || n < limit) return null;
  return {
    kind: CANDIDATE_KIND.STALE, file, line: null, subject: `${n} code commits since the last edit`,
    evidence: `last changed in ${sha.slice(0, 9)}; ${n} commits touched code under ${dir}/ since (limit ${limit})`,
    proof_cmd: `git rev-list --count ${sha.slice(0, 9)}..HEAD -- '${dir}' ':(exclude).planning' ':(exclude)*.md'`, confidence: 'heuristic',
  };
}

function claudeMdPath(root: string): string | null {
  const v = readJson(path.join(planningDir(root), 'config.json'))?.['claude_md_path'];
  return typeof v === 'string' && v !== '' ? v : null;
}

/** The documents this pass reads, root-relative posix, in a stable order. */
export function instructionDocuments(root: string): string[] {
  const resolved = resolveInstructionFiles(root, claudeMdPath(root), { warn: () => undefined });
  const docs = new Set<string>();
  for (const abs of resolved.files) {
    const rel = toPosix(path.relative(root, abs));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) docs.add(rel);
  }
  const planning = toPosix(path.relative(root, planningDir(root)));
  const extra = [`${planning}/PROJECT.md`];
  try {
    for (const name of fs.readdirSync(path.join(planningDir(root), 'codebase')).sort()) {
      if (name.endsWith('.md')) extra.push(`${planning}/codebase/${name}`);
    }
  } catch {
    /* no codebase map */
  }
  for (const rel of extra) if (fs.existsSync(path.join(root, rel))) docs.add(rel);
  return [...docs];
}

function summarize(candidates: readonly Candidate[], files: number): string | null {
  if (candidates.length === 0) return null;
  const by = new Map<string, number>();
  for (const c of candidates) by.set(c.kind, (by.get(c.kind) ?? 0) + 1);
  const dangling = (by.get(CANDIDATE_KIND.DANGLING_PATH) ?? 0) + (by.get(CANDIDATE_KIND.DANGLING_COMMAND) ?? 0) + (by.get(CANDIDATE_KIND.DANGLING_SYMBOL) ?? 0);
  const parts = [
    dangling > 0 ? `${dangling} reference(s) to something that is not there` : '',
    by.has(CANDIDATE_KIND.REPORTED_CONFLICT) ? `${by.get(CANDIDATE_KIND.REPORTED_CONFLICT)} conflict(s) agents reported` : '',
    by.has(CANDIDATE_KIND.STALE) ? `${by.get(CANDIDATE_KIND.STALE)} stale` : '',
    by.has(CANDIDATE_KIND.OVERSIZED) ? `${by.get(CANDIDATE_KIND.OVERSIZED)} oversized` : '',
    by.has(CANDIDATE_KIND.RESTATES_STRUCTURE) ? `${by.get(CANDIDATE_KIND.RESTATES_STRUCTURE)} retelling the repo layout` : '',
  ].filter((p) => p !== '');
  return `Instruction files: ${candidates.length} candidate(s) over ${files} file(s) (${parts.join('; ')}) — advisory, proofs in \`gsd_run validate instructions\``;
}

export interface InspectOptions {
  /** Commits of code since a file's last edit that make it stale; default `STALE_AFTER_COMMITS` (tests narrow it). */
  staleAfterCommits?: number;
}

export function inspectInstructionHealth(cwd: string, options: InspectOptions = {}): InstructionHealth {
  const root = path.resolve(cwd);
  const notMeasured = new Set<string>([
    '`gsd-tools` verbs and `/gsd-*` commands (what exists depends on the installed runtime)',
    'tokens inside fenced blocks other than shell commands',
  ]);
  const docs = instructionDocuments(root);
  const files = listProjectFiles(root).map(toPosix);
  const oracles = realOracles(root, files);
  const candidates: Candidate[] = [];
  for (const rel of docs) {
    const abs = path.join(root, rel);
    let text: string;
    try {
      if (fs.statSync(abs).size > MAX_INSTRUCTION_BYTES) {
        notMeasured.add(`${rel} (over ${MAX_INSTRUCTION_BYTES} bytes)`);
        continue;
      }
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      notMeasured.add(`${rel} (unreadable)`);
      continue;
    }
    candidates.push(...scanInstructionText(text, rel, oracles, notMeasured));
    const stale = staleCandidate(root, rel, options.staleAfterCommits ?? STALE_AFTER_COMMITS);
    if (stale !== null) candidates.push(stale);
  }
  candidates.push(...reportedConflicts(root));

  const counts: Record<string, number> = {};
  for (const c of candidates) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
  const listed: Candidate[] = [];
  const perKind = new Map<string, number>();
  for (const c of candidates) {
    const n = perKind.get(c.kind) ?? 0;
    if (n >= MAX_LISTED_PER_KIND) continue;
    perKind.set(c.kind, n + 1);
    listed.push(c);
  }
  return { files: docs, candidates: listed, counts, not_measured: [...notMeasured].sort(), line: summarize(candidates, docs.length) };
}

/** The one line a phase start and a phase complete print; null when there is nothing to say or the pass failed. */
export function instructionHealthLine(cwd: string): string | null {
  try {
    return inspectInstructionHealth(cwd).line;
  } catch {
    return null;
  }
}

export function formatInstructionHealth(h: InstructionHealth): string {
  if (h.candidates.length === 0) {
    return `Instruction files: nothing to flag across ${h.files.length} file(s).\nNot measured: ${h.not_measured.join('; ')}.\n`;
  }
  const lines = [h.line ?? '', ''];
  for (const c of h.candidates) {
    const at = c.line === null ? c.file : `${c.file}:${c.line}`;
    lines.push(`- [${c.kind}] ${at} — ${c.subject}`, `    ${c.evidence}`, `    proof: ${c.proof_cmd ?? '(none given)'}`);
  }
  const hidden = Object.entries(h.counts).reduce((n, [, v]) => n + v, 0) - h.candidates.length;
  if (hidden > 0) lines.push('', `${hidden} more not listed (${MAX_LISTED_PER_KIND} per kind); --json carries the counts.`);
  lines.push('', `Not measured: ${h.not_measured.join('; ')}.`);
  return `${lines.join('\n')}\n`;
}

/** `validate instructions [--json]` */
export function cmdValidateInstructions(cwd: string, args: readonly string[], raw: boolean): void {
  const health = inspectInstructionHealth(cwd);
  if (args.includes('--json')) output(health, raw);
  else output(null, true, formatInstructionHealth(health));
}
