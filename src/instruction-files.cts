/**
 * Instruction Files — every project-instruction file an executor or reviewer must read.
 *
 * An agent told "read ./CLAUDE.md" reads one file relative to ITS cwd. In a monorepo the rules
 * live in `apps/<app>/CLAUDE.md` and `.claude/CLAUDE.md`, and a worktree outside the orchestrator's
 * tree sees none of them. The list is therefore built here, from the planning root (never from a
 * process cwd), as absolute paths, in PRIORITY order — the order a cap cuts from the end:
 *
 *   1. CLAUDE.md / .claude/CLAUDE.md / AGENTS.md from the git root down to the planning root
 *      (outermost first, so the most specific file is read last);
 *   2. the configured `claude_md_path` (a deliberate choice of the owner, never the first thing cut);
 *   3. nested files under the planning root, shallowest first, then by path — not an alphabetical
 *      walk into the first deep directory.
 *
 * Every candidate is confined (`tryWithinRoot`, realpath): it must resolve inside the git root, or
 * inside a root the project trusts for global paths (`agent_skills_security.trusted_global_roots`).
 * A path that resolves elsewhere — `claude_md_path: /etc/passwd`, a CLAUDE.md symlinked out of the
 * tree — is dropped, reported in `dropped` and on stderr. Two names for one file (AGENTS.md ->
 * CLAUDE.md) take one place. A file over `INSTRUCTION_FILE_LARGE_BYTES` is listed but marked
 * `large`: read its headings only (an AGENTS.md can be 100 KB+).
 *
 * When the paths a plan touches are known (`focusPaths`: its `files_modified`), the nested part is
 * NOT a depth-ordered sample of the repo: only the instruction files on the way from the root to the
 * directory of each such path are listed (`apps/web/CLAUDE.md` for a file under `apps/web`), and
 * every other nested file is counted in `omitted`. The block then costs what the plan touches, not
 * what the monorepo holds. Unknown paths (init without a plan) keep the depth-ordered, capped list.
 *
 * The cap never cuts silently: `truncated` is the number of valid files left out.
 *
 * Pure filesystem reads, no config access: the caller passes `claude_md_path` and the trusted roots.
 */

import fs from 'node:fs';
import path from 'node:path';
import { tryWithinRoot, PathAcceptance } from './security.cjs';

/** File names that carry instructions, per directory. */
export const INSTRUCTION_FILE_NAMES: readonly string[] = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md'];

/** How deep below the planning root the nested scan descends. */
export const NESTED_SCAN_MAX_DEPTH = 3;
/** Hard cap on the whole list — a prompt block, not a corpus. */
export const INSTRUCTION_FILES_MAX = 24;
/** Above this a file is `large`: headings only. */
export const INSTRUCTION_FILE_LARGE_BYTES = 40 * 1024;
/** Directories the nested scan visits at most (a monorepo is wide; the scan is not a crawl). */
const NESTED_SCAN_MAX_DIRS = 5000;

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.planning', 'dist', 'build', 'out', 'target', 'vendor',
  'coverage', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.turbo', '.nx', '.worktrees',
]);

export interface DroppedInstructionFile {
  path: string;
  reason: 'outside-root' | 'unreadable';
}

export interface InstructionFilesResult {
  /** Absolute posix paths, priority order, at most `INSTRUCTION_FILES_MAX`. */
  files: string[];
  /** The subset of `files` over `INSTRUCTION_FILE_LARGE_BYTES`: headings only. */
  large: string[];
  /** Valid files the cap left out. */
  truncated: number;
  /** Valid nested files deliberately not listed because they are off the plan's paths (0 when the paths are unknown). */
  omitted: number;
  /** Candidates refused by the confinement check. */
  dropped: DroppedInstructionFile[];
}

export interface InstructionFilesOptions {
  /** Canonical roots (`loadTrustedGlobalRoots`) an absolute path may live under besides the git root. */
  trustedRoots?: readonly string[];
  /** Receives one line per dropped candidate; defaults to stderr. */
  warn?: (message: string) => void;
  /** Cap override (tests). */
  max?: number;
  /** Paths the plan touches (`files_modified`), relative to the root or absolute; globs name their static prefix. */
  focusPaths?: readonly string[];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function instructionFilesIn(dir: string): string[] {
  return INSTRUCTION_FILE_NAMES.map((name) => path.join(dir, name)).filter(isFile);
}

/** Directories from the nearest git root down to `root`, outermost first. Only `root` when no git root is found. */
function ancestorDirs(root: string): string[] {
  const chain: string[] = [];
  let dir = root;
  for (;;) {
    chain.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) return chain.reverse();
    const parent = path.dirname(dir);
    if (parent === dir) return [root];
    dir = parent;
  }
}

/** Nested instruction files below `root`, shallowest first, then by path. */
function nestedFiles(root: string): string[] {
  const found: Array<{ depth: number; file: string }> = [];
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > NESTED_SCAN_MAX_DEPTH || visited >= NESTED_SCAN_MAX_DIRS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      visited += 1;
      const sub = path.join(dir, entry.name);
      for (const file of instructionFilesIn(sub)) found.push({ depth, file });
      walk(sub, depth + 1);
    }
  };
  walk(root, 1);
  found.sort((a, b) => a.depth - b.depth || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return found.map((f) => f.file);
}

/**
 * The directories strictly below `root` on the way to each focus path, ordered by depth then path;
 * null when no usable focus path is given (unknown paths — the caller falls back to the sampled list).
 * A glob names its static prefix (`apps/web/src/**`/`*.ts` -> `apps/web/src`); paths outside the root
 * are ignored.
 */
function focusDirectories(root: string, focusPaths: readonly string[] | undefined): string[] | null {
  if (!focusPaths || focusPaths.length === 0) return null;
  const dirs = new Set<string>();
  let usable = 0;
  for (const raw of focusPaths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const abs = path.resolve(root, raw.trim());
    const rel = path.relative(root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    usable += 1;
    const parts = toPosix(rel).split('/');
    const glob = parts.findIndex((part) => /[*?[{]/.test(part));
    const dirParts = glob >= 0 ? parts.slice(0, glob) : isDir(abs) ? parts : parts.slice(0, -1);
    for (let i = 1; i <= dirParts.length; i += 1) dirs.add(path.join(root, ...dirParts.slice(0, i)));
  }
  if (usable === 0) return null;
  const depth = (d: string): number => path.relative(root, d).split(path.sep).length;
  return [...dirs].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

export function resolveInstructionFiles(
  planningRoot: string,
  claudeMdPath?: string | null,
  options: InstructionFilesOptions = {},
): InstructionFilesResult {
  const root = path.resolve(planningRoot);
  const empty: InstructionFilesResult = { files: [], large: [], truncated: 0, omitted: 0, dropped: [] };
  if (!isDir(root)) return empty;

  const max = options.max ?? INSTRUCTION_FILES_MAX;
  const warn = options.warn ?? ((message: string): void => { process.stderr.write(`${message}\n`); });
  const ancestors = ancestorDirs(root);
  const boundary = ancestors[0] ?? root;
  const trusted = options.trustedRoots ?? [];

  const dropped: DroppedInstructionFile[] = [];
  const seen = new Set<string>();
  const valid: string[] = [];
  let reachable = 0;

  const consider = (file: string): void => {
    const inside = tryWithinRoot(file, boundary, PathAcceptance.AbsoluteInsideRoot)
      ?? trusted.map((r) => tryWithinRoot(file, r, PathAcceptance.AbsoluteInsideRoot)).find((r) => r !== null)
      ?? null;
    if (inside === null) {
      dropped.push({ path: toPosix(file), reason: 'outside-root' });
      warn(`[instruction-files] dropped ${toPosix(file)}: resolves outside ${toPosix(boundary)} and trusted_global_roots`);
      return;
    }
    if (seen.has(inside)) return;
    seen.add(inside);
    reachable += 1;
    valid.push(toPosix(file));
  };

  for (const dir of ancestors) for (const file of instructionFilesIn(dir)) consider(file);
  if (claudeMdPath) {
    const configured = path.resolve(root, claudeMdPath);
    if (isFile(configured)) consider(configured);
  }
  const focusDirs = focusDirectories(root, options.focusPaths);
  let omitted = 0;
  if (focusDirs === null) {
    for (const file of nestedFiles(root)) consider(file);
  } else {
    for (const dir of focusDirs) for (const file of instructionFilesIn(dir)) consider(file);
    const quiet = new Set<string>();
    for (const file of nestedFiles(root)) {
      const inside = tryWithinRoot(file, boundary, PathAcceptance.AbsoluteInsideRoot);
      if (inside === null || seen.has(inside) || quiet.has(inside)) continue;
      quiet.add(inside);
      omitted += 1;
    }
  }

  const files = valid.slice(0, max);
  const large = files.filter((f) => {
    try {
      return fs.statSync(f).size > INSTRUCTION_FILE_LARGE_BYTES;
    } catch {
      return false;
    }
  });
  return { files, large, truncated: reachable - files.length, omitted, dropped };
}

/** Absolute, posix-separated, de-duplicated, confined instruction file paths for `planningRoot`. */
export function collectInstructionFiles(
  planningRoot: string,
  claudeMdPath?: string | null,
  options: InstructionFilesOptions = {},
): string[] {
  return resolveInstructionFiles(planningRoot, claudeMdPath, options).files;
}

/**
 * The one sentence every agent that reads project instructions, a PLAN, a CONTEXT or a doc carries:
 * when the text and the code disagree about the code, the code wins, and the disagreement is written
 * down where a later step can collect it (`src/instruction-health.cts` reads `instruction_conflicts`).
 * Measured: without it 90.1 % of agent choices follow a stale instruction file over the working code,
 * with it 91.4 % follow the code (Xu and Wu, "Stale Instruction Files Override the Code", 2026).
 *
 * The wording lives here and, byte for byte, in `gsd-core/references/mandatory-initial-read.md` (the
 * preamble planner, verifier, executor, researcher and debugger load): a test holds the two equal, so
 * an agent file that is at its size ceiling carries it through the reference, not its own bytes.
 */
export const INSTRUCTION_TRUST_RULE =
  'If an instruction file, PLAN, CONTEXT or doc says something about the existing code that the code contradicts, ' +
  'believe the code, say so, and do not change working code to match the text. ' +
  'Report each conflict as an `instruction_conflicts` entry in the frontmatter of your SUMMARY.md, VERIFICATION.md or REVIEW.md: ' +
  '`"<file>:<line> | <what it says> | <what the code shows> | <command that shows it>"`.';

/**
 * The prompt block an orchestrator pastes into an agent's prompt: one `- path` line per file
 * (`large` ones say headings only), and a line when the cap cut files. Empty when there are none.
 */
export function renderInstructionFilesBlock(result: InstructionFilesResult): string {
  if (result.files.length === 0) return '';
  const largeSet = new Set(result.large);
  const lines = result.files.map((f) => (largeSet.has(f) ? `- ${f} (large: read headings only)` : `- ${f}`));
  if (result.omitted > 0) lines.push(`- (${result.omitted} more instruction file(s) elsewhere in the repo are not listed: they are outside the paths this plan modifies)`);
  if (result.truncated > 0) lines.push(`- (${result.truncated} more instruction file(s) not listed — the list is capped at ${INSTRUCTION_FILES_MAX})`);
  return `<instruction_files>\nRead every file below; follow them as project rules. ${INSTRUCTION_TRUST_RULE}\n${lines.join('\n')}\n</instruction_files>`;
}
