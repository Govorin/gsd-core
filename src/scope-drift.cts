/**
 * Scope drift (L-N, November 2026 usage review): did the plan's commits touch only what the plan
 * declared?
 *
 * `files_modified` is the planner's declaration of intent, checked by the plan-checker before the
 * work. A file an executor changed that no plan declared compiles exactly like a declared one, so
 * neither tests, lint nor types see it. Two checks already look at it, both late or opt-in:
 * `check mn-blast-radius` at `verify:pre` (whole phase, a union of every plan's declarations, so
 * plan A editing plan B's file passes; its answer is a revert) and the write-time
 * `gsd-prohibition-guard` hook (`workflow.prohibition_guard`, off by default).
 *
 * `verify scope-drift --phase <N>` is the third, earliest and narrowest: the `execute:wave:post`
 * step of the `drift` capability, so it runs by itself after every wave, in `/gsd-execute-phase`
 * and in `/gsd-autonomous` alike. For each plan of the finished wave that has a SUMMARY it reads
 * that plan's own commits and compares their files with that plan's declarations. It is advisory
 * (the ADR-22 severity `needs-acknowledgement`): the wave still runs, an autonomous run is never
 * stopped, and the finding is written where the next reader looks:
 *
 *   - printed once (`decision: suggest`, the stage answer the step dispatcher prints verbatim);
 *   - a `## Scope drift (advisory)` section in the plan's SUMMARY.md, which the verifier, the
 *     window review and extract-learnings already read; replaced on a re-run, removed when the
 *     plan is clean again, so a stale warning never outlives the fix.
 *
 * A plan's commits are the reachable commits whose subject is `<type>(<phase>-<plan>):` (the one
 * evaluation-scope resolver, `src/gate-evaluation-scope.cts`); when none match, the shas the SUMMARY
 * lists under `## Task Commits` stand in. A plan with neither is reported as "could not check":
 * absence of evidence is never a pass. What a plan declares is `files_modified` plus every task
 * `<files>` body (`plannedPaths`, the same set `verify plan-refresh` treats as created), matched
 * as an exact path, a directory prefix or a glob. A file another plan of the phase declared is
 * reported apart: it is out of this plan's lane, but not out of the phase's.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execGit } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-gates.cjs is an export= CommonJS module
import verifyGates = require('./verify-gates.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioModule = require('./io.cjs');
import { listPhasePlans } from './gate-mn-plan-status.cjs';
import { readPlanFile } from './tool-preflight.cjs';
import { plannedPaths, parseRefreshArgs } from './plan-refresh.cjs';
import { extractTaskCommitRefs, resolveEvaluationScope, SCOPE_EXCLUSION_PATHSPECS } from './gate-evaluation-scope.cjs';
import type { GitRunner } from './gate-evaluation-scope.cjs';
import { findProjectRoot } from './project-root.cjs';

const { extractFrontmatter } = frontmatterMod;
const { output, error, ERROR_REASON } = ioModule;

/** The ADR-22 severity of a finding that is acknowledged, not blocked on. */
export const SCOPE_DRIFT_SEVERITY = 'needs-acknowledgement';

/** The SUMMARY section this step owns. */
export const SCOPE_DRIFT_HEADING = '## Scope drift (advisory)';

/** Files listed per plan in the printed message; the SUMMARY section lists all of them. */
export const MESSAGE_FILES_PER_PLAN = 10;

// ─── Matching (pure) ──────────────────────────────────────────────────────────

/**
 * Does `target` (repo-relative, forward slashes) fall inside the declaration `entry`: an exact path,
 * a directory prefix (`libs/x/` or `libs/x`), or a glob (`**` crosses separators, `*` and `?` do not).
 * A port of `matchesDeclaration` in hooks/gsd-prohibition-guard.js, which cannot be imported from
 * compiled code; tests/scope-drift.test.cjs runs both over the same cases so they cannot drift apart.
 */
export function matchesDeclaration(target: string, entry: string): boolean {
  if (entry === '') return false;
  const clean = entry.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (clean === '') return false;
  if (clean === target) return true;
  if (clean.endsWith('/')) return target.startsWith(clean);
  if (!clean.includes('*') && !clean.includes('?')) {
    return target.startsWith(`${clean}/`); // allow-handrolled-containment: a repo-relative path against a files_modified declaration, not a filesystem boundary
  }
  const trailing = /^(.*?)\/?\*\*$/.exec(clean);
  if (trailing !== null) {
    const prefix = trailing[1] ?? '';
    if (prefix === '') return true;
    if (!prefix.includes('*')) return target === prefix || target.startsWith(`${prefix}/`); // allow-handrolled-containment: a repo-relative path against a files_modified declaration, not a filesystem boundary
  }
  const cross = String.fromCharCode(0);
  const rx = clean
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, cross)
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .split(cross)
    .join('(?:.*/)?');
  try {
    return new RegExp(`^${rx}$`).test(target);
  } catch {
    return false;
  }
}

const coveredBy = (target: string, entries: readonly string[]): boolean => entries.some((e) => matchesDeclaration(target, e));

const isPlanningArtifact = (p: string): boolean => p.includes('/.planning/') || p.startsWith('.planning/');

export interface PlanDrift {
  /** Changed, declared by no plan of the phase. */
  undeclared: string[];
  /** Changed, declared by another plan of the phase (out of this plan's lane). */
  elsewhere: Array<{ path: string; plans: string[] }>;
}

/** Split a plan's changed files into what it declared, what a sibling plan declared, and the rest. */
export function planDrift(changed: readonly string[], own: readonly string[], siblings: ReadonlyMap<string, readonly string[]>): PlanDrift {
  const drift: PlanDrift = { undeclared: [], elsewhere: [] };
  for (const file of [...changed].sort()) {
    if (isPlanningArtifact(file) || coveredBy(file, own)) continue;
    const owners = [...siblings].filter(([, entries]) => coveredBy(file, entries)).map(([plan]) => plan);
    if (owners.length > 0) drift.elsewhere.push({ path: file, plans: owners });
    else drift.undeclared.push(file);
  }
  return drift;
}

// ─── The SUMMARY section (pure) ───────────────────────────────────────────────

/** The section a drifted plan's SUMMARY carries. */
export function renderDriftSection(plan: string, drift: PlanDrift): string {
  const lines = [
    SCOPE_DRIFT_HEADING,
    '',
    `Written by \`verify scope-drift\` after the wave (${SCOPE_DRIFT_SEVERITY}; nothing was blocked). Commits of ${plan} touched files its plan does not declare. ` +
      'Either the executor left the task\'s boundary, or the plan was incomplete: add the paths to `files_modified` of the plan that owns them, or revert the change.',
    '',
  ];
  if (drift.undeclared.length > 0) {
    lines.push('Declared by no plan of the phase:', ...drift.undeclared.map((f) => `- \`${f}\``), '');
  }
  if (drift.elsewhere.length > 0) {
    lines.push('Declared by another plan of the phase:', ...drift.elsewhere.map((e) => `- \`${e.path}\` (${e.plans.join(', ')})`), '');
  }
  return lines.join('\n');
}

/**
 * `summary` with its scope-drift section replaced by `section`, appended when there was none, or
 * removed when `section` is null. The section runs from its heading to the next `## ` heading or the
 * end of the file; everything else is returned byte for byte.
 */
export function withDriftSection(summary: string, section: string | null): string {
  const start = summary.search(/^## Scope drift \(advisory\)[ \t]*$/m);
  let before = summary;
  let after = '';
  if (start !== -1) {
    before = summary.slice(0, start);
    const rest = summary.slice(start + SCOPE_DRIFT_HEADING.length);
    const next = rest.search(/^## /m);
    after = next === -1 ? '' : rest.slice(next);
  }
  if (section === null) return start === -1 ? summary : `${before.replace(/\n+$/, '\n')}${after === '' ? '' : `\n${after}`}`;
  const head = before === '' || before.endsWith('\n\n') ? before : `${before.replace(/\n*$/, '')}\n\n`;
  return `${head}${section.replace(/\n*$/, '\n')}${after === '' ? '' : `\n${after}`}`;
}

// ─── Evidence ─────────────────────────────────────────────────────────────────

export interface PlanEvidence {
  /** The plan's changed files; `null` when its commits could not be found. */
  files: string[] | null;
  /** Where they came from: the plan's commit subjects, or the shas its SUMMARY lists. */
  source: 'plan-subjects' | 'summary-commits' | 'none';
}

/** The plan files come from `scanPhasePlans` (via `listPhasePlans`); only the id is cut from the name here. */
const PLAN_SUFFIX = '-PLAN.md';

function planIdOf(planFile: string): string | null {
  const base = path.posix.basename(planFile);
  return base.endsWith(PLAN_SUFFIX) && base.length > PLAN_SUFFIX.length ? base.slice(0, -PLAN_SUFFIX.length) : null;
}

/** The SUMMARY next to a plan: the plan's own name with its suffix swapped. */
function summaryOf(planFile: string): string {
  return `${planFile.slice(0, -PLAN_SUFFIX.length)}-SUMMARY.md`;
}

/** The files a plan's commits changed, from its commit subjects, else from the shas its SUMMARY lists. */
export function planEvidence(root: string, planId: string, summaryText: string, runGit: GitRunner): PlanEvidence {
  const scope = resolveEvaluationScope(root, { kind: 'plan', planId }, { includeFiles: true, execGit: runGit });
  if (scope.status !== 'unresolvable' && scope.commits.length > 0) return { files: scope.changedFiles, source: 'plan-subjects' };
  const shas = [...new Set(extractTaskCommitRefs(summaryText))];
  const files = new Set<string>();
  let found = 0;
  for (const sha of shas) {
    const r = runGit(['-c', 'core.quotepath=off', 'show', '--first-parent', '--pretty=format:', '--name-only', '-z', sha, '--', '.', ...SCOPE_EXCLUSION_PATHSPECS], { cwd: root });
    if (r.exitCode !== 0 || r.timedOut) continue;
    found++;
    for (const f of r.stdout.split('\0')) if (f.trim() !== '') files.add(f);
  }
  return found === 0 ? { files: null, source: 'none' } : { files: [...files], source: 'summary-commits' };
}

// ─── The verb ─────────────────────────────────────────────────────────────────

function waveOf(fm: Record<string, unknown>): number | null {
  const w = fm['wave'];
  const n = typeof w === 'number' ? w : typeof w === 'string' ? Number.parseInt(w, 10) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

export interface ScopeDriftOptions {
  runGit?: GitRunner;
}

interface PlanRecord {
  plan: string;
  id: string | null;
  fm: Record<string, unknown>;
  declared: string[];
}

export interface PlanReport {
  plan: string;
  status: 'clean' | 'drift' | 'unchecked';
  source: PlanEvidence['source'];
  changed: number;
  undeclared: string[];
  elsewhere: Array<{ path: string; plans: string[] }>;
}

/**
 * `gsd_run verify scope-drift --phase <N> [--wave <N>]` (the step dispatcher's form) or
 * `verify scope-drift <phase-dir> [--wave <N>]`. Always exits 0: scope drift is advisory.
 * Without `--wave`, the finished wave is the highest wave that has a summarized plan.
 */
export function cmdVerifyScopeDrift(cwd: string, args: readonly string[], raw: boolean, options: ScopeDriftOptions = {}): void {
  const usage = 'Usage: verify scope-drift <phase-dir> | --phase <N> [--wave <N>]';
  const parsed = parseRefreshArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = verifyGates.resolveRecorderPhase(cwd, parsed.phaseDir, parsed.phase, usage);
  if (!target.ok) {
    const message = 'usage' in target ? target.usage.message : 'phase not found';
    output({ ok: false, decision: 'skip', message: `scope-drift: ${message}` }, raw);
    return;
  }
  const root = findProjectRoot(cwd);
  const runGit = options.runGit ?? execGit;
  const listed = listPhasePlans(target.phaseDir);
  if ('unreadable' in listed) {
    output({ ok: false, decision: 'skip', message: `scope-drift: ${listed.unreadable}` }, raw);
    return;
  }

  const records: PlanRecord[] = [];
  for (const plan of listed.plans) {
    const read = readPlanFile(path.join(target.phaseDir, plan));
    if (!read.ok) continue;
    let fm: Record<string, unknown> = {};
    try {
      fm = extractFrontmatter(read.content);
    } catch {
      fm = {};
    }
    records.push({ plan, id: planIdOf(plan), fm, declared: plannedPaths(read.content, fm) });
  }

  const summarized = records.filter((r) => !listed.unsummarized.has(r.plan) && r.id !== null);
  let wave: number | null = null;
  if (parsed.wave !== undefined) {
    const n = Number.parseInt(parsed.wave, 10);
    wave = Number.isFinite(n) ? n : null;
  } else {
    for (const r of summarized) {
      const w = waveOf(r.fm);
      if (w !== null && (wave === null || w > wave)) wave = w;
    }
  }
  const inWave = summarized.filter((r) => wave === null || waveOf(r.fm) === wave);

  const reports: PlanReport[] = [];
  const written: string[] = [];
  for (const rec of inWave) {
    const summaryPath = path.join(target.phaseDir, summaryOf(rec.plan));
    let summaryText = '';
    try {
      summaryText = fs.readFileSync(summaryPath, 'utf8');
    } catch {
      summaryText = '';
    }
    const siblings = new Map<string, readonly string[]>(
      records.filter((o) => o !== rec && o.id !== null).map((o) => [o.id as string, o.declared]),
    );
    const evidence = planEvidence(root, rec.id as string, summaryText, runGit);
    if (evidence.files === null || rec.declared.length === 0) {
      // No commits found, or a plan that declares nothing: nothing was compared, and that is not a pass.
      reports.push({ plan: rec.plan, status: 'unchecked', source: evidence.source, changed: evidence.files?.length ?? 0, undeclared: [], elsewhere: [] });
      continue;
    }
    const drift = planDrift(evidence.files, rec.declared, siblings);
    const drifted = drift.undeclared.length + drift.elsewhere.length > 0;
    reports.push({ plan: rec.plan, status: drifted ? 'drift' : 'clean', source: evidence.source, changed: evidence.files.length, ...drift });
    if (summaryText !== '') {
      const next = withDriftSection(summaryText, drifted ? renderDriftSection(rec.id as string, drift) : null);
      if (next !== summaryText) {
        try {
          fs.writeFileSync(summaryPath, next);
          if (drifted) written.push(summaryOf(rec.plan));
        } catch {
          // an advisory that cannot be recorded is still printed
        }
      }
    }
  }

  const drifted = reports.filter((r) => r.status === 'drift');
  const unchecked = reports.filter((r) => r.status === 'unchecked');
  const lines = drifted.flatMap((r) => {
    const all = [...r.undeclared, ...r.elsewhere.map((e) => `${e.path} (declared by ${e.plans.join(', ')})`)];
    const shown = all.slice(0, MESSAGE_FILES_PER_PLAN).join(', ');
    return [`  ${r.plan}: ${all.length} file(s) outside its declaration: ${shown}${all.length > MESSAGE_FILES_PER_PLAN ? ', …' : ''}`];
  });
  const message = drifted.length === 0
    ? null
    : `scope-drift (wave ${wave ?? '?'}): ${drifted.length} plan(s) changed files their plan does not declare ` +
      `(${SCOPE_DRIFT_SEVERITY}; the wave still runs):\n${lines.join('\n')}\n` +
      'Recorded under "## Scope drift (advisory)" in each plan\'s SUMMARY.md, where verification reads it. ' +
      'If the change was needed, add the paths to that plan\'s files_modified; otherwise revert it.';

  output(
    {
      ok: true,
      phase_dir: target.phaseDir,
      wave,
      severity: SCOPE_DRIFT_SEVERITY,
      plans: reports,
      drifted: drifted.length,
      unchecked: unchecked.length,
      summaries_written: written,
      decision: drifted.length === 0 ? 'skip' : 'suggest',
      message,
    },
    raw,
  );
}
