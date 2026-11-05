/**
 * Instruction Files — every project-instruction file an executor or reviewer must read.
 *
 * An agent that is told "read ./CLAUDE.md" reads one file relative to ITS cwd. In a
 * monorepo the rules live in `apps/<app>/CLAUDE.md` and `.claude/CLAUDE.md`, and a
 * worktree outside the orchestrator's cwd sees none of them. The list is therefore
 * built here, from the planning root (never from a process cwd), as absolute paths:
 *
 *   1. every CLAUDE.md / .claude/CLAUDE.md / AGENTS.md from the git root down to the
 *      planning root (outermost first, so the most specific file is read last);
 *   2. nested ones under the planning root (bounded depth and count, vendored and
 *      build directories skipped);
 *   3. the configured `claude_md_path`.
 *
 * Pure filesystem reads, no config access: the caller passes `claude_md_path`.
 */

import fs from 'node:fs';
import path from 'node:path';

/** File names that carry instructions, per directory. */
export const INSTRUCTION_FILE_NAMES: readonly string[] = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md'];

/** How deep below the planning root the nested scan descends. */
export const NESTED_SCAN_MAX_DEPTH = 3;
/** Hard cap on the whole list — a prompt line, not a corpus. */
export const INSTRUCTION_FILES_MAX = 24;

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.planning', 'dist', 'build', 'out', 'target', 'vendor',
  'coverage', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.turbo', '.nx', '.worktrees',
]);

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

function nestedFiles(root: string, found: string[], cap: number): void {
  const walk = (dir: string, depth: number): void => {
    if (depth > NESTED_SCAN_MAX_DEPTH || found.length >= cap) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (found.length >= cap) return;
      if (!entry.isDirectory() || SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const sub = path.join(dir, entry.name);
      for (const file of instructionFilesIn(sub)) {
        if (found.length < cap) found.push(file);
      }
      walk(sub, depth + 1);
    }
  };
  walk(root, 1);
}

/**
 * Absolute, posix-separated, de-duplicated instruction file paths for `planningRoot`.
 * `claudeMdPath` (the `claude_md_path` config value) is resolved against the root when relative.
 */
export function collectInstructionFiles(planningRoot: string, claudeMdPath?: string | null): string[] {
  const root = path.resolve(planningRoot);
  if (!isDir(root)) return [];
  const ordered: string[] = [];
  for (const dir of ancestorDirs(root)) ordered.push(...instructionFilesIn(dir));
  nestedFiles(root, ordered, INSTRUCTION_FILES_MAX);
  if (claudeMdPath) {
    const configured = path.resolve(root, claudeMdPath);
    if (isFile(configured)) ordered.push(configured);
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const file of ordered) {
    const key = toPosix(file);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique.slice(0, INSTRUCTION_FILES_MAX);
}
