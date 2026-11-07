/**
 * Review findings → their final status (S10, CR-4 = CU-1). Every finding a review reports — a phase
 * review or a window review, Info included — leaves the pipeline with a status:
 *
 *   patched    a fix pass fixed it (REVIEW-FIX.md `## Fixed Issues`, or a ledger row `fixed`)
 *   refuted    the refuter disproved it (the window composer drops it before this module sees it)
 *   deferred   outside the fix scope (Info) — recorded in WINDOWS.md with a reason; never blocks
 *   backlog    a Critical/Warning no fix pass took — recorded in WINDOWS.md, `open`
 *   wontfix    the owner accepted it with a reason (`windows waive`)
 *
 * The registry is `.planning/WINDOWS.md` (src/broken-windows.cts) — the one reader. This module is
 * the writer that closes the gap: the pipeline itself records what nobody took, so a finding never
 * leaves in silence and autonomous never waits for a human to type a status. `windowOutcome` names
 * each entry in this vocabulary; `windows list` reads them back.
 *
 * Triggers (D5, no human to remember them): `review window-settle` (window review step 7,
 * audit-fix), `review settle-windows` (the code-review `milestone:pre` step, before the
 * `milestone-review` gate), `review settle --phase-dir` (code-review-fix `record_disposition` and
 * `phase.complete`, through `settlePhaseReviews`).
 *
 * The phase disposition ledger (`<NN>-REVIEW-DISPOSITION.md`, written by the execute-phase step) is
 * not a second registry: its `open` rows are settled here — set `deferred` with the WINDOWS.md id in
 * the Source cell, the by-hand path the ledger itself documents — and a row the owner already set
 * `deferred` or the fixer `skipped` is recorded with that reason.
 *
 * ADR-457 build-at-publish: source in src/review-settle.cts, compiled to
 * gsd-core/bin/lib/review-settle.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  classSweepEntries,
  deferredWindowEntries,
  findingFingerprint,
  fixedFindingIds,
  fixedWindowEntryIds,
  openWindowFindings,
  parseReviewFindings,
  REVIEWS_DIR,
  unfixedFindingFate,
  WINDOW_FILES,
} from './window-review.cjs';
import type { DeferredEntry, ReviewFinding } from './window-review.cjs';
import { splitLines } from './text-lines.cjs';
import { escapeCell, splitTableRow } from './markdown-table.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import brokenWindowsMod = require('./broken-windows.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');

const { planningDir } = planningWorkspaceMod;

type WindowInput = import('./broken-windows.cjs').WindowInput;
type WindowEntry = import('./broken-windows.cjs').WindowEntry;

export interface SettledFinding {
  /** The registry entry id (`WINDOWS.md`). */
  windowId: number;
  fingerprint: string;
  severity: ReviewFinding['severity'];
  status: 'open' | 'deferred';
  outcome: 'backlog' | 'deferred';
  reason: string;
}

export interface Settlement {
  /** Entries this call recorded. */
  recorded: SettledFinding[];
  /** Registry entries this call closed because a fix pass fixed their finding. */
  fixed: number[];
  /** Findings whose fingerprint the registry already held. */
  alreadyRecorded: number;
}

function relative(cwd: string, abs: string): string {
  return path.relative(cwd, abs).split(path.sep).join('/');
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

/** Ledger entries through the ledger's own path resolver (workstream-aware); a malformed ledger throws. */
function readEntries(cwd: string): WindowEntry[] {
  return brokenWindowsMod.readLedgerEntries(cwd);
}

/** A WindowsError of the registry with the way to repair it appended; anything else passes through. */
function withRepairHint(e: unknown): unknown {
  if (e instanceof brokenWindowsMod.WindowsError) {
    return new brokenWindowsMod.WindowsError(
      e.reason,
      `${e.message} Repair the WINDOWS.md ledger (resolve merge-conflict markers, or restore the last committed copy), check it with \`gsd-tools windows status\`, then re-run.`,
    );
  }
  return e;
}

/** One line, no tabs, no 4-backtick run, so the text survives the ledger's JSON fence and its table. */
function ledgerText(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/`{4,}/g, '```').trim();
}

function ledgerFile(file: string | null): string {
  if (file === null || file.includes('\0') || path.isAbsolute(file) || /(^|[/\\])\.\.([/\\]|$)/.test(file)) return '';
  return file;
}

function toInput(e: DeferredEntry): WindowInput {
  return {
    kind: e.kind,
    phase: e.phase,
    file: ledgerFile(e.file),
    line: e.line,
    description: ledgerText(e.description),
    status: e.status,
    reason: ledgerText(e.reason),
    severity: e.severity,
    fingerprint: e.fingerprint,
  };
}

function toSettled(entry: WindowEntry): SettledFinding {
  return {
    windowId: entry.id,
    fingerprint: entry.fingerprint ?? '',
    severity: entry.severity ?? 'info',
    status: entry.status === 'deferred' ? 'deferred' : 'open',
    outcome: entry.status === 'deferred' ? 'deferred' : 'backlog',
    reason: entry.reason,
  };
}

// ─── Window reviews ──────────────────────────────────────────────────────────

/**
 * Settle one window review: record every finding no fix pass fixed (Info as `deferred`, the rest
 * `open`) once, and close the entries its fix pass fixed. `dir` is the absolute window directory;
 * a review not composed yet throws.
 */
export function settleWindowReview(cwd: string, dir: string): Settlement {
  const review = readOrNull(path.join(dir, WINDOW_FILES.review));
  if (review === null) throw new Error(`no ${WINDOW_FILES.review} in ${dir} — run review window-compose first`);
  // Nothing reviewed, nothing to record: the registry is not touched (a damaged one must not block a clean review).
  if (parseReviewFindings(review).length === 0) return { recorded: [], fixed: [], alreadyRecorded: 0 };
  let entries: WindowEntry[];
  try {
    entries = readEntries(cwd);
  } catch (e) {
    throw withRepairHint(e);
  }
  const known = new Set<string>();
  for (const e of entries) {
    const fp = brokenWindowsMod.entryFingerprint(e);
    if (fp !== null) known.add(fp);
  }
  const fixReport = readOrNull(path.join(dir, WINDOW_FILES.fixReport));
  const phase = path.basename(dir);
  const planned = [
    ...deferredWindowEntries(review, fixReport, known, phase),
    // The same defect class, found by the fixer's sweep outside the files it fixed (S12).
    ...(fixReport === null ? [] : classSweepEntries(fixReport, parseReviewFindings(review), known, phase)),
  ];
  const fixedIds = fixedWindowEntryIds(review, fixReport, entries);
  const inputs: WindowInput[] = planned.map(toInput);
  let result: ReturnType<typeof brokenWindowsMod.recordWindows>;
  try {
    result = brokenWindowsMod.recordWindows(cwd, { append: inputs, fixedIds });
  } catch (e) {
    throw withRepairHint(e);
  }
  // `planned` leaves out what the registry already holds; count those too, so the summary is the whole story.
  const held = openWindowFindings(review, fixReport).findings.filter((f) => f.fingerprint !== null && known.has(f.fingerprint)).length;
  return { recorded: result.appended.map(toSettled), fixed: result.fixed, alreadyRecorded: result.alreadyRecorded + held };
}

/** Directories of the window reviews under `<planning>/reviews` that hold a composed REVIEW.md, oldest first. */
export function windowReviewDirs(cwd: string): string[] {
  const root = path.join(planningDir(cwd), REVIEWS_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .sort()
    .map((n) => path.join(root, n))
    .filter((d) => fs.existsSync(path.join(d, WINDOW_FILES.review)));
}

export interface WindowsSettlement extends Settlement {
  /** Window reviews settled. */
  windows: number;
}

/** Settle every window review on disk (the `milestone:pre` step): older windows of the milestone included. */
export function settleWindowReviews(cwd: string): WindowsSettlement {
  const total: WindowsSettlement = { windows: 0, recorded: [], fixed: [], alreadyRecorded: 0 };
  for (const dir of windowReviewDirs(cwd)) {
    const one = settleWindowReview(cwd, dir);
    total.windows++;
    total.recorded.push(...one.recorded);
    total.fixed.push(...one.fixed);
    total.alreadyRecorded += one.alreadyRecorded;
  }
  return total;
}

// ─── Phase reviews ───────────────────────────────────────────────────────────

/**
 * The lens a phase review's findings are fingerprinted under: one per phase, so the same file and
 * title in two phases are two findings (a window finding carries its own lens). `phase` is
 * normalized once, here, to the registry's one spelling.
 */
export function phaseReviewLens(phase: string): string {
  return `phase-review:${brokenWindowsMod.normalizePhaseLabel(phase)}`;
}

/**
 * A fingerprint per finding of ONE review. Same lens, file and title more than once in a review
 * (two copies of a defect in one file) get the occurrence number in the hash — never the line, so
 * a fingerprint survives lines moving — and stay two findings.
 */
export function phaseFingerprints(findings: readonly ReviewFinding[], phase: string): Map<ReviewFinding, string> {
  const lens = phaseReviewLens(phase);
  const seen = new Map<string, number>();
  const out = new Map<ReviewFinding, string>();
  for (const f of findings) {
    const base = findingFingerprint(lens, f);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.set(f, n === 0 ? base : findingFingerprint(`${lens}#${n + 1}`, f));
  }
  return out;
}

const FINDING_ID = /^(?:CR|BL|WR|IN)-\d+$/;
const DISPOSITIONS: ReadonlySet<string> = new Set(['open', 'fixed', 'skipped', 'deferred']);

interface LedgerRow {
  disposition: 'open' | 'fixed' | 'skipped' | 'deferred';
  source: string;
}

/** One `| ID | severity | disposition | source |` row of the ledger table; null for any other line. */
function parseRow(line: string): (LedgerRow & { id: string; severity: string }) | null {
  if (!line.trimStart().startsWith('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length < 4 || !FINDING_ID.test(cells[0]) || !DISPOSITIONS.has(cells[2])) return null;
  return { id: cells[0], severity: cells[1], disposition: cells[2] as LedgerRow['disposition'], source: cells.slice(3).join('|') };
}

/** The rows of a phase REVIEW-DISPOSITION.md table, by finding id. */
export function readDispositionRows(text: string): Map<string, LedgerRow> {
  const rows = new Map<string, LedgerRow>();
  for (const line of splitLines(text)) {
    const row = parseRow(line);
    if (row !== null) rows.set(row.id, { disposition: row.disposition, source: row.source.replace(/\s*\(not in the current review\)\s*$/, '').trim() });
  }
  return rows;
}

/**
 * `text` with the given findings' ledger rows set to `deferred` (Source = the new text) and the
 * frontmatter `disposition:` lines and `open:` count brought in step. Only rows named in `updates`
 * change; a ledger without them comes back as it was.
 */
export function applyDispositionUpdates(text: string, updates: ReadonlyMap<string, { disposition: 'deferred'; source: string }>): string {
  if (updates.size === 0) return text;
  const lines = text.split('\n');
  let currentId: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const row = parseRow(lines[i]);
    if (row !== null) {
      const update = updates.get(row.id);
      if (update !== undefined) lines[i] = `| ${row.id} | ${escapeCell(row.severity)} | ${update.disposition} | ${escapeCell(update.source)} |`;
      continue;
    }
    const idLine = /^ {2}- id: ((?:CR|BL|WR|IN)-\d+)\s*$/.exec(lines[i]);
    if (idLine !== null) currentId = idLine[1];
    const dispositionLine = /^( {4}disposition: )\S+\s*$/.exec(lines[i]);
    if (dispositionLine !== null && currentId !== null) {
      const update = updates.get(currentId);
      if (update !== undefined) lines[i] = `${dispositionLine[1]}${update.disposition}`;
    }
  }
  const open = lines.filter((l) => /^ {4}disposition: open\s*$/.test(l)).length;
  return lines.map((l) => (/^open: \d+\s*$/.test(l) ? `open: ${open}` : l)).join('\n');
}

export interface PhaseReviewSettlement extends Settlement {
  /** The phase REVIEW.md settled (basename). */
  review: string;
  findings: number;
  patched: number;
  /** Disposition-ledger rows rewritten (0 when the phase has no ledger). */
  ledgerRows: number;
  /** What a person should know: findings fixed but not closed in the registry because it is unreadable. */
  warnings: string[];
  /** Project-relative files this call changed (the registry, the rewritten ledger): what a docs commit stages. */
  files: string[];
}

/** A finding the review reports, with the fate the fix pass and the ledger already gave it. */
function phaseInputs(
  findings: readonly ReviewFinding[],
  fingerprints: ReadonlyMap<ReviewFinding, string>,
  fixReport: string | null,
  rows: ReadonlyMap<string, LedgerRow>,
  phase: string,
): { inputs: WindowInput[]; patched: ReviewFinding[]; open: Array<{ finding: ReviewFinding; fingerprint: string }> } {
  const fixed = fixReport === null ? new Set<string>() : fixedFindingIds(fixReport);
  const inputs: WindowInput[] = [];
  const patched: ReviewFinding[] = [];
  const open: Array<{ finding: ReviewFinding; fingerprint: string }> = [];
  for (const f of findings) {
    const row = rows.get(f.id);
    if (fixed.has(f.id) || row?.disposition === 'fixed') {
      patched.push(f);
      continue;
    }
    const fingerprint = fingerprints.get(f) ?? findingFingerprint(phaseReviewLens(phase), f);
    const fate = unfixedFindingFate(f.severity, fixReport !== null);
    const title = f.title.replace(/\s+/g, ' ').trim();
    // An owner's `deferred` (with the reason in the Source cell) and a fixer's `skipped` keep their words.
    const said = row !== undefined && row.disposition !== 'open' && row.source !== '' && row.source !== '-' ? row.source : null;
    const deferredByHand = row?.disposition === 'deferred';
    const reason = said === null ? fate.reason : row?.disposition === 'skipped' ? `fix pass skipped it: ${said}` : said;
    inputs.push({
      kind: fate.kind,
      phase,
      file: ledgerFile(f.file),
      line: f.line,
      description: ledgerText(`phase review ${f.id}: ${title} [${fingerprint}]`),
      status: deferredByHand ? 'deferred' : fate.status,
      reason: ledgerText(reason),
      severity: f.severity,
      fingerprint,
    });
    open.push({ finding: f, fingerprint });
  }
  return { inputs, patched, open };
}

/**
 * Settle one phase review: `reviewFile`, its sibling REVIEW-FIX.md and REVIEW-DISPOSITION.md (same
 * name, `-REVIEW` → `-REVIEW-FIX` / `-REVIEW-DISPOSITION`). Every finding no fix pass fixed is
 * recorded in WINDOWS.md once (by fingerprint) and its ledger row, when the phase has one, is set
 * `deferred` with the registry id; a fixed finding closes the entry an earlier settle recorded.
 * Safe to run again at any point: the fix pass that comes later closes what it fixes.
 */
export function settlePhaseReview(cwd: string, reviewFile: string, phase: string): PhaseReviewSettlement {
  const review = fs.readFileSync(reviewFile, 'utf-8');
  const stem = reviewFile.replace(/REVIEW\.md$/, '');
  const fixReport = readOrNull(`${stem}REVIEW-FIX.md`);
  const dispositionFile = `${stem}REVIEW-DISPOSITION.md`;
  const ledger = readOrNull(dispositionFile);
  const rows = ledger === null ? new Map<string, LedgerRow>() : readDispositionRows(ledger);
  const phaseKey = brokenWindowsMod.normalizePhaseLabel(phase);
  const findings = parseReviewFindings(review);
  const fingerprints = phaseFingerprints(findings, phaseKey);
  const { inputs, patched, open } = phaseInputs(findings, fingerprints, fixReport, rows, phaseKey);
  // The same defect class, found by the fixer's sweep outside the files it fixed (S12).
  if (fixReport !== null) inputs.push(...classSweepEntries(fixReport, findings, new Set(), phaseKey).map(toInput));

  // The registry is read only when there is something to write or to close; a damaged one then
  // refuses (losing a finding is worse), naming the repair — and is left alone when there is nothing to do.
  let byFingerprint = new Map<string, WindowEntry>();
  const warnings: string[] = [];
  if (inputs.length > 0 || patched.length > 0) {
    try {
      for (const e of readEntries(cwd)) {
        const fp = brokenWindowsMod.entryFingerprint(e);
        if (fp !== null) byFingerprint.set(fp, e);
      }
    } catch (e) {
      if (inputs.length > 0) throw withRepairHint(e);
      byFingerprint = new Map();
      // Nothing to record, so the close goes on — but a fixed finding's entry stays `open`, and that is said.
      if (patched.length > 0) warnings.push(`${patched.length} fixed finding(s) not closed in the registry: it is unreadable (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  // A finding fixed after an earlier settle recorded it: close its entry.
  const fixedIds = patched
    .map((f) => byFingerprint.get(fingerprints.get(f) ?? ''))
    .filter((e): e is WindowEntry => e !== undefined && (e.status === 'open' || e.status === 'deferred'))
    .map((e) => e.id);
  let result: ReturnType<typeof brokenWindowsMod.recordWindows> = { appended: [], alreadyRecorded: 0, fixed: [] };
  if (inputs.length > 0 || fixedIds.length > 0) {
    try {
      result = brokenWindowsMod.recordWindows(cwd, { append: inputs, fixedIds });
    } catch (e) {
      throw withRepairHint(e);
    }
  }

  let ledgerRows = 0;
  if (ledger !== null && open.length > 0) {
    const after = new Map<string, WindowEntry>();
    for (const e of readEntries(cwd)) {
      const fp = brokenWindowsMod.entryFingerprint(e);
      if (fp !== null) after.set(fp, e);
    }
    const updates = new Map<string, { disposition: 'deferred'; source: string }>();
    for (const { finding, fingerprint } of open) {
      const row = rows.get(finding.id);
      const entry = after.get(fingerprint);
      if (entry === undefined || (row !== undefined && row.disposition !== 'open')) continue;
      const outcome = brokenWindowsMod.windowOutcome(entry);
      updates.set(finding.id, { disposition: 'deferred', source: `${outcome}: WINDOWS.md #${entry.id}${entry.reason === '' ? '' : ` — ${entry.reason}`}` });
    }
    const next = applyDispositionUpdates(ledger, updates);
    if (next !== ledger) {
      fs.writeFileSync(dispositionFile, next);
      ledgerRows = updates.size;
    }
  }
  return {
    recorded: result.appended.map(toSettled),
    fixed: result.fixed,
    alreadyRecorded: result.alreadyRecorded,
    review: path.basename(reviewFile),
    warnings,
    findings: patched.length + open.length,
    patched: patched.length,
    ledgerRows,
    files: [
      ...(result.appended.length > 0 || result.fixed.length > 0 ? [relative(cwd, path.join(planningDir(cwd), brokenWindowsMod.LEDGER_FILE_NAME))] : []),
      ...(ledgerRows > 0 ? [relative(cwd, dispositionFile)] : []),
    ],
  };
}

/** The REVIEW.md files of a phase directory (`REVIEW.md` or `<NN>-REVIEW.md`), by name. */
export function phaseReviewFiles(phaseDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(phaseDir);
  } catch {
    return [];
  }
  return names
    // `<NN>-REVIEW.md` only: `05-EVAL-REVIEW.md` and `05-UI-REVIEW.md` are other reviews, not this one.
    // phase-id-owner: a file-name filter (`<NN>-REVIEW.md`, nothing between the number and REVIEW), not phase-id parsing; the token is the owner's shape.
    .filter((n) => /^\d+[A-Z]?(?:\.\d+)*-REVIEW\.md$/.test(n))
    .sort()
    .map((n) => path.join(phaseDir, n));
}

/** Settle every phase review of `phaseDir`; empty when the phase was never reviewed. */
export function settlePhaseReviews(cwd: string, phaseDir: string, phase: string): PhaseReviewSettlement[] {
  return phaseReviewFiles(phaseDir).map((file) => settlePhaseReview(cwd, file, phase));
}
