/**
 * Plan refresh (F4, November 2026 usage review): is the plan still true against HEAD when its
 * wave is about to be sent?
 *
 * A plan is written once, before the earlier waves run. By the time wave 3 starts, wave 1 may have
 * renamed the file the plan tells the executor to read first, or the interface a task is told to
 * use. The executor then works from a plan that describes a tree that no longer exists.
 *
 * `verify plan-refresh --phase <N>` is the `execute:wave:pre` step of the `drift` capability, so it
 * runs by itself before every wave, in `/gsd-execute-phase` and in `/gsd-autonomous` alike (the
 * latter runs the same workflow). It takes the next wave (the lowest wave with an unsummarized
 * plan, or `--wave N`) and resolves, against the working tree:
 *
 *   - every path in a task's `<read_first>`;
 *   - every name declared in a plan's `<interfaces>` (function / class / interface / type / enum…),
 *     by `git grep -w` (ADR-22 authority rung 0: the name is present, nothing about its shape).
 *
 * What the plan creates is not a reference: paths in the plan's own `files_modified` / `<files>` or
 * in another unsummarized plan's, and names under `## Artifacts this phase produces` (a
 * `- dynamic: <name>` bullet is the same exclusion), are skipped. Each remaining verdict goes through
 * the one severity seam, `classifyDriftSeverity` (what `drift-guard severity` prints): MISSING at
 * the grep/intel rungs is `needs-acknowledgement`, never a block. The result is therefore a
 * stage answer (`decision: suggest` + `message`), printed by the dispatcher, and the exit is 0.
 *
 * Could-not-look is not a pass: a tree git cannot search leaves the names UNCHECKABLE with the
 * reason, and a symbol past the cap (`MAX_SYMBOLS_PER_PLAN`) is listed, not dropped.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execGit } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-gates.cjs is an export= CommonJS module
import verifyGates = require('./verify-gates.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verify-command-grounding.cjs is an export= CommonJS module
import commandGrounding = require('./verify-command-grounding.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioModule = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
import { listPhasePlans } from './gate-mn-plan-status.cjs';
import { readPlanFile } from './tool-preflight.cjs';
import { classifyDriftSeverity, getEffectiveAuthority } from './plan-drift-guard.cjs';
import { DEFAULT_GROUNDING_CAP } from './grounding-queue.cjs';
import { findProjectRoot } from './project-root.cjs';

const { extractFrontmatter } = frontmatterMod;
const { extractArtifactsSection } = commandGrounding;
const { output, error, ERROR_REASON } = ioModule;
const { planningDir } = planningWorkspace;

/** Names resolved per plan; the rest are listed UNCHECKABLE (the ADR-22 pass cap). */
export const MAX_SYMBOLS_PER_PLAN = DEFAULT_GROUNDING_CAP;

/** A name shorter than this is noise in an interface sketch (`id`, `x`, `fn`). */
const MIN_SYMBOL_LENGTH = 3;

export type RefreshStatus = 'VERIFIED' | 'MISSING' | 'UNCHECKABLE';

export interface RefreshFinding {
  kind: 'path' | 'symbol';
  ref: string;
  status: RefreshStatus;
  severity: string;
  detail: string;
}

export interface PlanRefresh {
  plan: string;
  checked: number;
  excluded: number;
  findings: RefreshFinding[];
}

// ─── Extraction (pure) ────────────────────────────────────────────────────────

const PATH_TOKEN_RE = /^[\w@./-]+$/;

/** A `<read_first>` token that names a repo path: has a directory part or a real extension, no glob. */
function asRepoPath(rawToken: string): string | null {
  let token = rawToken.replace(/^[-*+]\s*/, '').replace(/^`+|`+$/g, '');
  token = token.replace(/[,;)]+$/, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\.$/, '');
  if (token === '' || token.startsWith('/') || token.startsWith('~') || token.includes('..')) return null;
  if (!PATH_TOKEN_RE.test(token)) return null;
  const hasDir = token.includes('/');
  const ext = /\.([A-Za-z][A-Za-z0-9]+)$/.exec(token);
  if (!hasDir && ext === null) return null;
  if (hasDir && !token.endsWith('/') && ext === null && !/[A-Za-z]/.test(token)) return null;
  return token.replace(/^\.\//, '');
}

/** Every repo path named in the `<read_first>` blocks of a plan, in order, once each. */
export function readFirstPaths(planText: string): string[] {
  const out: string[] = [];
  for (const block of planText.matchAll(/<read_first>([\s\S]*?)<\/read_first>/g)) {
    for (const line of (block[1] ?? '').split('\n')) {
      for (const piece of line.split(/\s+/)) {
        const p = asRepoPath(piece);
        if (p !== null && !out.includes(p)) out.push(p);
      }
    }
  }
  return out;
}

const DECLARATION_RE =
  /(?:^|[\s(])(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:pub(?:\([a-z]+\))?\s+)?(?:function\*?|class|interface|type|enum|struct|trait|fn|def)\s+([A-Za-z_$][\w$]*)/g;

/** Every name declared in the `<interfaces>` blocks of a plan, in order, once each. */
export function interfaceNames(planText: string): string[] {
  const out: string[] = [];
  for (const block of planText.matchAll(/<interfaces>([\s\S]*?)<\/interfaces>/g)) {
    for (const m of (block[1] ?? '').matchAll(DECLARATION_RE)) {
      const name = m[1] ?? '';
      if (name.length >= MIN_SYMBOL_LENGTH && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

/** Paths a plan creates or edits: frontmatter `files_modified` and every `<files>` body. */
export function plannedPaths(planText: string, fm: Record<string, unknown>): string[] {
  const out: string[] = [];
  const fromFm = fm['files_modified'];
  const list = Array.isArray(fromFm) ? fromFm : typeof fromFm === 'string' ? [fromFm] : [];
  for (const f of list) if (typeof f === 'string' && f.trim() !== '') out.push(f.trim().replace(/^\.\//, ''));
  for (const m of planText.matchAll(/<files>([\s\S]*?)<\/files>/g)) {
    for (const tok of (m[1] ?? '').split(/[,\s]+/)) {
      const p = asRepoPath(tok);
      if (p !== null) out.push(p);
    }
  }
  return out;
}

function mentions(text: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$')}(?![\\w$])`).test(text);
}

// ─── Resolution ───────────────────────────────────────────────────────────────

export type SymbolSearch = (name: string) => 'found' | 'absent' | 'unsearchable';

/** `git grep -w` over the working tree (tracked and untracked), outside `.planning`. */
export function gitSymbolSearch(root: string): SymbolSearch {
  const inside = execGit(['rev-parse', '--is-inside-work-tree'], { cwd: root });
  if (inside.exitCode !== 0) return () => 'unsearchable';
  return (name) => {
    const r = execGit(['grep', '--untracked', '-w', '-q', '-F', '-e', name, '--', '.', ':(exclude).planning'], { cwd: root });
    if (r.exitCode === 0) return 'found';
    return r.exitCode === 1 ? 'absent' : 'unsearchable';
  };
}

function classify(status: RefreshStatus, authority: string): string {
  return classifyDriftSeverity({ status, authority }).severity;
}

interface PlanInput {
  plan: string;
  text: string;
  fm: Record<string, unknown>;
}

/** Resolve one plan's references against the tree. `others` are the other unsummarized plans. */
export function refreshPlan(
  root: string,
  input: PlanInput,
  others: readonly PlanInput[],
  authority: string,
  search: SymbolSearch,
): PlanRefresh {
  const own = plannedPaths(input.text, input.fm);
  const created = new Set<string>(own);
  const declared = [extractArtifactsSection(input.text) ?? ''];
  for (const o of others) {
    for (const p of plannedPaths(o.text, o.fm)) created.add(p);
    declared.push(extractArtifactsSection(o.text) ?? '');
  }
  const artifactsText = declared.join('\n');

  const findings: RefreshFinding[] = [];
  let excluded = 0;
  let checked = 0;

  for (const p of readFirstPaths(input.text)) {
    if (created.has(p) || mentions(artifactsText, p)) {
      excluded++;
      continue;
    }
    checked++;
    const exists = fs.existsSync(path.join(root, p));
    const status: RefreshStatus = exists ? 'VERIFIED' : 'MISSING';
    findings.push({
      kind: 'path',
      ref: p,
      status,
      severity: classify(status, authority),
      detail: exists ? 'present' : '<read_first> path is not in the working tree',
    });
  }

  let searched = 0;
  for (const name of interfaceNames(input.text)) {
    if (mentions(artifactsText, name)) {
      excluded++;
      continue;
    }
    if (searched >= MAX_SYMBOLS_PER_PLAN) {
      findings.push({
        kind: 'symbol', ref: name, status: 'UNCHECKABLE', severity: classify('UNCHECKABLE', authority),
        detail: `over the ${MAX_SYMBOLS_PER_PLAN}-symbol cap for one plan`,
      });
      continue;
    }
    searched++;
    checked++;
    const verdict = search(name);
    const status: RefreshStatus = verdict === 'found' ? 'VERIFIED' : verdict === 'absent' ? 'MISSING' : 'UNCHECKABLE';
    findings.push({
      kind: 'symbol',
      ref: name,
      status,
      severity: classify(status, authority),
      detail:
        verdict === 'found' ? 'present'
        : verdict === 'absent' ? '<interfaces> name appears nowhere in the working tree'
        : 'git could not search this tree',
    });
  }
  return { plan: input.plan, checked, excluded, findings };
}

// ─── The verb ─────────────────────────────────────────────────────────────────

export function waveOf(fm: Record<string, unknown>): number | null {
  const w = fm['wave'];
  const n = typeof w === 'number' ? w : typeof w === 'string' ? Number.parseInt(w, 10) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/** `plan_review.source_grounding_authority` / `intel.enabled` → the effective rung (what `drift-guard authority` prints). */
function effectiveAuthority(cwd: string): string {
  let configured = 'grep';
  let intel = false;
  try {
    const cfgPath = path.join(planningDir(cwd), 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, Record<string, unknown> | undefined>;
      const a = cfg['plan_review']?.['source_grounding_authority'];
      if (typeof a === 'string' && a !== '') configured = a;
      if (cfg['intel']?.['enabled'] === true) intel = true;
    }
  } catch {
    // defaults apply
  }
  try {
    return getEffectiveAuthority(configured, intel);
  } catch {
    return 'grep';
  }
}

export interface RefreshOptions {
  search?: SymbolSearch;
}

export interface RefreshArgs {
  phaseDir?: string;
  phase?: string;
  wave?: string;
  problem?: string;
}

/** `[<phase-dir>] [--phase <N>] [--wave <N>]`, with the `--flag=value` forms. */
export function parseRefreshArgs(args: readonly string[]): RefreshArgs {
  const parsed: RefreshArgs = {};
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

/**
 * `gsd_run verify plan-refresh --phase <N> [--wave <N>]` (the step dispatcher's form) or
 * `verify plan-refresh <phase-dir> [--wave <N>]`. Always exits 0: a refresh is advisory.
 */
export function cmdVerifyPlanRefresh(cwd: string, args: readonly string[], raw: boolean, options: RefreshOptions = {}): void {
  const usage = 'Usage: verify plan-refresh <phase-dir> | --phase <N> [--wave <N>]';
  const parsed = parseRefreshArgs(args);
  if (parsed.problem !== undefined) {
    error(`${parsed.problem} — ${usage}`, ERROR_REASON.USAGE, { refusal: 'bad_arguments', problem: parsed.problem });
    return;
  }
  const target = verifyGates.resolveRecorderPhase(cwd, parsed.phaseDir, parsed.phase, usage);
  if (!target.ok) {
    const message = 'usage' in target ? target.usage.message : 'phase not found';
    output({ ok: false, decision: 'skip', message: `plan-refresh: ${message}` }, raw);
    return;
  }
  const root = findProjectRoot(cwd);
  const listed = listPhasePlans(target.phaseDir);
  if ('unreadable' in listed) {
    output({ ok: false, decision: 'skip', message: `plan-refresh: ${listed.unreadable}` }, raw);
    return;
  }

  const pending: PlanInput[] = [];
  for (const plan of listed.plans) {
    if (!listed.unsummarized.has(plan)) continue;
    const read = readPlanFile(path.join(target.phaseDir, plan));
    if (!read.ok) continue;
    let fm: Record<string, unknown> = {};
    try {
      fm = extractFrontmatter(read.content);
    } catch {
      fm = {};
    }
    pending.push({ plan, text: read.content, fm });
  }

  let wave: number | null = null;
  if (parsed.wave !== undefined) {
    const n = Number.parseInt(parsed.wave, 10);
    wave = Number.isFinite(n) ? n : null;
  } else {
    for (const p of pending) {
      const w = waveOf(p.fm);
      if (w !== null && (wave === null || w < wave)) wave = w;
    }
  }
  const inWave = pending.filter((p) => wave === null || waveOf(p.fm) === wave);

  const authority = effectiveAuthority(cwd);
  const search = options.search ?? gitSymbolSearch(root);
  const plans = inWave.map((p) => refreshPlan(root, p, pending.filter((o) => o !== p), authority, search));

  const missing = plans.flatMap((p) => p.findings.filter((f) => f.status === 'MISSING').map((f) => ({ plan: p.plan, ...f })));
  const uncheckable = plans.reduce((n, p) => n + p.findings.filter((f) => f.status === 'UNCHECKABLE').length, 0);
  const lines = missing.map((m) => `  ${m.plan}: ${m.kind} ${m.ref} — ${m.detail}`);
  const message = missing.length === 0
    ? null
    : `plan-refresh (wave ${wave ?? '?'}): ${missing.length} reference(s) in the plans about to run do not resolve against HEAD ` +
      `(${missing[0]?.severity ?? 'needs-acknowledgement'}; the wave still runs):\n${lines.join('\n')}\n` +
      'If a name is new, declare it under "## Artifacts this phase produces" (a "- dynamic: <name> — how" bullet for dispatch or ' +
      're-exports); otherwise correct the plan before its executor reads it.';

  output(
    {
      ok: true,
      phase_dir: target.phaseDir,
      wave,
      authority,
      plans,
      missing: missing.length,
      uncheckable,
      decision: missing.length === 0 ? 'skip' : 'suggest',
      message,
    },
    raw,
  );
}
