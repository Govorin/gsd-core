/**
 * `gsd_run verify reachability-from-prod --phase <N>` — does the code a phase CREATED have a consumer
 * that is not a test or a demo? (REVIEW P2, "building to the test".)
 *
 * ── What it catches ──────────────────────────────────────────────────────
 *
 * An agent told "make these tests pass" can put the behaviour where the test looks: a helper exported
 * for the spec, a library the demo imports, while the product never calls it. The verifier's three
 * levels (exists, substantive, wired) read wiring by what a file says it imports; none asks whether the
 * only thing that reaches the new symbol is a spec. Measured in the "Building to the Test" study
 * (2026): with an oracle available, agents often kept the checked behaviour in the demo and the library
 * stayed dead. The verifier agent has no room for the question (its file is at its size ceiling), so
 * this is a pass that answers it from the import graph and records the answer where the verifier already
 * reads recorded evidence.
 *
 * ── How ──────────────────────────────────────────────────────────────────
 *
 * 1. The exports the phase added: each plan's commits (found by subject, the way `check
 *    mn-undeclared-exports` finds them) through the same census (`censusPlanDiff`, TS/JS and Rust parsers,
 *    tests and fixtures never counted).
 * 2. The import graph of HEAD (`buildImportGraph`: relative, tsconfig-alias and emitted-path edges,
 *    `names` per site, type-only edges, `export … from` re-exports).
 * 3. Per added symbol, its consumers: importers that bind the name (or the whole module), following
 *    re-export chains through barrels. A type-only import is no runtime consumer of a value.
 * 4. A consumer counts as PRODUCT code when its path is not a test, spec, story, fixture, example, demo
 *    or sandbox, and the file is itself reached: a file that existed before the phase is taken as live;
 *    a file the phase added is live only when a live product file imports it, or it is an entry point
 *    (package.json `main`/`module`/`bin`/`exports`, `bin/`, `scripts/`, `main.*`, `*.config.*`, framework
 *    route directories, the package `src/index.*`). Liveness is a fixpoint over the files the phase added,
 *    so a new chain whose only head is a spec is test-only all the way down.
 *
 * ── Verdicts, per symbol ─────────────────────────────────────────────────
 *
 *   prod-consumed    a live product file imports it.
 *   test-only        no live product file imports it, and a test or demo does, directly or through new
 *                    files only tests and demos reach.
 *   unconsumed       nothing live and nothing test-side imports it (exported and never used, used only
 *                    inside its own file, or imported only by new files nothing reaches).
 *   entry-or-public  its file is an entry point, or a re-export chain ends at one: not judged.
 *
 * ── What it does not do ──────────────────────────────────────────────────
 *
 * It decides nothing. It records a `reachability:` block into the phase's VERIFICATION.md frontmatter
 * (key-level, like `gates:` and `mutation:`) before the verifier runs, and exits 0 whatever it found:
 * the verifier reads the block (references/verifier-phase-gates.md) and judges. Advisory: a contract
 * plan creates forms nothing consumes yet by design, a framework may load a file by convention, a
 * `export { a as b } from` rename hides the original name from a consumer. `not_measured` says what the
 * pass could not follow: languages the graph does not read (Rust, Python, Go…), files over the size
 * limit, dynamic imports (`import(expr)`, `require(expr)`), a phase whose commits git could not find.
 *
 * Exit code means "was the result recorded" (like `verify gates`): 0 recorded — whatever it says;
 * 1 nothing recorded.
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildImportGraph } from './code-graph.cjs';
import type { ImportGraph } from './code-graph.cjs';
import { exportLangOf, isUnparsedCode } from './export-census.cjs';
import type { AddedExport } from './export-census.cjs';
import { listProjectFiles } from './symbol-index.cjs';
import { execGit } from './shell-command-projection.cjs';
import { resolveEvaluationScope } from './gate-evaluation-scope.cjs';
import type { ScopeCommit } from './gate-evaluation-scope.cjs';
import { censusPlanDiff, makeGit, DEFAULT_DEADLINE_MS, MAX_CENSUS_COMMITS } from './gate-mn-undeclared-exports.cjs';
import type { Git, GateGitRunner } from './gate-mn-undeclared-exports.cjs';
import { gateUnreadable, gateVerdict } from './gate-verdict.cjs';
import type { GateVerdict } from './gate-verdict.cjs';
import { declareGateExit } from './gate-exit.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-gates.cjs is an export= CommonJS module
import verifyGates = require('./verify-gates.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioModule = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module
import planScanMod = require('./plan-scan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-scope.cjs is an export= CommonJS module
import planningScope = require('./planning-scope.cjs');

const { scanPhasePlans } = planScanMod;
const { SCOPE } = planningScope;

const { output, error, ERROR_REASON } = ioModule;

export const RECORD_KEY = 'reachability';
/** Findings listed in the recorded block, per list; the true totals sit beside them. */
export const MAX_RECORDED = 25;
/** Above this many TS/JS files the graph is not built: a monorepo this large needs the project's own tooling. */
export const MAX_GRAPH_FILES = 30000;

export const REACH = Object.freeze({
  PROD: 'prod-consumed',
  TEST_ONLY: 'test-only',
  UNCONSUMED: 'unconsumed',
  ENTRY: 'entry-or-public',
} as const);
export type Reach = (typeof REACH)[keyof typeof REACH];

export interface SymbolReach {
  file: string;
  name: string;
  kind: 'type' | 'value';
  verdict: Reach;
  /** The importing files that decided it (at most five, sorted). */
  consumers: string[];
}

// ─── Which files are product code ────────────────────────────────────────────

const NON_PROD_SEGMENT_RE = /(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|spec|specs|e2e|fixtures?|stories|storybook|examples?|demos?|playground|sandbox|mocks?|testing|test-utils|testutils|benchmarks?)\//i;
const NON_PROD_NAME_RE = /\.(?:spec|test|stories|story|e2e|bench|demo|fixture|mock)\.[cm]?[jt]sx?$|(?:^|\/)(?:demo|example|playground|sandbox)[.-][^/]*\.[cm]?[jt]sx?$|(?:^|\/)(?:vitest|jest|playwright|cypress)\.[^/]*$/i;

/** A test, spec, story, fixture, example, demo or sandbox: a consumer that proves nothing about the product. */
export function isNonProdPath(file: string): boolean {
  const f = file.replace(/\\/g, '/');
  return NON_PROD_SEGMENT_RE.test(f) || NON_PROD_NAME_RE.test(f);
}

const ENTRY_NAME_RE = /(?:^|\/)(?:main|cli|server|app|worker|handler|bootstrap)\.[cm]?[jt]sx?$/;
const ENTRY_DIR_RE = /(?:^|\/)(?:bin|scripts?|migrations?|pages|routes|api|functions|\.github)\//;
const ENTRY_CONFIG_RE = /(?:^|\/)[^/]*\.config\.[cm]?[jt]s$|(?:^|\/)\+[^/]+\.[jt]s$/;
const PACKAGE_INDEX_RE = /^(?:src\/)?index\.[cm]?[jt]sx?$/;
const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value !== null && typeof value === 'object') Object.values(value as Record<string, unknown>).forEach((v) => collectStrings(v, out));
}

function stemOf(rel: string): string {
  return rel.replace(/\.[cm]?[jt]sx?$/, '');
}

/**
 * The files a package or a convention makes an entry point. A `package.json` entry names built output
 * (`dist/index.js`): it is mapped back to the source file of the same stem (`src/index.ts`), by exact path
 * first, then by the path with its output directory swapped for `src/`.
 */
export function entryFilesOf(root: string, tracked: readonly string[]): Set<string> {
  const files = new Set(tracked);
  const entries = new Set<string>();
  const byStem = new Map<string, string[]>();
  for (const f of tracked) {
    if (!SOURCE_EXTS.some((e) => f.endsWith(e))) continue;
    const stem = stemOf(f);
    byStem.set(stem, [...(byStem.get(stem) ?? []), f]);
    if (ENTRY_NAME_RE.test(f) || ENTRY_DIR_RE.test(f) || ENTRY_CONFIG_RE.test(f)) entries.add(f);
  }
  for (const manifest of tracked.filter((f) => f === 'package.json' || f.endsWith('/package.json'))) {
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const dir = path.posix.dirname(manifest) === '.' ? '' : path.posix.dirname(manifest);
    const named: string[] = [];
    for (const key of ['main', 'module', 'bin', 'exports', 'browser']) collectStrings(pkg[key], named);
    for (const raw of named) {
      if (!raw.startsWith('.') && !raw.includes('/')) continue;
      const rel = path.posix.normalize(dir === '' ? raw : `${dir}/${raw}`).replace(/^\.\//, '');
      if (files.has(rel)) entries.add(rel);
      const stem = stemOf(rel);
      const asSource = stem.replace(/^((?:.*\/)?)(?:dist|build|lib|out)\//, '$1src/');
      for (const candidate of [...(byStem.get(stem) ?? []), ...(byStem.get(asSource) ?? [])]) entries.add(candidate);
    }
    // The package's own `src/index.*` is its public face.
    for (const f of tracked) {
      const inside = dir === '' ? f : f.startsWith(`${dir}/`) ? f.slice(dir.length + 1) : null; // allow-handrolled-containment: groups tracked paths by package for selection, not a boundary decision
      if (inside !== null && PACKAGE_INDEX_RE.test(inside)) entries.add(f);
    }
  }
  return entries;
}

// ─── The analysis ────────────────────────────────────────────────────────────

export interface ReachabilityInput {
  added: readonly AddedExport[];
  graph: ImportGraph;
  /** True for a file the phase created. When the phase's start is unknown, every file is "existing". */
  isNew: (file: string) => boolean;
  entryFiles: ReadonlySet<string>;
}

export interface ReachabilityAnalysis {
  symbols: SymbolReach[];
}

export function analyzeReachability(input: ReachabilityInput): ReachabilityAnalysis {
  const { added, graph, isNew, entryFiles } = input;
  const incoming = new Map<string, ImportGraph['edges']>();
  for (const e of graph.edges) {
    const list = incoming.get(e.to);
    if (list === undefined) incoming.set(e.to, [e]);
    else list.push(e);
  }

  // Module-level liveness of the files the phase added: reached by a live product file, or an entry.
  const live = new Set<string>();
  const liveProduct = (f: string): boolean => !isNonProdPath(f) && (!isNew(f) || entryFiles.has(f) || live.has(f));
  for (let changed = true; changed;) {
    changed = false;
    for (const [target, edges] of incoming) {
      if (live.has(target) || isNonProdPath(target) || !isNew(target)) continue;
      if (entryFiles.has(target) || edges.some((e) => e.from !== target && !e.typeOnly && liveProduct(e.from))) {
        live.add(target);
        changed = true;
      }
    }
  }

  // Files reached only through tests: a non-live file a test (or another such file) imports.
  const testReached = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const e of graph.edges) {
      if (e.from === e.to || testReached.has(e.to) || isNonProdPath(e.to) || liveProduct(e.to)) continue;
      if (isNonProdPath(e.from) || testReached.has(e.from)) {
        testReached.add(e.to);
        changed = true;
      }
    }
  }

  const symbols: SymbolReach[] = [];
  for (const sym of added) {
    const consumers = new Set<string>();
    let public_ = entryFiles.has(sym.file);
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const e of incoming.get(file) ?? []) {
        if (e.from === file) continue;
        if (e.names !== null && !e.names.includes(sym.name)) continue;
        if (e.typeOnly && sym.kind === 'value') continue;
        if (e.kind === 'export-from') {
          // A re-export: the symbol is now the barrel's; who imports the barrel consumes it.
          if (entryFiles.has(e.from)) public_ = true;
          walk(e.from);
        } else consumers.add(e.from);
      }
    };
    walk(sym.file);
    const all = [...consumers].sort();
    const product = all.filter((f) => liveProduct(f));
    const viaTests = all.some((f) => isNonProdPath(f) || testReached.has(f));
    const verdict: Reach = public_ ? REACH.ENTRY : product.length > 0 ? REACH.PROD : viaTests ? REACH.TEST_ONLY : REACH.UNCONSUMED;
    symbols.push({ file: sym.file, name: sym.name, kind: sym.kind, verdict, consumers: (verdict === REACH.PROD ? product : all).slice(0, 5) });
  }
  return { symbols };
}

// ─── Reading the phase ───────────────────────────────────────────────────────

/** Shas per git argv chunk, safely under the Windows command-line limit. */
const SHA_CHUNK = 400;

/**
 * The files the commits ADDED (`--diff-filter=A`, renames followed): what the phase created. One
 * `git log --no-walk` per chunk of shas. null when git could not answer.
 */
function addedFiles(git: Git, shas: readonly string[]): Set<string> | null {
  const out = new Set<string>();
  for (let i = 0; i < shas.length; i += SHA_CHUNK) {
    const r = git(['-c', 'core.quotepath=off', 'log', '--no-walk=unsorted', '--diff-filter=A', '--name-only', '--format=', '-z', ...shas.slice(i, i + SHA_CHUNK)]);
    if (r.kind !== 'ok') return null;
    for (const f of r.out.split('\0')) if (f.trim() !== '') out.add(f.replace(/^\n+/, ''));
  }
  return out;
}

export interface ReachabilityRecord {
  status: 'clean' | 'findings' | 'not_measured';
  head: string;
  symbols: number;
  prod_consumed: number;
  entry_or_public: number;
  test_only_total: number;
  unconsumed_total: number;
  test_only: string[];
  unconsumed: string[];
  not_measured: string[];
}

function proofFor(name: string): string {
  return `git grep -n -w -F '${name}' -- . ':(exclude)*.md' ':(exclude).planning'`;
}

function describe(s: SymbolReach): string {
  const who = s.consumers.length === 0 ? 'imported by nothing' : `imported only by ${s.consumers.join(', ')}`;
  return `${s.file}::${s.name} | ${who} | ${proofFor(s.name)}`;
}

export interface MeasureOptions {
  execGitSeam?: GateGitRunner;
  clock?: { now(): number };
  deadlineMs?: number;
}

/** Measure one phase. Pure over git and the work tree; writes nothing. */
export function measurePhase(projectDir: string, phaseDir: string, options: MeasureOptions = {}): ReachabilityRecord {
  const run: GateGitRunner = options.execGitSeam ?? execGit;
  const git = makeGit(projectDir, run);
  const clock = options.clock ?? Date;
  const startedAt = clock.now();
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const notMeasured = new Set<string>();
  const head = ((): string => {
    const r = git(['rev-parse', '--short', 'HEAD']);
    return r.kind === 'ok' ? r.out.trim() : 'unknown';
  })();
  const empty = (reason: string): ReachabilityRecord => ({
    status: 'not_measured', head, symbols: 0, prod_consumed: 0, entry_or_public: 0, test_only_total: 0, unconsumed_total: 0,
    test_only: [], unconsumed: [], not_measured: [reason, ...notMeasured],
  });

  const scan = scanPhasePlans(phaseDir);
  if (scan.scope !== SCOPE.COMPLETE) return empty(`could not list every plan in ${phaseDir} (scope: ${scan.scope})`);
  const byCommit = new Map<string, ScopeCommit>();
  for (const plan of [...scan.planFiles].sort()) {
    const scope = resolveEvaluationScope(projectDir, { kind: 'plan', planId: plan.replace(/-PLAN\.md$/i, '') }, { includeFiles: true, execGit: run });
    if (scope.status === 'unresolvable') {
      notMeasured.add(`the commits of plan ${plan} could not be found (${scope.reason ?? 'unresolvable'})`);
      continue;
    }
    for (const c of scope.commits) byCommit.set(c.sha, c);
  }
  if (byCommit.size === 0) return empty('no commit of this phase was found');
  const commits = [...byCommit.values()].map((c) => ({ sha: c.sha, files: c.files ?? [] }));
  if (commits.length > MAX_CENSUS_COMMITS) notMeasured.add(`${commits.length - MAX_CENSUS_COMMITS} commit(s) past the cap of ${MAX_CENSUS_COMMITS}`);
  const measured = commits.slice(0, MAX_CENSUS_COMMITS);
  const census = censusPlanDiff({ git, commits: measured, expired: () => clock.now() - startedAt >= deadlineMs });
  if (census.unreachedCommits.length > 0) notMeasured.add(`${census.unreachedCommits.length} commit(s) not reached before the deadline`);
  if (census.unreadableFiles.length > 0) notMeasured.add(`${census.unreadableFiles.length} file(s) git could not read`);
  if (census.oversizedFiles.length > 0) notMeasured.add(`${census.oversizedFiles.length} file(s) over the size limit`);
  if (census.truncatedFiles.length > 0) notMeasured.add(`${census.truncatedFiles.length} file(s) past the census cap`);
  const foreign = census.skippedFiles.length > 0 || census.added.some((a) => exportLangOf(a.file) !== 'ts');
  if (foreign) notMeasured.add('languages whose imports the graph does not read (Rust, Python, Go, JVM…): their exports are not judged');
  for (const f of census.skippedFiles) if (isUnparsedCode(f)) notMeasured.add(`${f} (language not parsed)`);
  const added = census.added.filter((a) => exportLangOf(a.file) === 'ts');
  if (added.length === 0) return { ...empty('the phase added no TS/JS export'), status: 'clean' };

  const tracked = listProjectFiles(projectDir).map((f) => f.replace(/\\/g, '/'));
  const tsFiles = tracked.filter((f) => /\.[cm]?[jt]sx?$/.test(f));
  if (tsFiles.length > MAX_GRAPH_FILES) return empty(`${tsFiles.length} TS/JS files: over the graph limit of ${MAX_GRAPH_FILES}`);
  const graph = buildImportGraph(projectDir, { listFiles: () => tracked });
  if (graph.skipped.length > 0) notMeasured.add(`${graph.skipped.length} file(s) over the size limit or unreadable`);
  const dynamic = graph.unresolved.filter((u) => u.reason === 'non-literal').length;
  if (dynamic > 0) notMeasured.add(`${dynamic} dynamic import(s) with a computed path: the graph cannot follow them`);

  // The files the phase created: what its commits added. When git cannot say, every consumer is taken as live.
  const created = addedFiles(git, measured.map((c) => c.sha));
  let isNew: (file: string) => boolean = () => false;
  if (created === null) notMeasured.add('which files the phase created (git could not answer): every consumer is taken as live');
  else isNew = (f) => created.has(f);

  const { symbols } = analyzeReachability({ added, graph, isNew, entryFiles: entryFilesOf(projectDir, tracked) });
  const by = (v: Reach): SymbolReach[] => symbols.filter((s) => s.verdict === v);
  const order = (list: SymbolReach[]): SymbolReach[] => [...list].sort((a, b) => Number(a.kind === 'type') - Number(b.kind === 'type') || (a.file + a.name < b.file + b.name ? -1 : 1));
  const testOnly = order(by(REACH.TEST_ONLY));
  const unconsumed = order(by(REACH.UNCONSUMED));
  return {
    status: testOnly.length + unconsumed.length > 0 ? 'findings' : 'clean',
    head,
    symbols: symbols.length,
    prod_consumed: by(REACH.PROD).length,
    entry_or_public: by(REACH.ENTRY).length,
    test_only_total: testOnly.length,
    unconsumed_total: unconsumed.length,
    test_only: testOnly.slice(0, MAX_RECORDED).map(describe),
    unconsumed: unconsumed.slice(0, MAX_RECORDED).map(describe),
    not_measured: [...notMeasured].sort(),
  };
}

// ─── The verb ────────────────────────────────────────────────────────────────

interface ReachArgs {
  phase?: string;
  phaseDir?: string;
  problem?: string;
}

export function parseReachabilityArgs(args: readonly string[]): ReachArgs {
  const parsed: ReachArgs = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === '--phase') {
      const value = eq !== -1 ? arg.slice(eq + 1) : i + 1 < args.length && !args[i + 1].startsWith('--') ? args[++i] : undefined;
      if (value === undefined) parsed.problem = '--phase needs a value';
      else parsed.phase = value;
    } else if (!arg.startsWith('--') && parsed.phaseDir === undefined) parsed.phaseDir = arg;
  }
  return parsed;
}

export interface VerbOptions extends MeasureOptions {
  /** Test seam: skip the write. */
  record?: typeof verifyGates.recordVerificationBlock;
}

/** `verify reachability-from-prod --phase <N>` | `<phase-dir>` */
export function cmdVerifyReachability(cwd: string, args: readonly string[], raw: boolean, options: VerbOptions = {}): void {
  const emit = (verdict: GateVerdict): void => {
    output(verdict.payload, raw, raw ? JSON.stringify(verdict.payload) : undefined);
    declareGateExit(verdict, 'status');
  };
  const usage = 'Usage: verify reachability-from-prod <phase-dir> | --phase <N>';
  const parsed = parseReachabilityArgs(args);
  if (parsed.problem) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = verifyGates.resolveRecorderPhase(cwd, parsed.phaseDir, parsed.phase, usage);
  if (!target.ok) {
    if ('usage' in target) {
      error(target.usage.message, ERROR_REASON.USAGE, target.usage.payload);
      return;
    }
    emit(target.verdict);
    return;
  }
  const { phaseDir } = target;

  const record = measurePhase(cwd, phaseDir, options);
  const verificationPath = verifyGates.verificationPathFor(phaseDir);
  try {
    (options.record ?? verifyGates.recordVerificationBlock)(verificationPath, RECORD_KEY, { ...record });
  } catch (err) {
    emit(
      gateUnreadable(false, {
        ok: false,
        reason: 'record_failed',
        verificationPath,
        error: (err as { code?: string } | null)?.code || 'UNKNOWN',
        message: err instanceof Error ? err.message : String(err),
        reachability: record,
      }),
    );
    return;
  }
  emit(gateVerdict(record.status === 'findings' ? 'advisory' : 'pass', false, { ok: true, verificationPath, reachability: record }));
}
