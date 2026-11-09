/**
 * `gsd_run verify wave-preflight --phase <N> [--wave <N>]` — before the agents of a wave are
 * spawned: is there room for them, are their worktrees equipped, is a git lock left over?
 *
 * Three things took whole waves down in the measured window (30 days, six projects, 2119
 * transcripts), and nothing checked for any of them before the spawn:
 *   - the disk filled (ENOSPC, five independent cases; the last one was parallel agents plus a full
 *     test run on a volume with 10 GB free, and 403 leaked `gsd-*` directories);
 *   - ten executors of one wave started in worktrees with no `node_modules` and each discovered it
 *     by failing (`Cannot find module 'vite'`), plus three planning phases that hit the same;
 *   - a `.git/index.lock` left by a crashed git (live ones are waited out by `execGit`, see
 *     `src/git-lock-retry.cts`; only a stale one is a finding).
 * Ports, databases, memory and timeouts were measured too and did not meet the bar for a guard.
 *
 * It is the `execute:wave:pre` step of `mn-verify-gate` (on by default, `workflow.wave_preflight`),
 * so `/gsd-execute-phase` and `/gsd-autonomous` reach it through the same step dispatch with no
 * command to remember. Advisory, ADR-22 severity: findings are `needs-acknowledgement` (act on them
 * before the spawn) or `INFO`; it exits 0 and decides nothing silently. What it adds to a plain
 * warning is `recommended_parallelism`: when the volume holds fewer agents than the wave has, the
 * message tells the orchestrator how many to run at once, and when it holds none it says STOP and
 * what to free, so an autonomous run stops with a reason instead of ENOSPC halfway through a wave.
 *
 * It never deletes anything. A stale lock, a leaked temp directory or a looping `node_modules` link
 * is named with the exact command and left to the operator: removing a file another process may
 * own is not this check's call.
 *
 * What it measures, per wave:
 *   - free bytes on the project volume and on the temp volume against
 *     `reserve + agents * per-agent` (one count per device when both are on the same one);
 *   - the project's key package (`workflow.wave_preflight_probe_package`, else the first of a
 *     short list of runners/compilers the project depends on) resolving from the checkout and from
 *     every existing agent worktree, and `node_modules/node_modules` (the self-referencing link a
 *     second `ln -s` creates, which makes `npm ls` report every dependency UNMET);
 *   - whether worktree provisioning is on (`workflow.worktree_provision`), because a worktree the
 *     harness creates without it is born without dependencies;
 *   - index locks older than `workflow.wave_preflight_lock_stale_seconds`, and `gsd-*` temp
 *     directories older than a day.
 *
 * All probes are injectable (`WavePreflightDeps`), so the arms are tested without filling a disk.
 */

import fs from 'node:fs';
import os from 'node:os';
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
import { readWorkflowConfigValue } from './gate-config.cjs';
import { findProjectRoot } from './project-root.cjs';
import { waveOf } from './plan-refresh.cjs';

const { extractFrontmatter } = frontmatterMod;
const { output, error, ERROR_REASON } = ioModule;

const GIB = 1024 * 1024 * 1024;

/** Disk one agent's worktree, build output and test run are estimated to need. */
export const WAVE_PREFLIGHT_DEFAULT_AGENT_GB = 2;
/** Free space that must remain after every agent has taken its share. */
export const WAVE_PREFLIGHT_DEFAULT_RESERVE_GB = 2;
/** An index lock this old is not a live commit: git holds it for milliseconds. */
export const WAVE_PREFLIGHT_DEFAULT_LOCK_STALE_SECONDS = 120;
/** `gsd-*` temp directories older than a day before they are worth a line. */
export const WAVE_PREFLIGHT_DEFAULT_STALE_TMP_MAX = 100;
const STALE_TMP_AGE_MS = 24 * 60 * 60 * 1000;
/** The temp scan stops here: a directory with more entries than this is already the finding. */
const TMP_SCAN_CAP = 5000;

export const WAVE_FINDING_KIND = Object.freeze({
  DISK: 'disk',
  DEPS_LOOP: 'deps-loop',
  DEPS_MISSING: 'deps-missing',
  DEPS_UNRESOLVED: 'deps-unresolved',
  PROVISION_OFF: 'provision-off',
  STALE_LOCK: 'stale-lock',
  STALE_TMP: 'stale-tmp',
});
export type WaveFindingKind = (typeof WAVE_FINDING_KIND)[keyof typeof WAVE_FINDING_KIND];

export type WaveSeverity = 'needs-acknowledgement' | 'INFO';

export interface WaveFinding {
  kind: WaveFindingKind;
  severity: WaveSeverity;
  message: string;
  /** The command that resolves it; printed, never run. */
  fix?: string;
}

export type DepsState = 'ok' | 'no-node-modules' | 'package-missing' | 'loop-self' | 'loop-inner';

export interface FreeSpace {
  freeBytes: number;
  /** Device id: two paths on one volume are counted once. */
  dev: number;
}

export interface WavePreflightDeps {
  freeSpace(dir: string): FreeSpace | null;
  tmpDir(): string;
  /** Existing agent worktrees of the repository (branch `agent-*`, `worktree-agent-*`, `worktree-wf_*`). */
  agentWorktrees(root: string): string[];
  /** The index lock path of the repository `dir` belongs to, and when it was written; null when none. */
  indexLock(dir: string): { path: string; mtimeMs: number } | null;
  inspectDeps(dir: string, pkg: string): DepsState;
  /** Count of `gsd-*` temp directories older than `olderThanMs`, capped. */
  staleTmpCount(tmp: string, olderThanMs: number, nowMs: number): number;
  nowMs(): number;
}

// ─── Pure arms ────────────────────────────────────────────────────────────────

export interface DiskVerdict {
  /** How many agents the tightest volume can take; may exceed `agents`. */
  fits: number;
  /** Agents the wave wants to run at once. */
  agents: number;
  recommended: number;
  stop: boolean;
  volumes: { path: string; freeBytes: number; fits: number }[];
}

/**
 * How many agents the volumes hold: `floor((free - reserve) / perAgent)` on each distinct device,
 * the minimum of them. Exactly `reserve + agents * perAgent` free fits `agents`; one byte less
 * does not — the boundary the tests pin at limit-1 / limit / limit+1.
 */
export function judgeDisk(
  volumes: readonly { path: string; space: FreeSpace }[],
  agents: number,
  perAgentBytes: number,
  reserveBytes: number,
): DiskVerdict {
  const seen = new Set<number>();
  const rows: { path: string; freeBytes: number; fits: number }[] = [];
  for (const v of volumes) {
    if (seen.has(v.space.dev)) continue;
    seen.add(v.space.dev);
    const headroom = v.space.freeBytes - reserveBytes;
    const fits = headroom < 0 ? 0 : perAgentBytes <= 0 ? Number.POSITIVE_INFINITY : Math.floor(headroom / perAgentBytes);
    rows.push({ path: v.path, freeBytes: v.space.freeBytes, fits });
  }
  const fits = rows.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...rows.map((r) => r.fits));
  const recommended = Math.min(agents, fits);
  return { fits, agents, recommended, stop: recommended < 1, volumes: rows };
}

const KEY_PACKAGE_PREFERENCE = ['vitest', 'vite', 'typescript', 'nx', 'jest', 'mocha', 'eslint', 'react', 'next'];

/** The package whose resolution stands for "dependencies are installed", or null. */
export function pickProbePackage(root: string, configured: string): string | null {
  if (configured.trim() !== '') return configured.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  const names: string[] = [];
  for (const section of ['dependencies', 'devDependencies']) {
    const block = rec[section];
    if (block !== null && typeof block === 'object') names.push(...Object.keys(block));
  }
  for (const preferred of KEY_PACKAGE_PREFERENCE) if (names.includes(preferred)) return preferred;
  return names[0] ?? null;
}

// ─── Default probes ───────────────────────────────────────────────────────────

function defaultInspectDeps(dir: string, pkg: string): DepsState {
  const nm = path.join(dir, 'node_modules');
  try {
    fs.lstatSync(nm);
  } catch {
    return 'no-node-modules';
  }
  try {
    fs.realpathSync(nm);
  } catch (err) {
    // ELOOP is a link that resolves to itself; any other failure is a dangling link.
    return (err as NodeJS.ErrnoException).code === 'ELOOP' ? 'loop-self' : 'no-node-modules';
  }
  try {
    if (fs.lstatSync(path.join(nm, 'node_modules')).isSymbolicLink()) return 'loop-inner';
  } catch {
    // no inner entry: the normal case
  }
  return fs.existsSync(path.join(nm, ...pkg.split('/'), 'package.json')) ? 'ok' : 'package-missing';
}

const AGENT_BRANCH = /^refs\/heads\/((worktree-)?agent-|worktree-wf_)/;

function defaultAgentWorktrees(root: string): string[] {
  const listed = execGit(['worktree', 'list', '--porcelain'], { cwd: root });
  if (listed.exitCode !== 0) return [];
  const out: string[] = [];
  let current: string | null = null;
  for (const line of listed.stdout.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line.startsWith('branch ') && current !== null && AGENT_BRANCH.test(line.slice('branch '.length))) out.push(current);
  }
  return out;
}

function defaultIndexLock(dir: string): { path: string; mtimeMs: number } | null {
  const where = execGit(['rev-parse', '--git-path', 'index.lock'], { cwd: dir });
  if (where.exitCode !== 0 || where.stdout === '') return null;
  const lock = path.resolve(dir, where.stdout);
  try {
    return { path: lock, mtimeMs: fs.statSync(lock).mtimeMs };
  } catch {
    return null;
  }
}

function defaultFreeSpace(dir: string): FreeSpace | null {
  try {
    const st = fs.statfsSync(dir);
    return { freeBytes: Number(st.bavail) * Number(st.bsize), dev: fs.statSync(dir).dev };
  } catch {
    return null;
  }
}

function defaultStaleTmpCount(tmp: string, olderThanMs: number, nowMs: number): number {
  let names: string[];
  try {
    names = fs.readdirSync(tmp).filter((n) => n.startsWith('gsd-'));
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of names.slice(0, TMP_SCAN_CAP)) {
    try {
      if (nowMs - fs.statSync(path.join(tmp, name)).mtimeMs >= olderThanMs) count++;
    } catch {
      // vanished while scanning
    }
  }
  return count;
}

export const defaultWavePreflightDeps: WavePreflightDeps = {
  freeSpace: defaultFreeSpace,
  tmpDir: () => os.tmpdir(),
  agentWorktrees: defaultAgentWorktrees,
  indexLock: defaultIndexLock,
  inspectDeps: defaultInspectDeps,
  staleTmpCount: defaultStaleTmpCount,
  nowMs: () => Date.now(),
};

// ─── Evaluation ───────────────────────────────────────────────────────────────

export interface WaveConfig {
  agents: number;
  worktrees: boolean;
  provision: boolean;
  agentGb: number;
  reserveGb: number;
  lockStaleSeconds: number;
  staleTmpMax: number;
  probePackage: string;
}

export interface WavePreflightResult {
  agents: number;
  recommended_parallelism: number;
  stop: boolean;
  disk: DiskVerdict;
  worktrees: { path: string; deps: DepsState }[];
  checkout_deps: DepsState | null;
  probe_package: string | null;
  findings: WaveFinding[];
}

function fmtGb(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}

function depsFinding(dir: string, root: string, state: DepsState, pkg: string, isCheckout: boolean): WaveFinding | null {
  if (state === 'ok') return null;
  const where = isCheckout ? `the checkout ${dir}` : `the agent worktree ${dir}`;
  if (state === 'loop-self') {
    return {
      kind: WAVE_FINDING_KIND.DEPS_LOOP,
      severity: 'needs-acknowledgement',
      message: `${where} has a node_modules link that resolves to itself (ELOOP); every command there fails to find any package.`,
      fix: `rm ${path.join(dir, 'node_modules')}   # no trailing slash: removes the link, never what it points at`,
    };
  }
  if (state === 'loop-inner') {
    return {
      kind: WAVE_FINDING_KIND.DEPS_LOOP,
      severity: 'needs-acknowledgement',
      message: `${where} has node_modules/node_modules, a link back into itself (a second \`ln -s\` onto a node_modules that already resolved); \`npm ls\` reports every dependency UNMET and other worktrees hit ELOOP.`,
      fix: `rm ${path.join(dir, 'node_modules', 'node_modules')}   # no trailing slash; never rm -rf node_modules/`,
    };
  }
  if (state === 'no-node-modules') {
    return {
      kind: WAVE_FINDING_KIND.DEPS_MISSING,
      severity: 'needs-acknowledgement',
      message: `${where} has no node_modules: \`${pkg}\` does not resolve there, and the agent would find out by failing.`,
      fix: isCheckout
        ? 'install the dependencies with the project\'s own command'
        : `[ -e ${path.join(dir, 'node_modules')} ] || ln -s ${path.join(root, 'node_modules')} ${path.join(dir, 'node_modules')}   # only when absent; remove it with \`rm node_modules\` (no slash) when done`,
    };
  }
  return {
    kind: WAVE_FINDING_KIND.DEPS_UNRESOLVED,
    severity: 'needs-acknowledgement',
    message: `${where} has a node_modules, but \`${pkg}\` does not resolve in it: the install is partial or stale.`,
    fix: 'rerun the project\'s install command',
  };
}

/** Everything the wave needs checked, gathered through `deps`; no output, no exit. */
export function evaluateWavePreflight(root: string, cfg: WaveConfig, deps: WavePreflightDeps): WavePreflightResult {
  const findings: WaveFinding[] = [];
  const nowMs = deps.nowMs();
  const tmp = deps.tmpDir();

  // Disk: the project volume and the temp volume (agents' test runs write there), once per device.
  const perAgent = cfg.agentGb * GIB;
  const reserve = cfg.reserveGb * GIB;
  const volumes: { path: string; space: FreeSpace }[] = [];
  for (const p of [root, tmp]) {
    const space = deps.freeSpace(p);
    if (space !== null) volumes.push({ path: p, space });
  }
  const disk = judgeDisk(volumes, cfg.agents, perAgent, reserve);
  if (disk.recommended < cfg.agents) {
    const tightest = [...disk.volumes].sort((a, b) => a.fits - b.fits)[0];
    const have = tightest ? `${fmtGb(tightest.freeBytes)} free on ${tightest.path}` : 'too little free space';
    const need = `${cfg.agents} agent(s) x ${cfg.agentGb} GB + ${cfg.reserveGb} GB reserve = ${fmtGb(cfg.agents * perAgent + reserve)}`;
    findings.push({
      kind: WAVE_FINDING_KIND.DISK,
      severity: 'needs-acknowledgement',
      message: disk.stop
        ? `STOP — do not spawn this wave: ${have}, the wave needs ${need}, and not even one agent fits. Free space first; \`/gsd-autonomous\` goes to handle_blocker with this message.`
        : `${have}; the wave needs ${need}. Run at most ${disk.recommended} agent(s) at a time (the rest after they finish) instead of ${cfg.agents}.`,
      fix: 'git worktree prune; remove finished agent worktrees under .claude/worktrees and stale gsd-* directories in the temp dir',
    });
  }

  // Dependencies: the checkout the worktrees link to, then every existing agent worktree.
  const pkg = pickProbePackage(root, cfg.probePackage);
  let checkoutDeps: DepsState | null = null;
  const worktrees: { path: string; deps: DepsState }[] = [];
  if (pkg !== null) {
    checkoutDeps = deps.inspectDeps(root, pkg);
    const f = depsFinding(root, root, checkoutDeps, pkg, true);
    if (f !== null) findings.push(f);
    if (cfg.worktrees) {
      for (const wt of deps.agentWorktrees(root)) {
        if (path.resolve(wt) === path.resolve(root)) continue;
        const state = deps.inspectDeps(wt, pkg);
        worktrees.push({ path: wt, deps: state });
        const wf = depsFinding(wt, root, state, pkg, false);
        if (wf !== null) findings.push(wf);
      }
    }
    if (cfg.worktrees && cfg.agents >= 2 && !cfg.provision) {
      findings.push({
        kind: WAVE_FINDING_KIND.PROVISION_OFF,
        severity: 'needs-acknowledgement',
        message: `${cfg.agents} agents will each start in a fresh worktree and workflow.worktree_provision is off, so none of them gets node_modules (a recorded wave: ten executors, ten "Cannot find module" failures). With it on, each worktree links the checkout's node_modules when it is created, only if the worktree has none.`,
        fix: 'gsd-tools config-set workflow.worktree_provision true   # workflow.worktree_deps defaults to "link"',
      });
    }
  }

  // Index locks: the checkout's and each agent worktree's. A live one is waited out by execGit.
  const staleMs = cfg.lockStaleSeconds * 1000;
  const lockDirs = [root, ...worktrees.map((w) => w.path)];
  const seenLocks = new Set<string>();
  for (const dir of lockDirs) {
    const lock = deps.indexLock(dir);
    if (lock === null || seenLocks.has(lock.path)) continue;
    seenLocks.add(lock.path);
    const ageSeconds = Math.floor((nowMs - lock.mtimeMs) / 1000);
    if (nowMs - lock.mtimeMs >= staleMs) {
      findings.push({
        kind: WAVE_FINDING_KIND.STALE_LOCK,
        severity: 'needs-acknowledgement',
        message: `${lock.path} is ${ageSeconds} s old (a live commit holds it for milliseconds): a crashed or killed git left it, and every commit in this wave would fail on it.`,
        fix: `pgrep -fl 'git ' || rm ${lock.path}   # remove it only when no git process is running`,
      });
    }
  }

  // Temp clutter: informational, the thing that ate the disk last time.
  const stale = deps.staleTmpCount(tmp, STALE_TMP_AGE_MS, nowMs);
  if (stale > cfg.staleTmpMax) {
    findings.push({
      kind: WAVE_FINDING_KIND.STALE_TMP,
      severity: 'INFO',
      message: `${stale} gsd-* directories older than a day under ${tmp} (limit ${cfg.staleTmpMax}); a wave's test runs add to them.`,
      fix: `find ${tmp} -maxdepth 1 -name 'gsd-*' -mtime +1 -exec rm -rf {} +`,
    });
  }

  return {
    agents: cfg.agents,
    recommended_parallelism: disk.recommended,
    stop: disk.stop,
    disk,
    worktrees,
    checkout_deps: checkoutDeps,
    probe_package: pkg,
    findings,
  };
}

// ─── Configuration ────────────────────────────────────────────────────────────

function readNumber(root: string, key: string, fallback: number, min: number): number {
  const resolved = readWorkflowConfigValue(root, key);
  const value = resolved.found ? Number(resolved.value) : Number.NaN;
  return Number.isFinite(value) && value >= min ? value : fallback;
}

function readBoolean(root: string, key: string, fallback: boolean): boolean {
  const resolved = readWorkflowConfigValue(root, key);
  if (!resolved.found) return fallback;
  if (typeof resolved.value === 'boolean') return resolved.value;
  if (typeof resolved.value === 'string') {
    const lower = resolved.value.toLowerCase();
    if (lower === 'true' || lower === 'false') return lower === 'true';
  }
  return fallback;
}

export function readWaveConfig(root: string, plannedAgents: number): WaveConfig {
  const parallel = readBoolean(root, 'parallelization', true);
  const probe = readWorkflowConfigValue(root, 'workflow.wave_preflight_probe_package');
  return {
    agents: parallel ? Math.max(1, plannedAgents) : 1,
    worktrees: readBoolean(root, 'workflow.use_worktrees', true),
    provision: readBoolean(root, 'workflow.worktree_provision', false),
    agentGb: readNumber(root, 'workflow.wave_preflight_agent_gb', WAVE_PREFLIGHT_DEFAULT_AGENT_GB, 0),
    reserveGb: readNumber(root, 'workflow.wave_preflight_reserve_gb', WAVE_PREFLIGHT_DEFAULT_RESERVE_GB, 0),
    lockStaleSeconds: readNumber(root, 'workflow.wave_preflight_lock_stale_seconds', WAVE_PREFLIGHT_DEFAULT_LOCK_STALE_SECONDS, 1),
    staleTmpMax: readNumber(root, 'workflow.wave_preflight_stale_tmp_max', WAVE_PREFLIGHT_DEFAULT_STALE_TMP_MAX, 0),
    probePackage: probe.found && typeof probe.value === 'string' ? probe.value : '',
  };
}

// ─── The verb ─────────────────────────────────────────────────────────────────

interface WaveArgs {
  phaseDir?: string;
  phase?: string;
  wave?: string;
  problem?: string;
}

/** `[<phase-dir>] [--phase <N>] [--wave <N>]`, with the `--flag=value` forms. */
export function parseWaveArgs(args: readonly string[]): WaveArgs {
  const parsed: WaveArgs = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === '--phase' || flag === '--wave') {
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined || value === '' || value.startsWith('-')) return { problem: `${flag} needs a value` };
      if (flag === '--phase') parsed.phase = value;
      else parsed.wave = value;
    } else if (!arg.startsWith('-') && parsed.phaseDir === undefined) {
      parsed.phaseDir = arg;
    } else {
      return { problem: `unknown argument ${arg}` };
    }
  }
  return parsed;
}

/** The unsummarized plans of the wave about to run: `--wave`, else the lowest wave still open. */
function plansOfWave(phaseDir: string, waveArg: string | undefined): { wave: number | null; count: number } | { unreadable: string } {
  const listed = listPhasePlans(phaseDir);
  if ('unreadable' in listed) return { unreadable: listed.unreadable };
  const pending: number[] = [];
  for (const plan of listed.plans) {
    if (!listed.unsummarized.has(plan)) continue;
    const read = readPlanFile(path.join(phaseDir, plan));
    if (!read.ok) continue;
    let fm: Record<string, unknown> = {};
    try {
      fm = extractFrontmatter(read.content);
    } catch {
      fm = {};
    }
    pending.push(waveOf(fm) ?? Number.NaN);
  }
  let wave: number | null = null;
  if (waveArg !== undefined) {
    const n = Number.parseInt(waveArg, 10);
    wave = Number.isFinite(n) ? n : null;
  } else {
    for (const w of pending) if (Number.isFinite(w) && (wave === null || w < wave)) wave = w;
  }
  const count = pending.filter((w) => wave === null || w === wave).length;
  return { wave, count };
}

export function renderWaveMessage(wave: number | null, r: WavePreflightResult): string | null {
  if (r.findings.length === 0) return null;
  const lines = r.findings.map((f) => `  [${f.severity}] ${f.message}${f.fix ? `\n      fix: ${f.fix}` : ''}`);
  const head = r.stop
    ? `wave-preflight (wave ${wave ?? '?'}): STOP, do not spawn the agents of this wave`
    : r.recommended_parallelism < r.agents
      ? `wave-preflight (wave ${wave ?? '?'}): spawn at most ${r.recommended_parallelism} of ${r.agents} agents at a time`
      : `wave-preflight (wave ${wave ?? '?'}): ${r.findings.length} thing(s) to settle before the agents start (the wave still runs)`;
  return `${head}:\n${lines.join('\n')}`;
}

export interface WavePreflightOptions {
  deps?: Partial<WavePreflightDeps>;
}

/**
 * `gsd_run verify wave-preflight --phase <N> [--wave <N>]` (the step dispatcher's form) or
 * `verify wave-preflight <phase-dir> [--wave <N>]`. Always exits 0: advisory.
 */
export function cmdVerifyWavePreflight(cwd: string, args: readonly string[], raw: boolean, options: WavePreflightOptions = {}): void {
  const usage = 'Usage: verify wave-preflight <phase-dir> | --phase <N> [--wave <N>]';
  const parsed = parseWaveArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = verifyGates.resolveRecorderPhase(cwd, parsed.phaseDir, parsed.phase, usage);
  if (!target.ok) {
    const message = 'usage' in target ? target.usage.message : 'phase not found';
    output({ ok: false, decision: 'skip', message: `wave-preflight: ${message}` }, raw);
    return;
  }
  const root = findProjectRoot(cwd);
  const selected = plansOfWave(target.phaseDir, parsed.wave);
  if ('unreadable' in selected) {
    output({ ok: false, decision: 'skip', message: `wave-preflight: ${selected.unreadable}` }, raw);
    return;
  }
  const deps: WavePreflightDeps = { ...defaultWavePreflightDeps, ...(options.deps ?? {}) };
  const result = evaluateWavePreflight(root, readWaveConfig(root, selected.count), deps);
  const message = renderWaveMessage(selected.wave, result);
  output(
    {
      ok: true,
      phase_dir: target.phaseDir,
      wave: selected.wave,
      ...result,
      decision: message === null ? 'skip' : 'suggest',
      message,
    },
    raw,
  );
}
