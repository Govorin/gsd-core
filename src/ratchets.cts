/**
 * Ratchets — one register of the project's counters that may only go down (line P of the November
 * 2026 usage review; `research-continuous-code-health.md` H3). A ratchet is a count a project can
 * reproduce with one command: `proof_cmd` prints a number (a bare integer on its last line, or
 * `{"count": N}`), the register holds the baseline that number must not exceed, and `check` says
 * whether it grew.
 *
 * Why a register and not one script per counter: the assertion ratchet (`gate-mn-assertion-ratchet`),
 * the allowlist ratchets of this repo's tests and the mn `*-ratchet` checks each keep their own file
 * and their own way to say "I accept this". Here the floor, the proof, the age and the owner's
 * "accepted on purpose, because …" sit in one file, `.planning/ratchets.json`, so a phase close can
 * read them all and a retro can see which ones never moved.
 *
 * Rules the module enforces:
 *   - The baseline only goes DOWN by itself (`tighten`, when the measured value is lower). Raising it
 *     is `accept`, and `accept` needs a reason: the history of every bump stays in the entry.
 *   - A counter that could not be measured is "unmeasured", never "unchanged" — an absent
 *     measurement is not a green one.
 *   - `check` never writes unless asked (`--tighten`): a gate that rewrites the floor it judges
 *     against can be satisfied by deleting the file.
 *
 * Severity (ADR-22's table, narrowed to the three levels a counter has): grew = `high` (blocks when
 * `code_health.ratchet_mode` is `gate`, and in autonomous goes to the owner's list instead of
 * stopping the run), unmeasured = `medium`, tightened = `info`.
 *
 * Pure of git and of the CLI: `runProof` is injected. The command layer is src/code-health-command-router.cts.
 *
 * ADR-457 build-at-publish: source in src/ratchets.cts, compiled to gsd-core/bin/lib/ratchets.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeTextAtomic } from './window-review.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');

const { planningDir } = planningWorkspaceMod;

export const RATCHETS_FILE = 'ratchets.json';
export const RATCHET_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
/** Longest history of owner bumps kept per ratchet. */
export const MAX_ACCEPTED = 20;
export const DEFAULT_PROOF_TIMEOUT_MS = 120_000;
const DAY_MS = 86_400_000;

export interface Acceptance {
  reason: string;
  by: string;
  at: string;
  from: number;
  to: number;
}

export interface Ratchet {
  id: string;
  /** The detector class the counter belongs to, or a free label (`suppression`, `as-any`, `skipped-test`). */
  class: string;
  /** Prints the count: a bare integer on its last line, or `{"count": N}`. Reproducible by the owner. */
  proof_cmd: string;
  /** The ceiling: a measured value above it is growth. */
  baseline: number;
  /** The last measured value, or null before the first measurement. */
  value: number | null;
  /** Always `down`: the register holds no counter that may grow. */
  direction: 'down';
  created_at: string;
  updated_at: string;
  measured_at: string | null;
  /** The rule of the project's registry this counter enforces, when it has one (one id for rule and counter). */
  rule_id: string | null;
  accepted: Acceptance[];
}

export interface RatchetFile {
  version: 1;
  ratchets: Record<string, Ratchet>;
}

export interface ProofRun {
  status: number | null;
  stdout: string;
  stderr: string;
  error: { code?: string } | null;
  signal: string | null;
}

export type RunProof = (command: string, cwd: string, timeoutMs: number) => ProofRun;

/** The default runner: a shell, because `proof_cmd` is a command line from the project's own `.planning`. */
export const defaultRunProof: RunProof = (command, cwd, timeoutMs) => {
  // A shell is required (pipes, `wc -l`); the value is the project's own, the same trust boundary as
  // `workflow.verify_gates`. The empty argv is the (command, args, options) overload, which keeps the
  // options object where local/require-subprocess-timeout looks for it.
  const res = spawnSync(command, [], { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: (res.error as { code?: string } | undefined) || null,
    signal: res.signal || null,
  };
};

// ─── Reading a count ─────────────────────────────────────────────────────────

/** The number a proof printed: `{"count": N}` as the whole output, else the last line that is only an integer. */
export function parseCount(stdout: string): number | null {
  const text = stdout.trim();
  if (text === '') return null;
  if (text.startsWith('{')) {
    try {
      const n = (JSON.parse(text) as { count?: unknown }).count;
      return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
    } catch {
      return null;
    }
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\s*(\d+)\s*$/.exec(lines[i] ?? '');
    if (m) return Number(m[1]);
  }
  return null;
}

export type Measurement = { ok: true; value: number } | { ok: false; reason: string };

/**
 * Run a proof. A non-zero exit is the proof's own answer when it still printed a count (`grep -c`
 * exits 1 on zero matches); only "could not run" (126/127, a spawn error, a timeout, a signal) and
 * "printed no count" are unmeasured.
 */
export function measure(proofCmd: string, cwd: string, run: RunProof, timeoutMs: number): Measurement {
  const res = run(proofCmd, cwd, timeoutMs);
  if (res.error?.code === 'ETIMEDOUT') return { ok: false, reason: 'timeout' };
  if (res.error) return { ok: false, reason: `spawn_${res.error.code ?? 'UNKNOWN'}` };
  if (res.status === null) return { ok: false, reason: `signal_${res.signal ?? 'UNKNOWN'}` };
  if (res.status === 126 || res.status === 127) return { ok: false, reason: `exit_${res.status}` };
  const value = parseCount(res.stdout);
  if (value === null) return { ok: false, reason: res.status === 0 ? 'no_count_printed' : `exit_${res.status}_no_count` };
  return { ok: true, value };
}

// ─── The file ────────────────────────────────────────────────────────────────

export function ratchetsPath(cwd: string): string {
  return path.join(planningDir(cwd), RATCHETS_FILE);
}

function isRatchet(v: unknown): v is Ratchet {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r['id'] === 'string' && RATCHET_ID_RE.test(r['id']) && typeof r['proof_cmd'] === 'string' && r['proof_cmd'].trim() !== ''
    && typeof r['baseline'] === 'number' && Number.isInteger(r['baseline']) && r['baseline'] >= 0;
}

export type ReadResult = { ok: true; file: RatchetFile; exists: boolean } | { ok: false; reason: string };

/** An absent file is an empty register; an unreadable or malformed one is a refusal, never an empty register. */
export function readRatchets(cwd: string): ReadResult {
  const file = ratchetsPath(cwd);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, file: { version: 1, ratchets: {} }, exists: false };
    return { ok: false, reason: `${RATCHETS_FILE} cannot be read: ${(e as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `${RATCHETS_FILE} is not valid JSON: ${(e as Error).message}` };
  }
  const table = parsed !== null && typeof parsed === 'object' ? (parsed as { ratchets?: unknown }).ratchets : undefined;
  if (table === null || typeof table !== 'object' || Array.isArray(table)) return { ok: false, reason: `${RATCHETS_FILE} has no "ratchets" object` };
  const ratchets: Record<string, Ratchet> = {};
  for (const [id, raw] of Object.entries(table as Record<string, unknown>)) {
    if (!isRatchet(raw) || raw.id !== id) return { ok: false, reason: `${RATCHETS_FILE}: entry "${id}" is malformed (id, proof_cmd and an integer baseline are required)` };
    ratchets[id] = {
      id,
      class: typeof raw.class === 'string' ? raw.class : 'other',
      proof_cmd: raw.proof_cmd,
      baseline: raw.baseline,
      value: typeof raw.value === 'number' ? raw.value : null,
      direction: 'down',
      created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      measured_at: typeof raw.measured_at === 'string' ? raw.measured_at : null,
      rule_id: typeof raw.rule_id === 'string' ? raw.rule_id : null,
      accepted: Array.isArray(raw.accepted) ? (raw.accepted).slice(-MAX_ACCEPTED) : [],
    };
  }
  return { ok: true, file: { version: 1, ratchets }, exists: true };
}

export function writeRatchets(cwd: string, file: RatchetFile): void {
  const sorted: Record<string, Ratchet> = {};
  for (const id of Object.keys(file.ratchets).sort()) sorted[id] = file.ratchets[id];
  writeTextAtomic(ratchetsPath(cwd), `${JSON.stringify({ version: 1, ratchets: sorted }, null, 2)}\n`);
}

// ─── Judging ─────────────────────────────────────────────────────────────────

export type Verdict = 'same' | 'grew' | 'tightened' | 'unmeasured';
export type Severity = 'high' | 'medium' | 'info';

export const VERDICT_SEVERITY: Readonly<Record<Verdict, Severity | null>> = Object.freeze({
  grew: 'high',
  unmeasured: 'medium',
  tightened: 'info',
  same: null,
});

export interface CheckRow {
  id: string;
  class: string;
  baseline: number;
  value: number | null;
  delta: number | null;
  verdict: Verdict;
  severity: Severity | null;
  /** Whole days since the ratchet was created; null when the file carries no date. */
  age_days: number | null;
  /** Set when unmeasured. */
  reason?: string;
  /** The last owner acceptance, when the baseline was raised on purpose. */
  accepted_reason?: string;
  proof_cmd: string;
}

export function judge(baseline: number, value: number | null): Verdict {
  if (value === null) return 'unmeasured';
  if (value > baseline) return 'grew';
  return value < baseline ? 'tightened' : 'same';
}

function ageDays(r: Ratchet, now: Date): number | null {
  const t = Date.parse(r.created_at);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now.getTime() - t) / DAY_MS));
}

export interface CheckOptions {
  run?: RunProof;
  now?: Date;
  timeoutMs?: number;
  /** Lower every baseline whose measured value is lower (the only way a baseline moves without an owner). */
  tighten?: boolean;
  /** Check only these ids. */
  only?: readonly string[];
}

export interface CheckReport {
  rows: CheckRow[];
  grew: string[];
  unmeasured: string[];
  tightened: string[];
  /** Written to disk (`--tighten` moved a baseline, or a measurement was recorded). */
  wrote: boolean;
}

/** Measure every ratchet and judge it. Records `value`/`measured_at`; moves a baseline only with `tighten`. */
export function checkRatchets(cwd: string, opts: CheckOptions = {}): { ok: true; report: CheckReport } | { ok: false; reason: string } {
  const read = readRatchets(cwd);
  if (!read.ok) return read;
  const run = opts.run ?? defaultRunProof;
  const now = opts.now ?? new Date();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS;
  const rows: CheckRow[] = [];
  let wrote = false;
  for (const r of Object.values(read.file.ratchets)) {
    if (opts.only !== undefined && !opts.only.includes(r.id)) continue;
    const m = measure(r.proof_cmd, cwd, run, timeoutMs);
    const value = m.ok ? m.value : null;
    const verdict = judge(r.baseline, value);
    const last = r.accepted[r.accepted.length - 1];
    rows.push({
      id: r.id,
      class: r.class,
      baseline: r.baseline,
      value,
      delta: value === null ? null : value - r.baseline,
      verdict,
      severity: VERDICT_SEVERITY[verdict],
      age_days: ageDays(r, now),
      ...(m.ok ? {} : { reason: m.reason }),
      ...(last !== undefined ? { accepted_reason: last.reason } : {}),
      proof_cmd: r.proof_cmd,
    });
    if (m.ok) {
      r.value = value;
      r.measured_at = now.toISOString();
      wrote = true;
      if (opts.tighten === true && verdict === 'tightened') {
        r.baseline = m.value;
        r.updated_at = now.toISOString();
      }
    }
  }
  if (wrote) writeRatchets(cwd, read.file);
  const ids = (v: Verdict): string[] => rows.filter((x) => x.verdict === v).map((x) => x.id);
  return { ok: true, report: { rows, grew: ids('grew'), unmeasured: ids('unmeasured'), tightened: ids('tightened'), wrote } };
}

// ─── Adding and accepting ────────────────────────────────────────────────────

export interface AddInput {
  id: string;
  cls: string;
  proofCmd: string;
  ruleId?: string | null;
  run?: RunProof;
  now?: Date;
  timeoutMs?: number;
}

/** Register a counter; its baseline is the value measured now, so it starts green and can only be defended. */
export function addRatchet(cwd: string, input: AddInput): { ok: true; ratchet: Ratchet } | { ok: false; reason: string } {
  if (!RATCHET_ID_RE.test(input.id)) return { ok: false, reason: `ratchet id must match ${RATCHET_ID_RE}, got "${input.id}"` };
  if (input.proofCmd.trim() === '') return { ok: false, reason: 'a ratchet needs a proof command: without a reproducible count the owner cannot check it' };
  const read = readRatchets(cwd);
  if (!read.ok) return read;
  if (read.file.ratchets[input.id] !== undefined) return { ok: false, reason: `ratchet "${input.id}" already exists (accept a bump with a reason, or tighten it)` };
  const now = input.now ?? new Date();
  const m = measure(input.proofCmd, cwd, input.run ?? defaultRunProof, input.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS);
  if (!m.ok) return { ok: false, reason: `the proof command did not produce a count (${m.reason}); a ratchet cannot start without a measured baseline` };
  const ratchet: Ratchet = {
    id: input.id,
    class: input.cls,
    proof_cmd: input.proofCmd,
    baseline: m.value,
    value: m.value,
    direction: 'down',
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    measured_at: now.toISOString(),
    rule_id: input.ruleId ?? null,
    accepted: [],
  };
  read.file.ratchets[input.id] = ratchet;
  writeRatchets(cwd, read.file);
  return { ok: true, ratchet };
}

export interface AcceptInput {
  id: string;
  reason: string;
  by?: string;
  run?: RunProof;
  now?: Date;
  timeoutMs?: number;
}

/**
 * The owner's "accepted on purpose": the baseline rises to the value measured now, with the reason
 * and who accepted it kept in the entry. Refused without a reason, and when there is nothing to
 * accept (the value does not exceed the baseline).
 */
export function acceptRatchet(cwd: string, input: AcceptInput): { ok: true; ratchet: Ratchet } | { ok: false; reason: string } {
  const reason = input.reason.trim();
  if (reason === '') return { ok: false, reason: 'accepting growth needs a reason: say why the count rose on purpose' };
  const read = readRatchets(cwd);
  if (!read.ok) return read;
  const r = read.file.ratchets[input.id];
  if (r === undefined) return { ok: false, reason: `no ratchet "${input.id}"` };
  const m = measure(r.proof_cmd, cwd, input.run ?? defaultRunProof, input.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS);
  if (!m.ok) return { ok: false, reason: `cannot accept what could not be measured (${m.reason})` };
  if (m.value <= r.baseline) return { ok: false, reason: `nothing to accept: ${r.id} measures ${m.value}, at or under its baseline ${r.baseline}` };
  const now = (input.now ?? new Date()).toISOString();
  r.accepted = [...r.accepted, { reason, by: input.by ?? 'owner', at: now, from: r.baseline, to: m.value }].slice(-MAX_ACCEPTED);
  r.baseline = m.value;
  r.value = m.value;
  r.updated_at = now;
  r.measured_at = now;
  writeRatchets(cwd, read.file);
  return { ok: true, ratchet: r };
}

// ─── Seed counters ───────────────────────────────────────────────────────────

const SEED_EXCLUDES = ":!node_modules :!dist :!build :!vendor :!*.d.ts :!.planning";

/**
 * The three counters every TS/JS project already has and that agents are known to feed (research H3,
 * Goodhart: the suppression IS a counter): suppression comments, `as any`, skipped tests. Plain `git
 * grep` counts, so they run anywhere git does and the owner reproduces them by hand.
 */
export const SEED_RATCHETS: ReadonlyArray<{ id: string; cls: string; proofCmd: string }> = Object.freeze([
  {
    id: 'suppressions',
    cls: 'suppression',
    proofCmd: `git grep -I -E -e "eslint-disable|@ts-ignore|@ts-expect-error|oxlint-disable" -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.cts' '*.mts' ${SEED_EXCLUDES} | wc -l`,
  },
  {
    id: 'as-any',
    cls: 'type-escape',
    proofCmd: `git grep -I -E -e "as any([^A-Za-z0-9_]|$)|: any([^A-Za-z0-9_]|$)|<any>" -- '*.ts' '*.tsx' '*.cts' '*.mts' ${SEED_EXCLUDES} | wc -l`,
  },
  {
    id: 'skipped-tests',
    cls: 'skipped-test',
    proofCmd: `git grep -I -E -e "(^|[^A-Za-z0-9_])(it|test|describe)\\.(skip|todo)([^A-Za-z0-9_]|$)|(^|[^A-Za-z0-9_])x(it|describe)\\(" -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.cjs' '*.mjs' ${SEED_EXCLUDES} | wc -l`,
  },
]);

/** Is `cwd` a TS/JS project (a `package.json` or `tsconfig.json` at its root)? */
export function isJsProject(cwd: string): boolean {
  return fs.existsSync(path.join(cwd, 'package.json')) || fs.existsSync(path.join(cwd, 'tsconfig.json'));
}

/** Register the seed counters that are not there yet. Returns the ids added; an unmeasurable seed is skipped. */
export function seedRatchets(cwd: string, opts: { run?: RunProof; now?: Date; timeoutMs?: number } = {}): string[] {
  const added: string[] = [];
  for (const s of SEED_RATCHETS) {
    const res = addRatchet(cwd, { id: s.id, cls: s.cls, proofCmd: s.proofCmd, ...opts });
    if (res.ok) added.push(s.id);
  }
  return added;
}
