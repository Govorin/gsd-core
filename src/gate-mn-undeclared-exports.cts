/**
 * `gsd_run check mn-undeclared-exports` — the exports a phase's plans added that their own
 * `## Artifacts this phase produces` section never declared (TC-5, the "invented types" metric).
 *
 * ── What it catches ──────────────────────────────────────────────────────
 *
 * An executor that needs a shape writes a new one beside the project's existing type instead of
 * importing it (the owner's own words: "agents invent types"; leaks TM-L20, AUD-GYL, LGA-01/03,
 * ASG-A01…A06, PG-L17). ADR-22 already makes the planner list what the phase creates; this gate
 * sets the diff against that list, so the copy shows up the wave it is written, not at the next audit.
 *
 * ── How ──────────────────────────────────────────────────────────────────
 *
 * For each plan of the phase that HAS the section and has commits (`check evaluation-scope`'s plan
 * unit — commits by subject, never a range): the exports each of its commits added (`sha^` against
 * `sha`, united by name — `addedExports`, src/export-census.cts: TS/JS through the import graph's
 * own parser, Rust through its own scanner), minus the names the section declares. A foreign or a
 * later commit in the same file is not this plan's change. What is left is
 * a finding of level `needs-acknowledgement` (the level ADR-22 gives a symbol it cannot ground):
 * the plan's author either adds the name to the section or replaces the type with the existing one.
 *
 * A plan with no section is skipped, and a phase where no plan has one answers with an empty
 * message: a project that never adopted ADR-22 hears nothing. A language the census does not read
 * is "not measured", never "clean" (`skippedFiles`).
 *
 * ── The metric ───────────────────────────────────────────────────────────
 *
 * `metrics.undeclared_exports` — distinct exported TYPES (file, name) no plan of the phase declared —
 * is the number to compare before and after (target 0–2 per phase). Functions and constants are data
 * (`undeclared_values`), never counted and never blocking. Re-run the verb on any phase to read it:
 * the answer is a function of git and the plans, so nothing is stored. `by_plan` splits it.
 *
 * ── Blocking ─────────────────────────────────────────────────────────────
 *
 * Visibility first: the verdict is advisory (`block: false`) and the wave goes on. Setting
 * `workflow.undeclared_exports_block` makes a finding a blocking verdict. The capability dispatches
 * the verb twice — an advisory entry under `workflow.undeclared_exports`, a blocking one under the
 * block key — so a project turns the report on without turning the halt on.
 *
 * Every list in the payload is capped at `MAX_LISTED` with the true count beside it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { gateUnreadable, gateVerdict } from './gate-verdict.cjs';
import type { GateResult, GateVerdict } from './gate-verdict.cjs';
import { MN_GATE_STATUS, mnPayload, withMnPhase } from './gate-mn-support.cjs';
import type { MnGateInput } from './gate-mn-support.cjs';
import { MAX_LISTED } from './gate-mn-waves.cjs';
import { readWorkflowConfigValue } from './gate-config.cjs';
import { resolveEvaluationScope } from './gate-evaluation-scope.cjs';
import type { GitRunner } from './gate-evaluation-scope.cjs';
import { execGit } from './shell-command-projection.cjs';
import { addedExports, declaredArtifacts, isCensusPath, isUnparsedCode, undeclaredExports } from './export-census.cjs';
import type { AddedExport, UndeclaredExport } from './export-census.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-command-grounding.cjs is an export= CommonJS module
import verifyCommandGroundingMod = require('./verify-command-grounding.cjs');
const { extractArtifactsSection } = verifyCommandGroundingMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module
import planScanMod = require('./plan-scan.cjs');
const { scanPhasePlans } = planScanMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-scope.cjs is an export= CommonJS module
import planningScope = require('./planning-scope.cjs');
const { SCOPE } = planningScope;

const VERB = 'mn-undeclared-exports';

/** The level ADR-22 gives a symbol a reader cannot ground: the plan proceeds once the author answers. */
export const UNDECLARED_EXPORT_LEVEL = 'needs-acknowledgement';

/** Files read at both ends per plan; one more is left unread and named (`truncatedFiles`). */
export const MAX_CENSUS_FILES = 200;
/** Commits of one plan measured; the rest are named in `truncatedCommits`, never silently dropped. */
export const MAX_CENSUS_COMMITS = 200;
/** Wall time the whole gate may spend (the clock is injected, so a test drives it with a fake). */
export const DEFAULT_DEADLINE_MS = 20000;
/** A file larger than this is not read (a generated bundle is not a type somebody invented). */
const MAX_FILE_BYTES = 1048576;

const BLOCK_KEY = 'workflow.undeclared_exports_block';

// This gate's verdicts, built here so its failing arms are visible in its own file to the
// positive-control lint (#5204); gate-mn-support owns the payload shape.
function mnPass(message: string, details: Record<string, unknown> = {}): GateVerdict {
  return gateVerdict('pass', false, mnPayload(MN_GATE_STATUS.PASS, message, details));
}
/** Findings. `enforce` is the project's own switch: off, the verdict is advisory and the wave goes on. */
function mnFinding(enforce: boolean, message: string, details: Record<string, unknown> = {}): GateVerdict {
  return gateVerdict(enforce ? 'block' : 'advisory', enforce, { ...mnPayload(MN_GATE_STATUS.FINDING, message, details), block: enforce });
}
/** Could not look: outcome `unreadable` (exit 69, routed by the gate's `onError`), blocking. */
function mnUnreadable(message: string, details: Record<string, unknown> = {}): GateVerdict {
  return gateUnreadable(true, mnPayload(MN_GATE_STATUS.UNRESOLVABLE, message, details));
}

export interface UndeclaredFinding extends UndeclaredExport {
  plan: string;
  level: typeof UNDECLARED_EXPORT_LEVEL;
}

export interface UndeclaredExportsMetrics {
  plans: number;
  plans_measured: number;
  plans_without_section: number;
  plans_not_executed: number;
  added_exports: number;
  /** New exported TYPES no plan declared — the number to compare before and after, and what blocks. */
  undeclared_exports: number;
  /** New exported functions and constants no plan declared: data, never a finding or a block. */
  undeclared_values: number;
  by_plan: Record<string, number>;
}

export interface UndeclaredExportsAnalysis {
  /** Types. */
  findings: UndeclaredFinding[];
  /** Values (functions, constants): carried as data, not counted in the metric. */
  values: UndeclaredFinding[];
  metrics: UndeclaredExportsMetrics;
  /** Changed files in a code language the census has no parser for, by name: not measured. */
  skippedFiles: string[];
  /** Files left unread beyond `MAX_CENSUS_FILES`, by name. */
  truncatedFiles: string[];
  /** Files git could not hand over (a failed read), by name: not counted new, not counted clean. */
  unreadableFiles: string[];
  /** Files over `MAX_FILE_BYTES` (a generated schema, a bundle): data only, never a finding and never a failure. */
  oversizedFiles: string[];
  /** Commits of a plan beyond `MAX_CENSUS_COMMITS` or the deadline, by sha: part of the plan went unmeasured. */
  truncatedCommits: string[];
  /** The deadline ran out: plans (and commits) after that point were not measured. */
  deadlineExceeded: boolean;
  /** Plans whose commits could not be resolved, by name: not measured, which is not clean. */
  unresolvedPlans: string[];
}

/** What a git call may ask of the seam beyond the argv. */
interface GitExtra {
  /** A Buffer is sent as its bytes; a string is encoded with `encoding`, which is for the ANSWER, so paths go as bytes. */
  input?: string | Buffer;
  encoding?: BufferEncoding;
  maxBuffer?: number;
  /** false: the answer is not trimmed (a blob's last byte may be whitespace to a trim). */
  trim?: boolean;
}

/** The runner the gate drives: the evaluation-scope seam plus stdin, an output encoding and a buffer cap. */
export type GateGitRunner = (args: string[], opts?: { cwd?: string } & GitExtra) => ReturnType<GitRunner>;

export type GitOut = { kind: 'ok'; out: string } | { kind: 'fail' } | { kind: 'overflow' } | { kind: 'error' };

export interface Git {
  (args: string[], extra?: GitExtra): GitOut;
}

/**
 * `fail`: git answered no (an absent path). `overflow`: the output outgrew `maxBuffer` (ENOBUFS).
 * `error`: it could not answer (timeout, spawn).
 */
export function makeGit(projectDir: string, run: GateGitRunner): Git {
  return (args, extra = {}) => {
    const r = run(args, { cwd: projectDir, ...extra });
    if ((r.error as { code?: string } | null)?.code === 'ENOBUFS') return { kind: 'overflow' };
    if (r.error !== null || r.timedOut) return { kind: 'error' };
    return r.exitCode === 0 ? { kind: 'ok', out: r.stdout } : { kind: 'fail' };
  };
}

function gitText(git: Git, args: string[]): string | null {
  const r = git(args);
  return r.kind === 'ok' ? r.out : null;
}

type Shown = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error' } | { kind: 'oversized' };

/** One `git cat-file --batch` answers a whole commit; its output (every blob of it) may be this large. */
const BATCH_MAX_BUFFER = 64 * 1024 * 1024;
const BATCH_HEADER_RE = /^\S+ (\w+) (\d+)$/;

/**
 * The records of a `cat-file --batch` answer read as latin1 (one char per byte, so the sizes in the
 * headers index it): `<oid> <type> <size>` plus the content, or `<spec> missing`. A blob over
 * `MAX_FILE_BYTES` is `oversized` without being decoded; a record that is not a blob is `missing`
 * (a submodule, a directory). null: the answer did not parse.
 */
function parseBatch(out: string, specs: readonly string[]): Shown[] | null {
  const count = specs.length;
  const records: Shown[] = [];
  let pos = 0;
  for (let k = 0; k < count; k++) {
    // The seam trims the answer, so the last record may end without its newline.
    const found = out.indexOf('\n', pos);
    if (found < 0 && k < count - 1) return null;
    const nl = found < 0 ? out.length : found;
    const header = out.slice(pos, nl);
    pos = nl + 1;
    if (header.endsWith(' missing')) {
      records.push({ kind: 'missing' });
      continue;
    }
    const m = BATCH_HEADER_RE.exec(header);
    if (m === null) return null;
    const size = Number.parseInt(m[2], 10);
    const content = out.slice(pos, pos + size);
    pos += size + 1;
    // Only a blob is a file. A parent probe (`<sha>^`) is answered by a commit; a gitlink (a submodule
    // entry), a tree or anything else at a path is not a file and reads as missing, the same as in the
    // per-spec fallback (`git cat-file blob` fails on it).
    const probe = specs[k].endsWith('^');
    if (probe && m[1] === 'commit') records.push({ kind: 'text', text: '' });
    else if (m[1] !== 'blob') records.push({ kind: 'missing' });
    else if (size > MAX_FILE_BYTES) records.push({ kind: 'oversized' });
    else records.push({ kind: 'text', text: Buffer.from(content, 'latin1').toString('utf8') });
  }
  return records;
}

/**
 * One spec at a time, for when the batch is unusable. A parent probe (`<sha>^`) asks `rev-parse` —
 * never `git show`, which would print the whole parent patch. A blob is `git cat-file blob` capped at the file
 * limit (ENOBUFS = oversized). `cat-file blob`, not `show`: `show` of a gitlink or a tree prints a patch or a
 * listing, which is not the file; `cat-file blob` answers only for a blob, like the batch.
 */
function readSingly(git: Git, spec: string): Shown {
  if (spec.endsWith('^')) {
    const probe = git(['rev-parse', '--verify', '--quiet', spec]);
    if (probe.kind === 'fail') return { kind: 'missing' };
    if (probe.kind === 'ok') return { kind: 'text', text: '' };
    return { kind: 'error' };
  }
  const r = git(['cat-file', 'blob', spec], { maxBuffer: MAX_FILE_BYTES + 1, trim: false });
  if (r.kind === 'fail') return { kind: 'missing' };
  if (r.kind === 'overflow') return { kind: 'oversized' };
  if (r.kind === 'error') return { kind: 'error' };
  return { kind: 'text', text: r.out };
}

/**
 * The text behind each `rev:path` spec, in order: one `git cat-file --batch` call (the request goes as
 * UTF-8 bytes, the answer is read as latin1 and untrimmed so the sizes in its headers index it); only
 * if that cannot be read (overflow, error, an unparsable answer) does it fall back to one read per
 * spec. A path with a newline cannot be one line of a batch: just that spec is read singly.
 */
function readSpecs(git: Git, specs: readonly string[]): Shown[] {
  const out: Shown[] = new Array<Shown>(specs.length);
  const batched: number[] = [];
  specs.forEach((spec, i) => {
    if (spec.includes('\n')) out[i] = readSingly(git, spec);
    else batched.push(i);
  });
  if (batched.length > 0) {
    const asked = batched.map((i) => specs[i]);
    const r = git(['cat-file', '--batch'], { input: Buffer.from(`${asked.join('\n')}\n`, 'utf8'), encoding: 'latin1', maxBuffer: BATCH_MAX_BUFFER, trim: false });
    const parsed = r.kind === 'ok' ? parseBatch(r.out, asked) : null;
    const results = parsed ?? asked.map((spec) => readSingly(git, spec));
    batched.forEach((i, k) => {
      out[i] = results[k];
    });
  }
  return out;
}

export interface PlanCommit {
  sha: string;
  files: readonly string[];
}

export interface PlanCensusInput {
  git: Git;
  commits: readonly PlanCommit[];
  /** Asked before each commit; true stops the census there (the deadline). */
  expired?: () => boolean;
}

export interface PlanCensus {
  added: AddedExport[];
  skippedFiles: string[];
  truncatedFiles: string[];
  unreadableFiles: string[];
  oversizedFiles: string[];
  /** Commits not reached because `expired` said stop. */
  unreachedCommits: string[];
}

/** `new path -> old path` for the renames of one commit, or null when git could not say. */
function renamesOf(git: Git, sha: string): Map<string, string> | null {
  const out = gitText(git, ['-c', 'core.quotepath=off', 'diff', '-M', '--name-status', '-z', '--diff-filter=R', `${sha}^`, sha]);
  if (out === null) return null;
  const renames = new Map<string, string>();
  const parts = out.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (parts[i]?.startsWith('R') && parts[i + 1] && parts[i + 2]) renames.set(parts[i + 2], parts[i + 1]);
  }
  return renames;
}

/**
 * The exports the plan's own commits added, commit by commit (`sha^` against `sha`) and united by
 * name: the union of each commit's own change, never the range from the first commit to HEAD — a
 * foreign commit or a later hotfix in the same file adds nothing to this plan. One git call reads a
 * commit's parent probe and both sides of every file; the rename list (a second call) is asked only
 * when a file is absent at the parent.
 */
export function censusPlanDiff(input: PlanCensusInput): PlanCensus {
  const { git, commits, expired } = input;
  const skipped = new Set<string>();
  const oversized = new Set<string>();
  const unreached: string[] = [];
  const readable = new Set<string>();
  for (const c of commits) {
    for (const file of c.files) {
      if (isCensusPath(file)) readable.add(file);
      else if (isUnparsedCode(file)) skipped.add(file);
    }
  }
  const ordered = [...readable].sort();
  const allowed = new Set(ordered.slice(0, MAX_CENSUS_FILES));
  const unreadable = new Set<string>();
  const added = new Map<string, AddedExport>();

  for (const c of commits) {
    if (expired !== undefined && expired()) {
      unreached.push(c.sha);
      continue;
    }
    const files = [...c.files].filter((f) => allowed.has(f)).sort();
    if (files.length === 0) continue;
    const records = readSpecs(git, [`${c.sha}^`, ...files.flatMap((f) => [`${c.sha}:${f}`, `${c.sha}^:${f}`])]);
    const parent = records[0];
    if (parent.kind === 'error' || parent.kind === 'oversized') {
      files.forEach((f) => unreadable.add(f));
      continue;
    }
    const hasParent = parent.kind === 'text';
    let renames: Map<string, string> | null | undefined;
    files.forEach((file, i) => {
      const tip = records[1 + 2 * i];
      let before = records[2 + 2 * i];
      if (tip.kind === 'missing') return; // deleted by this commit: nothing it exports is still exported
      if (tip.kind === 'oversized') {
        oversized.add(file);
        return;
      }
      if (tip.kind === 'error') {
        unreadable.add(file);
        return;
      }
      if (hasParent && before.kind === 'missing') {
        renames ??= renamesOf(git, c.sha);
        // An unknown rename history behind an absent path must not read as "new".
        if (renames === null) {
          unreadable.add(file);
          return;
        }
        const old = renames.get(file);
        if (old !== undefined) before = readSpecs(git, [`${c.sha}^:${old}`])[0];
      }
      if (before.kind === 'oversized') {
        oversized.add(file);
        return;
      }
      if (before.kind === 'error') {
        unreadable.add(file);
        return;
      }
      const baseText = hasParent && before.kind === 'text' ? before.text : null;
      for (const a of addedExports(file, baseText, tip.text)) added.set(`${a.file}\0${a.name}`, a);
    });
  }
  return {
    added: [...added.values()],
    skippedFiles: [...skipped].sort(),
    truncatedFiles: ordered.slice(MAX_CENSUS_FILES),
    unreadableFiles: [...unreadable].sort(),
    oversizedFiles: [...oversized].sort(),
    unreachedCommits: unreached,
  };
}

/**
 * Judge every plan of a phase. `{ unreadable }` when a plan cannot be listed or read. `execGitSeam`
 * is the git runner (a test seam; the default is the bounded `execGit`).
 */
export interface AnalyzeOptions {
  /** The clock the deadline is read from. Default `Date`. */
  clock?: { now(): number };
  deadlineMs?: number;
  maxCommits?: number;
}

export function analyzeUndeclaredExports(
  projectDir: string,
  phaseDir: string,
  execGitSeam: GateGitRunner = execGit,
  options: AnalyzeOptions = {},
): UndeclaredExportsAnalysis | { unreadable: string } {
  const clock = options.clock ?? Date;
  const startedAt = clock.now();
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const maxCommits = options.maxCommits ?? MAX_CENSUS_COMMITS;
  const expired = (): boolean => clock.now() - startedAt >= deadlineMs;
  let deadlineExceeded = false;
  const scan = scanPhasePlans(phaseDir);
  if (scan.scope !== SCOPE.COMPLETE) return { unreadable: `could not list every plan in ${phaseDir} (scope: ${scan.scope})` };

  const git = makeGit(projectDir, execGitSeam);
  const perPlan: Array<{ plan: string; declared: ReturnType<typeof declaredArtifacts>; items: UndeclaredExport[]; added: number }> = [];
  const skipped = new Set<string>();
  const truncated = new Set<string>();
  const unreadableFiles = new Set<string>();
  const oversizedFiles = new Set<string>();
  const truncatedCommits: string[] = [];
  const unresolvedPlans: string[] = [];
  let withoutSection = 0;
  let notExecuted = 0;
  const plans = [...scan.planFiles].sort();

  for (const plan of plans) {
    const full = path.join(phaseDir, plan);
    let text: string;
    try {
      // A PLAN.md that is a directory is "could not look": skipping it silently would read as clean.
      if (!fs.statSync(full).isFile()) return { unreadable: `${plan} is not a readable file` };
      text = fs.readFileSync(full, 'utf8');
    } catch (err) {
      return { unreadable: `cannot read ${plan}: ${(err as Error).message}` };
    }
    const section = extractArtifactsSection(text);
    if (section === null) {
      withoutSection += 1;
      continue;
    }
    if (expired()) {
      deadlineExceeded = true;
      unresolvedPlans.push(plan);
      continue;
    }
    const scope = resolveEvaluationScope(projectDir, { kind: 'plan', planId: plan.replace(/-PLAN\.md$/i, '') }, { includeFiles: true, execGit: execGitSeam });
    if (scope.status === 'unresolvable') {
      unresolvedPlans.push(plan);
      continue;
    }
    if (scope.commits.length === 0) {
      notExecuted += 1;
      continue;
    }
    const all = scope.commits.map((c) => ({ sha: c.sha, files: c.files ?? [] }));
    truncatedCommits.push(...all.slice(maxCommits).map((c) => c.sha));
    const census = censusPlanDiff({ git, commits: all.slice(0, maxCommits), expired });
    if (census.unreachedCommits.length > 0) {
      deadlineExceeded = true;
      truncatedCommits.push(...census.unreachedCommits);
    }
    census.oversizedFiles.forEach((f) => oversizedFiles.add(f));
    census.skippedFiles.forEach((f) => skipped.add(f));
    census.truncatedFiles.forEach((f) => truncated.add(f));
    census.unreadableFiles.forEach((f) => unreadableFiles.add(f));
    const declared = declaredArtifacts(section);
    perPlan.push({ plan, declared, items: undeclaredExports(census.added, declared), added: census.added.length });
  }

  // A name another plan of the phase declares is declared: parallel plans interleave in shared files,
  // and the export belongs to whichever plan wrote the line.
  const phaseIdentifiers = new Set(perPlan.flatMap((p) => [...p.declared.identifiers]));
  const findings: UndeclaredFinding[] = [];
  const values: UndeclaredFinding[] = [];
  const seen = new Set<string>();
  const byPlan: Record<string, number> = {};
  for (const p of perPlan) {
    byPlan[p.plan] = 0;
    for (const item of p.items) {
      const key = `${item.file}\0${item.name}`;
      if (phaseIdentifiers.has(item.name) || seen.has(key)) continue;
      seen.add(key);
      const finding: UndeclaredFinding = { ...item, plan: p.plan, level: UNDECLARED_EXPORT_LEVEL };
      if (item.kind === 'type') {
        byPlan[p.plan] += 1;
        findings.push(finding);
      } else values.push(finding);
    }
  }
  return {
    findings,
    values,
    skippedFiles: [...skipped].sort(),
    truncatedFiles: [...truncated].sort(),
    unreadableFiles: [...unreadableFiles].sort(),
    oversizedFiles: [...oversizedFiles].sort(),
    truncatedCommits,
    deadlineExceeded,
    unresolvedPlans,
    metrics: {
      plans: plans.length,
      plans_measured: perPlan.length,
      plans_without_section: withoutSection,
      plans_not_executed: notExecuted,
      added_exports: perPlan.reduce((n, p) => n + p.added, 0),
      undeclared_exports: findings.length,
      undeclared_values: values.length,
      by_plan: byPlan,
    },
  };
}

function enforcing(projectDir: string): boolean {
  const resolved = readWorkflowConfigValue(projectDir, BLOCK_KEY);
  return resolved.found && (resolved.value === true || (typeof resolved.value === 'string' && resolved.value.toLowerCase() === 'true'));
}

function describeFinding(f: UndeclaredFinding): string {
  const copies = f.duplicateIn.length > 0 ? `, also added in ${f.duplicateIn.join(', ')}` : '';
  const reuse = f.plannedReuse ? ', the plan said to reuse it' : '';
  return `${f.name} (${f.file}, plan ${f.plan}${copies}${reuse})`;
}

/** `gsd_run check mn-undeclared-exports <phase>` */
export function evaluateMnUndeclaredExports(input: MnGateInput): GateResult {
  return withMnPhase(VERB, input, ({ phaseDir }) => {
    const analysis = analyzeUndeclaredExports(input.projectDir, phaseDir);
    if ('unreadable' in analysis) return mnUnreadable(`${VERB}: ${analysis.unreadable}`, { phaseDir });

    const { findings, metrics } = analysis;
    const enforce = enforcing(input.projectDir);
    const details = {
      phaseDir,
      level: UNDECLARED_EXPORT_LEVEL,
      summary: `undeclared exported types: ${metrics.undeclared_exports} of ${metrics.added_exports} exports added in ${metrics.plans_measured} plan(s)`,
      metrics,
      findingsTotal: findings.length,
      findings: findings.slice(0, MAX_LISTED),
      undeclared_values: analysis.values.slice(0, MAX_LISTED),
      skippedFilesTotal: analysis.skippedFiles.length,
      skippedFiles: analysis.skippedFiles.slice(0, MAX_LISTED),
      truncatedFilesTotal: analysis.truncatedFiles.length,
      truncatedFiles: analysis.truncatedFiles.slice(0, MAX_LISTED),
      unreadableFilesTotal: analysis.unreadableFiles.length,
      unreadableFiles: analysis.unreadableFiles.slice(0, MAX_LISTED),
      oversizedFilesTotal: analysis.oversizedFiles.length,
      oversizedFiles: analysis.oversizedFiles.slice(0, MAX_LISTED),
      truncatedCommitsTotal: analysis.truncatedCommits.length,
      truncatedCommits: analysis.truncatedCommits.slice(0, MAX_LISTED),
      deadlineExceeded: analysis.deadlineExceeded,
      unresolvedPlans: analysis.unresolvedPlans.slice(0, MAX_LISTED),
    };
    // Oversized files and commits past the cap are data: a plan with a 1.3 MiB generated schema must not
    // fail every wave. A failed read, an unresolved plan and a spent deadline are could-not-look.
    const notMeasured = analysis.unresolvedPlans.length > 0 || analysis.unreadableFiles.length > 0 || analysis.deadlineExceeded;
    const notMeasuredText = ['not measured:', [...analysis.unresolvedPlans, ...analysis.unreadableFiles].slice(0, 5).join(', '), analysis.deadlineExceeded ? '(deadline)' : ''].filter((part) => part !== '').join(' ');
    if (findings.length === 0) {
      // Could not look is not clean: with the block on it is an unreadable verdict (the gate's onError routes it).
      if (notMeasured && enforce) return mnUnreadable(`${VERB}: ${notMeasuredText}`, details);
      if (notMeasured) return mnFinding(false, `${VERB}: ${notMeasuredText}`, details);
      // Nothing to say stays unsaid: the dispatcher prints a non-empty message even on a pass.
      return mnPass('', details);
    }
    const listed = findings.slice(0, 10).map(describeFinding).join('; ');
    const more = findings.length > 10 ? `; and ${findings.length - 10} more` : '';
    const unmeasured = notMeasured ? ` (${notMeasuredText})` : '';
    return mnFinding(
      enforce,
      `${VERB}: ${findings.length} new exported type(s) no plan declared under "Artifacts this phase produces" (${UNDECLARED_EXPORT_LEVEL}): ${listed}${more}${unmeasured}. ` +
        'Add each to its plan\'s section, or import the type the project already has.',
      details,
    );
  });
}
