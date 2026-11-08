/**
 * `gsd_run code-health <subcommand>` — the commands of the continuous code-health mechanism (line P
 * of the November 2026 usage review). The loop calls the first group by itself (D5); the rest are the
 * owner's answers and the proofs behind them.
 *
 *   lane --phase N         execute:post step. Detectors (fast tier) -> register -> the cards in the
 *                          files the phase touched, inside the budget. Answers the stage contract:
 *                          `auto` + `next: audit-fix --source code-health` when something may be edited.
 *   milestone --milestone  milestone:pre step. Every detector, the slow gates (`code_health.slow_gates`
 *                          names checks of `workflow.verify_gates` kept off the phase tier), the ratchets,
 *                          the register's numbers.
 *   sync [--tier T]        the detectors and the register only.
 *   status                 ratchets, register numbers, what waits on the owner.
 *   findings               the cards `lane` took, as findings for `audit-fix --source code-health`.
 *   settle <id> --outcome  approve | not-fixing --reason | release | fixed.
 *   ratchet <sub>          list | check [--tighten] | add <id> --class C --cmd CMD | accept <id> --reason R | seed.
 *   rules                  rules of the registry with no automatic check (what retro turns into candidates).
 *
 * ADR-457 build-at-publish: source in src/code-health-command-router.cts, compiled to
 * gsd-core/bin/lib/code-health-command-router.cjs (gitignored).
 */

import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import cjsCommandRouterAdapter = require('./cjs-command-router-adapter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import capabilityStateMod = require('./capability-state.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoaderMod = require('./config-loader.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verifyGates = require('./verify-gates.cjs');
import { writeTextAtomic } from './window-review.cjs';
import { healthConfig, readRegister, registerMetrics, ruleGaps, syncRegister, HEALTH_DIR } from './code-health.cjs';
import { acceptRatchet, addRatchet, checkRatchets, readRatchets, seedRatchets } from './ratchets.cjs';
import { healthDecisions, laneFindings, readPhaseZone, runLane, settleCard, MILESTONE_GATES_FILE } from './boy-scout.cjs';
import type { Outcome } from './boy-scout.cjs';
import { writeRegister } from './code-health.cjs';

const { output, ERROR_REASON } = io;
const { routeHubCommandFamily } = cjsCommandRouterAdapter;
const { isCapabilityActive } = capabilityStateMod;
const { loadConfig } = configLoaderMod;
const { planningDir } = planningWorkspaceMod;

const CAPABILITY_ID = 'code-health';
export const SUBCOMMANDS = ['findings', 'lane', 'milestone', 'ratchet', 'rules', 'settle', 'status', 'sync'] as const;
const OUTCOMES: readonly string[] = ['approve', 'not-fixing', 'release', 'fixed'];
const PHASE_RE = /^[0-9]+[A-Za-z]?(\.[0-9]+)*$/;
const MILESTONE_RE = /^v?[0-9][0-9A-Za-z._-]*$/;

interface RouteOptions {
  args: string[];
  cwd: string;
  raw: boolean;
  error: (message: string, reason?: string) => void;
  _clock?: { now(): number };
}

class Usage extends Error {}

function flag(args: readonly string[], name: string): string | null {
  const i = args.indexOf(`--${name}`);
  const v = i === -1 ? undefined : args[i + 1];
  return v === undefined || v.startsWith('--') ? null : v;
}

function has(args: readonly string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function positional(args: readonly string[], from: number): string[] {
  const out: string[] = [];
  for (let i = from; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function phaseArg(args: readonly string[]): string | null {
  const p = flag(args, 'phase');
  if (p !== null && !PHASE_RE.test(p)) throw new Usage(`--phase must be a phase number, got ${p}`);
  return p;
}

function disabled(raw: boolean): void {
  output({ decision: 'skip', message: null, disabled: true }, raw);
}

// ─── Triggers ────────────────────────────────────────────────────────────────

function handleLane(args: string[], cwd: string, raw: boolean, now: Date): void {
  const cfg = healthConfig(cwd);
  if (!cfg.enabled || !cfg.scout) return disabled(raw);
  const phase = phaseArg(args);
  if (phase === null) throw new Usage('usage: code-health lane --phase <N>');
  const zone = readPhaseZone(cwd, phase);
  const synced = syncRegister(cwd, cfg, { tier: 'fast', phase, diff: zone.diff, now, config: loadConfig(cwd) });
  if (!synced.ok) throw new Usage(synced.reason);
  const lane = runLane({ cwd, cfg, phase, zone, now });
  if ('error' in lane) throw new Usage(lane.error);
  const { answer, selection } = lane;
  output({
    ...answer,
    phase,
    zone: { files: zone.files.length, resolved: zone.diff !== null, reason: zone.reason },
    selected: selection.auto.map((c) => ({ id: c.id, class: c.class, files: c.files, origin: c.origin })),
    queued: selection.ask.map((c) => ({ id: c.id, class: c.class, files: c.files })),
    left: selection.left,
    budget: selection.budget,
    detectors: synced.report.classes,
    metrics: synced.report.metrics,
  }, raw);
}

interface SlowGateRow { name: string; status: string; exitCode: number | null }

/** The checks of `workflow.verify_gates` that `code_health.slow_gates` moved to the milestone tier. */
function runSlowGates(cwd: string, slowNames: readonly string[], timeoutMs: number): { ran: SlowGateRow[]; red: string[]; unmeasured: string[]; note: string | null } {
  if (slowNames.length === 0) return { ran: [], red: [], unmeasured: [], note: null };
  const roster = verifyGates.readChecks(cwd);
  if (!roster.ok) return { ran: [], red: [], unmeasured: [], note: `workflow.verify_gates cannot be read: ${roster.problems.join('; ')}` };
  const checks = roster.checks.filter((c) => slowNames.includes(c.name));
  const missing = slowNames.filter((n) => !roster.checks.some((c) => c.name === n));
  const results = verifyGates.runGates({ cwd, phaseDir: cwd, checks, timeoutMs });
  const ran = results.map((r) => ({ name: r.name, status: r.status, exitCode: r.exitCode }));
  return {
    ran,
    red: results.filter((r) => r.status === 'fail').map((r) => r.name),
    unmeasured: results.filter((r) => r.status !== 'pass' && r.status !== 'fail').map((r) => r.name),
    note: missing.length > 0 ? `code_health.slow_gates names ${missing.join(', ')}, not in workflow.verify_gates` : null,
  };
}

function handleMilestone(args: string[], cwd: string, raw: boolean, now: Date): void {
  const cfg = healthConfig(cwd);
  if (!cfg.enabled) return disabled(raw);
  const milestone = flag(args, 'milestone');
  if (milestone !== null && !MILESTONE_RE.test(milestone)) throw new Usage(`--milestone must be a version like v1.2, got ${milestone}`);
  const synced = syncRegister(cwd, cfg, { tier: 'all', phase: null, diff: null, now, config: loadConfig(cwd) });
  if (!synced.ok) throw new Usage(synced.reason);
  const ratchets = checkRatchets(cwd, { now, tighten: true, timeoutMs: cfg.proofTimeoutMs });
  const gates = runSlowGates(cwd, cfg.slowGates, cfg.proofTimeoutMs);
  const gatesFile = path.join(planningDir(cwd), HEALTH_DIR, MILESTONE_GATES_FILE);
  if (gates.ran.length > 0) writeTextAtomic(gatesFile, `${JSON.stringify({ ran_at: now.toISOString(), milestone, checks: gates.ran }, null, 2)}\n`);
  const decisions = healthDecisions(cwd, cfg, now);
  const m = synced.report.metrics;
  const parts: string[] = [];
  if (ratchets.ok && ratchets.report.grew.length > 0) parts.push(`ratchets grew: ${ratchets.report.grew.join(', ')}`);
  if (gates.red.length > 0) parts.push(`milestone gates red: ${gates.red.join(', ')}`);
  if (gates.unmeasured.length > 0) parts.push(`milestone gates not measured: ${gates.unmeasured.join(', ')}`);
  parts.push(`${m.open} open card(s); closed/added in 30 days ${m.closed_30d}/${m.added_30d}${m.median_age_days === null ? '' : `, median age ${m.median_age_days} days`}`);
  if (m.over_ttl.length > 0) parts.push(`${m.over_ttl.length} past ${cfg.ttlDays} days: act or settle as not-fixing`);
  if (decisions.length > 0) parts.push(`${decisions.length} item(s) wait on you`);
  const message = `Code health: ${parts.join('; ')}.`;
  output({
    decision: 'suggest',
    message,
    milestone,
    detectors: synced.report.classes,
    metrics: m,
    ratchets: ratchets.ok ? ratchets.report.rows : [],
    gates: { ...gates, file: gates.ran.length > 0 ? path.relative(cwd, gatesFile).split(path.sep).join('/') : null },
    owner: decisions,
  }, raw);
}

// ─── Reads and answers ───────────────────────────────────────────────────────

function handleSync(args: string[], cwd: string, raw: boolean, now: Date): void {
  const cfg = healthConfig(cwd);
  const tier = flag(args, 'tier') ?? 'all';
  if (tier !== 'fast' && tier !== 'slow' && tier !== 'all') throw new Usage('--tier must be fast, slow or all');
  const phase = phaseArg(args);
  const zone = phase === null ? null : readPhaseZone(cwd, phase);
  const synced = syncRegister(cwd, cfg, { tier, phase, diff: zone?.diff ?? null, now, config: loadConfig(cwd) });
  if (!synced.ok) throw new Usage(synced.reason);
  output(synced.report, raw, synced.report.classes.map((c) => `${c.class}\t${c.status}\tseen ${c.seen}\t+${c.added}/-${c.closed}`).join('\n'));
}

function handleStatus(cwd: string, raw: boolean, now: Date): void {
  const cfg = healthConfig(cwd);
  const ratchets = readRatchets(cwd);
  const reg = readRegister(cwd);
  const metrics = reg.ok ? registerMetrics(reg.register, now, cfg.ttlDays) : null;
  const owner = healthDecisions(cwd, cfg, now);
  const text = [
    `enabled: ${cfg.enabled}  scout: ${cfg.scout}  ratchet_mode: ${cfg.ratchetMode}`,
    ...(ratchets.ok ? Object.values(ratchets.file.ratchets).map((r) => `ratchet ${r.id}: ${r.value ?? '?'} / baseline ${r.baseline}`) : [ratchets.reason]),
    metrics === null ? (reg.ok ? '' : reg.reason) : `register: ${metrics.open} open, closed/added 30d ${metrics.closed_30d}/${metrics.added_30d}, median age ${metrics.median_age_days ?? '-'}`,
    ...owner.map((d) => `owner: ${d.text}`),
  ].filter(Boolean).join('\n');
  output({ enabled: cfg.enabled, ratchets: ratchets.ok ? Object.values(ratchets.file.ratchets) : [], metrics, owner, problems: [...(ratchets.ok ? [] : [ratchets.reason]), ...(reg.ok ? [] : [reg.reason])] }, raw, `${text}\n`);
}

function handleFindings(cwd: string, raw: boolean): void {
  const cfg = healthConfig(cwd);
  const reg = readRegister(cwd);
  if (!reg.ok) throw new Usage(reg.reason);
  const findings = laneFindings(reg.register, cfg);
  output({ source: 'code-health', findings }, raw, findings.map((f) => `${f.id}\t${f.commit_type}\t${f.file_refs.join(',')}\t${f.description}`).join('\n'));
}

function handleSettle(args: string[], cwd: string, raw: boolean, now: Date): void {
  const id = positional(args, 2)[0];
  const outcome = flag(args, 'outcome');
  if (id === undefined || outcome === null || !OUTCOMES.includes(outcome)) throw new Usage(`usage: code-health settle <card-id> --outcome ${OUTCOMES.join('|')} [--reason <why>]`);
  const reg = readRegister(cwd);
  if (!reg.ok) throw new Usage(reg.reason);
  const res = settleCard(reg.register, id, outcome as Outcome, flag(args, 'reason'), now);
  if (!res.ok) throw new Usage(res.reason);
  writeRegister(cwd, reg.register);
  output({ id, outcome, status: res.card.status, approved: res.card.approved }, raw, `${id}: ${outcome}\n`);
}

function handleRules(cwd: string, raw: boolean): void {
  const gaps = ruleGaps(cwd, loadConfig(cwd));
  output({ count: gaps.length, gaps }, raw, gaps.length === 0 ? '0\n' : `${gaps.map((g) => `${g.id}\t${g.text}`).join('\n')}\n`);
}

function handleRatchet(args: string[], cwd: string, raw: boolean, now: Date): void {
  const sub = args[2];
  const cfg = healthConfig(cwd);
  const common = { now, timeoutMs: cfg.proofTimeoutMs };
  if (sub === 'list') {
    const r = readRatchets(cwd);
    if (!r.ok) throw new Usage(r.reason);
    const list = Object.values(r.file.ratchets);
    output(list, raw, list.map((x) => `${x.id}\t${x.value ?? '?'}\t${x.baseline}\t${x.class}`).join('\n'));
    return;
  }
  if (sub === 'check') {
    const res = checkRatchets(cwd, { ...common, tighten: has(args, 'tighten') });
    if (!res.ok) throw new Usage(res.reason);
    output(res.report, raw, res.report.rows.map((x) => `${x.id}\t${x.verdict}\t${x.value ?? '?'}\t${x.baseline}`).join('\n'));
    return;
  }
  if (sub === 'add') {
    const id = positional(args, 3)[0];
    const cmd = flag(args, 'cmd');
    if (id === undefined || cmd === null) throw new Usage('usage: code-health ratchet add <id> --cmd "<proof command printing a count>" [--class <class>] [--rule <rule-id>]');
    const res = addRatchet(cwd, { id, cls: flag(args, 'class') ?? 'other', proofCmd: cmd, ruleId: flag(args, 'rule'), ...common });
    if (!res.ok) throw new Usage(res.reason);
    output(res.ratchet, raw, `${id}: baseline ${res.ratchet.baseline}\n`);
    return;
  }
  if (sub === 'accept') {
    const id = positional(args, 3)[0];
    const reason = flag(args, 'reason');
    if (id === undefined || reason === null) throw new Usage('usage: code-health ratchet accept <id> --reason "<why the count rose on purpose>" [--by <who>]');
    const res = acceptRatchet(cwd, { id, reason, ...(flag(args, 'by') !== null ? { by: flag(args, 'by') as string } : {}), ...common });
    if (!res.ok) throw new Usage(res.reason);
    output(res.ratchet, raw, `${id}: baseline ${res.ratchet.baseline} (accepted: ${reason})\n`);
    return;
  }
  if (sub === 'seed') {
    const added = seedRatchets(cwd, common);
    output({ added }, raw, added.join('\n'));
    return;
  }
  throw new Usage('usage: code-health ratchet list | check [--tighten] | add <id> --cmd ... | accept <id> --reason ... | seed');
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

function routeCodeHealthCommand({ args, cwd, raw, error, _clock }: RouteOptions): void {
  const now = (): Date => new Date((_clock ?? Date).now());
  const guarded = (run: () => void) => (): void => {
    try {
      run();
    } catch (e) {
      if (e instanceof Usage) error(`code-health: ${e.message}`, ERROR_REASON.USAGE);
      else throw e;
    }
  };
  const stepOnly = (run: () => void) => guarded(() => (isCapabilityActive(CAPABILITY_ID, cwd) ? run() : disabled(raw)));
  routeHubCommandFamily({
    family: 'code-health',
    args,
    subcommands: [...SUBCOMMANDS],
    handlers: {
      findings: guarded(() => handleFindings(cwd, raw)),
      lane: stepOnly(() => handleLane(args, cwd, raw, now())),
      milestone: stepOnly(() => handleMilestone(args, cwd, raw, now())),
      ratchet: guarded(() => handleRatchet(args, cwd, raw, now())),
      rules: guarded(() => handleRules(cwd, raw)),
      settle: guarded(() => handleSettle(args, cwd, raw, now())),
      status: guarded(() => handleStatus(cwd, raw, now())),
      sync: guarded(() => handleSync(args, cwd, raw, now())),
    },
    unknownMessage: (_s: string, available: string[]) => `Unknown code-health subcommand. Available: ${available.join(', ')}`,
    error,
    cwd,
    raw,
  });
}

export { routeCodeHealthCommand };
