/**
 * What a project says about its own UI, read from files only: which paths are UI, whether it uses
 * Storybook, and whether a plan that creates a UI component also creates its story.
 *
 * One reader for three consumers — `agent-skills` (which skills a UI task loads), `config-advise`
 * (switch `ui.skills` / the story-run gate on) and `verify plan-structure` (a new component without
 * a story is a plan defect, D2 of the November 2026 usage review). A project with no UI paths and
 * no Storybook gets `null` from every function here and nothing downstream changes.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Files that render UI when `ui.paths` does not say otherwise. */
const DEFAULT_UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html)$|\.stories\.[cm]?[jt]sx?$/i;

/** Component source: the files a story is owed for. Not tests, stories, barrels or type files. */
const COMPONENT_FILE_RE = /\.(?:tsx|jsx|vue|svelte)$/i;
const NOT_A_COMPONENT_RE = /(?:^|\/)(?:index|types?|constants?)\.[^/]+$|\.(?:test|spec|stories|d)\.[^/]+$|(?:^|\/)__tests__\//i;

const STORYBOOK_DEP_RE = /^(?:storybook|@storybook\/.+)$/;
const STORYBOOK_TEST_SCRIPTS = ['test-storybook', 'test:storybook', 'storybook:test', 'test-stories', 'test:stories'];

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** `package.json` at the root and one level under `apps/` and `packages/`. */
function packageFiles(cwd: string): string[] {
  const files = ['package.json'];
  for (const group of ['apps', 'packages']) {
    for (const entry of listDir(path.join(cwd, group))) files.push(`${group}/${entry}/package.json`);
  }
  return files;
}

function posix(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** One `ui.paths` entry as a matcher: `dir/` prefix, plain path, or a glob (`*` within a segment, `**` across). */
export function pathMatcher(pattern: string): (file: string) => boolean {
  const pat = posix(pattern.trim());
  if (pat.length === 0) return () => false;
  const hasGlob = /[*?]/.test(pat);
  if (!hasGlob) {
    const bare = pat.replace(/\/+$/, '');
    return (file) => file === bare || file.startsWith(`${bare}/`); // allow-handrolled-containment: glob-style prefix match of a repo-relative path against a config pattern, not a filesystem access decision
  }
  const source = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  const re = new RegExp(`^${source}$`);
  // A pattern without a slash (`*.tsx`) names files anywhere, so it is matched on the basename.
  return pat.includes('/') ? (file) => re.test(file) : (file) => re.test(file.slice(file.lastIndexOf('/') + 1));
}

/** Whether `file` is UI: matches `ui.paths` when the project declared them, else the default UI extensions. */
export function isUiPath(file: string, uiPaths: readonly string[] | null): boolean {
  const normalized = posix(file);
  if (uiPaths === null || uiPaths.length === 0) return DEFAULT_UI_FILE_RE.test(normalized);
  return uiPaths.some((pattern) => pathMatcher(pattern)(normalized));
}

export interface StorybookSignal {
  /** The `package.json` that depends on Storybook, or `.storybook/` when only the config dir exists. */
  evidence: string;
  /** A script that runs the stories as tests (`test-storybook`, …), when the project defines one. */
  testScript: { file: string; name: string } | null;
}

/** `null` when the project shows no Storybook. */
export function detectStorybook(cwd: string): StorybookSignal | null {
  let evidence: string | null = null;
  let testScript: StorybookSignal['testScript'] = null;
  for (const rel of packageFiles(cwd)) {
    const pkg = readJsonObject(path.join(cwd, rel));
    if (pkg === null) continue;
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[section];
      if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) continue;
      if (evidence === null && Object.keys(deps).some((name) => STORYBOOK_DEP_RE.test(name))) evidence = rel;
    }
    const scripts = pkg['scripts'];
    if (testScript === null && scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts)) {
      const name = STORYBOOK_TEST_SCRIPTS.find((s) => typeof (scripts as Record<string, unknown>)[s] === 'string');
      if (name !== undefined) testScript = { file: rel, name };
    }
  }
  if (evidence === null && fs.existsSync(path.join(cwd, '.storybook'))) evidence = '.storybook/';
  return evidence === null ? null : { evidence, testScript };
}

/** The package manager that runs a script: by lockfile, `npm` when none. */
export function packageManagerFor(cwd: string, packageFile: string): string {
  const dir = path.join(cwd, path.dirname(packageFile));
  for (const base of [dir, cwd]) {
    if (fs.existsSync(path.join(base, 'bun.lock')) || fs.existsSync(path.join(base, 'bun.lockb'))) return 'bun';
    if (fs.existsSync(path.join(base, 'pnpm-lock.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(base, 'yarn.lock'))) return 'yarn';
  }
  return 'npm';
}

/** The command that runs the stories as tests (`<pm> run <script>`, `--prefix`-free: the gate runs at the repo root). */
export function storyGateCommand(cwd: string, signal: StorybookSignal): string | null {
  if (signal.testScript === null) return null;
  const { file, name } = signal.testScript;
  const pm = packageManagerFor(cwd, file);
  const dir = posix(path.dirname(file));
  if (dir === '.') return `${pm} run ${name}`;
  return pm === 'npm' ? `npm --prefix ${dir} run ${name}` : `${pm} --cwd ${dir} run ${name}`;
}

export function isComponentFile(file: string): boolean {
  const normalized = posix(file);
  return COMPONENT_FILE_RE.test(normalized) && !NOT_A_COMPONENT_RE.test(normalized);
}

function stripExt(file: string): string {
  return file.replace(/\.[^./]+$/, '');
}

/**
 * New UI components a plan declares without a story beside them. "New" is read from the disk: a
 * component file that does not exist yet. The story may be `<name>.stories.*` or any `*.stories.*`
 * in the same directory, in the plan's file list or already on disk.
 */
export function newComponentsWithoutStory(
  cwd: string,
  planFiles: readonly string[],
  uiPaths: readonly string[] | null,
): string[] {
  const files = [...new Set(planFiles.map(posix).filter((f) => f.length > 0))];
  const missing: string[] = [];
  for (const file of files) {
    if (!isComponentFile(file) || !isUiPath(file, uiPaths)) continue;
    if (fs.existsSync(path.join(cwd, file))) continue;
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    const base = stripExt(file.slice(file.lastIndexOf('/') + 1));
    const isStoryOfDir = (f: string): boolean => /\.stories\.[^/]+$/.test(f) && (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '') === dir;
    const planned = files.some(isStoryOfDir);
    const onDisk = listDir(path.join(cwd, dir)).some((f) => /\.stories\.[^/]+$/.test(f) && f.startsWith(`${base}.`));
    if (!planned && !onDisk) missing.push(file);
  }
  return missing;
}

/** Where visual-regression tools keep the accepted screenshots (Vitest browser, Storybook, jest-image-snapshot, Playwright). */
const BASELINE_RE = /(?:^|\/)(?:__screenshots__|__image_snapshots__|[^/]+-snapshots)\/(?:.+\/)?[^/]+\.(?:png|jpe?g|webp)$/i;

/** Accepted screenshots a plan would rewrite. A baseline that does not exist yet is a new one, not a change. */
export function acceptedBaselinesTouched(cwd: string, planFiles: readonly string[]): string[] {
  return [...new Set(planFiles.map(posix))].filter((f) => BASELINE_RE.test(f) && fs.existsSync(path.join(cwd, f)));
}
