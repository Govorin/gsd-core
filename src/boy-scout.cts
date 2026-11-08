/**
 * The boy-scout lane (line P of the November 2026 usage review, `research-continuous-code-health.md`
 * §4 "triage → fix"). When a phase ends, the cards of the debt register (src/code-health.cts) that
 * sit in files the phase touched are the ones worth fixing now: the executor has them in its head,
 * the tests around them just ran, and the diff stays in the phase's own zone.
 *
 * Three guards keep "clean what you touch" from becoming a large diff:
 *   budget       at most `code_health.scout_max_edits` cards and `code_health.scout_max_lines` lines per
 *                run (a per-card estimate here, the real diff checked again by `findings`' contract);
 *   commit shape each card is its own `refactor:` (or `docs:`) commit — the hotfix cherry-pick filter
 *                routes by subject prefix, so a cleanup never rides in a `fix:` or `feat:`;
 *   structure    only a class whose mode is `auto-patch` (or a card the owner approved) is edited. An
 *                `ask-owner` card goes to the owner's list, capped at `code_health.owner_queue_max`;
 *                a `report-only` class never leaves the register.
 *
 * The lane does not edit. It selects, and answers the loop-hook stage contract
 * (`gsd-core/references/loop-hook-dispatch.md`): `decision: auto` with `next: audit-fix --source
 * code-health`, so the existing executor does the work with its own tests-after-each-fix and one
 * commit per finding. No new agent.
 *
 * Also here: the owner's list the lane feeds (`healthDecisions`, read by `uat` for the owner-debt
 * line the autonomous run prints), `settle` (the owner's answer on a card), and the phase-close
 * check of the ratchets. All derived from `.planning/ratchets.json` and `.planning/health/`.
 *
 * ADR-457 build-at-publish: source in src/boy-scout.cts, compiled to gsd-core/bin/lib/boy-scout.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  classesFor, ageDaysOf, healthConfig, rankCards, readRegister, registerMetrics, writeRegister, parseDiff, HEALTH_DIR,
} from './code-health.cjs';
import type { Card, DiffIndex, HealthConfig, Register } from './code-health.cjs';
import { checkRatchets, isJsProject, readRatchets, seedRatchets } from './ratchets.cjs';
import { readCatalog, readTasteRegistry } from './taste-catalog.cjs';
import type { CheckRow, RunProof } from './ratchets.cjs';
import { execGit } from './shell-command-projection.cjs';
import { resolveEvaluationScope } from './gate-evaluation-scope.cjs';
import type { GitRunner } from './gate-evaluation-scope.cjs';

// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');

const { planningDir } = planningWorkspaceMod;
export const MILESTONE_GATES_FILE = 'milestone-gates.json';

// ─── The phase's zone ────────────────────────────────────────────────────────

export interface PhaseZone {
  /** Files the phase changed, project-relative. */
  files: string[];
  /** The diff of the phase against its anchor; null when git or the phase could not be read. */
  diff: DiffIndex | null;
  reason: string | null;
}

/**
 * What the phase touched: its files and its diff against the phase-start anchor (the same scope
 * resolver the review uses). `unresolvable` is a zone with no files and no diff — the lane then
 * selects nothing and labels nothing `introduced`: it never guesses.
 */
export function readPhaseZone(cwd: string, phase: string, execGitFn: GitRunner = execGit): PhaseZone {
  const scope = resolveEvaluationScope(cwd, { kind: 'phase', phase }, { execGit: execGitFn });
  if (scope.status === 'unresolvable' || scope.rangeBase === null) return { files: [], diff: null, reason: scope.reason ?? 'phase range could not be resolved' };
  const out = execGitFn(['-c', 'core.quotepath=off', 'diff', '--unified=0', '--no-color', '--no-renames', '--relative', `${scope.rangeBase}..HEAD`, '--', '.', ':!.planning'], { cwd });
  if (out.exitCode !== 0) return { files: [], diff: null, reason: 'git diff failed' };
  const diff = parseDiff(out.stdout, scope.rangeBase);
  // The phase's own commits name its files; the range diff also holds whatever else landed meanwhile,
  // so it only labels origin and stands in for the file list when the two cannot be matched.
  const own = new Set(scope.files);
  const named = [...diff.files.keys()].filter((f) => own.has(f));
  return { files: named.length > 0 ? named : [...diff.files.keys()], diff, reason: scope.status === 'degraded' ? scope.reason : null };
}

// ─── Selection ───────────────────────────────────────────────────────────────

/** Lines a card is estimated to touch: a clone's span doubled (the block goes, a call comes), else a few. */
export function estimateLines(card: Pick<Card, 'class' | 'span'>): number {
  if (card.span !== null) return Math.max(1, card.span * 2);
  return card.class === 'dead-export' ? 3 : 10;
}

export interface LaneSelection {
  /** Edited by the executor: `auto-patch` class, or approved by the owner. */
  auto: Card[];
  /** Put on the owner's list this run. */
  ask: Card[];
  /** Why a zone card was not taken (budget, owner cap, report-only). */
  left: Array<{ id: string; reason: 'budget-edits' | 'budget-lines' | 'owner-cap' | 'report-only' | 'not-in-zone' | 'dispositioned' }>;
  budget: { maxEdits: number; maxLines: number; estimatedLines: number };
}

/** The owner's open health items other than the ones this run adds (the cap is on the whole list). */
function openQueue(register: Register): number {
  return Object.values(register.cards).filter((c) => c.queued && c.status === 'backlog' && !c.approved).length;
}

/**
 * Pick the lane's cards from the register: open cards in the files of `zoneFiles`, introduced first,
 * then the hotter file, then the older card, inside the budget. Pure: it changes nothing.
 */
export function selectLane(register: Register, zoneFiles: readonly string[], cfg: HealthConfig, now: Date): LaneSelection {
  const modes = new Map(classesFor(cfg).map((c) => [c.id, c.effectiveMode]));
  const zone = new Set(zoneFiles);
  const left: LaneSelection['left'] = [];
  const auto: Card[] = [];
  const ask: Card[] = [];
  let lines = 0;
  let queued = openQueue(register);
  const open = Object.values(register.cards).filter((c) => c.status === 'backlog');
  for (const card of rankCards(open.filter((c) => c.files.some((f) => zone.has(f))), now)) {
    const mode = modes.get(card.class) ?? 'report-only';
    if (mode === 'report-only') {
      left.push({ id: card.id, reason: 'report-only' });
      continue;
    }
    if (mode === 'ask-owner' && !card.approved) {
      if (card.queued) continue;
      if (queued >= cfg.ownerQueueMax) left.push({ id: card.id, reason: 'owner-cap' });
      else {
        ask.push(card);
        queued++;
      }
      continue;
    }
    const est = estimateLines(card);
    if (auto.length >= cfg.scoutMaxEdits) left.push({ id: card.id, reason: 'budget-edits' });
    else if (lines + est > cfg.scoutMaxLines) left.push({ id: card.id, reason: 'budget-lines' });
    else {
      auto.push(card);
      lines += est;
    }
  }
  return { auto, ask, left, budget: { maxEdits: cfg.scoutMaxEdits, maxLines: cfg.scoutMaxLines, estimatedLines: lines } };
}

export interface LaneAnswer {
  decision: 'auto' | 'suggest' | 'skip';
  message: string | null;
  next?: { skill: string; args: string };
}

/**
 * The loop-hook stage answer. `auto` only when there is something the executor may edit; the message
 * names what goes to the owner either way. `args` is held to the dispatcher's charset
 * (`^[A-Za-z0-9 ._,:/=@+-]*$`).
 */
export function laneAnswer(sel: LaneSelection): LaneAnswer {
  const parts: string[] = [];
  if (sel.auto.length > 0) parts.push(`${sel.auto.length} card(s) to clean in the files this phase touched (about ${sel.budget.estimatedLines} lines)`);
  if (sel.ask.length > 0) parts.push(`${sel.ask.length} card(s) put on your list`);
  const message = parts.length === 0 ? null : `Boy scout: ${parts.join('; ')}.`;
  if (sel.auto.length === 0) return { decision: message === null ? 'skip' : 'suggest', message };
  return { decision: 'auto', message, next: { skill: 'audit-fix', args: `--source code-health --max ${sel.auto.length}` } };
}

/** Record the selection in the register: auto cards become `taken`, ask cards are queued. */
export function applySelection(register: Register, sel: LaneSelection, now: Date): void {
  const at = now.toISOString();
  for (const c of sel.auto) {
    const card = register.cards[c.id];
    if (card !== undefined) card.status = 'taken';
  }
  for (const c of sel.ask) {
    const card = register.cards[c.id];
    if (card !== undefined) {
      card.queued = true;
      card.queued_at = at;
    }
  }
}

// ─── What audit-fix reads ────────────────────────────────────────────────────

export interface LaneFinding {
  id: string;
  description: string;
  severity: 'medium';
  file_refs: string[];
  commit_type: 'refactor' | 'docs' | 'chore';
  proof_cmd: string;
  origin: Card['origin'];
  /** The rules the executor keeps (the brief's guards), word for word. */
  constraints: string[];
}

export const LANE_CONSTRAINTS: readonly string[] = Object.freeze([
  'one commit per card, subject `<commit_type>(<scope>): ...` — never `fix:` or `feat:`',
  'public API unchanged; a change that alters an exported signature is not this lane: release the card',
  'tests green after the edit, or revert it and release the card',
  'the diff stays inside the card\'s files',
]);

/** The `taken` cards, as findings the `audit-fix` executor takes as they stand. */
export function laneFindings(register: Register, cfg: HealthConfig): LaneFinding[] {
  const types = new Map(classesFor(cfg).map((c) => [c.id, c.commitType]));
  return rankCards(Object.values(register.cards).filter((c) => c.status === 'taken'), new Date()).map((c) => ({
    id: c.id,
    description: c.detail,
    severity: 'medium' as const,
    file_refs: c.files,
    commit_type: types.get(c.class) ?? 'refactor',
    proof_cmd: c.proof_cmd,
    origin: c.origin,
    constraints: [...LANE_CONSTRAINTS],
  }));
}

// ─── The owner's answer ──────────────────────────────────────────────────────

export type Outcome = 'approve' | 'not-fixing' | 'release' | 'fixed';

/**
 * The owner's (or the executor's) word on a card. `approve` moves a queued `ask-owner` card to the
 * auto path; `not-fixing` closes it with a reason that stays in the register; `release` hands a
 * `taken` card back (the executor could not do it safely); `fixed` records a fix — the next sync
 * confirms it, and reopens the card when the item is still there.
 */
export function settleCard(register: Register, id: string, outcome: Outcome, reason: string | null, now: Date): { ok: true; card: Card } | { ok: false; reason: string } {
  const card = register.cards[id];
  if (card === undefined) return { ok: false, reason: `no card ${id}` };
  const at = now.toISOString();
  if (outcome === 'approve') {
    if (card.status !== 'backlog') return { ok: false, reason: `card ${id} is ${card.status}, only a backlog card can be approved` };
    card.approved = true;
    card.queued = false;
    return { ok: true, card };
  }
  if (outcome === 'not-fixing') {
    if (reason === null || reason.trim() === '') return { ok: false, reason: '`not-fixing` needs a reason: say why this stays' };
    card.status = 'not-fixing';
    card.disposition_reason = reason.trim();
    card.queued = false;
    return { ok: true, card };
  }
  if (outcome === 'release') {
    if (card.status !== 'taken') return { ok: false, reason: `card ${id} is ${card.status}, only a taken card can be released` };
    card.status = 'backlog';
    card.approved = false;
    card.disposition_reason = reason;
    return { ok: true, card };
  }
  card.status = 'fixed';
  card.closed_at = at;
  card.queued = false;
  register.events.push({ at, kind: 'closed', id, class: card.class });
  return { ok: true, card };
}

// ─── The owner's list ────────────────────────────────────────────────────────

export interface HealthDecision {
  kind: 'ratchet-grew' | 'card-queued' | 'card-over-ttl' | 'gate-red' | 'taste-card' | 'taste-norm' | 'taste-disabled';
  id: string;
  /** One line a person reads. */
  text: string;
  /** What the owner runs to answer. */
  command: string;
  minutes: number;
}

/** Minutes an owner needs per item: reading a counter is quick, a card needs a look at the code. */
export const HEALTH_MINUTES: Readonly<Record<HealthDecision['kind'], number>> = Object.freeze({ 'ratchet-grew': 2, 'card-queued': 3, 'card-over-ttl': 3, 'gate-red': 5, 'taste-card': 3, 'taste-norm': 2, 'taste-disabled': 1 });

/**
 * What waits on the owner from this mechanism, derived from the files (nothing is stored twice): a
 * ratchet whose last measured value is above its baseline, a card the lane queued, a card past its
 * time to live. Reading only — no proof command runs here.
 */
export function healthDecisions(cwd: string, cfg: HealthConfig, now: Date = new Date()): HealthDecision[] {
  const out: HealthDecision[] = [];
  const ratchets = readRatchets(cwd);
  if (ratchets.ok) {
    for (const r of Object.values(ratchets.file.ratchets)) {
      if (r.value !== null && r.value > r.baseline) {
        out.push({ kind: 'ratchet-grew', id: r.id, text: `${r.id} grew ${r.baseline} -> ${r.value}: fix it, or accept it with a reason`, command: `gsd_run code-health ratchet accept ${r.id} --reason "<why>"`, minutes: HEALTH_MINUTES['ratchet-grew'] });
      }
    }
  }
  const reg = readRegister(cwd);
  if (reg.ok) {
    for (const c of Object.values(reg.register.cards)) {
      if (c.status !== 'backlog') continue;
      if (c.queued && !c.approved) {
        out.push({ kind: 'card-queued', id: c.id, text: `${c.detail} (${c.files[0] ?? '?'}) — approve the cleanup or say why it stays`, command: `gsd_run code-health settle ${c.id} --outcome approve`, minutes: HEALTH_MINUTES['card-queued'] });
      } else if (!c.queued && c.class !== 'rule-without-check' && ageDaysOf(c, now) > cfg.ttlDays) {
        out.push({ kind: 'card-over-ttl', id: c.id, text: `${c.detail} is ${ageDaysOf(c, now)} days old (limit ${cfg.ttlDays}): act on it, or settle it as not-fixing with a reason`, command: `gsd_run code-health settle ${c.id} --outcome not-fixing --reason "<why>"`, minutes: HEALTH_MINUTES['card-over-ttl'] });
      }
    }
  }
  out.push(...tasteDecisions(cwd));
  // The last milestone-tier run of `code_health.slow_gates` (`code-health milestone`): a check that is not green waits on someone.
  try {
    const gates = JSON.parse(fs.readFileSync(path.join(planningDir(cwd), HEALTH_DIR, MILESTONE_GATES_FILE), 'utf8')) as { checks?: Array<{ name?: unknown; status?: unknown }> };
    for (const c of gates.checks ?? []) {
      if (typeof c.name === 'string' && c.status !== 'pass') {
        out.push({ kind: 'gate-red', id: c.name, text: `milestone-tier check ${c.name} is ${String(c.status)}: fix it, or repair its command in workflow.verify_gates`, command: 'gsd_run code-health milestone', minutes: HEALTH_MINUTES['gate-red'] });
      }
    }
  } catch {
    /* no milestone run yet, or an unreadable record: nothing waits */
  }
  return out;
}

/**
 * What waits on the owner from the taste pass (line Q): a card that survived the refuter, a smell whose
 * norm the project never wrote down (one question, not a finding), and a class that switched itself off
 * because its reject rate crossed the threshold — told here, not silently, until the owner reads it.
 */
export function tasteDecisions(cwd: string): HealthDecision[] {
  const out: HealthDecision[] = [];
  const cat = readCatalog(cwd);
  if (cat.ok) {
    for (const sm of cat.catalog.smells) {
      if (sm.norm === null) {
        out.push({ kind: 'taste-norm', id: sm.id, text: `taste: "${sm.title}" has no recorded norm, so it raises no findings — write the norm down and say where it is declared`, command: `gsd_run code-health taste norm ${sm.id} --text "<the norm>" --cite "<where it is declared>"`, minutes: HEALTH_MINUTES['taste-norm'] });
      }
    }
  }
  const reg = readTasteRegistry(cwd);
  if (!reg.ok) return out;
  for (const c of Object.values(reg.registry.cards)) {
    if (c.status !== 'open') continue;
    out.push({ kind: 'taste-card', id: c.id, text: `taste [${c.smell}] ${c.file}${c.line === null ? '' : `:${c.line}`}: ${c.proposal} (rule: ${c.rule.cite}; confidence ${c.confidence})`, command: `gsd_run code-health taste answer ${c.id} --verdict accept|reject|conscious --reason "<why>"`, minutes: HEALTH_MINUTES['taste-card'] });
  }
  for (const [smell, d] of Object.entries(reg.registry.disabled)) {
    if (d.acked) continue;
    out.push({ kind: 'taste-disabled', id: smell, text: `taste class ${smell} switched itself off: ${d.reject} of ${d.total} answers were rejections — it is report-only until you re-enable it`, command: `gsd_run code-health taste ack ${smell}`, minutes: HEALTH_MINUTES['taste-disabled'] });
  }
  return out;
}

/** `healthDecisions` for a project that has the mechanism on; `[]` when it is off or the files cannot be read. */
export function enabledHealthDecisions(cwd: string, now: Date = new Date()): HealthDecision[] {
  try {
    const cfg = healthConfig(cwd);
    return cfg.enabled ? healthDecisions(cwd, cfg, now) : [];
  } catch {
    return [];
  }
}

// ─── The triggers ────────────────────────────────────────────────────────────

export interface LaneRunOptions {
  cwd: string;
  cfg: HealthConfig;
  phase: string | null;
  zone: PhaseZone;
  now: Date;
}

/** Select, record and answer: the lane step of `execute:post`. */
export function runLane(opts: LaneRunOptions): { answer: LaneAnswer; selection: LaneSelection } | { error: string } {
  const read = readRegister(opts.cwd);
  if (!read.ok) return { error: read.reason };
  const selection = selectLane(read.register, opts.zone.files, opts.cfg, opts.now);
  applySelection(read.register, selection, opts.now);
  if (selection.auto.length > 0 || selection.ask.length > 0) writeRegister(opts.cwd, read.register);
  return { answer: laneAnswer(selection), selection };
}

export interface PhaseCloseResult {
  /** One line for the `phase complete` output, or null when there is nothing to say. */
  line: string | null;
  grew: CheckRow[];
  unmeasured: CheckRow[];
  tightened: string[];
  seeded: string[];
  /** In `gate` mode, outside autonomous: why the phase may not complete. */
  refusal: string | null;
}

/**
 * The ratchet check at a phase close. Every counter is measured; baselines that fell are lowered
 * (`tighten`, so the next phase is judged against what this one left); growth is reported with the
 * command that accepts it. `gate` mode refuses the close — except in autonomous, where a refusal would
 * stop a run nobody is watching: there the growth goes to the owner's list (`healthDecisions` reads it
 * from the recorded value) and the run goes on.
 */
export function phaseClose(cwd: string, cfg: HealthConfig, opts: { autonomous: boolean; now?: Date; run?: RunProof }): PhaseCloseResult {
  const empty: PhaseCloseResult = { line: null, grew: [], unmeasured: [], tightened: [], seeded: [], refusal: null };
  if (!cfg.enabled) return empty;
  const now = opts.now ?? new Date();
  const run = opts.run;
  let seeded: string[] = [];
  const existing = readRatchets(cwd);
  if (existing.ok && !existing.exists && cfg.seedRatchets && isJsProject(cwd)) {
    seeded = seedRatchets(cwd, { now, timeoutMs: cfg.proofTimeoutMs, ...(run !== undefined ? { run } : {}) });
  }
  const checked = checkRatchets(cwd, { now, tighten: true, timeoutMs: cfg.proofTimeoutMs, ...(run !== undefined ? { run } : {}) });
  if (!checked.ok) return { ...empty, seeded, line: `Code health: ${checked.reason}` };
  const { rows, grew, tightened } = checked.report;
  const grewRows = rows.filter((r) => grew.includes(r.id));
  const unmeasured = rows.filter((r) => r.verdict === 'unmeasured');
  const reg = readRegister(cwd);
  const m = reg.ok ? registerMetrics(reg.register, now, cfg.ttlDays) : null;
  const parts: string[] = [];
  if (seeded.length > 0) parts.push(`started counting ${seeded.join(', ')}`);
  if (grewRows.length > 0) parts.push(`GREW: ${grewRows.map((r) => `${r.id} ${r.baseline}->${r.value}`).join(', ')} (fix, or \`gsd_run code-health ratchet accept <id> --reason "..."\`)`);
  if (tightened.length > 0) parts.push(`tightened: ${tightened.join(', ')}`);
  if (unmeasured.length > 0) parts.push(`not measured: ${unmeasured.map((r) => `${r.id} (${r.reason ?? '?'})`).join(', ')}`);
  if (m !== null && m.open > 0) parts.push(`${m.open} open card(s), closed/added in 30d ${m.closed_30d}/${m.added_30d}${m.over_ttl.length > 0 ? `, ${m.over_ttl.length} past ${cfg.ttlDays} days` : ''}`);
  const refusal = cfg.ratchetMode === 'gate' && !opts.autonomous && grewRows.length > 0
    ? `ratchet${grewRows.length === 1 ? '' : 's'} grew: ${grewRows.map((r) => `${r.id} ${r.baseline}->${r.value}`).join(', ')}. Bring ${grewRows.length === 1 ? 'it' : 'them'} back under the baseline, or accept the growth with \`gsd_run code-health ratchet accept <id> --reason "<why>"\``
    : null;
  return { line: parts.length === 0 ? null : `Code health: ${parts.join('; ')}.`, grew: grewRows, unmeasured, tightened, seeded, refusal };
}
