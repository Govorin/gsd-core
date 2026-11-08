/**
 * Review curator, MVP (F8 of the November 2026 usage review; CU-2, CU-11, CU-3 of
 * `deep-curator.md`). It reads what the review pipeline already writes — phase and window REVIEW.md,
 * their REVIEW-FIX.md, the WINDOWS.md registry (src/review-settle.cts gave every finding a status)
 * — and answers three questions the pipeline never asked of itself. Deterministic, read-only
 * against the reviews; it proposes, it applies nothing (the same rule as `gsd-retro-analyst`).
 *
 *   guards    (CU-2)   `Guarded by: review only` (or a rule at `warn`) is a claim that nothing but a
 *                      reviewer will catch the next one. The findings are grouped by rule class;
 *                      each class is an evidence ref `review-guard:<fp>` that `retro prepare`
 *                      hands to the retro analyst, so a mechanical check can be proposed for it.
 *   outcomes  (CU-11)  what became of each lens's and each rule's findings. A finding the owner
 *                      waived (`wontfix`) was noise; `refuted` never reaches the ledger and is its
 *                      own count; `deferred` (Info outside the fix scope) was never judged and is
 *                      left out. A lens with `NOISE.PERCENT` percent or more useless findings over
 *                      at least `NOISE.MIN_SAMPLE` decided ones in the last `NOISE.WINDOWS` window
 *                      reviews goes on probation; a rule gets a "rule is noisy" card likewise.
 *   map       (CU-3)   a quality map by dimension — value, target, trend against the last map, the
 *                      source. There is NO aggregate: a single number hides a large bad file behind
 *                      the average and becomes the goal (Goodhart). No gate reads the map.
 *
 * Triggers (D5): `review window-compose` (a window review just landed), `phase complete` (through
 * `curatePhase`), the code-review `milestone:pre` step `review curate`, and `retro prepare`
 * (the guards). Manual and autonomous runs pass the same points.
 *
 * ADR-457 build-at-publish: source in src/review-curator.cts, compiled to
 * gsd-core/bin/lib/review-curator.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fixedFindingIds, parseReviewFindings, writeTextAtomic, REVIEWS_DIR, WINDOW_FILES } from './window-review.cjs';
import type { ReviewFinding } from './window-review.cjs';
import { METRICS_FILE_RE } from './arch-metrics.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import brokenWindowsMod = require('./broken-windows.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');

const { planningDir } = planningWorkspaceMod;

/** Where the thresholds sit (CU-11); `code_review.noise_*` config keys override them. */
export const NOISE = Object.freeze({
  /** Share of useless findings, in percent, at which a lens or rule is noisy (>=). */
  PERCENT: 10,
  /** Decided findings needed before a share means anything (>=). */
  MIN_SAMPLE: 20,
  /** Window reviews, newest first, the sample is drawn from. */
  WINDOWS: 3,
});

export interface NoiseThresholds {
  percent: number;
  minSample: number;
  windows: number;
}

export const CURATOR_FILES = Object.freeze({ card: 'CURATOR.json', report: 'CURATOR.md' });

/** The most `review-guard:` refs one retro bundle carries. */
export const MAX_GUARD_REFS = 20;

const WINDOW_DIR_SUFFIX = '-window';
const ORIGIN = /^_Lens: (\S+) ((?:CR|WR|IN|BL)-\d+) · verification: \w+ · id: (wr:[0-9a-f]{10})_$/m;

// ─── Reading the reviews ─────────────────────────────────────────────────────

export interface ReviewSource {
  /** Project-relative, posix. */
  path: string;
  kind: 'phase' | 'window';
  text: string;
  findings: ReviewFinding[];
  /** The REVIEW-FIX.md beside it, or null. */
  fixReport: string | null;
  /** Window reviews only: the `<date>-window` directory name (sorts by date). */
  window: string | null;
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

function posix(cwd: string, abs: string): string {
  return path.relative(cwd, abs).split(path.sep).join('/');
}

/** Every phase `*-REVIEW.md` of the active milestone and every window `REVIEW.md`, oldest window first. */
export function collectReviews(cwd: string): ReviewSource[] {
  const planning = planningDir(cwd);
  const out: ReviewSource[] = [];
  const phasesRoot = path.join(planning, 'phases');
  let phaseDirs: string[] = [];
  try {
    phaseDirs = fs.readdirSync(phasesRoot).sort();
  } catch {
    phaseDirs = [];
  }
  for (const d of phaseDirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(phasesRoot, d)).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      if (!/(^|-)REVIEW\.md$/.test(n) || /REVIEW-FIX\.md$/.test(n)) continue;
      const abs = path.join(phasesRoot, d, n);
      const text = readOrNull(abs);
      if (text === null) continue;
      const fixName = n.replace(/REVIEW\.md$/, 'REVIEW-FIX.md');
      out.push({ path: posix(cwd, abs), kind: 'phase', text, findings: parseReviewFindings(text), fixReport: readOrNull(path.join(phasesRoot, d, fixName)), window: null });
    }
  }
  const reviewsRoot = path.join(planning, REVIEWS_DIR);
  let windows: string[] = [];
  try {
    windows = fs.readdirSync(reviewsRoot).filter((w) => w.endsWith(WINDOW_DIR_SUFFIX)).sort();
  } catch {
    windows = [];
  }
  for (const w of windows) {
    const abs = path.join(reviewsRoot, w, WINDOW_FILES.review);
    const text = readOrNull(abs);
    if (text === null) continue;
    out.push({ path: posix(cwd, abs), kind: 'window', text, findings: parseReviewFindings(text), fixReport: readOrNull(path.join(reviewsRoot, w, WINDOW_FILES.fixReport)), window: w });
  }
  return out;
}

// ─── Guards (CU-2) ───────────────────────────────────────────────────────────

export type GuardClass = 'review-only' | 'weak' | 'mechanism' | 'unstated';

/** What a finding's `Guarded by` value says about who catches the next one. */
export function guardClass(guardedBy: string | null): GuardClass {
  if (guardedBy === null || guardedBy.trim() === '') return 'unstated';
  if (/^review[ -]only\b/i.test(guardedBy)) return 'review-only';
  if (/\bwarn(?:ing)?\b|\b(?:not|un)[ -]?enforced\b|\bdisabled\b|\bnot (?:wired|run|in ci)\b/i.test(guardedBy)) return 'weak';
  return 'mechanism';
}

function normalizeKey(text: string): string {
  return text.toLowerCase().replace(/\(external:[^)]*\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function hex(seed: string, n: number): string {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, n);
}

/** The evidence ref of a rule class: the guard kind and the finding's title, never its file or line. */
export function guardRef(kind: 'review-only' | 'weak' | 'rule-without-check', title: string): string {
  return `review-guard:${hex(`${kind}\0${normalizeKey(title)}`, 10)}`;
}

export interface GuardGroup {
  /** `review-guard:<10hex>` — what a retro candidate cites. */
  ref: string;
  /** `rule-without-check`: a rule of the project's registry nothing checks (src/code-health.cts, line P). */
  kind: 'review-only' | 'weak' | 'rule-without-check';
  title: string;
  /** Findings of this class. */
  findings: number;
  /** Distinct files the findings are on. */
  files: number;
  /** Distinct REVIEW.md files carrying it. */
  reviews: number;
  /** `Guarded by` as the first finding wrote it. */
  guardedBy: string;
  /** Where the first one is: `<review>#<id>`. */
  example: string;
}

export interface GuardSummary {
  total: number;
  reviewOnly: number;
  weak: number;
  mechanism: number;
  unstated: number;
  /** Classes the retro can turn into a check, most findings first. */
  groups: GuardGroup[];
}

/** Group the findings of `reviews` by guard class (CU-2). Pure. */
export function guardSummary(reviews: ReadonlyArray<Pick<ReviewSource, 'path' | 'findings'>>): GuardSummary {
  const counts = { 'review-only': 0, weak: 0, mechanism: 0, unstated: 0 };
  let total = 0;
  const groups = new Map<string, GuardGroup & { fileSet: Set<string>; reviewSet: Set<string> }>();
  for (const review of reviews) {
    for (const f of review.findings) {
      total++;
      const cls = guardClass(f.guardedBy);
      counts[cls]++;
      if (cls !== 'review-only' && cls !== 'weak') continue;
      const ref = guardRef(cls, f.title);
      const g = groups.get(ref) ?? {
        ref, kind: cls, title: f.title, findings: 0, files: 0, reviews: 0, guardedBy: f.guardedBy ?? '', example: `${review.path}#${f.id}`,
        fileSet: new Set<string>(), reviewSet: new Set<string>(),
      };
      g.findings++;
      if (f.file !== null) g.fileSet.add(f.file);
      g.reviewSet.add(review.path);
      g.files = g.fileSet.size;
      g.reviews = g.reviewSet.size;
      groups.set(ref, g);
    }
  }
  return {
    total,
    reviewOnly: counts['review-only'],
    weak: counts.weak,
    mechanism: counts.mechanism,
    unstated: counts.unstated,
    groups: [...groups.values()]
      .map(({ fileSet: _f, reviewSet: _r, ...rest }) => rest)
      .sort((a, b) => b.findings - a.findings || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)),
  };
}

/** The refs a retro bundle may carry as evidence (`evidence.guards`), capped. */
export function guardEvidence(summary: GuardSummary): string[] {
  return summary.groups.slice(0, MAX_GUARD_REFS).map((g) => g.ref);
}

// ─── Outcomes (CU-11) ────────────────────────────────────────────────────────

export type Outcome = 'patched' | 'backlog' | 'wontfix' | 'deferred' | 'unsettled';

export interface OutcomeRow {
  window: string;
  lens: string;
  rule: string;
  ruleLabel: string;
  outcome: Outcome;
}

function ruleOf(f: ReviewFinding): { key: string; label: string } {
  const cls = guardClass(f.guardedBy);
  if (cls === 'mechanism' && f.guardedBy !== null) return { key: `rule:${hex(normalizeKey(f.guardedBy), 8)}`, label: f.guardedBy };
  return { key: `rule:${hex(normalizeKey(f.title), 8)}`, label: f.title };
}

type LedgerEntry = import('./broken-windows.cjs').WindowEntry;

/** The fate of every finding of the window reviews, from the registry and the fix reports. Pure. */
export function outcomeRows(windows: ReadonlyArray<ReviewSource>, ledger: ReadonlyArray<LedgerEntry>): OutcomeRow[] {
  const byFingerprint = new Map<string, LedgerEntry>();
  for (const e of ledger) {
    const fp = brokenWindowsMod.entryFingerprint(e);
    if (fp !== null) byFingerprint.set(fp, e);
  }
  const rows: OutcomeRow[] = [];
  for (const w of windows) {
    if (w.window === null) continue;
    const fixed = w.fixReport === null ? new Set<string>() : fixedFindingIds(w.fixReport);
    for (const f of w.findings) {
      const origin = ORIGIN.exec(f.block);
      if (origin === null) continue;
      const lens = origin[1].replace(/-\d+$/, '');
      const entry = byFingerprint.get(origin[3]);
      let outcome: Outcome;
      if (entry !== undefined) outcome = brokenWindowsMod.windowOutcome(entry);
      else if (fixed.has(f.id)) outcome = 'patched';
      else outcome = 'unsettled';
      const rule = ruleOf(f);
      rows.push({ window: w.window, lens, rule: rule.key, ruleLabel: rule.label, outcome });
    }
  }
  return rows;
}

export interface NoiseRow {
  /** The lens, or the rule key. */
  name: string;
  label: string;
  /** patched + backlog + wontfix — the findings a human or a fixer judged. */
  decided: number;
  useless: number;
  /** Whole percent, floored; null with no decided finding. */
  percent: number | null;
  /** decided >= minSample and useless * 100 >= percent * decided. */
  noisy: boolean;
}

export interface Outcomes {
  windowsRead: string[];
  thresholds: NoiseThresholds;
  counts: Record<Outcome, number>;
  lenses: NoiseRow[];
  rules: NoiseRow[];
  /** Lenses over the threshold: candidates for a prompt change. */
  probation: string[];
  /** Rules over the threshold: either the norm is wrong or the lens reads it wrongly. */
  noisyRules: string[];
}

function noiseRow(name: string, label: string, rows: readonly OutcomeRow[], t: NoiseThresholds): NoiseRow {
  const decided = rows.filter((r) => r.outcome === 'patched' || r.outcome === 'backlog' || r.outcome === 'wontfix').length;
  const useless = rows.filter((r) => r.outcome === 'wontfix').length;
  // Integer arithmetic only: 9/10/11 percent is a boundary and floats would blur it.
  return {
    name, label, decided, useless,
    percent: decided === 0 ? null : Math.floor((useless * 100) / decided),
    noisy: decided >= t.minSample && useless * 100 >= t.percent * decided,
  };
}

/** Noise per lens and per rule over the newest `thresholds.windows` window reviews (CU-11). Pure. */
export function computeOutcomes(windows: ReadonlyArray<ReviewSource>, ledger: ReadonlyArray<LedgerEntry>, thresholds: NoiseThresholds): Outcomes {
  const names = windows.filter((w) => w.window !== null).map((w) => w.window as string).sort();
  const recent = names.slice(Math.max(0, names.length - thresholds.windows));
  const rows = outcomeRows(windows, ledger).filter((r) => recent.includes(r.window));
  const counts: Record<Outcome, number> = { patched: 0, backlog: 0, wontfix: 0, deferred: 0, unsettled: 0 };
  for (const r of rows) counts[r.outcome]++;
  const lensNames = [...new Set(rows.map((r) => r.lens))].sort();
  const lenses = lensNames.map((l) => noiseRow(l, l, rows.filter((r) => r.lens === l), thresholds));
  const ruleKeys = [...new Set(rows.map((r) => r.rule))].sort();
  const rules = ruleKeys
    .map((k) => noiseRow(k, rows.find((r) => r.rule === k)?.ruleLabel ?? k, rows.filter((r) => r.rule === k), thresholds))
    .filter((r) => r.decided > 0)
    .sort((a, b) => b.useless - a.useless || (a.name < b.name ? -1 : 1));
  return {
    windowsRead: recent,
    thresholds,
    counts,
    lenses,
    rules,
    probation: lenses.filter((l) => l.noisy).map((l) => l.name),
    noisyRules: rules.filter((r) => r.noisy).map((r) => r.name),
  };
}

// ─── The quality map (CU-3) ──────────────────────────────────────────────────

export interface Dimension {
  id: number;
  key: string;
  label: string;
  /** null when no source could be read. */
  value: number | null;
  unit: string;
  /** The default target; the owner's own replaces it in the report. */
  target: number;
  direction: 'lower-is-better';
  trend: 'better' | 'worse' | 'same' | 'new' | 'no-source';
  previous: number | null;
  source: string | null;
  note: string | null;
}

export interface QualityMap {
  version: 1;
  /** Dimensions 1-8 of deep-curator.md §4. There is no aggregate: see the module header. */
  dimensions: Dimension[];
}

export interface MapInput {
  reviews: ReadonlyArray<ReviewSource>;
  guards: GuardSummary;
  outcomes: Outcomes;
  ledger: ReadonlyArray<LedgerEntry>;
  /** `prepass.json` of the newest window, or null. */
  prepass: { exports?: unknown[]; complexity?: { rises?: unknown[] } } | null;
  /** The newest `architecture/metrics-*.json`, or null. */
  arch: { hotspots?: unknown[]; cycles?: unknown[] } | null;
  previous: ReadonlyMap<string, number | null>;
}

function dimension(id: number, key: string, label: string, value: number | null, unit: string, source: string | null, note: string | null, previous: ReadonlyMap<string, number | null>, target = 0): Dimension {
  const before = previous.get(key);
  const prev = before === undefined ? null : before;
  let trend: Dimension['trend'];
  if (value === null) trend = 'no-source';
  else if (before === undefined || prev === null) trend = 'new';
  else trend = value < prev ? 'better' : value > prev ? 'worse' : 'same';
  return { id, key, label, value, unit, target, direction: 'lower-is-better', trend, previous: prev, source, note };
}

/** Dimensions 1-8, each from one source, none combined with another. Pure. */
export function buildQualityMap(input: MapInput): QualityMap {
  const { guards, outcomes, previous } = input;
  const windowReviews = input.reviews.filter((r) => r.kind === 'window');
  const rows = outcomeRows(windowReviews, input.ledger);
  const stated = guards.total - guards.unstated;
  const classes = new Map<string, Set<string>>();
  for (const r of input.reviews) {
    for (const f of r.findings) {
      const key = normalizeKey(f.title);
      classes.set(key, (classes.get(key) ?? new Set<string>()).add(r.path));
    }
  }
  const repeats = [...classes.values()].filter((s) => s.size >= 2).length;
  const exportsCount = input.prepass === null ? null : (input.prepass.exports ?? []).length;
  const risesCount = input.prepass === null ? null : (input.prepass.complexity?.rises ?? []).length;
  const dims: Dimension[] = [
    dimension(1, 'fate', 'Findings without a status', windowReviews.length === 0 ? null : rows.filter((r) => r.outcome === 'unsettled').length, 'findings', windowReviews.length === 0 ? null : 'window REVIEW.md + WINDOWS.md', null, previous),
    dimension(2, 'noise', 'Lenses on probation', outcomes.lenses.length === 0 ? null : outcomes.probation.length, 'lenses', outcomes.lenses.length === 0 ? null : 'window REVIEW.md + WINDOWS.md', outcomes.lenses.length === 0 ? null : `${outcomes.thresholds.percent}% of >= ${outcomes.thresholds.minSample} decided findings, last ${outcomes.thresholds.windows} windows`, previous),
    dimension(3, 'review_only_share', 'Findings only a reviewer catches', stated === 0 ? null : Math.round((100 * (guards.reviewOnly + guards.weak)) / stated), '% of findings with a stated guard', stated === 0 ? null : 'REVIEW.md `Guarded by`', null, previous),
    dimension(4, 'repeat', 'Finding classes seen in 2+ reviews', input.reviews.length === 0 ? null : repeats, 'classes', input.reviews.length === 0 ? null : 'REVIEW.md titles', null, previous),
    dimension(5, 'accumulation', 'Exports with no consumer (newest window)', exportsCount, 'exports', exportsCount === null ? null : 'prepass.json unconsumed-exports', null, previous),
    dimension(6, 'size', 'Functions that grew complex (newest window)', risesCount, 'functions', risesCount === null ? null : 'prepass.json complexity-delta', null, previous),
    dimension(7, 'structure', 'Architecture hot spots', input.arch === null ? null : (input.arch.hotspots ?? []).length, 'hot spots', input.arch === null ? null : 'architecture/metrics-*.json', input.arch === null ? null : `${(input.arch.cycles ?? []).length} cycle(s)`, previous),
    dimension(8, 'docs_freshness', 'Documents out of date', null, 'documents', null, 'no docs-drift check exists yet', previous),
  ];
  return { version: 1, dimensions: dims };
}

// ─── The card: compute, render, write ────────────────────────────────────────

export interface CuratorCard {
  version: 1;
  generatedAt: string;
  guards: GuardSummary;
  outcomes: Outcomes;
  map: QualityMap;
  /** One line for the stage answer, or null when there is nothing to say. */
  summary: string | null;
}

function readJson<T>(file: string): T | null {
  const text = readOrNull(file);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function readLedger(cwd: string): LedgerEntry[] {
  try {
    return brokenWindowsMod.readLedgerEntries(cwd);
  } catch {
    // An unreadable registry is `window-settle`'s refusal to make; here every finding reads as unsettled.
    return [];
  }
}

function newestArch(cwd: string): { hotspots?: unknown[]; cycles?: unknown[] } | null {
  const dir = path.join(planningDir(cwd), 'architecture');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => METRICS_FILE_RE.test(n)).sort();
  } catch {
    return null;
  }
  const last = names[names.length - 1];
  return last === undefined ? null : readJson(path.join(dir, last));
}

export function cardPath(cwd: string): string {
  return path.join(planningDir(cwd), REVIEWS_DIR, CURATOR_FILES.card);
}

/** The guards of the project's reviews — what `retro prepare` calls. */
export function projectGuards(cwd: string): GuardSummary {
  return guardSummary(collectReviews(cwd));
}

export function summaryLine(card: Pick<CuratorCard, 'guards' | 'outcomes'>): string | null {
  const parts: string[] = [];
  const open = card.guards.groups.length;
  if (open > 0) parts.push(`${open} rule class(es) only a reviewer catches (${card.guards.reviewOnly} review-only, ${card.guards.weak} weak) -> retro candidates`);
  if (card.outcomes.probation.length > 0) parts.push(`lens on probation: ${card.outcomes.probation.join(', ')}`);
  if (card.outcomes.noisyRules.length > 0) parts.push(`${card.outcomes.noisyRules.length} noisy rule(s)`);
  return parts.length === 0 ? null : `Review curator: ${parts.join('; ')} (see .planning/${REVIEWS_DIR}/${CURATOR_FILES.report})`;
}

/** Compute the card. Reads only; never throws on an unreadable input. */
export function computeCard(cwd: string, thresholds: NoiseThresholds, now: Date): CuratorCard {
  const reviews = collectReviews(cwd);
  const ledger = readLedger(cwd);
  const guards = guardSummary(reviews);
  const outcomes = computeOutcomes(reviews, ledger, thresholds);
  const windowDirs = reviews.filter((r) => r.kind === 'window').map((r) => r.window as string).sort();
  const newest = windowDirs[windowDirs.length - 1];
  const prepass = newest === undefined ? null : readJson<MapInput['prepass']>(path.join(planningDir(cwd), REVIEWS_DIR, newest, WINDOW_FILES.prepass));
  const before = readJson<CuratorCard>(cardPath(cwd));
  const previous = new Map<string, number | null>((before?.map?.dimensions ?? []).map((d) => [d.key, d.value]));
  const map = buildQualityMap({ reviews, guards, outcomes, ledger, prepass, arch: newestArch(cwd), previous });
  const card: CuratorCard = { version: 1, generatedAt: now.toISOString(), guards, outcomes, map, summary: null };
  card.summary = summaryLine(card);
  return card;
}

export function renderReport(card: CuratorCard): string {
  const lines: string[] = ['# Review curator', '', `Generated ${card.generatedAt}. Proposes only; nothing here is applied.`, ''];
  lines.push('## Quality map', '', 'No single score: each dimension stands alone, lower is better, the target is the owner\'s to change.', '');
  lines.push('| # | Dimension | Value | Target | Trend | Source |', '|---|---|---|---|---|---|');
  for (const d of card.map.dimensions) {
    lines.push(`| ${d.id} | ${d.label} | ${d.value === null ? 'no source' : `${d.value} ${d.unit}`} | ${d.target} | ${d.trend}${d.previous === null ? '' : ` (was ${d.previous})`} | ${d.source ?? d.note ?? '-'} |`);
  }
  lines.push('', '## Rules only a reviewer enforces', '');
  if (card.guards.groups.length === 0) lines.push('None.');
  for (const g of card.guards.groups) lines.push(`- \`${g.ref}\` (${g.kind}) ${g.title} — ${g.findings} finding(s), ${g.files} file(s), ${g.reviews} review(s); e.g. ${g.example}`);
  lines.push('', '## Noise by lens', '');
  if (card.outcomes.lenses.length === 0) lines.push('No window review with settled findings yet.');
  for (const l of card.outcomes.lenses) lines.push(`- ${l.name}: ${l.useless}/${l.decided} useless${l.percent === null ? '' : ` (${l.percent}%)`}${l.noisy ? ' — PROBATION' : ''}`);
  if (card.outcomes.noisyRules.length > 0) {
    lines.push('', '## Noisy rules', '');
    for (const r of card.outcomes.rules.filter((x) => x.noisy)) lines.push(`- ${r.label}: ${r.useless}/${r.decided} useless — the norm is wrong, or the lens reads it wrongly`);
  }
  return `${lines.join('\n')}\n`;
}

/** Compute and write `CURATOR.json` and `CURATOR.md` under the reviews directory. */
export function curate(cwd: string, thresholds: NoiseThresholds, now: Date): { card: CuratorCard; files: string[] } {
  const card = computeCard(cwd, thresholds, now);
  // A project that was never reviewed gets no files: nothing to curate, and no stray untracked card.
  if (collectReviews(cwd).length === 0) return { card, files: [] };
  const dir = path.join(planningDir(cwd), REVIEWS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const json = path.join(dir, CURATOR_FILES.card);
  const md = path.join(dir, CURATOR_FILES.report);
  writeTextAtomic(json, `${JSON.stringify(card, null, 2)}\n`);
  writeTextAtomic(md, renderReport(card));
  return { card, files: [posix(cwd, json), posix(cwd, md)] };
}

// ─── Triggers ────────────────────────────────────────────────────────────────

/** `code_review.curator` and the noise thresholds as the project's config resolves them. */
export function curatorConfig(cwd: string): { enabled: boolean; thresholds: NoiseThresholds } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const registry = require('./capability-registry.cjs') as Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { loadConfig } = require('./config-loader.cjs') as { loadConfig: (cwd: string) => Record<string, unknown> };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolveConfigKey } = require('./capability-activation.cjs') as { resolveConfigKey: (key: string, ctx: Record<string, unknown>) => { value: unknown } };
  const config = loadConfig(cwd);
  const get = (key: string): unknown => resolveConfigKey(key, { config, cwd, registry, quiet: true }).value;
  const pick = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback);
  return {
    enabled: get('code_review.curator') !== false,
    thresholds: {
      percent: pick(get('code_review.noise_percent'), NOISE.PERCENT),
      minSample: pick(get('code_review.noise_min_sample'), NOISE.MIN_SAMPLE),
      windows: pick(get('code_review.noise_windows'), NOISE.WINDOWS),
    },
  };
}

/**
 * Run the curator where a review just landed (`window-compose`, `phase complete`): its one-line
 * summary, or `null` when it is switched off, has nothing to say or could not run. Advisory — a
 * failure here never fails the step that called it.
 */
export function curateAdvisory(cwd: string, now: Date): string | null {
  try {
    const cfg = curatorConfig(cwd);
    return cfg.enabled ? curate(cwd, cfg.thresholds, now).card.summary : null;
  } catch {
    return null;
  }
}
