/**
 * Code health — the signals, the cards and the debt register behind the "boy scout at full power"
 * mechanism (line P of the November 2026 usage review; `research-continuous-code-health.md` §4).
 *
 *   signal  → a detector CLASS finds items (dead exports, exact duplicates, a rule with no check).
 *   card    → one item as a record with a reproducible `proof_cmd`, an origin (introduced by this
 *             phase / inherited / unknown), a hot spot score, an age and a status.
 *   triage  → the lane (src/boy-scout.cts) picks cards in the zone a phase touched, within a budget.
 *   ratchet → the counters that may only go down live in src/ratchets.cts.
 *
 * What this module does NOT do: it ships no detector. Dead exports and clones are found by the
 * project's own tool (knip, fallow, jscpd — or any command that prints `{"items": [...]}`), through an
 * ADAPTER that parses that tool's JSON into items. The point of the design is that a project with
 * knip keeps its knip config, entry points and ignores; GSD only reads the answer.
 *
 * Detector class contract (so the taste/LLM class of the later line fits without a rewrite):
 *
 *   { id, title, detectors[], precision (out of 10), mode, commitType }
 *   mode = 'auto-patch'  the lane may edit, in budget, in its own commit, tests green, API unchanged;
 *          'ask-owner'   the card goes to the owner's list; an approved card then follows the auto path;
 *          'report-only' counted and listed, never queued or edited.
 *   A class whose precision is below `code_health.min_precision` is `report-only` whatever it asks for:
 *   a detector earns the right to edit after it was measured right, not before.
 *
 * The register (`.planning/health/candidates.json`) is the debt register of H10: every card has an
 * age and a status, a card whose item is gone is `fixed` and leaves the file after a retention
 * window, and the open/closed counts are computed from its event log — so "added vs closed" is a
 * number in the output, not a feeling, and nothing sits in it unread: a card past `debt_ttl_days`
 * becomes a decision for the owner (act, or `not-fixing` with a reason).
 *
 * ADR-457 build-at-publish: source in src/code-health.cts, compiled to gsd-core/bin/lib/code-health.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeTextAtomic } from './window-review.cjs';
import { METRICS_FILE_RE } from './arch-metrics.cjs';
import { normalizeFallowReport } from './fallow-runner.cjs';
import { loadRegistry } from './rules-registry.cjs';
import { guardRef } from './review-curator.cjs';
import type { GuardGroup, GuardSummary } from './review-curator.cjs';
import { defaultRunProof, DEFAULT_PROOF_TIMEOUT_MS } from './ratchets.cjs';
import type { RunProof } from './ratchets.cjs';
import { readTasteRegistry, tasteClasses } from './taste-catalog.cjs';
import type { TasteClass } from './taste-catalog.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');

const { planningDir } = planningWorkspaceMod;

export const HEALTH_DIR = 'health';
export const CANDIDATES_FILE = 'candidates.json';
const DAY_MS = 86_400_000;
/** Closed (`fixed`) cards stay this many days, then leave the file; the event log keeps the count. */
export const FIXED_RETENTION_DAYS = 30;
export const MAX_EVENTS = 1000;
/** `--files` a card may list: a clone group of a hundred files is one finding, not a hundred. */
export const MAX_CARD_FILES = 8;

// ─── Config ──────────────────────────────────────────────────────────────────

export type DetectorMode = 'auto-patch' | 'ask-owner' | 'report-only';
export const DETECTOR_MODES: readonly DetectorMode[] = Object.freeze(['auto-patch', 'ask-owner', 'report-only']);
export type CommitType = 'refactor' | 'docs' | 'chore';

export interface HealthConfig {
  enabled: boolean;
  scout: boolean;
  ratchetMode: 'advisory' | 'gate';
  seedRatchets: boolean;
  minPrecision: number;
  /** Cards the lane may take in one run. */
  scoutMaxEdits: number;
  /** Lines the lane may touch in one run (an estimate per card, checked again against the real diff). */
  scoutMaxLines: number;
  /** Health items waiting on the owner at once; no new card is queued past it. */
  ownerQueueMax: number;
  ttlDays: number;
  proofTimeoutMs: number;
  slowClasses: readonly string[];
  /** Names of `workflow.verify_gates` checks that run at `milestone:pre` instead of every phase. */
  slowGates: readonly string[];
  /** adapter name or `items:<classId>` → command line. */
  detectors: Readonly<Record<string, string>>;
  /** class id → mode override. */
  modes: Readonly<Record<string, string>>;
  /** class id → precision override, out of 10. */
  precision: Readonly<Record<string, string>>;
  /** Run the taste pass at execute:post (line Q). */
  taste: boolean;
  /** Taste cards one pass may put to the owner. */
  tasteMaxCards: number;
  /** ... of one smell. */
  tasteMaxPerClass: number;
  /** Answers a taste class needs before its reject rate counts. */
  tasteMinSample: number;
  /** Reject rate (percent) at which a taste class switches itself off. */
  tasteDisablePct: number;
  /** The project's taste catalog as register classes (read from `.planning/taste/`, not from config). */
  tasteClasses: readonly TasteClass[];
}

export const HEALTH_DEFAULTS = Object.freeze({
  minPrecision: 9,
  scoutMaxEdits: 3,
  scoutMaxLines: 60,
  ownerQueueMax: 10,
  ttlDays: 45,
  tasteMaxCards: 5,
  tasteMaxPerClass: 2,
  tasteMinSample: 10,
  tasteDisablePct: 30,
});

function posInt(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;
}

function strMap(v: unknown): Record<string, string> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string' && val.trim() !== '') out[k] = val.trim();
  return out;
}

/** The project's `code_health.*` config as the capability registry resolves it (defaults included). */
export function healthConfig(cwd: string): HealthConfig {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const registry = require('./capability-registry.cjs') as Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { loadConfig } = require('./config-loader.cjs') as { loadConfig: (cwd: string) => Record<string, unknown> };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolveConfigKey } = require('./capability-activation.cjs') as { resolveConfigKey: (key: string, ctx: Record<string, unknown>) => { value: unknown } };
  const config = loadConfig(cwd);
  const get = (key: string): unknown => resolveConfigKey(key, { config, cwd, registry, quiet: true }).value;
  return withTaste(resolveHealthConfig(get), tasteClasses(cwd));
}

/** `healthConfig` over any key reader — the seam the tests use. */
export function resolveHealthConfig(get: (key: string) => unknown): HealthConfig {
  const slow = typeof get('code_health.slow_classes') === 'string' ? String(get('code_health.slow_classes')).split(',').map((s) => s.trim()).filter(Boolean) : [];
  return {
    enabled: get('code_health.enabled') === true,
    scout: get('code_health.scout') !== false,
    ratchetMode: get('code_health.ratchet_mode') === 'gate' ? 'gate' : 'advisory',
    seedRatchets: get('code_health.seed_ratchets') !== false,
    minPrecision: posInt(get('code_health.min_precision'), HEALTH_DEFAULTS.minPrecision),
    scoutMaxEdits: posInt(get('code_health.scout_max_edits'), HEALTH_DEFAULTS.scoutMaxEdits),
    scoutMaxLines: posInt(get('code_health.scout_max_lines'), HEALTH_DEFAULTS.scoutMaxLines),
    ownerQueueMax: posInt(get('code_health.owner_queue_max'), HEALTH_DEFAULTS.ownerQueueMax),
    ttlDays: posInt(get('code_health.debt_ttl_days'), HEALTH_DEFAULTS.ttlDays),
    proofTimeoutMs: posInt(get('code_health.proof_timeout_ms'), DEFAULT_PROOF_TIMEOUT_MS),
    slowClasses: slow,
    slowGates: typeof get('code_health.slow_gates') === 'string' ? String(get('code_health.slow_gates')).split(',').map((x) => x.trim()).filter(Boolean) : [],
    detectors: strMap(get('code_health.detectors')),
    modes: strMap(get('code_health.modes')),
    precision: strMap(get('code_health.precision')),
    taste: get('code_health.taste') !== false,
    tasteMaxCards: posInt(get('code_health.taste_max_cards'), HEALTH_DEFAULTS.tasteMaxCards),
    tasteMaxPerClass: posInt(get('code_health.taste_max_per_class'), HEALTH_DEFAULTS.tasteMaxPerClass),
    tasteMinSample: posInt(get('code_health.taste_min_sample'), HEALTH_DEFAULTS.tasteMinSample),
    tasteDisablePct: Math.min(100, posInt(get('code_health.taste_disable_pct'), HEALTH_DEFAULTS.tasteDisablePct)),
    tasteClasses: [],
  };
}

/**
 * The project's taste catalog as part of the config: an `auto-patch` smell with a command becomes a
 * detector class of the register (`items:taste-<id>`, the project's own mode and precision unless
 * `code_health.*` says otherwise); the other smells are classes with no register detector — they are
 * judged by the taste pass, and a card the owner accepted follows the auto path. A class the owner's
 * answers switched off is `report-only`, and that wins over a mode the config asked for.
 */
export function withTaste(cfg: HealthConfig, classes: readonly TasteClass[]): HealthConfig {
  const detectors: Record<string, string> = {};
  const modes: Record<string, string> = {};
  const precision: Record<string, string> = {};
  for (const c of classes) {
    if (c.command !== null) detectors[`items:${c.id}`] = c.command;
    modes[c.id] = c.mode;
    precision[c.id] = String(c.precision);
  }
  const off = Object.fromEntries(classes.filter((c) => c.mode === 'report-only').map((c) => [c.id, 'report-only']));
  return { ...cfg, detectors: { ...detectors, ...cfg.detectors }, modes: { ...modes, ...cfg.modes, ...off }, precision: { ...precision, ...cfg.precision }, tasteClasses: classes };
}

// ─── Detector classes ────────────────────────────────────────────────────────

export interface DetectorClass {
  id: string;
  title: string;
  /** The adapters that can produce this class's items, in the order they are tried. */
  detectors: readonly string[];
  /** Out of 10: how many findings of a hand-checked sample of 10 were real (census: 9 to 10). */
  precision: number;
  mode: DetectorMode;
  commitType: CommitType;
  /** The adapter is built in (no project command needed). */
  builtin: boolean;
  /** A judged class (taste): a judge and a refuter stand in for the precision floor. */
  judged?: boolean;
}

/**
 * The built-in classes. Precision comes from the mn function census (`research-mn-function-census.md`:
 * dead exports behind index.ts and exported functions with no caller, exact duplicates — 9 to 10 of
 * 10); the mode is `ask-owner` for both because deleting an export or merging two copies changes the
 * public surface, which the brief reserves for the owner. A project raises a class to `auto-patch`
 * with `code_health.modes`.
 */
export const BUILTIN_CLASSES: Readonly<Record<string, DetectorClass>> = Object.freeze({
  'dead-export': { id: 'dead-export', title: 'Export nobody imports', detectors: ['knip', 'fallow'], precision: 9, mode: 'ask-owner', commitType: 'refactor', builtin: false },
  'duplicate-exact': { id: 'duplicate-exact', title: 'Exact duplicate block', detectors: ['jscpd', 'fallow'], precision: 9, mode: 'ask-owner', commitType: 'refactor', builtin: false },
  'rule-without-check': { id: 'rule-without-check', title: 'Rule with no automatic check', detectors: ['rules-registry'], precision: 10, mode: 'report-only', commitType: 'chore', builtin: true },
});

/** A class as the project's config shapes it: precision and mode overrides applied, the floor enforced. */
export function effectiveClass(base: DetectorClass, cfg: HealthConfig): DetectorClass & { effectiveMode: DetectorMode } {
  const precisionRaw = Number(cfg.precision[base.id]);
  const precision = Number.isFinite(precisionRaw) && precisionRaw >= 0 && precisionRaw <= 10 ? precisionRaw : base.precision;
  const asked = cfg.modes[base.id];
  const mode = (DETECTOR_MODES as readonly string[]).includes(asked ?? '') ? (asked as DetectorMode) : base.mode;
  // The floor: a detector measured below it never edits and never asks — it reports.
  const effectiveMode: DetectorMode = precision < cfg.minPrecision && base.judged !== true ? 'report-only' : mode;
  return { ...base, precision, mode, effectiveMode };
}

/** Every class the project has: the built-ins and the `items:<id>` ones its config declares. */
export function classesFor(cfg: HealthConfig): Array<DetectorClass & { effectiveMode: DetectorMode }> {
  const out = Object.values(BUILTIN_CLASSES).map((c) => effectiveClass(c, cfg));
  for (const key of Object.keys(cfg.detectors)) {
    const m = /^items:([a-z][a-z0-9-]*)$/.exec(key);
    if (m === null || BUILTIN_CLASSES[m[1]] !== undefined) continue;
    // A project class states its own precision; without it the floor keeps it `report-only` (8 < 9).
    const taste = cfg.tasteClasses.find((c) => c.id === m[1]);
    out.push(effectiveClass({ id: m[1], title: taste?.title ?? `Project class ${m[1]}`, detectors: [key], precision: 8, mode: 'report-only', commitType: taste?.commitType ?? 'refactor', builtin: false }, cfg));
  }
  // A taste smell the register does not detect itself (judged, or off): a class all the same, so the
  // card the owner accepted finds its mode and its commit type.
  for (const c of cfg.tasteClasses) {
    if (c.command !== null || out.some((x) => x.id === c.id)) continue;
    out.push(effectiveClass({ id: c.id, title: c.title, detectors: [], precision: c.precision, mode: c.mode, commitType: c.commitType, builtin: false, judged: true }, cfg));
  }
  return out;
}

// ─── Items and adapters ──────────────────────────────────────────────────────

export interface Item {
  /** The class this item belongs to (an adapter may yield several classes). */
  class: string;
  file: string;
  /** Every file the finding spans (a clone group). `file` is the first. */
  files: string[];
  line: number | null;
  symbol: string | null;
  detail: string;
  /** Lines the finding spans, when the tool says (a clone), else null. */
  lines: number | null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function posix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** knip `--reporter json`: `{ issues: [{ file, exports: [{name,line}], types: [{name,line}] }] }`. */
export function parseKnip(raw: unknown): Item[] {
  const issues = raw !== null && typeof raw === 'object' ? (raw as { issues?: unknown }).issues : undefined;
  if (!Array.isArray(issues)) return [];
  const items: Item[] = [];
  for (const issue of issues) {
    if (issue === null || typeof issue !== 'object') continue;
    const file = str((issue as { file?: unknown }).file);
    if (file === null) continue;
    for (const key of ['exports', 'types'] as const) {
      const list = (issue as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const e of list) {
        const name = e !== null && typeof e === 'object' ? str((e as { name?: unknown }).name) : null;
        if (name === null) continue;
        items.push({ class: 'dead-export', file: posix(file), files: [posix(file)], line: num((e as { line?: unknown }).line), symbol: name, detail: `unused ${key === 'types' ? 'type ' : ''}export ${name}`, lines: null });
      }
    }
  }
  return items;
}

/** fallow's JSON report, read through the repo's existing normalizer (`src/fallow-runner.cts`). */
export function parseFallow(raw: unknown): Item[] {
  const report = normalizeFallowReport(raw as Parameters<typeof normalizeFallowReport>[0]);
  const items: Item[] = [];
  for (const f of report.findings) {
    if (f.file === '') continue;
    if (f.type === 'unused_export') {
      const name = /^Unused export (.+)$/.exec(f.message)?.[1] ?? null;
      items.push({ class: 'dead-export', file: posix(f.file), files: [posix(f.file)], line: f.line, symbol: name === '<unknown>' ? null : name, detail: f.message, lines: null });
    } else if (f.type === 'duplicate_block') {
      const files = [f.file, f.related_file ?? ''].filter((x) => x !== '').map(posix);
      items.push({ class: 'duplicate-exact', file: posix(f.file), files: [...new Set(files)], line: f.line, symbol: null, detail: f.message, lines: null });
    }
  }
  return items;
}

/** jscpd `--reporter json`: `{ duplicates: [{ lines, firstFile: {name,start}, secondFile: {name} }] }`. */
export function parseJscpd(raw: unknown): Item[] {
  const dups = raw !== null && typeof raw === 'object' ? (raw as { duplicates?: unknown }).duplicates : undefined;
  if (!Array.isArray(dups)) return [];
  const items: Item[] = [];
  for (const d of dups) {
    if (d === null || typeof d !== 'object') continue;
    const first = (d as { firstFile?: { name?: unknown; start?: unknown } }).firstFile;
    const second = (d as { secondFile?: { name?: unknown } }).secondFile;
    const a = str(first?.name);
    const b = str(second?.name);
    if (a === null || b === null) continue;
    const lines = num((d as { lines?: unknown }).lines);
    items.push({ class: 'duplicate-exact', file: posix(a), files: [...new Set([posix(a), posix(b)])], line: num(first?.start), symbol: null, detail: `duplicate block${lines === null ? '' : ` of ${lines} lines`} in ${posix(a)} and ${posix(b)}`, lines });
  }
  return items;
}

/** The generic contract: `{"items": [{ "file", "line"?, "symbol"?, "files"?, "detail"? }]}` or the bare array. */
export function parseItems(raw: unknown, cls: string): Item[] {
  const list = Array.isArray(raw) ? raw : raw !== null && typeof raw === 'object' ? (raw as { items?: unknown }).items : undefined;
  if (!Array.isArray(list)) return [];
  const items: Item[] = [];
  for (const e of list) {
    if (e === null || typeof e !== 'object') continue;
    const r = e as Record<string, unknown>;
    const file = str(r['file']);
    if (file === null) continue;
    const files = Array.isArray(r['files']) ? (r['files'] as unknown[]).map(str).filter((x): x is string => x !== null).map(posix) : [];
    items.push({
      class: cls,
      file: posix(file),
      files: files.length > 0 ? [...new Set([posix(file), ...files])] : [posix(file)],
      line: num(r['line']),
      symbol: str(r['symbol']),
      detail: str(r['detail']) ?? `${cls} in ${posix(file)}`,
      lines: num(r['lines']),
    });
  }
  return items;
}

export type Adapter = (raw: unknown) => Item[];
export const ADAPTERS: Readonly<Record<string, Adapter>> = Object.freeze({ knip: parseKnip, fallow: parseFallow, jscpd: parseJscpd });

/** The commands used when a project has the tool installed and has not configured a command of its own. */
export const DEFAULT_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  knip: 'npx --no-install knip --reporter json',
  // jscpd writes its JSON report to a directory, not stdout; a temp directory keeps it out of `.planning`.
  jscpd: 'out="$(mktemp -d)" && npx --no-install jscpd . --silent --reporter json --output "$out" >/dev/null; cat "$out/jscpd-report.json"',
});

/** Is a tool one of the project's dependencies (so its default command is worth running)? */
export function projectHasTool(cwd: string, tool: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as Record<string, Record<string, unknown> | undefined>;
    return pkg['dependencies']?.[tool] !== undefined || pkg['devDependencies']?.[tool] !== undefined;
  } catch {
    return false;
  }
}

export interface DetectorRun {
  detector: string;
  /** `ok`: the command ran and its output parsed; `unmeasured`: it did not, and nothing may be concluded. */
  status: 'ok' | 'unmeasured' | 'absent';
  reason?: string;
  command: string | null;
  items: Item[];
}

/** The JSON a detector command printed, from the first `{` or `[` — tools print banners before it. */
export function parseJsonOutput(stdout: string): unknown {
  const start = stdout.search(/[{[]/);
  if (start === -1) return undefined;
  try {
    return JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
}

/**
 * Run one detector. A tool that exits non-zero because it FOUND things (knip, jscpd do) is still
 * measured: the answer is its JSON, not its exit code. Not found / not runnable / printing no JSON is
 * `unmeasured` — and an unmeasured detector closes no card (absence of evidence is not a fix).
 */
export function runDetector(cwd: string, detector: string, cls: string, cfg: HealthConfig, run: RunProof): DetectorRun {
  const configured = cfg.detectors[detector];
  const fallback = DEFAULT_COMMANDS[detector];
  const command = configured ?? (fallback !== undefined && projectHasTool(cwd, detector) ? fallback : null);
  if (command === null) return { detector, status: 'absent', command: null, items: [] };
  const res = run(command, cwd, cfg.proofTimeoutMs);
  if (res.error?.code === 'ETIMEDOUT') return { detector, status: 'unmeasured', reason: 'timeout', command, items: [] };
  if (res.error || res.status === null || res.status === 126 || res.status === 127) {
    return { detector, status: 'unmeasured', reason: res.error ? `spawn_${res.error.code ?? 'UNKNOWN'}` : `exit_${res.status ?? 'signal'}`, command, items: [] };
  }
  const json = parseJsonOutput(res.stdout);
  if (json === undefined) return { detector, status: 'unmeasured', reason: 'no_json_printed', command, items: [] };
  const adapter = ADAPTERS[detector];
  const items = (adapter !== undefined ? adapter(json) : parseItems(json, cls)).filter((i) => i.class === cls);
  return { detector, status: 'ok', command, items };
}

// ─── Origin: introduced by the phase, or inherited ───────────────────────────

export type Origin = 'introduced' | 'inherited' | 'unknown';

export interface FileDiff {
  /** The phase created the file. */
  added: boolean;
  addedLines: ReadonlySet<number>;
  /** The text of the added lines, for a symbol that has no line. */
  addedText: string;
}

export interface DiffIndex {
  base: string;
  files: ReadonlyMap<string, FileDiff>;
}

/** Parse `git diff --unified=0 --no-color --no-renames`: which files are new, which lines were added. */
export function parseDiff(text: string, base: string): DiffIndex {
  const files = new Map<string, { added: boolean; lines: Set<number>; text: string[] }>();
  let cur: { added: boolean; lines: Set<number>; text: string[] } | null = null;
  let newLine = 0;
  let pendingNew = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = null;
      pendingNew = false;
      continue;
    }
    if (line.startsWith('new file mode')) {
      pendingNew = true;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4);
      if (p === '/dev/null') {
        cur = null;
        continue;
      }
      cur = { added: pendingNew, lines: new Set(), text: [] };
      files.set(p.replace(/^b\//, ''), cur);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk !== null) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (cur === null) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      cur.lines.add(newLine++);
      cur.text.push(line.slice(1));
    }
  }
  const out = new Map<string, FileDiff>();
  for (const [f, d] of files) out.set(f, { added: d.added, addedLines: d.lines, addedText: d.text.join('\n') });
  return { base, files: out };
}

function wordIn(text: string, word: string): boolean {
  return new RegExp(`(?<![\\w$])${word.replace(/[$]/g, '\\$')}(?![\\w$])`).test(text);
}

/**
 * Who put this here? `introduced` when the phase created the file, or added the line the tool
 * names, or added a line that mentions the symbol; `inherited` when the phase did not touch it;
 * `unknown` without a diff to judge by — the phase is never blamed on a guess. A clone is introduced
 * when ANY of its files is (one new copy of an old block is the phase's duplicate).
 */
export function classifyOrigin(item: Pick<Item, 'file' | 'files' | 'line' | 'symbol'>, diff: DiffIndex | null): Origin {
  if (diff === null) return 'unknown';
  const files = item.files.length > 0 ? item.files : [item.file];
  let touched = false;
  for (const f of files) {
    const d = diff.files.get(f);
    if (d === undefined) continue;
    touched = true;
    if (d.added) return 'introduced';
    if (item.line !== null && files.length === 1 && d.addedLines.has(item.line)) return 'introduced';
    if (item.symbol !== null && wordIn(d.addedText, item.symbol)) return 'introduced';
    if (files.length > 1 && item.line !== null && f === item.file && d.addedLines.has(item.line)) return 'introduced';
  }
  return touched || files.length > 0 ? 'inherited' : 'unknown';
}

// ─── Hot spots ───────────────────────────────────────────────────────────────

/** file → hot spot score (churn × complexity) from the newest `arch metrics` file, or an empty map. */
export function loadHotspots(cwd: string): Map<string, number> {
  const dir = path.join(planningDir(cwd), 'architecture');
  const out = new Map<string, number>();
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => METRICS_FILE_RE.test(n)).sort();
  } catch {
    return out;
  }
  const last = names[names.length - 1];
  if (last === undefined) return out;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, last), 'utf8')) as { hotspots?: Array<{ file?: unknown; score?: unknown }>; modules?: Array<{ file?: unknown; hotspot?: unknown }> };
    for (const h of m.hotspots ?? []) if (typeof h.file === 'string' && typeof h.score === 'number') out.set(h.file, h.score);
    for (const r of m.modules ?? []) if (typeof r.file === 'string' && typeof r.hotspot === 'number' && !out.has(r.file)) out.set(r.file, r.hotspot);
  } catch {
    /* an unreadable metrics file gives no hot spots, never a failure */
  }
  return out;
}

// ─── Cards and the register ──────────────────────────────────────────────────

export type CardStatus = 'backlog' | 'taken' | 'fixed' | 'not-fixing';

export interface Card {
  id: string;
  class: string;
  detector: string;
  files: string[];
  symbol: string | null;
  line: number | null;
  detail: string;
  /** Lines the finding spans (a clone), else null — the lane's per-card estimate. */
  span: number | null;
  origin: Origin;
  /** The phase that was running when the card first appeared, for an `introduced` card. */
  introduced_phase: string | null;
  hotspot: number | null;
  first_seen: string;
  last_seen: string;
  status: CardStatus;
  closed_at: string | null;
  disposition_reason: string | null;
  /** The detector command: the owner reruns it to see the item. */
  proof_cmd: string;
  /** The project rule this card belongs to (one id for rule, counter and card). */
  rule_id: string | null;
  /** In the owner's list. */
  queued: boolean;
  queued_at: string | null;
  /** The owner said yes: the card now follows the auto-patch path. */
  approved: boolean;
  reopened: number;
}

export interface HealthEvent {
  at: string;
  kind: 'added' | 'closed';
  id: string;
  class: string;
}

export interface Register {
  version: 1;
  cards: Record<string, Card>;
  events: HealthEvent[];
}

export function registerPath(cwd: string): string {
  return path.join(planningDir(cwd), HEALTH_DIR, CANDIDATES_FILE);
}

export function emptyRegister(): Register {
  return { version: 1, cards: {}, events: [] };
}

export type RegisterRead = { ok: true; register: Register } | { ok: false; reason: string };

/** An absent file is an empty register; an unreadable one is a refusal — never silently an empty register. */
export function readRegister(cwd: string): RegisterRead {
  let text: string;
  try {
    text = fs.readFileSync(registerPath(cwd), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, register: emptyRegister() };
    return { ok: false, reason: `${CANDIDATES_FILE} cannot be read: ${(e as Error).message}` };
  }
  try {
    const p = JSON.parse(text) as Partial<Register>;
    if (p === null || typeof p !== 'object' || p.cards === null || typeof p.cards !== 'object') return { ok: false, reason: `${CANDIDATES_FILE} has no "cards" object` };
    return { ok: true, register: { version: 1, cards: p.cards, events: Array.isArray(p.events) ? p.events : [] } };
  } catch (e) {
    return { ok: false, reason: `${CANDIDATES_FILE} is not valid JSON: ${(e as Error).message}` };
  }
}

export function writeRegister(cwd: string, register: Register): void {
  const cards: Record<string, Card> = {};
  for (const id of Object.keys(register.cards).sort()) cards[id] = register.cards[id];
  writeTextAtomic(registerPath(cwd), `${JSON.stringify({ version: 1, cards, events: register.events.slice(-MAX_EVENTS) }, null, 2)}\n`);
}

/** The id of an item: stable across line moves, so an edit nearby does not make a new card. */
export function cardId(item: Pick<Item, 'class' | 'files' | 'symbol'>): string {
  const key = `${item.class}|${[...item.files].sort().join(',')}|${item.symbol ?? ''}`;
  return `${item.class}:${crypto.createHash('sha1').update(key).digest('hex').slice(0, 10)}`;
}

export interface SyncInput {
  cls: string;
  detector: string;
  /** False when the detector could not measure: no card is opened or closed on it. */
  measured: boolean;
  items: readonly Item[];
  proofCmd: string;
  diff: DiffIndex | null;
  hotspots: ReadonlyMap<string, number>;
  phase: string | null;
  now: Date;
  ruleId?: (item: Item) => string | null;
}

export interface SyncResult {
  added: string[];
  closed: string[];
  reopened: string[];
  seen: number;
}

function hotspotOf(files: readonly string[], hotspots: ReadonlyMap<string, number>): number | null {
  let best: number | null = null;
  for (const f of files) {
    const h = hotspots.get(f);
    if (h !== undefined && (best === null || h > best)) best = h;
  }
  return best;
}

/**
 * Bring the register of one class up to date with what its detector just found. New items become
 * `backlog` cards with an origin; known ones get a new `last_seen` (their origin does not change: a
 * card the phase introduced stays the phase's); a card whose item is gone is `fixed`. A detector that
 * could not measure changes nothing.
 */
export function syncClass(register: Register, input: SyncInput): SyncResult {
  const result: SyncResult = { added: [], closed: [], reopened: [], seen: 0 };
  if (!input.measured) return result;
  const nowIso = input.now.toISOString();
  const present = new Set<string>();
  for (const item of input.items) {
    const id = cardId(item);
    if (present.has(id)) continue;
    present.add(id);
    result.seen++;
    const files = item.files.slice(0, MAX_CARD_FILES);
    const existing = register.cards[id];
    if (existing === undefined) {
      const origin = classifyOrigin(item, input.diff);
      register.cards[id] = {
        id, class: input.cls, detector: input.detector, files, symbol: item.symbol, line: item.line, detail: item.detail, span: item.lines,
        origin, introduced_phase: origin === 'introduced' ? input.phase : null,
        hotspot: hotspotOf(files, input.hotspots), first_seen: nowIso, last_seen: nowIso, status: 'backlog', closed_at: null,
        disposition_reason: null, proof_cmd: input.proofCmd, rule_id: input.ruleId?.(item) ?? null,
        queued: false, queued_at: null, approved: false, reopened: 0,
      };
      register.events.push({ at: nowIso, kind: 'added', id, class: input.cls });
      result.added.push(id);
      continue;
    }
    existing.last_seen = nowIso;
    existing.line = item.line;
    existing.detail = item.detail;
    existing.hotspot = hotspotOf(existing.files, input.hotspots);
    existing.proof_cmd = input.proofCmd;
    if (existing.origin === 'unknown') {
      existing.origin = classifyOrigin(item, input.diff);
      if (existing.origin === 'introduced') existing.introduced_phase = input.phase;
    }
    if (existing.status === 'fixed') {
      existing.status = 'backlog';
      existing.closed_at = null;
      existing.reopened++;
      existing.queued = false;
      existing.approved = false;
      register.events.push({ at: nowIso, kind: 'added', id, class: input.cls });
      result.reopened.push(id);
    }
  }
  for (const card of Object.values(register.cards)) {
    if (card.class !== input.cls || present.has(card.id) || card.status === 'fixed') continue;
    card.status = 'fixed';
    card.closed_at = nowIso;
    card.queued = false;
    register.events.push({ at: nowIso, kind: 'closed', id: card.id, class: card.class });
    result.closed.push(card.id);
  }
  return result;
}

/** Drop closed cards past the retention window: the register is a worklist, not an archive. */
export function pruneRegister(register: Register, now: Date): string[] {
  const dropped: string[] = [];
  for (const card of Object.values(register.cards)) {
    if (card.status !== 'fixed' || card.closed_at === null) continue;
    if (now.getTime() - Date.parse(card.closed_at) > FIXED_RETENTION_DAYS * DAY_MS) {
      delete register.cards[card.id];
      dropped.push(card.id);
    }
  }
  return dropped;
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

export interface RegisterMetrics {
  open: number;
  by_class: Record<string, number>;
  by_origin: Record<Origin, number>;
  /** Cards added / closed in the last 30 days, from the event log. */
  added_30d: number;
  closed_30d: number;
  /** closed_30d / added_30d, or null before anything was added. 1 or more: the register is shrinking. */
  closed_per_added: number | null;
  median_age_days: number | null;
  /** Open cards older than `ttlDays` and not dispositioned: the owner must act or say `not-fixing`. */
  over_ttl: string[];
  not_fixing: number;
}

export function ageDaysOf(card: Pick<Card, 'first_seen'>, now: Date): number {
  const t = Date.parse(card.first_seen);
  return Number.isNaN(t) ? 0 : Math.max(0, Math.floor((now.getTime() - t) / DAY_MS));
}

export function registerMetrics(register: Register, now: Date, ttlDays: number): RegisterMetrics {
  const open = Object.values(register.cards).filter((c) => c.status === 'backlog' || c.status === 'taken');
  const by_class: Record<string, number> = {};
  const by_origin: Record<Origin, number> = { introduced: 0, inherited: 0, unknown: 0 };
  for (const c of open) {
    by_class[c.class] = (by_class[c.class] ?? 0) + 1;
    by_origin[c.origin]++;
  }
  const since = now.getTime() - 30 * DAY_MS;
  const recent = register.events.filter((e) => Date.parse(e.at) >= since);
  const added_30d = recent.filter((e) => e.kind === 'added').length;
  const closed_30d = recent.filter((e) => e.kind === 'closed').length;
  const ages = open.map((c) => ageDaysOf(c, now)).sort((a, b) => a - b);
  const mid = Math.floor(ages.length / 2);
  const median = ages.length === 0 ? null : ages.length % 2 === 1 ? (ages[mid]) : Math.round(((ages[mid - 1]) + (ages[mid])) / 2);
  return {
    open: open.length,
    by_class,
    by_origin,
    added_30d,
    closed_30d,
    closed_per_added: added_30d === 0 ? null : Math.round((closed_30d * 100) / added_30d) / 100,
    median_age_days: median,
    over_ttl: open.filter((c) => ageDaysOf(c, now) > ttlDays && c.class !== 'rule-without-check').map((c) => c.id),
    not_fixing: Object.values(register.cards).filter((c) => c.status === 'not-fixing').length,
  };
}

/** Rank for the lane and the owner's list: introduced first, then the hotter file, then the older card. */
export function rankCards(cards: readonly Card[], now: Date): Card[] {
  const rank = (o: Origin): number => (o === 'introduced' ? 0 : o === 'unknown' ? 1 : 2);
  return [...cards].sort((a, b) =>
    rank(a.origin) - rank(b.origin)
    || (b.hotspot ?? -1) - (a.hotspot ?? -1)
    || ageDaysOf(b, now) - ageDaysOf(a, now)
    || a.id.localeCompare(b.id));
}

// ─── The rules pipeline: a rule with no check is a retro candidate ───────────

export interface RuleGap {
  id: string;
  text: string;
  file: string;
}

/**
 * Rules of the project's registry (line J) that a machine could check and that nothing checks:
 * `checkable` is not `semantic` (a semantic rule is a reviewer's by design), and neither
 * `enforcement` nor `ratchet` names a mechanism. Each is a `rule-without-check` card; `retro prepare`
 * hands them to the analyst as `rule-gap:<id>` — a `mechanical` candidate whose closing is the check.
 */
export function ruleGaps(cwd: string, config: Record<string, unknown> | null): RuleGap[] {
  const out: RuleGap[] = [];
  const registry = loadRegistry(cwd, config);
  if (registry !== null) {
    for (const r of registry.rules.values()) {
      if (r.checkable === 'semantic') continue;
      if (r.enforcement.length > 0 || r.ratchet !== null) continue;
      out.push({ id: r.id, text: r.text, file: registry.path });
    }
  }
  // Line Q, the way back: a review or a retro named an antipattern the catalog does not have. It is a
  // rule with no check until the owner writes its norm and a detector into the catalog — the same
  // `rule-gap:<id>` the retro already reads (`taste candidate`, `taste intake`).
  const taste = readTasteRegistry(cwd);
  if (taste.ok) {
    for (const c of Object.values(taste.registry.candidates)) out.push({ id: `taste-candidate:${c.id}`, text: `new smell "${c.title}" (${c.source}): ${c.evidence}`, file: '.planning/taste/registry.json' });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The rule gaps as the retro's `guards` groups: a rule nothing checks is a rule only a reviewer can
 * enforce, so the retro analyst gets it through the channel it already reads (`review-guard:<fp>`,
 * a `mechanical` candidate). The ref hashes the rule id, so it is stable while the rule stays unchecked
 * and gone the moment the rule gains a check.
 */
export function ruleGapGroups(gaps: readonly RuleGap[]): GuardGroup[] {
  return gaps.map((g) => ({
    ref: guardRef('rule-without-check', g.id),
    kind: 'rule-without-check' as const,
    title: `${g.id}: ${g.text.slice(0, 160)}`,
    findings: 0,
    files: 0,
    reviews: 0,
    guardedBy: 'no automatic check',
    example: `${g.file}#${g.id}`,
  }));
}

/** A guard summary with the project's unchecked rules after the review-only classes (those come first: they have findings behind them). */
export function withRuleGaps(summary: GuardSummary, gaps: readonly RuleGap[]): GuardSummary {
  return { ...summary, groups: [...summary.groups, ...ruleGapGroups(gaps)] };
}

export function ruleGapItems(gaps: readonly RuleGap[]): Item[] {
  return gaps.map((g) => ({ class: 'rule-without-check', file: g.file, files: [g.file], line: null, symbol: g.id, detail: `rule ${g.id} has no automatic check: ${g.text.slice(0, 120)}`, lines: null }));
}

// ─── The one entry the triggers call ─────────────────────────────────────────

export interface SyncOptions {
  tier: 'fast' | 'slow' | 'all';
  phase: string | null;
  diff: DiffIndex | null;
  now?: Date;
  run?: RunProof;
  config?: Record<string, unknown> | null;
}

export interface SyncReport {
  classes: Array<{ class: string; detector: string | null; status: 'ok' | 'unmeasured' | 'absent' | 'skipped-tier'; reason?: string; seen: number; added: number; closed: number }>;
  metrics: RegisterMetrics;
  pruned: number;
}

/** Run the detectors of the classes in `tier`, bring the register up to date and write it. */
export function syncRegister(cwd: string, cfg: HealthConfig, opts: SyncOptions): { ok: true; report: SyncReport } | { ok: false; reason: string } {
  const read = readRegister(cwd);
  if (!read.ok) return read;
  const register = read.register;
  const now = opts.now ?? new Date();
  const run = opts.run ?? defaultRunProof;
  const hotspots = loadHotspots(cwd);
  const rows: SyncReport['classes'] = [];
  for (const cls of classesFor(cfg)) {
    const slow = cfg.slowClasses.includes(cls.id);
    if ((opts.tier === 'fast' && slow) || (opts.tier === 'slow' && !slow)) {
      rows.push({ class: cls.id, detector: null, status: 'skipped-tier', seen: 0, added: 0, closed: 0 });
      continue;
    }
    if (cls.id === 'rule-without-check') {
      const gaps = ruleGaps(cwd, opts.config ?? null);
      const s = syncClass(register, { cls: cls.id, detector: 'rules-registry', measured: true, items: ruleGapItems(gaps), proofCmd: 'gsd_run code-health rules --raw', diff: null, hotspots, phase: opts.phase, now, ruleId: (i) => i.symbol });
      rows.push({ class: cls.id, detector: 'rules-registry', status: 'ok', seen: s.seen, added: s.added.length, closed: s.closed.length });
      continue;
    }
    let ran: DetectorRun | null = null;
    for (const d of cls.detectors) {
      const r = runDetector(cwd, d, cls.id, cfg, run);
      if (r.status === 'absent') continue;
      ran = r;
      break;
    }
    if (ran === null) {
      rows.push({ class: cls.id, detector: null, status: 'absent', seen: 0, added: 0, closed: 0 });
      continue;
    }
    const s = syncClass(register, { cls: cls.id, detector: ran.detector, measured: ran.status === 'ok', items: ran.items, proofCmd: ran.command ?? '', diff: opts.diff, hotspots, phase: opts.phase, now });
    rows.push({ class: cls.id, detector: ran.detector, status: ran.status, ...(ran.reason !== undefined ? { reason: ran.reason } : {}), seen: s.seen, added: s.added.length, closed: s.closed.length });
  }
  const pruned = pruneRegister(register, now).length;
  writeRegister(cwd, register);
  return { ok: true, report: { classes: rows, metrics: registerMetrics(register, now, cfg.ttlDays), pruned } };
}
