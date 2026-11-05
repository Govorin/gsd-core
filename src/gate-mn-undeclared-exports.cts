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
 * unit — commits by subject, never a range): the exports its files gained between the parent of its
 * first commit and HEAD (`addedExports`, src/export-census.cts — TS/JS through the import graph's
 * own parser, Rust through its own recognizer), minus the names the section spells. What is left is
 * a finding of level `needs-acknowledgement` (the level ADR-22 gives a symbol it cannot ground):
 * the plan's author either adds the name to the section or replaces the type with the existing one.
 *
 * A plan with no section is skipped, and a phase where no plan has one answers with an empty
 * message: a project that never adopted ADR-22 hears nothing. A language the census does not read
 * is "not measured", never "clean" (`skippedFiles`).
 *
 * ── The metric ───────────────────────────────────────────────────────────
 *
 * `metrics.undeclared_exports` — distinct (file, name) pairs no plan of the phase declared — is the
 * number to compare before and after (target 0–2 per phase). Re-run the verb on any phase to read it:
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
import { addedExports, declaredArtifacts, exportLangOf, isCensusPath, undeclaredExports } from './export-census.cjs';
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
  undeclared_exports: number;
  undeclared_types: number;
  by_plan: Record<string, number>;
}

export interface UndeclaredExportsAnalysis {
  findings: UndeclaredFinding[];
  metrics: UndeclaredExportsMetrics;
  /** Changed files the census cannot read at all (a language it does not parse), by name. */
  skippedFiles: string[];
  /** Files left unread beyond `MAX_CENSUS_FILES`, by name. */
  truncatedFiles: string[];
  /** Plans whose commits could not be resolved, by name: not measured, which is not clean. */
  unresolvedPlans: string[];
}

interface GitText {
  (args: string[]): string | null;
}

function makeGit(projectDir: string, run: GitRunner): GitText {
  return (args) => {
    const r = run(args, { cwd: projectDir });
    return r.exitCode === 0 && r.error === null && !r.timedOut ? r.stdout : null;
  };
}

/** The commit every commit of the plan descends from: the parent of its first commit. null: a root commit. */
function planBase(git: GitText, shas: readonly string[]): string | null {
  const parents: string[] = [];
  for (const sha of shas) {
    const parent = git(['rev-parse', '--verify', '--quiet', `${sha}^`]);
    if (parent === null || parent.trim() === '') return null;
    parents.push(parent.trim());
  }
  const unique = [...new Set(parents)];
  if (unique.length === 1) return unique[0];
  const common = git(['merge-base', '--octopus', ...unique]);
  return common === null || common.trim() === '' ? null : common.trim();
}

/** `new path -> old path` for the renames between `base` and `tip` (-z: names are never quoted). */
function renamesBetween(git: GitText, base: string, tip: string): Map<string, string> {
  const out = git(['-c', 'core.quotepath=off', 'diff', '-M', '--name-status', '-z', '--diff-filter=R', `${base}..${tip}`]);
  const renames = new Map<string, string>();
  if (out === null) return renames;
  const parts = out.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (parts[i]?.startsWith('R') && parts[i + 1] && parts[i + 2]) renames.set(parts[i + 2], parts[i + 1]);
  }
  return renames;
}

function showAt(git: GitText, rev: string, file: string): string | null {
  const text = git(['show', `${rev}:${file}`]);
  return text === null || text.length > MAX_FILE_BYTES ? null : text;
}

export interface PlanCensusInput {
  git: GitText;
  tip: string;
  base: string | null;
  files: readonly string[];
}

/** The exports the plan's files gained between `base` and `tip`, plus what could not be read. */
export function censusPlanDiff(input: PlanCensusInput): { added: AddedExport[]; skippedFiles: string[]; truncatedFiles: string[] } {
  const { git, tip, base, files } = input;
  const skippedFiles: string[] = [];
  const readable: string[] = [];
  for (const file of [...files].sort()) {
    if (exportLangOf(file) === null) skippedFiles.push(file);
    else if (isCensusPath(file)) readable.push(file);
  }
  const renames = base === null ? new Map<string, string>() : renamesBetween(git, base, tip);
  const added: AddedExport[] = [];
  for (const file of readable.slice(0, MAX_CENSUS_FILES)) {
    const tipText = showAt(git, tip, file);
    if (tipText === null) continue; // deleted at the tip: nothing it exports is still exported
    const baseText = base === null ? null : showAt(git, base, renames.get(file) ?? file);
    added.push(...addedExports(file, baseText, tipText));
  }
  return { added, skippedFiles, truncatedFiles: readable.slice(MAX_CENSUS_FILES) };
}

/**
 * Judge every plan of a phase. `{ unreadable }` when a plan cannot be listed or read. `execGitSeam`
 * is the git runner (a test seam; the default is the bounded `execGit`).
 */
export function analyzeUndeclaredExports(
  projectDir: string,
  phaseDir: string,
  execGitSeam: GitRunner = execGit,
): UndeclaredExportsAnalysis | { unreadable: string } {
  const scan = scanPhasePlans(phaseDir);
  if (scan.scope !== SCOPE.COMPLETE) return { unreadable: `could not list every plan in ${phaseDir} (scope: ${scan.scope})` };

  const git = makeGit(projectDir, execGitSeam);
  const perPlan: Array<{ plan: string; declared: ReturnType<typeof declaredArtifacts>; items: UndeclaredExport[]; added: number }> = [];
  const skipped = new Set<string>();
  const truncated = new Set<string>();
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
    const scope = resolveEvaluationScope(projectDir, { kind: 'plan', planId: plan.replace(/-PLAN\.md$/i, '') }, { includeFiles: true, execGit: execGitSeam });
    if (scope.status === 'unresolvable') {
      unresolvedPlans.push(plan);
      continue;
    }
    if (scope.commits.length === 0) {
      notExecuted += 1;
      continue;
    }
    const tip = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])?.trim();
    if (!tip) {
      unresolvedPlans.push(plan);
      continue;
    }
    const census = censusPlanDiff({ git, tip, base: planBase(git, scope.commits.map((c) => c.sha)), files: scope.changedFiles });
    census.skippedFiles.forEach((f) => skipped.add(f));
    census.truncatedFiles.forEach((f) => truncated.add(f));
    const declared = declaredArtifacts(section);
    perPlan.push({ plan, declared, items: undeclaredExports(census.added, declared), added: census.added.length });
  }

  // A name another plan of the phase declares is declared: parallel plans interleave in shared files,
  // and the export belongs to whichever plan wrote the line.
  const phaseIdentifiers = new Set(perPlan.flatMap((p) => [...p.declared.identifiers]));
  const findings: UndeclaredFinding[] = [];
  const seen = new Set<string>();
  const byPlan: Record<string, number> = {};
  for (const p of perPlan) {
    byPlan[p.plan] = 0;
    for (const item of p.items) {
      const key = `${item.file}\0${item.name}`;
      if (phaseIdentifiers.has(item.name) || seen.has(key)) continue;
      seen.add(key);
      byPlan[p.plan] += 1;
      findings.push({ ...item, plan: p.plan, level: UNDECLARED_EXPORT_LEVEL });
    }
  }
  return {
    findings,
    skippedFiles: [...skipped].sort(),
    truncatedFiles: [...truncated].sort(),
    unresolvedPlans,
    metrics: {
      plans: plans.length,
      plans_measured: perPlan.length,
      plans_without_section: withoutSection,
      plans_not_executed: notExecuted,
      added_exports: perPlan.reduce((n, p) => n + p.added, 0),
      undeclared_exports: findings.length,
      undeclared_types: findings.filter((f) => f.kind === 'type').length,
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
  return `${f.name} (${f.file}, plan ${f.plan}${copies})`;
}

/** `gsd_run check mn-undeclared-exports <phase>` */
export function evaluateMnUndeclaredExports(input: MnGateInput): GateResult {
  return withMnPhase(VERB, input, ({ phaseDir }) => {
    const analysis = analyzeUndeclaredExports(input.projectDir, phaseDir);
    if ('unreadable' in analysis) return mnUnreadable(`${VERB}: ${analysis.unreadable}`, { phaseDir });

    const { findings, metrics } = analysis;
    const details = {
      phaseDir,
      level: UNDECLARED_EXPORT_LEVEL,
      summary: `undeclared exports: ${metrics.undeclared_exports} of ${metrics.added_exports} added in ${metrics.plans_measured} plan(s)`,
      metrics,
      findingsTotal: findings.length,
      findings: findings.slice(0, MAX_LISTED),
      skippedFilesTotal: analysis.skippedFiles.length,
      skippedFiles: analysis.skippedFiles.slice(0, MAX_LISTED),
      truncatedFilesTotal: analysis.truncatedFiles.length,
      truncatedFiles: analysis.truncatedFiles.slice(0, MAX_LISTED),
      unresolvedPlans: analysis.unresolvedPlans.slice(0, MAX_LISTED),
    };
    if (findings.length === 0) {
      // Nothing to say stays unsaid: the dispatcher prints a non-empty message even on a pass.
      return mnPass('', details);
    }
    const listed = findings.slice(0, 10).map(describeFinding).join('; ');
    const more = findings.length > 10 ? `; and ${findings.length - 10} more` : '';
    return mnFinding(
      enforcing(input.projectDir),
      `${VERB}: ${findings.length} new export(s) no plan declared under "Artifacts this phase produces" (${UNDECLARED_EXPORT_LEVEL}): ${listed}${more}. ` +
        'Add each to its plan\'s section, or import the type the project already has.',
      details,
    );
  });
}
