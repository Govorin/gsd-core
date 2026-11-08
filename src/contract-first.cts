/**
 * Contract-first (F1, November 2026 usage review): the shapes a phase's plans share are written as
 * compiled code, approved, and frozen BEFORE the rest of the phase is planned.
 *
 * ── Why ──────────────────────────────────────────────────────────────────
 *
 * `origin = execute` for 171 of the review's 229 leaks: until an executor writes the first line of
 * code, every artifact is prose, and the executor is the one who decides what the types are — so it
 * invents them (TM-L20, GYL-L53/54, LGA-06) and a code the contract calls `ALREADY_EXISTS` goes over the
 * wire as `APPLICATION_ALREADY_EXISTS` (GYL-L27..L30, P1). DESIGN.md's `## Contracts` already names the
 * signatures that cross plan boundaries, but as text; nothing typechecks across plans.
 *
 * ── The form ─────────────────────────────────────────────────────────────
 *
 * A plan with `type: contract` (wave 0) holds only forms: types, DTOs, ports, error contracts, fakes and
 * red contract tests. It is executed first, `verify contract-gate` records that the typecheck is green
 * and the contract tests are red, and a decision approves it (`verify contract-decide`): the approving
 * commit is stamped into the plan (`contract_approved: <sha>`). Only then is the rest of the phase planned,
 * against that HEAD. From then on the files of the contract plan are frozen: `verify contract-freeze`
 * reports any change since the stamp, and a change needs an amendment, which is a decision too.
 *
 * ── The state machine (`verify contract-need`) ───────────────────────────
 *
 *   none     the phase's DESIGN.md declares no signature that crosses a plan boundary: no wave
 *   plan     it declares one and no contract plan exists: the planner writes plan 00 only
 *   execute  a contract plan exists and has no SUMMARY
 *   revise   executed, and the gate record is bad (typecheck not green, or the contract tests not red)
 *   gate     executed, and no gate record, or the contract files changed since it
 *   approve  the gate is good; the decision is missing
 *   amend    a decision rejected the contract: it must be changed and approved again
 *   done     approved
 *
 * The planner of the rest of the phase runs when the state is `none` or `done`. A workflow follows the
 * state, it does not own it, so the manual path and `/gsd-autonomous` walk the same states.
 *
 * ── Who may approve ──────────────────────────────────────────────────────
 *
 * An INTERNAL contract (ports, service errors, branded ids, props) may be approved by the pipeline
 * itself (`--by agent`) — a label, never the owner's decision: it goes on the owner's list and the
 * milestone does not close until the owner confirms or rejects it. An EXTERNAL contract (a DTO or event
 * that leaves the process, a public route, a database schema, anything with a consumer outside the
 * repo) cannot be approved by the pipeline at all: the phase waits in the owner's list. A plan with no
 * `contract_class` is external — the conservative reading, visible on the list.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioModule = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-gates.cjs is an export= CommonJS module
import verifyGates = require('./verify-gates.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-locator.cjs is an export= CommonJS module
import phaseLocatorMod = require('./phase-locator.cjs');
import { execGit } from './shell-command-projection.cjs';
import { listPhasePlans } from './gate-mn-plan-status.cjs';
import { readPlanFile } from './tool-preflight.cjs';
import { readWorkflowConfigValue } from './gate-config.cjs';
import { extractDeclaredSignatures } from './gate-mn-contract-drift.cjs';
import { globToRegExp } from './files-modified-normalize.cjs';
import { findProjectRoot } from './project-root.cjs';

const { extractFrontmatter, spliceFrontmatter } = frontmatterMod;
const { output, error, ERROR_REASON } = ioModule;
const { planningDir } = planningWorkspace;
const { listActiveAndArchivedPhaseDirs } = phaseLocatorMod;

/** The `type:` value of a contract plan. */
export const CONTRACT_PLAN_TYPE = 'contract';

/** Frontmatter keys the verbs read and write on a contract plan. */
export const CONTRACT_FIELD = Object.freeze({
  APPROVED: 'contract_approved',
  APPROVED_BY: 'contract_approved_by',
  CONFIRMED: 'contract_confirmed',
  CLASS: 'contract_class',
  REJECTED: 'contract_rejected',
  DEFERRED: 'contract_deferred',
  AMENDMENTS: 'contract_amendments',
  OPEN: 'contract_open',
  GATE_SHA: 'contract_gate_sha',
  GATE_TYPECHECK: 'contract_gate_typecheck',
  GATE_TESTS: 'contract_gate_tests',
  GATE_ACCEPTED: 'contract_gate_accepted',
} as const);

export const CONTRACT_STATE = Object.freeze({
  NONE: 'none',
  PLAN: 'plan',
  EXECUTE: 'execute',
  REVISE: 'revise',
  GATE: 'gate',
  APPROVE: 'approve',
  AMEND: 'amend',
  DONE: 'done',
} as const);
export type ContractState = (typeof CONTRACT_STATE)[keyof typeof CONTRACT_STATE];

/** Which state a phase with several contract plans reports: the one that needs attention first. */
const STATE_PRIORITY: readonly ContractState[] = [
  CONTRACT_STATE.AMEND,
  CONTRACT_STATE.EXECUTE,
  CONTRACT_STATE.REVISE,
  CONTRACT_STATE.GATE,
  CONTRACT_STATE.APPROVE,
  CONTRACT_STATE.DONE,
];

export type ContractClass = 'internal' | 'external';
export type Approver = 'owner' | 'agent';

/** Minutes the owner needs to read the diff of one contract (the review's estimate: 10 to 20). */
export const CONTRACT_REVIEW_MINUTES = 10;

/** Files listed in one answer; the true count stays beside the list. */
export const MAX_LISTED_FILES = 50;

const SHA_RE = /^[0-9a-f]{7,40}$/;

// ─── Reading plans ────────────────────────────────────────────────────────────

interface ContractPlan {
  name: string;
  file: string;
  text: string;
  fm: Record<string, unknown>;
  summarized: boolean;
}

export interface ContractPlanStatus {
  plan: string;
  state: ContractState;
  class: ContractClass;
  approved_sha: string | null;
  approved_by: Approver | null;
  /** The owner has confirmed an approval the pipeline gave (or gave it herself). */
  confirmed: boolean;
  rejected: string | null;
  deferred: string | null;
  gate: { sha: string | null; typecheck: string | null; tests: string | null; accepted: boolean; stale: boolean; ok: boolean };
  files: string[];
  detail: string;
}

export interface ContractStatus {
  state: ContractState;
  /** `external` when any plan is; `null` with no plan. */
  class: ContractClass | null;
  /** DESIGN.md declares at least one signature that crosses a plan boundary. */
  needed: boolean;
  declared_signatures: number;
  plans: ContractPlanStatus[];
  /** The phase waits for the owner (an external contract with a good gate and no decision). */
  waiting_for_owner: boolean;
  reason: string;
}

function scalarOf(fm: Record<string, unknown>, key: string): string | null {
  const v = Object.prototype.hasOwnProperty.call(fm, key) ? fm[key] : undefined;
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

function listOf(fm: Record<string, unknown>, key: string): string[] {
  const v = Object.prototype.hasOwnProperty.call(fm, key) ? fm[key] : undefined;
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  return raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().replace(/^\.\//, ''));
}

function headSha(root: string): string | null {
  const r = execGit(['rev-parse', 'HEAD'], { cwd: root });
  return r.exitCode === 0 && SHA_RE.test(r.stdout) ? r.stdout : null;
}

function isCommit(root: string, sha: string): boolean {
  if (!SHA_RE.test(sha)) return false;
  return execGit(['cat-file', '-e', `${sha}^{commit}`], { cwd: root }).exitCode === 0;
}

/** Files changed between `sha` and HEAD, or `null` when git cannot say. */
function changedSince(root: string, sha: string): string[] | null {
  if (!isCommit(root, sha)) return null;
  const r = execGit(['diff', '--name-only', '-z', sha, 'HEAD', '--'], { cwd: root, trim: false, maxBuffer: 64 * 1024 * 1024 });
  if (r.exitCode !== 0) return null;
  return r.stdout.split('\0').filter((f) => f !== '');
}

function entryMatcher(entry: string): (file: string) => boolean {
  const e = entry.trim().replace(/^\.\//, '');
  if (/[*?]/.test(e)) {
    const re = globToRegExp(e);
    return (f) => re.test(f);
  }
  const dir = e.endsWith('/') ? e : `${e}/`;
  return (f) => f === e || f.startsWith(dir);
}

function matchesAny(file: string, entries: readonly string[]): boolean {
  return entries.some((e) => entryMatcher(e)(file));
}

function configList(root: string, key: string): string[] {
  const r = readWorkflowConfigValue(root, key);
  if (!r.found || !Array.isArray(r.value)) return [];
  return r.value.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
}

function configString(root: string, key: string): string | null {
  const r = readWorkflowConfigValue(root, key);
  return r.found && typeof r.value === 'string' && r.value.trim() !== '' ? r.value.trim() : null;
}

/** The plans of a phase that are contract plans (not superseded), with their text. */
function loadContractPlans(phaseDir: string): ContractPlan[] | { unreadable: string } {
  const listed = listPhasePlans(phaseDir);
  if ('unreadable' in listed) return { unreadable: listed.unreadable };
  const out: ContractPlan[] = [];
  for (const name of listed.plans) {
    const file = path.join(phaseDir, name);
    const read = readPlanFile(file);
    if (!read.ok) continue;
    let fm: Record<string, unknown>;
    try {
      fm = extractFrontmatter(read.content);
    } catch {
      continue;
    }
    if (scalarOf(fm, 'type') !== CONTRACT_PLAN_TYPE) continue;
    if (scalarOf(fm, 'status') === 'superseded') continue;
    out.push({ name, file, text: read.content, fm, summarized: !listed.unsummarized.has(name) });
  }
  return out;
}

// ─── Status ──────────────────────────────────────────────────────────────────

/** The class of a contract plan: `internal` only when it says so and no file sits on an external path. */
export function classOf(root: string, plan: Pick<ContractPlan, 'fm'>): ContractClass {
  if (scalarOf(plan.fm, CONTRACT_FIELD.CLASS) !== 'internal') return 'external';
  const external = configList(root, 'contract.external_paths');
  return listOf(plan.fm, 'files_modified').some((f) => matchesAny(f, external)) ? 'external' : 'internal';
}

/** The files a contract plan freezes: its `files_modified`, minus `contract_open`. */
function frozenEntries(plan: Pick<ContractPlan, 'fm'>): { frozen: string[]; open: string[] } {
  return { frozen: listOf(plan.fm, 'files_modified'), open: listOf(plan.fm, CONTRACT_FIELD.OPEN) };
}

function frozenChanges(plan: ContractPlan, changed: readonly string[]): string[] {
  const { frozen, open } = frozenEntries(plan);
  return changed.filter((f) => matchesAny(f, frozen) && !matchesAny(f, open));
}

function judgePlan(root: string, plan: ContractPlan): ContractPlanStatus {
  const fm = plan.fm;
  const approvedSha = scalarOf(fm, CONTRACT_FIELD.APPROVED);
  const by = scalarOf(fm, CONTRACT_FIELD.APPROVED_BY);
  const approvedBy: Approver | null = by === 'owner' || by === 'agent' ? by : null;
  const confirmed = approvedBy === 'owner' || scalarOf(fm, CONTRACT_FIELD.CONFIRMED) === 'owner';
  const rejected = scalarOf(fm, CONTRACT_FIELD.REJECTED);
  const deferred = scalarOf(fm, CONTRACT_FIELD.DEFERRED);
  const gateSha = scalarOf(fm, CONTRACT_FIELD.GATE_SHA);
  const typecheck = scalarOf(fm, CONTRACT_FIELD.GATE_TYPECHECK);
  const tests = scalarOf(fm, CONTRACT_FIELD.GATE_TESTS);
  const accepted = scalarOf(fm, CONTRACT_FIELD.GATE_ACCEPTED) === 'unmeasured';
  const { frozen, open } = frozenEntries(plan);

  // A gate record is about the files it saw: when they changed since, it describes a tree that is gone.
  let stale = false;
  if (gateSha !== null) {
    const changed = changedSince(root, gateSha);
    stale = changed === null || frozenChanges(plan, changed).length > 0;
  }
  const measured = typecheck === 'pass' && tests === 'red';
  const gateOk = gateSha !== null && !stale && measured;

  let state: ContractState;
  let detail: string;
  if (rejected !== null) {
    state = CONTRACT_STATE.AMEND;
    detail = `rejected: ${rejected}`;
  } else if (approvedSha !== null) {
    state = CONTRACT_STATE.DONE;
    detail = `approved at ${approvedSha.slice(0, 9)} by ${approvedBy ?? 'unknown'}`;
  } else if (!plan.summarized) {
    state = CONTRACT_STATE.EXECUTE;
    detail = 'the contract plan has no SUMMARY yet';
  } else if (gateSha === null || stale) {
    state = CONTRACT_STATE.GATE;
    detail = gateSha === null ? 'no gate record' : 'the contract files changed since the gate record';
  } else if (!gateOk) {
    state = CONTRACT_STATE.REVISE;
    detail = typecheck !== 'pass'
      ? `typecheck did not pass (${typecheck ?? 'not run'})`
      : tests === 'green'
        ? 'the contract tests are green: a contract with nothing red tests nothing'
        : `the contract tests were not measured (${tests ?? 'not run'})`;
  } else {
    state = CONTRACT_STATE.APPROVE;
    detail = 'typecheck green, contract tests red: waiting for a decision';
  }

  return {
    plan: plan.name,
    state,
    class: classOf(root, plan),
    approved_sha: approvedSha,
    approved_by: approvedBy,
    confirmed,
    rejected,
    deferred,
    gate: { sha: gateSha, typecheck, tests, accepted, stale, ok: gateOk },
    files: [...frozen, ...open.map((o) => `(open) ${o}`)].slice(0, MAX_LISTED_FILES),
    detail,
  };
}

/** The signatures DESIGN.md declares as crossing a plan boundary (none when it has no DESIGN.md). */
export function declaredSignatureCount(phaseDir: string): number {
  let names: string[];
  try {
    names = fs.readdirSync(phaseDir).filter((n) => n.endsWith('-DESIGN.md'));
  } catch {
    return 0;
  }
  if (names.length === 0) return 0;
  try {
    return extractDeclaredSignatures(fs.readFileSync(path.join(phaseDir, names.sort()[0] ?? ''), 'utf8')).length;
  } catch {
    return 0;
  }
}

/** Where a phase is on the way to an approved contract. Reads the plans, DESIGN.md and git; writes nothing. */
export function contractStatus(root: string, phaseDir: string): ContractStatus | { unreadable: string } {
  const plans = loadContractPlans(phaseDir);
  if ('unreadable' in plans) return plans;
  const declared = declaredSignatureCount(phaseDir);
  if (plans.length === 0) {
    const needed = declared > 0;
    return {
      state: needed ? CONTRACT_STATE.PLAN : CONTRACT_STATE.NONE,
      class: null,
      needed,
      declared_signatures: declared,
      plans: [],
      waiting_for_owner: false,
      reason: needed
        ? `DESIGN.md declares ${declared} signature(s) that cross a plan boundary and no contract plan exists`
        : 'DESIGN.md declares no signature that crosses a plan boundary: no contract wave',
    };
  }
  const judged = plans.map((p) => judgePlan(root, p));
  const state = STATE_PRIORITY.find((s) => judged.some((j) => j.state === s)) ?? CONTRACT_STATE.DONE;
  const klass: ContractClass = judged.some((j) => j.class === 'external') ? 'external' : 'internal';
  const first = judged.find((j) => j.state === state);
  return {
    state,
    class: klass,
    needed: true,
    declared_signatures: declared,
    plans: judged,
    waiting_for_owner: judged.some((j) => j.state === CONTRACT_STATE.APPROVE && j.class === 'external'),
    reason: first === undefined ? '' : `${first.plan}: ${first.detail}`,
  };
}

// ─── The owner's list ────────────────────────────────────────────────────────

export interface ContractDecision {
  phase: string;
  plan: string;
  /** `external-pending`: the phase waits for the owner. `agent-approved`: the pipeline approved it, the owner has not. */
  kind: 'external-pending' | 'agent-approved';
  class: ContractClass;
  command: string;
}

/**
 * What waits on the owner among the active phases' contracts. A deferred item carries its reason and
 * is not waiting; a rejected one is already decided (it is a gap of its phase, not the owner's).
 */
export function listContractDecisions(cwd: string): ContractDecision[] {
  const root = findProjectRoot(cwd);
  let targets: Array<{ dir: string; fullPath: string; milestone?: string }>;
  try {
    targets = listActiveAndArchivedPhaseDirs(planningDir(cwd), cwd).targets;
  } catch {
    return [];
  }
  const out: ContractDecision[] = [];
  for (const t of targets) {
    if (t.milestone !== undefined) continue;
    const status = contractStatus(root, t.fullPath);
    if ('unreadable' in status) continue;
    for (const p of status.plans) {
      if (p.deferred !== null || p.rejected !== null) continue;
      if (p.state === CONTRACT_STATE.APPROVE && p.class === 'external') {
        out.push({ phase: t.dir, plan: p.plan, kind: 'external-pending', class: p.class, command: decideCommand(t.dir, p.plan, 'approve') });
      } else if (p.state === CONTRACT_STATE.DONE && p.approved_by === 'agent' && !p.confirmed) {
        out.push({ phase: t.dir, plan: p.plan, kind: 'agent-approved', class: p.class, command: decideCommand(t.dir, p.plan, 'approve') });
      }
    }
  }
  return out;
}

function decideCommand(phase: string, plan: string, decision: string): string {
  return `gsd_run verify contract-decide ${JSON.stringify(phase)} --plan ${plan} --decision ${decision} --by owner`;
}

/** Why `phase complete` must refuse this phase, or `null`. Only a phase that HAS a contract plan is judged. */
export function contractCompletionRefusal(root: string, phaseDir: string): string | null {
  const status = contractStatus(root, phaseDir);
  if ('unreadable' in status) return null;
  for (const p of status.plans) {
    if (p.rejected !== null) return `contract plan ${p.plan} was rejected (${p.rejected}); amend it and approve it again (verify contract-decide)`;
    if (p.approved_sha === null) {
      return `contract plan ${p.plan} has no contract_approved: ${p.detail}. Run verify contract-need --phase <N> and follow its state`;
    }
    if (p.approved_by === 'agent' && p.class === 'external') {
      return `contract plan ${p.plan} is external and was approved by the pipeline: only the owner approves a contract with a consumer outside the repo`;
    }
  }
  return null;
}

// ─── Arguments ───────────────────────────────────────────────────────────────

interface Args {
  phaseDir?: string;
  phase?: string;
  plan?: string;
  decision?: string;
  by?: string;
  reason?: string;
  acceptUnmeasured: boolean;
  force: boolean;
  problem?: string;
}

const VALUE_FLAGS = new Set(['--phase', '--plan', '--decision', '--by', '--reason']);

/** `[<phase-dir>] [--phase <N>] [--plan <file>] [--decision <d>] [--by owner|agent] [--reason <text>]`, `--flag=value` too. */
export function parseContractArgs(args: readonly string[]): Args {
  const parsed: Args = { acceptUnmeasured: false, force: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (VALUE_FLAGS.has(flag)) {
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined || value === '' || (eq === -1 && value.startsWith('--'))) return { ...parsed, problem: `${flag} needs a value` };
      if (flag === '--phase') parsed.phase = value;
      else if (flag === '--plan') parsed.plan = value;
      else if (flag === '--decision') parsed.decision = value;
      else if (flag === '--by') parsed.by = value;
      else parsed.reason = value;
    } else if (flag === '--accept-unmeasured') {
      parsed.acceptUnmeasured = true;
    } else if (flag === '--force') {
      parsed.force = true;
    } else if (!arg.startsWith('-') && parsed.phaseDir === undefined) {
      parsed.phaseDir = arg;
    } else {
      return { ...parsed, problem: `unknown argument ${arg}` };
    }
  }
  return parsed;
}

function resolvePhase(cwd: string, parsed: Args, usage: string): { ok: true; phaseDir: string; root: string } | { ok: false; message: string } {
  const target = verifyGates.resolveRecorderPhase(cwd, parsed.phaseDir, parsed.phase, usage);
  if (!target.ok) return { ok: false, message: 'usage' in target ? target.usage.message : 'phase not found' };
  return { ok: true, phaseDir: target.phaseDir, root: findProjectRoot(cwd) };
}

function planDisplay(phaseDir: string): string {
  return path.basename(phaseDir);
}

// ─── Writing ─────────────────────────────────────────────────────────────────

/** Set (or, with `null`, remove) frontmatter keys of one plan file. Returns the new text. */
function writeFields(plan: ContractPlan, updates: Record<string, string | string[] | null>): void {
  const fm = extractFrontmatter(plan.text, plan.file) as Record<string, unknown>;
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) delete fm[key];
    else fm[key] = value;
  }
  const next = spliceFrontmatter(plan.text, fm as never);
  fs.writeFileSync(plan.file, next);
  plan.text = next;
  plan.fm = extractFrontmatter(next, plan.file);
}

/** DESIGN.md says "the code is the contract now": the text-comparing drift gate steps aside. */
function supersedeDesignContracts(phaseDir: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(phaseDir).filter((n) => n.endsWith('-DESIGN.md')).sort();
  } catch {
    return null;
  }
  const name = names[0];
  if (name === undefined) return null;
  const file = path.join(phaseDir, name);
  const text = fs.readFileSync(file, 'utf8');
  if (/^contracts_superseded:\s*true\s*$/m.test(text)) return null;
  const fm = extractFrontmatter(text, file) as Record<string, unknown>;
  fm['contracts_superseded'] = 'true';
  fs.writeFileSync(file, spliceFrontmatter(text, fm as never));
  return name;
}

// ─── Verbs ───────────────────────────────────────────────────────────────────

function refuse(raw: boolean, verb: string, refusal: string, message: string, extra: Record<string, unknown> = {}): void {
  output({ ok: false, decision: 'skip', refusal, message: `${verb}: ${message}`, ...extra }, raw);
}

/**
 * `verify contract-need --phase <N>`: where the phase is on the way to an approved contract. Read-only,
 * exit 0. The `drift`-style stage answer (`decision`, `message`) lets it sit at `plan:pre` as the
 * capability's step; the planning workflow reads `state` and follows it.
 */
export function cmdVerifyContractNeed(cwd: string, args: readonly string[], raw: boolean): void {
  const usage = 'Usage: verify contract-need <phase-dir> | --phase <N>';
  const parsed = parseContractArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = resolvePhase(cwd, parsed, usage);
  if (!target.ok) return refuse(raw, 'contract-need', 'phase_not_found', target.message);
  const status = contractStatus(target.root, target.phaseDir);
  if ('unreadable' in status) return refuse(raw, 'contract-need', 'unreadable', status.unreadable);
  const quiet = status.state === CONTRACT_STATE.NONE || status.state === CONTRACT_STATE.DONE;
  output(
    {
      ok: true,
      phase_dir: target.phaseDir,
      ...status,
      decision: quiet ? 'skip' : 'suggest',
      message: quiet ? null : `contract-first (${planDisplay(target.phaseDir)}): ${status.state} — ${status.reason}`,
    },
    raw,
  );
}

type GateRunner = typeof verifyGates.runGates;

export interface ContractGateOptions {
  runner?: Parameters<GateRunner>[0]['runner'];
}

/**
 * `verify contract-gate --phase <N>`: run the typecheck and the contract tests and record what they
 * returned into the contract plan. The typecheck must pass and the contract tests must FAIL — a
 * contract whose tests are green tests nothing. Commands: `contract.gate.typecheck` (else the
 * `typecheck` check of `workflow.verify_gates`) and `contract.gate.tests`. A command that could not run
 * is "not measured", never a pass. Exit 0 whatever the news: it records, `contract-decide` judges.
 */
export function cmdVerifyContractGate(cwd: string, args: readonly string[], raw: boolean, options: ContractGateOptions = {}): void {
  const usage = 'Usage: verify contract-gate <phase-dir> | --phase <N>';
  const parsed = parseContractArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = resolvePhase(cwd, parsed, usage);
  if (!target.ok) return refuse(raw, 'contract-gate', 'phase_not_found', target.message);
  const plans = loadContractPlans(target.phaseDir);
  if ('unreadable' in plans) return refuse(raw, 'contract-gate', 'unreadable', plans.unreadable);
  const head = headSha(target.root);
  if (head === null) return refuse(raw, 'contract-gate', 'no_head', 'git has no HEAD commit to record the gate against');

  const gateTargets = plans.filter((p) => p.summarized && (parsed.plan === undefined || p.name === parsed.plan));
  if (gateTargets.length === 0) {
    return refuse(raw, 'contract-gate', 'nothing_to_gate', 'no executed contract plan in this phase (a contract plan is gated once it has a SUMMARY)');
  }

  const typecheckCommand = configString(target.root, 'contract.gate.typecheck') ?? verifiedGatesCommand(target.root, 'typecheck');
  const testsCommand = configString(target.root, 'contract.gate.tests');
  const checks = [
    ...(typecheckCommand !== null ? [{ name: 'typecheck', command: typecheckCommand }] : []),
    ...(testsCommand !== null ? [{ name: 'tests', command: testsCommand }] : []),
  ];
  const results = checks.length === 0 ? [] : verifyGates.runGates({ cwd: target.root, phaseDir: target.phaseDir, checks, ...(options.runner ? { runner: options.runner } : {}) });
  const byName = new Map(results.map((r) => [r.name, r]));
  const typecheck = byName.get('typecheck');
  const tests = byName.get('tests');
  const typecheckOutcome = typecheck === undefined ? 'unconfigured' : typecheck.status === 'pass' ? 'pass' : typecheck.status === 'fail' ? 'fail' : 'unmeasured';
  const testsOutcome = tests === undefined ? 'unconfigured' : tests.status === 'fail' ? 'red' : tests.status === 'pass' ? 'green' : 'unmeasured';

  const recorded: Array<{ plan: string; typecheck: string; tests: string }> = [];
  for (const plan of gateTargets) {
    writeFields(plan, {
      [CONTRACT_FIELD.GATE_SHA]: head,
      [CONTRACT_FIELD.GATE_TYPECHECK]: typecheckOutcome,
      [CONTRACT_FIELD.GATE_TESTS]: testsOutcome,
      [CONTRACT_FIELD.GATE_ACCEPTED]: null,
    });
    recorded.push({ plan: plan.name, typecheck: typecheckOutcome, tests: testsOutcome });
  }
  const status = contractStatus(target.root, target.phaseDir);
  const problems: string[] = [];
  if (typecheckOutcome !== 'pass') problems.push(`typecheck: ${typecheckOutcome}${typecheck?.cause ? ` (${typecheck.cause})` : ''}`);
  if (testsOutcome !== 'red') problems.push(`contract tests: ${testsOutcome}`);
  output(
    {
      ok: true,
      phase_dir: target.phaseDir,
      sha: head,
      commands: { typecheck: typecheckCommand, tests: testsCommand },
      recorded,
      state: 'unreadable' in status ? null : status.state,
      decision: problems.length === 0 ? 'skip' : 'suggest',
      message: problems.length === 0
        ? null
        : `contract-gate: ${problems.join('; ')}. The contract is not ready for a decision: fix it (the typecheck must pass and the contract tests must fail), or set contract.gate.typecheck / contract.gate.tests.`,
    },
    raw,
  );
}

function verifiedGatesCommand(root: string, name: string): string | null {
  const r = readWorkflowConfigValue(root, 'workflow.verify_gates');
  if (!r.found || r.value === null || typeof r.value !== 'object' || Array.isArray(r.value)) return null;
  const v = (r.value as Record<string, unknown>)[name];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

const DECISIONS = ['approve', 'amend', 'reject', 'defer'] as const;
type Decision = (typeof DECISIONS)[number];

/**
 * `verify contract-decide <phase> --decision approve|amend|reject|defer --by owner|agent [--reason <t>]
 * [--plan <file>] [--accept-unmeasured]`. The one writer of the decision fields.
 *
 *   approve  state `approve`: stamp HEAD into `contract_approved`; state `done` and an agent approval:
 *            the owner's confirmation (refused when frozen files changed since: that is an amendment).
 *   amend    a change to a frozen file, with a reason: re-stamp HEAD and log the amendment.
 *   reject   with a reason: the phase cannot complete until the contract is amended.
 *   defer    with a reason: an unconfirmed agent approval is set aside for the milestone close.
 *
 * `--by agent` is refused for an external contract, and never accepts an unmeasured gate.
 */
export function cmdVerifyContractDecide(cwd: string, args: readonly string[], raw: boolean): void {
  const usage = 'Usage: verify contract-decide <phase-dir> | --phase <N> --decision approve|amend|reject|defer --by owner|agent [--reason <text>] [--plan <file>] [--accept-unmeasured]';
  const parsed = parseContractArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const decision = parsed.decision as Decision | undefined;
  if (decision === undefined || !DECISIONS.includes(decision)) {
    error(`--decision must be one of ${DECISIONS.join(', ')} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_decision' });
    return;
  }
  const by = parsed.by;
  if (by !== 'owner' && by !== 'agent') {
    error(`--by must be owner or agent — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_approver' });
    return;
  }
  if (decision !== 'approve' && (parsed.reason === undefined || parsed.reason.trim() === '')) {
    error(`--decision ${decision} needs --reason — ${usage}`, ERROR_REASON.USAGE, { refusal: 'reason_required' });
    return;
  }
  const target = resolvePhase(cwd, parsed, usage);
  if (!target.ok) return refuse(raw, 'contract-decide', 'phase_not_found', target.message);
  const plans = loadContractPlans(target.phaseDir);
  if ('unreadable' in plans) return refuse(raw, 'contract-decide', 'unreadable', plans.unreadable);
  if (plans.length === 0) return refuse(raw, 'contract-decide', 'no_contract_plan', 'this phase has no contract plan');
  const head = headSha(target.root);
  if (head === null) return refuse(raw, 'contract-decide', 'no_head', 'git has no HEAD commit to stamp');

  const candidates = parsed.plan === undefined ? plans : plans.filter((p) => p.name === parsed.plan);
  if (candidates.length === 0) return refuse(raw, 'contract-decide', 'unknown_plan', `no contract plan named ${parsed.plan ?? ''}`);
  const judged = candidates.map((p) => ({ plan: p, status: judgePlan(target.root, p) }));
  /** The owner may approve a gate that could not be measured, never one that ran and said no. */
  const acceptable = (s: ContractPlanStatus): boolean =>
    parsed.acceptUnmeasured && by === 'owner' && s.state === CONTRACT_STATE.REVISE
    && s.gate.typecheck !== 'fail' && s.gate.tests !== 'green' && !s.gate.stale;
  const pick = judged.find((j) => {
    switch (decision) {
      case 'approve': return j.status.state === CONTRACT_STATE.APPROVE || j.status.state === CONTRACT_STATE.DONE || acceptable(j.status);
      case 'amend': return j.status.state === CONTRACT_STATE.DONE || j.status.state === CONTRACT_STATE.AMEND;
      default: return true;
    }
  });
  if (pick === undefined) {
    const first = judged[0]?.status;
    return refuse(raw, 'contract-decide', 'not_ready', `no contract plan is ready for ${decision}${first ? ` (${first.plan}: ${first.state} — ${first.detail})` : ''}`);
  }
  const { plan, status } = pick;

  if (by === 'agent' && status.class === 'external' && decision !== 'reject') {
    return refuse(raw, 'contract-decide', 'external_needs_owner', `${plan.name} is an external contract (a consumer outside the repo): only the owner ${decision}s it. The phase waits in the owner's list.`, { class: 'external' });
  }

  const written: string[] = [];
  const reportFile = (name: string): void => {
    if (!written.includes(name)) written.push(name);
  };
  reportFile(path.relative(target.root, plan.file).split(path.sep).join('/'));

  if (decision === 'approve') {
    if (status.state === CONTRACT_STATE.DONE) {
      if (by !== 'owner' || status.approved_by !== 'agent' || status.confirmed) {
        return refuse(raw, 'contract-decide', 'already_approved', `${plan.name} is already approved by ${status.approved_by ?? 'unknown'}`);
      }
      const since = status.approved_sha === null ? null : changedSince(target.root, status.approved_sha);
      const moved = since === null ? ['(git could not compare)'] : frozenChanges(plan, since);
      if (moved.length > 0) {
        return refuse(raw, 'contract-decide', 'frozen_files_changed', `${plan.name}: frozen files changed since the approval (${moved.slice(0, 5).join(', ')}): confirm the change with --decision amend --reason`, { changed: moved.slice(0, MAX_LISTED_FILES) });
      }
      writeFields(plan, { [CONTRACT_FIELD.CONFIRMED]: 'owner', [CONTRACT_FIELD.DEFERRED]: null });
    } else {
      if (status.state === CONTRACT_STATE.REVISE) writeFields(plan, { [CONTRACT_FIELD.GATE_ACCEPTED]: 'unmeasured' });
      writeFields(plan, {
        [CONTRACT_FIELD.APPROVED]: head,
        [CONTRACT_FIELD.APPROVED_BY]: by,
        [CONTRACT_FIELD.CONFIRMED]: by === 'owner' ? 'owner' : null,
        [CONTRACT_FIELD.REJECTED]: null,
        [CONTRACT_FIELD.DEFERRED]: null,
      });
      const design = supersedeDesignContracts(target.phaseDir);
      if (design !== null) reportFile(path.relative(target.root, path.join(target.phaseDir, design)).split(path.sep).join('/'));
    }
  } else if (decision === 'amend') {
    if (status.state !== CONTRACT_STATE.DONE && status.state !== CONTRACT_STATE.AMEND) {
      return refuse(raw, 'contract-decide', 'not_approved', `${plan.name} has no approval to amend (state ${status.state})`);
    }
    // The change is judged by a gate taken after it: a stale record describes the contract as it was.
    if (status.gate.sha === null || status.gate.stale || status.gate.typecheck !== 'pass') {
      return refuse(raw, 'contract-decide', 'amend_needs_gate', `${plan.name}: an amendment needs a gate record taken after the change with a green typecheck (run verify contract-gate); now: ${status.gate.sha === null ? 'no record' : status.gate.stale ? 'the record is stale' : `typecheck ${status.gate.typecheck ?? 'not run'}`}`);
    }
    const log = listOf(plan.fm, CONTRACT_FIELD.AMENDMENTS);
    writeFields(plan, {
      [CONTRACT_FIELD.APPROVED]: head,
      [CONTRACT_FIELD.APPROVED_BY]: by,
      [CONTRACT_FIELD.CONFIRMED]: by === 'owner' ? 'owner' : null,
      [CONTRACT_FIELD.REJECTED]: null,
      [CONTRACT_FIELD.AMENDMENTS]: [...log, `${head.slice(0, 9)} ${by}: ${(parsed.reason ?? '').trim().replace(/\s+/g, ' ')}`],
    });
  } else if (decision === 'reject') {
    writeFields(plan, { [CONTRACT_FIELD.REJECTED]: (parsed.reason ?? '').trim().replace(/\s+/g, ' ') });
  } else {
    if (status.approved_by !== 'agent' || status.confirmed) {
      return refuse(raw, 'contract-decide', 'nothing_to_defer', `${plan.name}: only an agent approval the owner has not confirmed can be deferred`);
    }
    writeFields(plan, { [CONTRACT_FIELD.DEFERRED]: (parsed.reason ?? '').trim().replace(/\s+/g, ' ') });
  }

  const after = contractStatus(target.root, target.phaseDir);
  const planAfter = 'unreadable' in after ? null : after.plans.find((p) => p.plan === plan.name) ?? null;
  output(
    {
      ok: true,
      decision: 'skip',
      applied: decision,
      by,
      plan: plan.name,
      state: planAfter?.state ?? null,
      approved_sha: planAfter?.approved_sha ?? null,
      files: written,
      message: `contract-decide: ${decision} recorded for ${plan.name}. Commit ${written.join(' ')} (docs commit) so the record travels with the phase.`,
    },
    raw,
  );
}

export interface FreezeFinding {
  plan: string;
  kind: 'changed' | 'outside-layer';
  /** The first `MAX_LISTED_FILES`; `total` is the true count. */
  files: string[];
  total: number;
  approved_sha: string | null;
}

export interface FreezeResult {
  findings: FreezeFinding[];
  checked_plans: number;
  unreadable: string | null;
}

/**
 * The frozen files of every approved contract plan that changed since its approval, and the files of a
 * contract plan that lie outside `contract.paths` (the layers a contract may touch, when the project
 * names them). An unapproved contract has nothing frozen yet.
 */
export function analyzeContractFreeze(root: string, phaseDir: string): FreezeResult {
  const plans = loadContractPlans(phaseDir);
  if ('unreadable' in plans) return { findings: [], checked_plans: 0, unreadable: plans.unreadable };
  const layers = configList(root, 'contract.paths');
  const findings: FreezeFinding[] = [];
  let checked = 0;
  for (const plan of plans) {
    const sha = scalarOf(plan.fm, CONTRACT_FIELD.APPROVED);
    if (layers.length > 0) {
      const outside = listOf(plan.fm, 'files_modified').filter((f) => !/[*?]/.test(f) && !matchesAny(f, layers));
      if (outside.length > 0) findings.push({ plan: plan.name, kind: 'outside-layer', files: outside.slice(0, MAX_LISTED_FILES), total: outside.length, approved_sha: sha });
    }
    if (sha === null) continue;
    checked++;
    const changed = changedSince(root, sha);
    if (changed === null) {
      return { findings, checked_plans: checked, unreadable: `git could not compare ${plan.name}'s approval ${sha.slice(0, 9)} with HEAD` };
    }
    const moved = frozenChanges(plan, changed);
    if (moved.length > 0) findings.push({ plan: plan.name, kind: 'changed', files: moved.slice(0, MAX_LISTED_FILES), total: moved.length, approved_sha: sha });
  }
  return { findings, checked_plans: checked, unreadable: null };
}

/** `phaseCliArg` is the phase as a command takes it: `--phase 7` or a quoted directory. */
export function describeFreezeFindings(findings: readonly FreezeFinding[], phaseCliArg: string): string {
  const lines = findings.map((f) => f.kind === 'changed'
    ? `  ${f.plan}: ${f.total} frozen file(s) changed since ${(f.approved_sha ?? '').slice(0, 9)}: ${f.files.slice(0, 5).join(', ')}${f.total > 5 ? ', ...' : ''}`
    : `  ${f.plan}: ${f.total} file(s) outside contract.paths: ${f.files.slice(0, 5).join(', ')}${f.total > 5 ? ', ...' : ''}`);
  return `contract-freeze: ${findings.length} finding(s)\n${lines.join('\n')}\n` +
    `A frozen contract changes only by an amendment that is a decision: gsd_run verify contract-decide ${phaseCliArg} --decision amend --by owner|agent --reason "<why>" ` +
    '(an external contract: the owner), or revert the change. A contract plan touches only the contract layers.';
}

/** `verify contract-freeze --phase <N>`: the same analysis the wave-post gate runs, for a person. Read-only. */
export function cmdVerifyContractFreeze(cwd: string, args: readonly string[], raw: boolean): void {
  const usage = 'Usage: verify contract-freeze <phase-dir> | --phase <N>';
  const parsed = parseContractArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = resolvePhase(cwd, parsed, usage);
  if (!target.ok) return refuse(raw, 'contract-freeze', 'phase_not_found', target.message);
  const result = analyzeContractFreeze(target.root, target.phaseDir);
  output(
    {
      ok: result.unreadable === null,
      phase_dir: target.phaseDir,
      checked_plans: result.checked_plans,
      findings: result.findings,
      unreadable: result.unreadable,
      decision: result.findings.length === 0 && result.unreadable === null ? 'skip' : 'suggest',
      message: result.unreadable !== null
        ? `contract-freeze: ${result.unreadable}`
        : result.findings.length === 0 ? null : describeFreezeFindings(result.findings, parsed.phase !== undefined ? `--phase ${parsed.phase}` : JSON.stringify(parsed.phaseDir ?? target.phaseDir)),
    },
    raw,
  );
}
