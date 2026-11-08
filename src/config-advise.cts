/**
 * `gsd-tools config-advise [--json]` — which existing knobs would this project's own artifacts have
 * wanted on? (S7 of the October usage review.)
 *
 * Half of what the reviewed projects missed already existed in GSD, off by default and never found:
 * chunked planning, per-wave code review, recorded verification gates, install-time agent grants.
 * Each rule below reads one cheap, deterministic signal from `.planning/` and, when it fires and the
 * knob is not already on, recommends the knob with a one-line reason and the exact command.
 * `config-advise` itself writes nothing; `config-advise --apply` (S14, D6 of the November 2026 review)
 * switches the recommended knobs on at a phase or milestone start — see `applyConfigAdvice`.
 *
 * Rules (thresholds are `ADVISE_THRESHOLDS`; each fires at `>=` its value):
 *   plan_chunked       a phase with PLANS_PER_PHASE+ plans (on disk, or declared in ROADMAP for a
 *                      phase still to plan: not checked done, with a phase dir or in STATE's milestone)
 *                      → `workflow.plan_chunked` + `planning.chunked_parallel`
 *   code_review_point  a phase-end `*-REVIEW.md` with REVIEW_FIX_FINDINGS+ critical+warning findings,
 *                      or a phase with UNREVIEWED_SUMMARIES+ plan summaries and no REVIEW.md at all
 *                      → `workflow.code_review_point: execute:wave:post`
 *   verify_work        HUMAN_VERIFICATION_PHASES+ active phases waiting on human verification
 *                      (VERIFICATION `human_needed`, or an open UAT) → run verify-work / audit-uat
 *   verify_gates       GATE_CITING_REPORTS+ VERIFICATION reports citing check commands while
 *                      `workflow.verify_gates` is empty → `workflow.verify_gates` (+ `_record`)
 *   agent_tools        a plan still to run declares a tool its executor does not grant (the tool
 *                      preflight, `src/tool-preflight.cts`) → `agent_tools` + reinstall
 *   live_dom_uat       an active phase has a UI-SPEC.md AND a package.json depends on a DOM framework
 *                      → `workflow.live_dom_uat` (never for a project without a DOM)
 *   spec_phase         GAPS_FOUND_PHASES+ active phases ended `gaps_found` with no SPEC.md, or
 *                      PROJECT.md declares an `Environments` / `External access` constraint (F6)
 *                      → `workflow.spec_phase`
 *   ui_skills          the project renders a DOM (or uses Storybook) and some of the UI skills
 *                      `UI_SKILL_CANDIDATES` names are installed → `ui.skills` (only the installed ones)
 *   contract_first     the project has a `ports` or `dtos` directory, or stories (F1) → `workflow.contract_first`
 *                      with `workflow.architecture_design`, whose DESIGN.md says whether a phase needs a contract
 *   test_tamper_guard  the project has test files AND a gate that runs them (`workflow.verify_gates`,
 *                      `workflow.exit_gate`, or a `test` script) → `workflow.test_tamper_guard: ask`
 *   code_health        the project has knip / fallow / jscpd as a dependency, or a rules registry (line P)
 *                      → `code_health.enabled`: ratchets, a debt register and the boy-scout lane
 *   ui_stories         the project uses Storybook and defines a script that runs the stories as
 *                      tests → a `stories` check in `workflow.verify_gates` (D2)
 *
 * Only the active milestone's phases (`.planning/phases/`) are read: an archived milestone's
 * artifacts describe a configuration that may already have changed. A rule's knob counts as on by
 * its main key alone, so a companion key switched off on purpose is never re-recommended.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-locator.cjs is an export= CommonJS module
import phaseLocatorMod = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- audit.cjs is an export= CommonJS module
import auditMod = require('./audit.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- roadmap-parser.cjs is an export= CommonJS module
import roadmapParserMod = require('./roadmap-parser.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module
import planScanMod = require('./plan-scan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config.cjs is an export= CommonJS module
import configMod = require('./config.cjs');
import { runtimeCommand } from './runtime-slash.cjs';
import { instructionHealthLine } from './instruction-health.cjs';
import { detectStorybook, storyGateCommand } from './ui-signals.cjs';
import { installedGlobalSkills } from './ui-skills.cjs';
import { projectHasTool } from './code-health.cjs';
import { isJsProject } from './ratchets.cjs';
import { registryFile } from './rules-registry.cjs';
import { scanFencedBlocks, scanInlineCodeSpans } from './markdown-sectionizer.cjs';
import { joinLines, splitLines } from './text-lines.cjs';
import { phaseEntryRegExp } from './phase-entry-grammar.cjs';
import {
  buildPreflightFix,
  preflightIncompletePlans,
  PREFLIGHT_STATUS,
} from './tool-preflight.cjs';
import type { AgentFileScope, ToolPreflight } from './tool-preflight.cjs';

const { extractFrontmatter, stripFrontmatter } = frontmatterMod;
const { scanPhasePlans } = planScanMod;
const { getMilestoneInfo } = roadmapParserMod;
const { planningDir } = planningWorkspace;
const { listActiveAndArchivedPhaseDirs } = phaseLocatorMod;
const { output, error, ERROR_REASON } = ioMod;

/**
 * Where each rule fires. Chosen from the October 2026 review of three projects (`.plans/gsd-usage-
 * review-2026-10/`), not tuned:
 *
 *   PLANS_PER_PHASE 6 — the smallest plan count among phases whose single planner ran long: gyl's
 *     phases of 6–13 plans took a median 42 min (up to 517 min) per planner run; mn's 20–25-plan
 *     phases compacted the planner. Below 6 no reviewed planner run was a problem.
 *   REVIEW_FIX_FINDINGS 5 — a phase-end review asking for five or more fixes (critical + warning)
 *     sends the fixer across several plans' files; a per-wave review sees each defect with one
 *     wave's diff in scope, while the code is fresh. Info findings ask for no fix and do not count.
 *   HUMAN_VERIFICATION_PHASES 2 — one phase awaiting human verification is the normal state right
 *     after execution; a second means the debt has been carried past the next phase.
 *   GATE_CITING_REPORTS 2 — the verifier re-running the same checks by hand in two reports is the
 *     repetition `workflow.verify_gates` records once, with exit codes the verifier did not produce.
 *   UNREVIEWED_SUMMARIES 8 — asgard's phase 01.2 ran 38 plans with no REVIEW.md, so the phase-end
 *     signal above never existed; eight plans is a phase whose interleaved plans no single end review
 *     reads with one wave's diff in scope (legion's 19 seam defects came from phases of that size).
 *   GAPS_FOUND_PHASES 2 — one `gaps_found` phase is a normal verification outcome; a second with no
 *     SPEC.md means acceptance was settled in discuss prose, which spec-phase would have fixed first.
 */
export const ADVISE_THRESHOLDS = Object.freeze({
  PLANS_PER_PHASE: 6,
  REVIEW_FIX_FINDINGS: 5,
  HUMAN_VERIFICATION_PHASES: 2,
  GATE_CITING_REPORTS: 2,
  UNREVIEWED_SUMMARIES: 8,
  GAPS_FOUND_PHASES: 2,
});

/** The name of the verify check that runs the stories (`ui_stories` writes it, `verify_gates` leaves it be). */
export const STORIES_GATE = 'stories';

export const ADVICE_RULE = Object.freeze({
  PLAN_CHUNKED: 'plan_chunked',
  CODE_REVIEW_POINT: 'code_review_point',
  VERIFY_WORK: 'verify_work',
  VERIFY_GATES: 'verify_gates',
  AGENT_TOOLS: 'agent_tools',
  LIVE_DOM_UAT: 'live_dom_uat',
  SPEC_PHASE: 'spec_phase',
  UI_SKILLS: 'ui_skills',
  UI_STORIES: 'ui_stories',
  CONTRACT_FIRST: 'contract_first',
  TEST_TAMPER_GUARD: 'test_tamper_guard',
  CODE_HEALTH: 'code_health',
} as const);
export type AdviceRule = (typeof ADVICE_RULE)[keyof typeof ADVICE_RULE];

export interface Recommendation {
  rule: AdviceRule;
  /** The settings the command writes (`null` for a command to run, not a knob). */
  settings: Record<string, unknown> | null;
  reason: string;
  command: string;
}

export interface RuleOutcome {
  rule: AdviceRule;
  /** The signal crossed its threshold. */
  fired: boolean;
  /** The knob is already on, so nothing is recommended even if the signal fired. */
  already_enabled: boolean;
  /** The owner switched the knob off after the advisor applied it (or declined it), so it is never recommended again. */
  declined?: boolean;
  evidence: Record<string, unknown>;
}

export interface ConfigAdvice {
  recommendations: Recommendation[];
  rules: RuleOutcome[];
  count: number;
  /** One line for `/gsd-progress` and `/gsd-health`; `null` when there is nothing to recommend. */
  summary: string | null;
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

interface PhaseDir {
  dir: string;
  fullPath: string;
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The project config `config-get` reads: the workstream's, else the root `.planning/config.json`. */
function readProjectConfig(cwd: string): Record<string, unknown> {
  return readJsonObject(path.join(planningDir(cwd), 'config.json'))
    ?? readJsonObject(path.join(cwd, '.planning', 'config.json'))
    ?? {};
}

function configValue(config: Record<string, unknown>, keyPath: string): unknown {
  let cursor: unknown = config;
  for (const segment of keyPath.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function activePhaseDirs(cwd: string): PhaseDir[] {
  try {
    const { targets } = listActiveAndArchivedPhaseDirs(planningDir(cwd), cwd);
    return targets.filter((t) => t.milestone === undefined).map((t) => ({ dir: t.dir, fullPath: t.fullPath }));
  } catch {
    return [];
  }
}

function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function frontmatterOf(text: string, file: string): Record<string, unknown> {
  try {
    return extractFrontmatter(text, file);
  } catch {
    return {};
  }
}

function toCount(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? parseInt(value, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function configSetCommand(settings: Record<string, unknown>): string {
  const arg = (value: unknown): string => {
    if (typeof value === 'boolean' || typeof value === 'number') return String(value);
    if (typeof value === 'string') return /^[\w.:-]+$/.test(value) ? value : shellQuote(value);
    return shellQuote(JSON.stringify(value));
  };
  return Object.entries(settings).map(([key, value]) => `gsd-tools config-set ${key} ${arg(value)}`).join(' && ');
}

// ─── Rules ───────────────────────────────────────────────────────────────────

/** A phase token for comparison: `03` → `3`, `03.1` → `3.1`; anything else as written, lower-cased. */
function phaseKey(token: string): string {
  const t = token.trim().replace(/[*:]+$/, '');
  return /^\d+(\.\d+)*$/.test(t) ? t.split('.').map((p) => String(parseInt(p, 10))).join('.') : t.toLowerCase();
}

const VERSION_TOKEN_RE = /\bv\d+(?:\.\d+)+\b/i;

export interface RoadmapPlanCount {
  phase: string;
  plans: number;
  /** The milestone version of the section the phase heading sits in; `null` in the preamble. */
  milestone: string | null;
  /** A `- [x] … Phase N` entry marks the phase done. */
  done: boolean;
}

/**
 * Plans declared per phase in ROADMAP.md (`**Plans**: 7 plans` / `**Plans:** 7 plans`), by phase
 * heading, with the milestone section each heading sits in (the last milestone heading or
 * `<summary>` carrying a `vX.Y` token above it) and whether a checked entry marks it done.
 */
/** A ticked phase entry (`- [x] … Phase N`), spelled through the shared phase-entry grammar. */
const CHECKED_PHASE_ENTRY_RE = phaseEntryRegExp('Phase\\s+([^\\s:*]+)', '', { state: 'checked', decorated: true });

export function roadmapPlanCounts(roadmap: string): RoadmapPlanCount[] {
  const out: RoadmapPlanCount[] = [];
  const done = new Set<string>();
  let phase: string | null = null;
  let milestone: string | null = null;
  for (const line of splitLines(roadmap)) {
    const checked = CHECKED_PHASE_ENTRY_RE.exec(line);
    if (checked) done.add(phaseKey(checked[1]));
    const heading = /^#{2,4}\s+(?:Phase\s+([^\s:]+)|(\[[^\]]+\]\s*\d[^\s:]*))/i.exec(line);
    if (heading) {
      phase = heading[1] ?? heading[2];
    } else if (/^#{1,4}\s/.test(line) || /<summary>/i.test(line)) {
      phase = null;
      const version = VERSION_TOKEN_RE.exec(line);
      if (version) milestone = version[0].toLowerCase();
    }
    const plans = /^\s*(?:[-*]\s+)?\*\*Plans(?::\*\*|\*\*:)\s*(\d+)\s+plans?\b/i.exec(line);
    if (plans && phase !== null) out.push({ phase, plans: parseInt(plans[1], 10), milestone, done: false });
  }
  return out.map((r) => ({ ...r, done: done.has(phaseKey(r.phase)) }));
}

/**
 * The ROADMAP counts that describe phases still to plan: not marked done, AND either the phase has
 * a directory in `.planning/phases/` or it sits in the milestone STATE names as active. A preamble
 * that lists an earlier milestone's phases (mn's 01–03 of v1.0) is neither.
 */
function activeRoadmapCounts(cwd: string, roadmap: string, phases: PhaseDir[]): RoadmapPlanCount[] {
  const dirKeys = new Set(phases.map((p) => phaseKey(p.dir.split('-')[0])));
  let active: string | null = null;
  try {
    const info = getMilestoneInfo(cwd).value;
    active = info && typeof info.version === 'string' ? info.version.toLowerCase() : null;
  } catch {
    active = null;
  }
  return roadmapPlanCounts(roadmap).filter((r) => !r.done
    && (dirKeys.has(phaseKey(r.phase)) || (active !== null && r.milestone === active)));
}

function rulePlanChunked(cwd: string, config: Record<string, unknown>, phases: PhaseDir[]): { outcome: RuleOutcome; rec: Recommendation | null } {
  const counts: Array<{ phase: string; plans: number; source: string }> = [];
  for (const p of phases) {
    const n = scanPhasePlans(p.fullPath).allPlanFiles.length;
    if (n > 0) counts.push({ phase: p.dir, plans: n, source: 'disk' });
  }
  const roadmap = readText(path.join(planningDir(cwd), 'ROADMAP.md'));
  if (roadmap !== null) {
    // Phases still to plan only — a shipped or future milestone's phases say nothing about how the
    // phases being planned now are planned.
    for (const r of activeRoadmapCounts(cwd, roadmap, phases)) counts.push({ phase: r.phase, plans: r.plans, source: 'roadmap' });
  }
  const largest = counts.reduce<{ phase: string; plans: number; source: string } | null>((best, c) => (best === null || c.plans > best.plans ? c : best), null);
  const fired = largest !== null && largest.plans >= ADVISE_THRESHOLDS.PLANS_PER_PHASE;
  const chunked = configValue(config, 'workflow.plan_chunked') === true;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.PLAN_CHUNKED,
    fired,
    // Decided by the primary key: a project that turned chunked planning on and chunked_parallel
    // off on purpose must not get the same advice forever.
    already_enabled: chunked,
    evidence: { largest, threshold: ADVISE_THRESHOLDS.PLANS_PER_PHASE },
  };
  if (!fired || outcome.already_enabled || largest === null) return { outcome, rec: null };
  const settings: Record<string, unknown> = {};
  settings['workflow.plan_chunked'] = true;
  // An explicit chunked_parallel (even false) is the project's choice; only an absent one is offered.
  if (configValue(config, 'planning.chunked_parallel') === undefined) settings['planning.chunked_parallel'] = true;
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.PLAN_CHUNKED,
      settings,
      reason: `phase ${largest.phase} has ${largest.plans} plans (${largest.source === 'roadmap' ? 'declared in ROADMAP.md' : 'on disk'}; ≥ ${ADVISE_THRESHOLDS.PLANS_PER_PHASE}) — one planner writing them all runs for hours and compacts; chunked mode gives each plan its own short planner`,
      command: configSetCommand(settings),
    },
  };
}

function ruleCodeReviewPoint(config: Record<string, unknown>, phases: PhaseDir[]): { outcome: RuleOutcome; rec: Recommendation | null } {
  let worst: { file: string; critical: number; warning: number } | null = null;
  // A phase deep in plans with no review file at all: nothing for the phase-end signal to read.
  let unreviewed: { phase: string; summaries: number } | null = null;
  for (const p of phases) {
    const names = listFiles(p.fullPath);
    const reviews = names.filter((name) => name.endsWith('-REVIEW.md'));
    const summaries = scanPhasePlans(p.fullPath).summaryFiles.length;
    if (reviews.length === 0 && summaries >= ADVISE_THRESHOLDS.UNREVIEWED_SUMMARIES && (unreviewed === null || summaries > unreviewed.summaries)) {
      unreviewed = { phase: p.dir, summaries };
    }
    for (const f of reviews) {
      const text = readText(path.join(p.fullPath, f));
      if (text === null) continue;
      const fm = frontmatterOf(text, f);
      if (typeof fm['status'] === 'string' && fm['status'].toLowerCase() === 'skipped') continue;
      const findings = fm['findings'];
      if (!findings || typeof findings !== 'object' || Array.isArray(findings)) continue;
      const critical = toCount((findings as Record<string, unknown>)['critical']);
      const warning = toCount((findings as Record<string, unknown>)['warning']);
      if (worst === null || critical + warning > worst.critical + worst.warning) worst = { file: `${p.dir}/${f}`, critical, warning };
    }
  }
  const total = worst === null ? 0 : worst.critical + worst.warning;
  const findingsFired = total >= ADVISE_THRESHOLDS.REVIEW_FIX_FINDINGS;
  const fired = findingsFired || unreviewed !== null;
  const already = configValue(config, 'workflow.code_review_point') === 'execute:wave:post';
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.CODE_REVIEW_POINT,
    fired,
    already_enabled: already,
    evidence: {
      worst,
      unreviewed,
      threshold: ADVISE_THRESHOLDS.REVIEW_FIX_FINDINGS,
      unreviewed_threshold: ADVISE_THRESHOLDS.UNREVIEWED_SUMMARIES,
    },
  };
  if (!fired || already) return { outcome, rec: null };
  const settings = { 'workflow.code_review_point': 'execute:wave:post' };
  const reason = findingsFired && worst !== null
    ? `${worst.file} asked for ${total} fixes at the end of the phase (${worst.critical} critical, ${worst.warning} warning; ≥ ${ADVISE_THRESHOLDS.REVIEW_FIX_FINDINGS}) — a review per wave catches them with one wave's diff in scope`
    : `phase ${unreviewed?.phase ?? ''} has ${unreviewed?.summaries ?? 0} plan summaries and no REVIEW.md (≥ ${ADVISE_THRESHOLDS.UNREVIEWED_SUMMARIES}) — a review per wave reads the seams between plans while one wave's diff is in scope`;
  return {
    outcome,
    rec: { rule: ADVICE_RULE.CODE_REVIEW_POINT, settings, reason, command: configSetCommand(settings) },
  };
}

interface AuditItem {
  phase?: string;
  status?: string;
  scan_error?: boolean;
  archived_milestone?: string;
}

function ruleVerifyWork(cwd: string): { outcome: RuleOutcome; rec: Recommendation | null } {
  let phasesWaiting: string[] = [];
  let scanError: string | null = null;
  try {
    const audit = auditMod.auditOpenArtifacts(cwd) as unknown as { items: { verification_gaps: AuditItem[]; uat_gaps: AuditItem[] } };
    const live = (i: AuditItem): boolean => !i.scan_error && i.archived_milestone === undefined && typeof i.phase === 'string' && i.phase !== '';
    const human = audit.items.verification_gaps.filter((i) => live(i) && i.status === 'human_needed');
    const uat = audit.items.uat_gaps.filter(live);
    phasesWaiting = [...new Set([...human, ...uat].map((i) => i.phase as string))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch (err) {
    scanError = (err as Error).message;
  }
  const fired = phasesWaiting.length >= ADVISE_THRESHOLDS.HUMAN_VERIFICATION_PHASES;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.VERIFY_WORK,
    fired,
    already_enabled: false,
    evidence: { phases: phasesWaiting, threshold: ADVISE_THRESHOLDS.HUMAN_VERIFICATION_PHASES, ...(scanError ? { scan_error: scanError } : {}) },
  };
  if (!fired) return { outcome, rec: null };
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.VERIFY_WORK,
      settings: null,
      reason: `${phasesWaiting.length} phases wait on human verification (${phasesWaiting.join(', ')}; ≥ ${ADVISE_THRESHOLDS.HUMAN_VERIFICATION_PHASES}) — nothing downstream runs until someone closes them`,
      command: `${runtimeCommand(cwd, `verify-work ${phasesWaiting[0]}`)}, then ${runtimeCommand(cwd, 'audit-uat')}`,
    },
  };
}

const GATE_RUNNER_RE = /^(?:\$\s*)?((?:npm|pnpm|yarn|bun|bunx|npx|nx|cargo|go|pytest|make|gradle|\.\/gradlew|mvn|dotnet|tsc|eslint|vitest|jest|deno|swift|flutter|dart|mix|ruff|mypy)\s[^\n`|]*|tsc|pytest|eslint)$/;
const GATE_KIND_RE = /\b(tests?|lint|typecheck|type-check|tsc|build|check|vet|clippy|mypy|ruff|eslint|pytest|vitest|jest)\b/;

function gateKind(word: string): string {
  if (/^(tests?|pytest|vitest|jest)$/.test(word)) return 'tests';
  if (/^(typecheck|type-check|tsc|mypy)$/.test(word)) return 'typecheck';
  if (/^(lint|eslint|ruff|clippy|vet)$/.test(word)) return 'lint';
  return word;
}

/** A gate's name: its one kind (`tests`, `lint`, …), or `checks` for a command running several
 * (`nx run-many -t typecheck lint test build`). */
export function gateName(command: string): string {
  const kinds = new Set([...command.matchAll(new RegExp(GATE_KIND_RE.source, 'g'))].map((m) => gateKind(m[1])));
  if (kinds.size === 0) return 'check';
  return kinds.size === 1 ? [...kinds][0] : 'checks';
}

/** Check commands a VERIFICATION report cites (inline code spans and fenced lines), normalised. */
export function citedGateCommands(report: string): string[] {
  // The frontmatter's `gates:` block, if any, is a record, not a citation.
  const body = splitLines(stripFrontmatter(report));
  const candidates: string[] = scanInlineCodeSpans(joinLines(body)).map((span) => span.content);
  for (const block of scanFencedBlocks(body)) {
    const last = block.closeLineIdx === -1 ? body.length : block.closeLineIdx;
    candidates.push(...body.slice(block.openLineIdx + 1, last));
  }
  const found = new Set<string>();
  for (const raw of candidates) {
    const text = raw.trim().replace(/\s+/g, ' ').replace(/[.,;:]+$/, '');
    if (text.length === 0 || text.length > 120) continue;
    const m = GATE_RUNNER_RE.exec(text);
    if (m && GATE_KIND_RE.test(m[1])) found.add(m[1].trim());
  }
  return [...found];
}

function ruleVerifyGates(config: Record<string, unknown>, phases: PhaseDir[]): { outcome: RuleOutcome; rec: Recommendation | null } {
  const reports: Array<{ file: string; commands: string[] }> = [];
  for (const p of phases) {
    for (const f of listFiles(p.fullPath).filter((name) => name.endsWith('-VERIFICATION.md'))) {
      const text = readText(path.join(p.fullPath, f));
      if (text === null) continue;
      const commands = citedGateCommands(text);
      if (commands.length > 0) reports.push({ file: `${p.dir}/${f}`, commands });
    }
  }
  const fired = reports.length >= ADVISE_THRESHOLDS.GATE_CITING_REPORTS;
  const gates = configValue(config, 'workflow.verify_gates');
  // The `stories` check is the UI rule's; it must not hide the missing tests/lint checks.
  const configured = gates !== null && typeof gates === 'object' && !Array.isArray(gates)
    && Object.keys(gates).some((name) => name !== STORIES_GATE);
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.VERIFY_GATES,
    fired,
    // Decided by the primary key (see plan_chunked): verify_gates_record is offered only alongside it.
    already_enabled: configured,
    evidence: { reports, threshold: ADVISE_THRESHOLDS.GATE_CITING_REPORTS, verify_gates_configured: configured },
  };
  if (!fired || outcome.already_enabled) return { outcome, rec: null };
  const settings: Record<string, unknown> = {};
  const tally = new Map<string, number>();
  for (const r of reports) for (const c of r.commands) tally.set(c, (tally.get(c) ?? 0) + 1);
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const repeated = ranked.filter(([, n]) => n >= ADVISE_THRESHOLDS.GATE_CITING_REPORTS);
  const map: Record<string, string> = {};
  for (const [command] of (repeated.length > 0 ? repeated : ranked).slice(0, 4)) {
    let name = gateName(command);
    for (let i = 2; Object.prototype.hasOwnProperty.call(map, name); i++) name = `${gateName(command)}_${i}`;
    map[name] = command;
  }
  // Setting the key replaces the whole record: keep the story check an earlier rule added.
  if (gates !== null && typeof gates === 'object' && !Array.isArray(gates) && typeof (gates as Record<string, unknown>)[STORIES_GATE] === 'string') {
    map[STORIES_GATE] = (gates as Record<string, string>)[STORIES_GATE];
  }
  settings['workflow.verify_gates'] = map;
  // An explicit verify_gates_record (even false) is the project's choice; only an absent one is offered.
  if (configValue(config, 'workflow.verify_gates_record') === undefined) settings['workflow.verify_gates_record'] = true;
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.VERIFY_GATES,
      settings,
      reason: `${reports.length} VERIFICATION reports cite checks run by hand (${reports.map((r) => r.file).join(', ')}; ≥ ${ADVISE_THRESHOLDS.GATE_CITING_REPORTS}) — record them once, with exit codes the verifier does not produce`,
      command: configSetCommand(settings),
    },
  };
}

function ruleAgentTools(cwd: string, phases: PhaseDir[]): { outcome: RuleOutcome; rec: Recommendation | null } {
  const results: ToolPreflight[] = [];
  const unreadable: string[] = [];
  for (const p of phases) {
    const scanned = preflightIncompletePlans(cwd, p.fullPath);
    if ('unreadable' in scanned) unreadable.push(`${p.dir}: ${scanned.unreadable}`);
    else results.push(...scanned.results);
  }
  const missing = results.filter((r) => r.status === PREFLIGHT_STATUS.MISSING);
  const unknown = results.filter((r) => r.status === PREFLIGHT_STATUS.UNKNOWN);
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.AGENT_TOOLS,
    fired: missing.length > 0,
    already_enabled: false,
    evidence: {
      checked: results.length,
      missing: missing.map((r) => ({ plan: r.plan, agent: r.agent, missing: r.missing })),
      unknown: unknown.map((r) => ({ plan: r.plan, agent: r.agent, reason: r.reason })),
      ...(unreadable.length > 0 ? { unreadable } : {}),
    },
  };
  if (missing.length === 0) return { outcome, rec: null };
  // One fix per agent, over every plan that needs it.
  const byAgent = new Map<string, { missing: Set<string>; plans: string[]; runtime: string; scope: AgentFileScope | null }>();
  for (const r of missing) {
    const entry = byAgent.get(r.agent) ?? { missing: new Set<string>(), plans: [], runtime: r.runtime, scope: r.agent_scope };
    for (const t of r.missing) entry.missing.add(t);
    entry.plans.push(r.plan);
    byAgent.set(r.agent, entry);
  }
  const settings: Record<string, unknown> = {};
  const commands: string[] = [];
  const reasons: string[] = [];
  const reinstalls = new Set<string>();
  for (const [agent, entry] of byAgent) {
    const fix = buildPreflightFix(agent, [...entry.missing], entry.runtime, cwd, entry.scope);
    if (!fix.already_configured) {
      settings[`agent_tools.${agent}`] = fix.agent_tools[agent];
      commands.push(fix.config_set);
    }
    reinstalls.add(fix.reinstall);
    reasons.push(`${entry.plans.join(', ')} ${entry.plans.length === 1 ? 'needs' : 'need'} ${fix.grants.join(', ')}, which the installed ${agent} does not grant`);
  }
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.AGENT_TOOLS,
      settings: Object.keys(settings).length > 0 ? settings : null,
      reason: `${reasons.join('; ')} — execute-phase halts on them (check mn-tool-preflight)`,
      command: commands.length > 0
        ? `${commands.join(' && ')}, then ${[...reinstalls].join('; ')}`
        : [...reinstalls].join('; '),
    },
  };
}

/** Frameworks whose presence in a package.json means the project renders a DOM. */
const DOM_FRAMEWORK_RE = /^(?:react|react-dom|preact|vue|svelte|@sveltejs\/kit|solid-js|@angular\/core|next|nuxt|astro|lit)$/;

/** The first DOM framework a package.json at the root, or one level under `apps/` or `packages/`, depends on. */
function domDependency(cwd: string): { name: string; file: string } | null {
  const candidates = ['package.json'];
  for (const group of ['apps', 'packages']) {
    for (const entry of listFiles(path.join(cwd, group))) candidates.push(`${group}/${entry}/package.json`);
  }
  for (const rel of candidates) {
    const pkg = readJsonObject(path.join(cwd, rel));
    if (pkg === null) continue;
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[section];
      if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) continue;
      const hit = Object.keys(deps as Record<string, unknown>).find((name) => DOM_FRAMEWORK_RE.test(name));
      if (hit !== undefined) return { name: hit, file: rel };
    }
  }
  return null;
}

function ruleLiveDomUat(cwd: string, config: Record<string, unknown>, phases: PhaseDir[]): { outcome: RuleOutcome; rec: Recommendation | null } {
  const uiSpecs = phases.flatMap((p) => listFiles(p.fullPath).filter((f) => f.endsWith('-UI-SPEC.md')).map((f) => `${p.dir}/${f}`));
  // The package.json read is the costlier half; skip it when there is no UI contract to verify.
  const dom = uiSpecs.length > 0 ? domDependency(cwd) : null;
  const fired = uiSpecs.length > 0 && dom !== null;
  const already = configValue(config, 'workflow.live_dom_uat') === true;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.LIVE_DOM_UAT,
    fired,
    already_enabled: already,
    evidence: { ui_specs: uiSpecs, dom_dependency: dom },
  };
  if (!fired || already || dom === null) return { outcome, rec: null };
  const settings = { 'workflow.live_dom_uat': true };
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.LIVE_DOM_UAT,
      settings,
      reason: `${uiSpecs[0]} sets a UI contract and ${dom.file} depends on ${dom.name} — end-to-end paths (navigation, checkout) are only proven in a live DOM; the verifier is additive and never blocks a wave`,
      command: configSetCommand(settings),
    },
  };
}

/** `NN-SPEC.md`, the spec-phase artifact — not `NN-UI-SPEC.md` or `NN-AI-SPEC.md`. */
const PHASE_SPEC_RE = /^\d+(?:\.\d+)*-SPEC\.md$/;

/** PROJECT.md Constraint types whose presence means acceptance stands on something outside the repo. */
const ACCEPTANCE_CONSTRAINTS: readonly string[] = Object.freeze(['Environments', 'External access']);

/**
 * The acceptance Constraints PROJECT.md really declares (F6): a `- **Environments**: …` or
 * `- **External access**: …` line with content — the template's `[What]` placeholder is not one.
 */
export function declaredAcceptanceConstraints(projectMd: string | null): string[] {
  if (projectMd === null) return [];
  const found: string[] = [];
  for (const type of ACCEPTANCE_CONSTRAINTS) {
    const re = new RegExp(`^\\s*[-*]\\s+\\*\\*${type}\\*\\*\\s*:\\s*(.+)$`, 'im');
    const m = re.exec(projectMd);
    if (m !== null && !/^\[[^\]]*\]/.test(m[1].trim()) && m[1].trim().length > 0) found.push(type);
  }
  return found;
}

function ruleSpecPhase(cwd: string, config: Record<string, unknown>, phases: PhaseDir[]): { outcome: RuleOutcome; rec: Recommendation | null } {
  const unspecified: string[] = [];
  for (const p of phases) {
    const names = listFiles(p.fullPath);
    if (names.some((f) => PHASE_SPEC_RE.test(f))) continue;
    const gapped = names.filter((f) => f.endsWith('-VERIFICATION.md')).some((f) => {
      const text = readText(path.join(p.fullPath, f));
      const status = text === null ? undefined : frontmatterOf(text, f)['status'];
      return typeof status === 'string' && status === 'gaps_found';
    });
    if (gapped) unspecified.push(p.dir);
  }
  const gapped = unspecified.length >= ADVISE_THRESHOLDS.GAPS_FOUND_PHASES;
  const declared = declaredAcceptanceConstraints(readText(path.join(planningDir(cwd), 'PROJECT.md')));
  const fired = gapped || declared.length > 0;
  const already = configValue(config, 'workflow.spec_phase') === true;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.SPEC_PHASE,
    fired,
    already_enabled: already,
    evidence: { phases: unspecified, threshold: ADVISE_THRESHOLDS.GAPS_FOUND_PHASES, project_declares: declared },
  };
  if (!fired || already) return { outcome, rec: null };
  const settings = { 'workflow.spec_phase': true };
  const reason = gapped
    ? `${unspecified.length} phases ended gaps_found with no SPEC.md (${unspecified.join(', ')}; ≥ ${ADVISE_THRESHOLDS.GAPS_FOUND_PHASES}) — spec-phase fixes what done means before discuss, and never blocks a phase that is already specified`
    : `PROJECT.md declares ${declared.join(' and ')} — acceptance stands on something outside the repo, and spec-phase settles method, environment and access before discuss; it never blocks a phase that is already specified`;
  return { outcome, rec: { rule: ADVICE_RULE.SPEC_PHASE, settings, reason, command: configSetCommand(settings) } };
}

/** The skills `ui_skills` offers, when installed: the owner's design and anti-slop set. */
export const UI_SKILL_CANDIDATES: readonly string[] = Object.freeze(['impeccable', 'antislop-ui', 'antislop-layoutmobile', 'antislop-human']);

function ruleUiSkills(cwd: string, config: Record<string, unknown>): { outcome: RuleOutcome; rec: Recommendation | null } {
  const dom = domDependency(cwd);
  const storybook = detectStorybook(cwd);
  const runtime = typeof config['runtime'] === 'string' && config['runtime'] ? config['runtime'] : 'claude';
  // Only a project that renders UI is looked at, and only installed skills are ever offered:
  // a skill that cannot load would be a silent no-op, which is what `skills doctor` exists to catch.
  const uiProject = dom !== null || storybook !== null;
  const installed = uiProject ? installedGlobalSkills(runtime, UI_SKILL_CANDIDATES) : [];
  const fired = installed.length > 0;
  const current = configValue(config, 'ui.skills');
  const already = Array.isArray(current) ? current.length > 0 : typeof current === 'string' && current.length > 0;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.UI_SKILLS,
    fired,
    already_enabled: already,
    evidence: { dom_dependency: dom, storybook: storybook?.evidence ?? null, installed_skills: installed },
  };
  if (!fired || already) return { outcome, rec: null };
  const settings = { 'ui.skills': installed };
  const why = dom !== null ? `${dom.file} depends on ${dom.name}` : `the project uses Storybook (${storybook?.evidence ?? ''})`;
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.UI_SKILLS,
      settings,
      reason: `${why} — executors and reviewers of UI tasks load ${installed.join(', ')}; a task that touches no UI file is unchanged (installed skills only; \`skills doctor\` checks them)`,
      command: configSetCommand(settings),
    },
  };
}

/** Directory names whose presence means the project keeps shapes apart from behaviour (hexagon, DTO layer). */
const CONTRACT_DIR_NAMES: ReadonlySet<string> = new Set(['ports', 'dtos']);
const STORY_FILE_RE = /\.stories\.[cm]?[jt]sx?$/;
const CONTRACT_WALK_SKIP: ReadonlySet<string> = new Set(['node_modules', 'dist', 'build', 'target', 'coverage', 'vendor', 'tmp']);
/** Entries read and levels descended while looking for contract layers: a monorepo is wide, not deep. */
export const CONTRACT_WALK_MAX_ENTRIES = 20000;
export const CONTRACT_WALK_MAX_DEPTH = 8;

/**
 * Breadth-first walk of `cwd`, bounded in entries and depth, dot-directories and build output skipped.
 * `visit` sees every directory and file (relative path, name); it returns `true` once the caller has all it wants.
 */
function boundedWalk(
  cwd: string,
  visit: (rel: string, name: string, isDirectory: boolean) => boolean,
): { truncated: boolean } {
  let seen = 0;
  let truncated = false;
  let level: string[] = [''];
  for (let depth = 0; depth <= CONTRACT_WALK_MAX_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(cwd, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (++seen > CONTRACT_WALK_MAX_ENTRIES) return { truncated: true };
        const here = rel === '' ? entry.name : `${rel}/${entry.name}`;
        const isDirectory = entry.isDirectory();
        if (isDirectory && (entry.name.startsWith('.') || CONTRACT_WALK_SKIP.has(entry.name))) continue;
        if (visit(here, entry.name, isDirectory)) return { truncated };
        if (isDirectory) next.push(here);
      }
    }
    level = next;
    if (depth === CONTRACT_WALK_MAX_DEPTH && next.length > 0) truncated = true;
  }
  return { truncated };
}

/** The first `ports` / `dtos` directory and the first story file under `cwd` (breadth first, bounded, dot-directories skipped). */
export function contractLayerEvidence(cwd: string): { layer: string | null; story: string | null; truncated: boolean } {
  const found: { layer: string | null; story: string | null } = { layer: null, story: null };
  const { truncated } = boundedWalk(cwd, (here, name, isDirectory) => {
    if (isDirectory) {
      if (found.layer === null && CONTRACT_DIR_NAMES.has(name)) found.layer = here;
    } else if (found.story === null && STORY_FILE_RE.test(name)) {
      found.story = here;
    }
    return found.layer !== null && found.story !== null;
  });
  return { ...found, truncated };
}

function ruleContractFirst(cwd: string, config: Record<string, unknown>): { outcome: RuleOutcome; rec: Recommendation | null } {
  const evidence = contractLayerEvidence(cwd);
  const fired = evidence.layer !== null || evidence.story !== null;
  const already = configValue(config, 'workflow.contract_first') === true;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.CONTRACT_FIRST,
    fired,
    already_enabled: already,
    evidence: { layer: evidence.layer, story: evidence.story, truncated: evidence.truncated },
  };
  if (!fired || already) return { outcome, rec: null };
  // The architect's DESIGN.md says which phases cross a plan boundary; a project that switched it off keeps it off.
  const architect = configValue(config, 'workflow.architecture_design');
  const settings: Record<string, unknown> = {
    'workflow.contract_first': true,
    ...(architect === true || architect === false ? {} : { 'workflow.architecture_design': true }),
  };
  const where = evidence.layer !== null ? `${evidence.layer}/ keeps shapes apart from behaviour` : `${evidence.story ?? 'a story'} is a story, a shape of a UI state`;
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.CONTRACT_FIRST,
      settings,
      reason: `${where} — a phase whose DESIGN.md declares a signature that crosses a plan boundary gets one contract plan, written as compiled code and approved before the rest is planned, so executors fill shapes in instead of inventing them; a phase that declares none is unchanged`,
      command: configSetCommand(settings),
    },
  };
}

const TEST_FILE_RE = /\.(spec|test)\.[cm]?[jt]sx?$/;

/** The first test file under `cwd`, bounded like the contract-layer walk. */
export function testFileEvidence(cwd: string): { file: string | null; truncated: boolean } {
  let file: string | null = null;
  const { truncated } = boundedWalk(cwd, (here, name, isDirectory) => {
    if (!isDirectory && TEST_FILE_RE.test(name)) file = here;
    return file !== null;
  });
  return { file, truncated };
}

/** What would run the tests at the gate: a recorded verify gate, an exit gate, or a root `test` script. */
function testGateEvidence(cwd: string, config: Record<string, unknown>): string | null {
  const gates = configValue(config, 'workflow.verify_gates');
  if (gates !== null && typeof gates === 'object' && !Array.isArray(gates) && Object.keys(gates).length > 0) return 'workflow.verify_gates';
  const exitGate = configValue(config, 'workflow.exit_gate');
  if (typeof exitGate === 'string' && exitGate.trim() !== '') return 'workflow.exit_gate';
  return projectScripts(cwd).has('test') ? 'package.json scripts.test' : null;
}

/**
 * `ask`, not `deny`: while an owner is at the terminal a flagged write is one approval (a restructure
 * that merges cases can lower the assertion count honestly), and in an auto-chain the hook answers `ask`
 * as `deny` by itself (hooks/lib/unattended-ask.js), so it never stalls a run. `deny` is the owner's step up.
 */
function ruleTestTamperGuard(cwd: string, config: Record<string, unknown>): { outcome: RuleOutcome; rec: Recommendation | null } {
  const tests = testFileEvidence(cwd);
  const gate = testGateEvidence(cwd, config);
  const fired = tests.file !== null && gate !== null;
  const mode = configValue(config, 'workflow.test_tamper_guard');
  const already = mode === 'ask' || mode === 'deny';
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.TEST_TAMPER_GUARD,
    fired,
    already_enabled: already,
    evidence: { test_file: tests.file, gate, truncated: tests.truncated },
  };
  if (!fired || already) return { outcome, rec: null };
  const settings = { 'workflow.test_tamper_guard': 'ask' };
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.TEST_TAMPER_GUARD,
      settings,
      reason: `${tests.file ?? 'a test file'} exists and ${gate ?? 'a gate'} runs the tests — a write that removes assertions or newly skips tests is stopped at the write (asked while you are here, denied in an unattended run) instead of reverted after verification; adding or restructuring tests is never blocked`,
      command: configSetCommand(settings),
    },
  };
}

/** Detector tools whose presence in `package.json` shows the project already measures dead code or clones. */
const HEALTH_TOOLS: readonly string[] = ['knip', 'fallow', 'jscpd'];

function ruleCodeHealth(cwd: string, config: Record<string, unknown>): { outcome: RuleOutcome; rec: Recommendation | null } {
  const tools = HEALTH_TOOLS.filter((t) => projectHasTool(cwd, t));
  const js = isJsProject(cwd);
  const registry = registryFile(cwd, config).file !== null;
  // A bare TS/JS project does not fire it: the owner turns it on there. It fires where the project already measures.
  const fired = tools.length > 0 || registry;
  const already = configValue(config, 'code_health.enabled') === true;
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.CODE_HEALTH,
    fired,
    already_enabled: already,
    evidence: { js_project: js, tools, rules_registry: registry },
  };
  if (!fired || already) return { outcome, rec: null };
  const settings: Record<string, unknown> = { 'code_health.enabled': true };
  const what = [tools.length > 0 ? `${tools.join(', ')} already finds dead code or clones` : null, registry ? 'its rules registry has rules nothing checks' : null].filter(Boolean).join('; ');
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.CODE_HEALTH,
      settings,
      reason: `${what} — counters that only go down are checked at every phase close, findings of the project's own detectors become cards with an age, and the files a phase touched get a small cleanup in their own commits; advisory, nothing blocks and nothing structural is edited without the owner`,
      command: configSetCommand(settings),
    },
  };
}

function ruleUiStories(cwd: string, config: Record<string, unknown>): { outcome: RuleOutcome; rec: Recommendation | null } {
  const storybook = detectStorybook(cwd);
  const command = storybook === null ? null : storyGateCommand(cwd, storybook);
  const fired = command !== null;
  const gates = configValue(config, 'workflow.verify_gates');
  const record = gates !== null && typeof gates === 'object' && !Array.isArray(gates) ? gates as Record<string, unknown> : {};
  const already = Object.prototype.hasOwnProperty.call(record, STORIES_GATE)
    || Object.values(record).some((c) => typeof c === 'string' && command !== null && c === command);
  const outcome: RuleOutcome = {
    rule: ADVICE_RULE.UI_STORIES,
    fired,
    already_enabled: already,
    evidence: { storybook: storybook?.evidence ?? null, test_script: storybook?.testScript ?? null, command },
  };
  if (!fired || already || command === null) return { outcome, rec: null };
  const settings = { 'workflow.verify_gates': { ...record, [STORIES_GATE]: command } };
  return {
    outcome,
    rec: {
      rule: ADVICE_RULE.UI_STORIES,
      settings,
      reason: `the project uses Storybook (${storybook?.evidence ?? ''}) and defines \`${command}\` — stories are the layout tests (phone width, no overflow); recording the run at verification gives the verifier an exit code it did not produce`,
      command: configSetCommand(settings),
    },
  };
}

// ─── Entry points ────────────────────────────────────────────────────────────

/** Config keys the advisor keeps its own memory in (owner's `config-set` works on them too). */
export const ADVISOR_APPLIED_KEY = 'advisor.applied';
export const ADVISOR_DECLINED_KEY = 'advisor.declined';

function ruleIdList(config: Record<string, unknown>, key: string): string[] {
  const value = configValue(config, key);
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * A gate command the advisor may write into `config.json` by itself. `verify gates` runs each value
 * through a shell, and the text came from a VERIFICATION report, so this is an allowlist, not a
 * list of bad characters: only the forms below, and only with arguments that name no URL or path,
 * fetch or install nothing, evaluate nothing and write nowhere.
 *
 *   npm|pnpm|yarn|bun test            <pm> run <script>   (a script `package.json` really defines)
 *   nx run|run-many|affected …        cargo test|check|clippy|build …     go test|vet|build ./...
 *   pytest …                          tsc --noEmit        npx|bunx tsc|eslint|vitest|jest|oxlint …
 *
 * Everything else stays a recommendation.
 */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const NPX_TOOLS = new Set(['tsc', 'eslint', 'vitest', 'jest', 'oxlint']);
/** Words and flags that fetch, install, evaluate, load code from elsewhere, or write outside the repo. */
/** Words and flags that fetch, install, evaluate, load code from elsewhere, or write outside the repo. */
const FORBIDDEN_WORDS = new Set([
  'dlx', 'exec', 'i', 'install', 'add',
  '-e', '--eval', '-c', '-o', '-w', '--watch', '--write', '--fix',
  '--output', '--outdir', '--outputfile', '--output-file', '--basetemp', '--junitxml', '--setupfiles', '--rulesdir',
  '--script-shell', '--node-options', '--userconfig', '--require', '-r', '--import', '--loader', '--plugin',
]);

/** A value that names a place inside the repository: no URL, no absolute or home path, no `..`, no backslash. */
function pathIsInsideRepo(value: string): boolean {
  if (value.includes('://') || value.startsWith('/') || value.startsWith('~') || value.includes('\\')) return false;
  return !value.split('/').includes('..');
}

function gateArgumentsAreSafe(head: string, args: readonly string[]): boolean {
  return args.every((arg) => {
    const lower = arg.toLowerCase();
    const eq = lower.indexOf('=');
    const key = eq === -1 ? lower : lower.slice(0, eq);
    const value = eq === -1 ? '' : arg.slice(eq + 1);
    if (FORBIDDEN_WORDS.has(key)) return false;
    // cargo --config sets rustc wrappers; pytest -p / -pNAME imports a plugin module
    if (head === 'cargo' && (key === '--config' || key.startsWith('-z'))) return false;
    if (head === 'pytest' && /^-p/.test(lower)) return false;
    // a reporter is a name; a path would load a file
    if (key === '--reporter' && (eq === -1 || !/^[\w-]+$/.test(value))) return false;
    // `--key=VALUE` is checked like `--key VALUE`: the value must stay inside the repository
    if (eq !== -1 && !pathIsInsideRepo(value)) return false;
    return pathIsInsideRepo(arg);
  });
}

export function isPlainGateCommand(command: string, scripts: ReadonlySet<string> = new Set()): boolean {
  if (/[;&|$<>`\\\n\r"'(){}*?!#]/.test(command)) return false;
  // `split` below would fold NBSP, EM SPACE and friends into a separator the shell reads as one word
  if (/[^\S ]|(?! )\p{Z}/u.test(command)) return false;
  const [head, second, ...rest] = command.trim().split(' ').filter((t) => t !== '');
  if (head === undefined || second === undefined && head !== 'pytest') return false;
  const args = [second ?? '', ...rest].filter((a) => a !== '');
  if (!gateArgumentsAreSafe(head, args)) return false;
  if (PACKAGE_MANAGERS.has(head)) {
    if (second === 'test') return true;
    // A script name, never a path: `npm run ./x.sh` runs a file when a script of that name is defined.
    return second === 'run' && rest[0] !== undefined && /^[\w][\w:-]*$/.test(rest[0]) && scripts.has(rest[0]);
  }
  switch (head) {
    case 'nx':
      return (second === 'run' || second === 'run-many' || second === 'affected') && rest.every((a) => /^[\w:.,=@-]+$/.test(a) || /^@[\w.-]+\/[\w.:-]+$/.test(a));
    case 'cargo': return second === 'test' || second === 'check' || second === 'clippy' || second === 'build';
    case 'go': return (second === 'test' || second === 'vet' || second === 'build') && rest.length > 0 && rest.every((a) => a === './...' || /^-[\w-]+$/.test(a));
    case 'pytest': return true;
    case 'tsc': return second === '--noEmit' && rest.length === 0;
    case 'npx':
    case 'bunx': return NPX_TOOLS.has(second ?? '');
    default: return false;
  }
}

/** The script names the project's root `package.json` defines. */
function projectScripts(cwd: string): Set<string> {
  const scripts = readJsonObject(path.join(cwd, 'package.json'))?.['scripts'];
  return scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts) ? new Set(Object.keys(scripts)) : new Set();
}

/**
 * Rules the advisor may switch on by itself (D6). `verify_work` is a command to run and
 * `agent_tools` needs a reinstall — neither is a knob it can flip.
 */
const AUTO_APPLY_RULES: ReadonlySet<AdviceRule> = new Set<AdviceRule>([
  ADVICE_RULE.PLAN_CHUNKED,
  ADVICE_RULE.CODE_REVIEW_POINT,
  ADVICE_RULE.VERIFY_GATES,
  ADVICE_RULE.LIVE_DOM_UAT,
  ADVICE_RULE.SPEC_PHASE,
  ADVICE_RULE.UI_SKILLS,
  ADVICE_RULE.UI_STORIES,
  ADVICE_RULE.CONTRACT_FIRST,
  ADVICE_RULE.TEST_TAMPER_GUARD,
  ADVICE_RULE.CODE_HEALTH,
]);

/**
 * A value the owner wrote into `config.json` before the advisor ever ran. Defaults are not
 * materialized there (`config-ensure-section` writes none of these keys), so a key that is present
 * and is not the advised value was typed by someone: `false` for a toggle, any other point for
 * `code_review_point`, `false`/`null` for `verify_gates`. That is a refusal, like the companion keys.
 */
function explicitlyRefused(rule: AdviceRule, config: Record<string, unknown>): boolean {
  switch (rule) {
    case ADVICE_RULE.PLAN_CHUNKED: return configValue(config, 'workflow.plan_chunked') === false;
    case ADVICE_RULE.LIVE_DOM_UAT: return configValue(config, 'workflow.live_dom_uat') === false;
    case ADVICE_RULE.CONTRACT_FIRST: return configValue(config, 'workflow.contract_first') === false;
    case ADVICE_RULE.CODE_HEALTH: return configValue(config, 'code_health.enabled') === false;
    case ADVICE_RULE.SPEC_PHASE: return configValue(config, 'workflow.spec_phase') === false;
    case ADVICE_RULE.TEST_TAMPER_GUARD: return configValue(config, 'workflow.test_tamper_guard') === 'off';
    case ADVICE_RULE.UI_SKILLS: {
      const v = configValue(config, 'ui.skills');
      return Array.isArray(v) && v.length === 0;
    }
    case ADVICE_RULE.UI_STORIES: {
      const v = configValue(config, 'workflow.verify_gates');
      return v === false || v === null;
    }
    case ADVICE_RULE.CODE_REVIEW_POINT: {
      const v = configValue(config, 'workflow.code_review_point');
      return v !== undefined && v !== 'execute:wave:post';
    }
    case ADVICE_RULE.VERIFY_GATES: {
      const v = configValue(config, 'workflow.verify_gates');
      return v === false || v === null;
    }
    default: return false;
  }
}

/**
 * Rules whose knob the owner turned off after the advisor turned it on, plus the ones declined
 * outright (`advisor.declined`). Applied-then-off is the owner's explicit choice: the advisor wrote
 * the knob on, so a knob that is off again was switched off by someone else.
 */
function ownerOffRules(config: Record<string, unknown>, outcomes: readonly RuleOutcome[]): { declined: AdviceRule[]; reversed: AdviceRule[] } {
  const declined = ruleIdList(config, ADVISOR_DECLINED_KEY) as AdviceRule[];
  const applied = ruleIdList(config, ADVISOR_APPLIED_KEY) as AdviceRule[];
  const reversed = applied.filter((rule) => !declined.includes(rule)
    && outcomes.some((o) => o.rule === rule && !o.already_enabled));
  const refused = (Object.values(ADVICE_RULE) as AdviceRule[]).filter((r) => !declined.includes(r) && explicitlyRefused(r, config));
  return { declined: [...declined, ...reversed, ...refused], reversed };
}

/** Evaluate every rule. Never throws for a project in any state: a rule that cannot look reports why. */
export function adviseConfig(cwd: string): ConfigAdvice {
  const config = readProjectConfig(cwd);
  const phases = activePhaseDirs(cwd);
  const evaluated = [
    rulePlanChunked(cwd, config, phases),
    ruleCodeReviewPoint(config, phases),
    ruleVerifyWork(cwd),
    ruleVerifyGates(config, phases),
    ruleAgentTools(cwd, phases),
    ruleLiveDomUat(cwd, config, phases),
    ruleSpecPhase(cwd, config, phases),
    ruleUiSkills(cwd, config),
    ruleUiStories(cwd, config),
    ruleContractFirst(cwd, config),
    ruleTestTamperGuard(cwd, config),
    ruleCodeHealth(cwd, config),
  ];
  const { declined } = ownerOffRules(config, evaluated.map((e) => e.outcome));
  for (const e of evaluated) e.outcome.declined = declined.includes(e.outcome.rule);
  const recommendations = evaluated
    .filter((e) => !e.outcome.declined)
    .map((e) => e.rec)
    .filter((r): r is Recommendation => r !== null);
  const labels = recommendations.map((r) => (r.settings ? Object.keys(r.settings).join(' + ') : r.rule.replace('_', '-')));
  return {
    recommendations,
    rules: evaluated.map((e) => e.outcome),
    count: recommendations.length,
    summary: recommendations.length === 0
      ? null
      : `Config advice: ${recommendations.length} recommendation${recommendations.length === 1 ? '' : 's'} (${labels.join('; ')}) — see \`gsd-tools config-advise\``,
  };
}

// ─── Apply (S14 / D6) ────────────────────────────────────────────────────────

export interface AppliedAdvice {
  rule: AdviceRule;
  settings: Record<string, unknown>;
  reason: string;
  /** The command that puts the main key back. */
  rollback: string;
}

export interface ApplyResult {
  applied: AppliedAdvice[];
  /** Rules the owner switched off since the advisor applied them; recorded, never re-applied. */
  newly_declined: AdviceRule[];
  /** One line for the owner; `null` when nothing was applied. */
  line: string | null;
  /** The separate commit the caller makes: `gsd-tools commit <message> --files <files>`; `null` when nothing changed. */
  commit: { message: string; files: string[] } | null;
}

/** What turns a knob the advisor switched on back off. */
function offValue(key: string, value: unknown): unknown {
  if (typeof value === 'boolean') return false;
  if (key === 'workflow.code_review_point') return 'execute:post';
  if (key === 'workflow.test_tamper_guard') return 'off';
  if (value !== null && typeof value === 'object') return {};
  return null;
}

function rollbackCommand(settings: Record<string, unknown>): string {
  const off: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) off[key] = offValue(key, value);
  return configSetCommand(off).replace(/gsd-tools config-set/g, 'gsd_run config-set');
}

/**
 * `config-advise --apply`: switch on, in `config.json`, the knobs this project's own artifacts ask
 * for (D6 of the November 2026 review: the owner should not have to remember gates and commands).
 * Runs at the start of a phase or milestone, in the manual path and in autonomous alike.
 *
 *   - Only `AUTO_APPLY_RULES` with a knob and a fired signal; a knob that is already on is skipped.
 *   - A rule applied earlier whose knob is off again is the owner's explicit choice: it is recorded
 *     in `advisor.declined` and never applied again. `advisor.applied` is what makes that visible.
 *   - Everything is written in one `config.json` change; the caller commits it on its own
 *     (`commit`), so the change is one `git revert` away.
 */
export function applyConfigAdvice(cwd: string): ApplyResult {
  const config = readProjectConfig(cwd);
  const advice = adviseConfig(cwd);
  const { reversed } = ownerOffRules(config, advice.rules);
  const declinedBefore = ruleIdList(config, ADVISOR_DECLINED_KEY);
  const appliedBefore = ruleIdList(config, ADVISOR_APPLIED_KEY);

  const applied: AppliedAdvice[] = [];
  for (const rec of advice.recommendations) {
    if (!AUTO_APPLY_RULES.has(rec.rule) || rec.settings === null) continue;
    if (rec.rule === ADVICE_RULE.VERIFY_GATES || rec.rule === ADVICE_RULE.UI_STORIES) {
      const gates = rec.settings['workflow.verify_gates'];
      const record = gates !== null && typeof gates === 'object' ? gates as Record<string, unknown> : {};
      // The story rule vouches for its own command only; the owner's other checks are theirs.
      const commands = rec.rule === ADVICE_RULE.UI_STORIES ? [record[STORIES_GATE]] : Object.values(record);
      const scripts = projectScripts(cwd);
      if (!commands.every((c) => typeof c === 'string' && isPlainGateCommand(c, scripts))) continue;
    }
    applied.push({ rule: rec.rule, settings: rec.settings, reason: rec.reason, rollback: rollbackCommand(rec.settings) });
  }
  if (applied.length === 0 && reversed.length === 0) return { applied: [], newly_declined: [], line: null, commit: null };

  const entries: Array<{ keyPath: string; value: unknown }> = [];
  for (const a of applied) for (const [keyPath, value] of Object.entries(a.settings)) entries.push({ keyPath, value });
  const appliedAfter = [...new Set([...appliedBefore, ...applied.map((a) => a.rule)])];
  if (appliedAfter.length !== appliedBefore.length) entries.push({ keyPath: ADVISOR_APPLIED_KEY, value: appliedAfter });
  if (reversed.length > 0) entries.push({ keyPath: ADVISOR_DECLINED_KEY, value: [...new Set([...declinedBefore, ...reversed])] });
  configMod.setConfigValues(cwd, entries);

  /** What the owner must know will run by itself: the gate commands, not only the reason. */
  const runsText = (a: AppliedAdvice): string => {
    const gates = a.settings['workflow.verify_gates'];
    if (gates === null || typeof gates !== 'object') return '';
    return ` (will run automatically at verification: ${Object.entries(gates as Record<string, unknown>).map(([name, cmd]) => `${name}: ${String(cmd)}`).join('; ')})`;
  };
  const keys = applied.flatMap((a) => Object.keys(a.settings));
  const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const line = applied.length === 0
    ? null
    : `Config advisor: ${applied.map((a) => `enabled ${Object.keys(a.settings).join(' + ')}${runsText(a)} because ${oneLine(a.reason)}; roll back with \`${a.rollback}\``).join(' | ')}`;
  const configFile = path.relative(cwd, path.join(planningDir(cwd), 'config.json')).split(path.sep).join('/');
  return {
    applied,
    newly_declined: reversed,
    line,
    commit: {
      message: applied.length > 0
        ? `chore(config): advisor enabled ${keys.join(', ')}`
        : `chore(config): advisor remembers ${reversed.join(', ')} switched off`,
      files: [configFile],
    },
  };
}

/** Take rules back out of `advisor.declined`: `config-advise --undecline <rule>`. */
export function undeclineAdvice(cwd: string, rules: readonly string[]): { declined: string[] } {
  const known = new Set<string>(Object.values(ADVICE_RULE));
  const unknown = rules.filter((r) => !known.has(r));
  if (unknown.length > 0) error(`unknown advice rule: ${unknown.join(', ')} (known: ${[...known].join(', ')})`, ERROR_REASON.USAGE);
  const kept = configMod.updateConfigList(cwd, ADVISOR_DECLINED_KEY, (current) => current.filter((r) => !rules.includes(r)));
  return { declined: kept };
}

/** Record rules the owner does not want applied (or recommended): `config-advise --decline <rule>`. */
export function declineAdvice(cwd: string, rules: readonly string[]): { declined: string[] } {
  const known = new Set<string>(Object.values(ADVICE_RULE));
  const unknown = rules.filter((r) => !known.has(r));
  if (unknown.length > 0) error(`unknown advice rule: ${unknown.join(', ')} (known: ${[...known].join(', ')})`, ERROR_REASON.USAGE);
  const merged = configMod.updateConfigList(cwd, ADVISOR_DECLINED_KEY, (current) => [...new Set([...current, ...rules])]);
  return { declined: merged };
}

/** The `{count, summary}` the progress and health payloads carry; `null` if advising itself failed. */
export function configAdviceField(cwd: string): { count: number; summary: string | null } | null {
  try {
    const advice = adviseConfig(cwd);
    return { count: advice.count, summary: advice.summary };
  } catch {
    return null;
  }
}

export function formatConfigAdvice(advice: ConfigAdvice): string {
  if (advice.count === 0) return 'Config advice: nothing to recommend — no signal in .planning/ asks for a knob that is off.\n';
  const lines = [`Config advice (${advice.count}):`];
  advice.recommendations.forEach((r, i) => {
    const what = r.settings
      ? Object.entries(r.settings).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ')
      : r.rule.replace('_', '-');
    lines.push(`  ${i + 1}. ${what}`, `     why: ${r.reason}`, `     run: ${r.command}`);
  });
  return `${lines.join('\n')}\n`;
}

/**
 * `config-advise [--json]`: human text by default, the `ConfigAdvice` object with `--json`.
 * `--apply` switches the applicable knobs on and prints the `ApplyResult`; `--decline <rule>` records one, `--undecline <rule>` takes one back.
 */
export function cmdConfigAdvise(cwd: string, args: readonly string[], raw: boolean): void {
  const declineAt = args.indexOf('--decline');
  if (declineAt !== -1) {
    const rules = args.slice(declineAt + 1).filter((a) => !a.startsWith('--'));
    output(declineAdvice(cwd, rules), raw);
    return;
  }
  const undeclineAt = args.indexOf('--undecline');
  if (undeclineAt !== -1) {
    output(undeclineAdvice(cwd, args.slice(undeclineAt + 1).filter((a) => !a.startsWith('--'))), raw);
    return;
  }
  if (args.includes('--apply')) {
    const result = applyConfigAdvice(cwd);
    // D5: the same call that switches knobs on at a phase start also says whether the instruction files
    // still hold (advisory, one line, null when clean): the manual path and autonomous both run it.
    const instructions = instructionHealthLine(cwd);
    if (args.includes('--json')) output({ ...result, instructions }, raw);
    else output(null, true, [result.line, instructions].filter((l): l is string => l !== null).map((l) => `${l}\n`).join(''));
    return;
  }
  const advice = adviseConfig(cwd);
  if (args.includes('--json')) output(advice, raw);
  else output(null, true, formatConfigAdvice(advice));
}
