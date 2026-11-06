/**
 * Broken-windows ledger — optionally enforced cross-phase defect register (issue #1950).
 *
 * Manages `.planning/WINDOWS.md`: a cross-phase ledger of small defects (stubs,
 * TODOs, skipped tests, lint warnings, unrun verifies, unmet truths, deviations).
 * When `workflow.windows_enforce` is true, `/gsd-ship` blocks while any entry is
 * `open`; an entry can be `waived` only with a recorded reason or `fixed`.
 *
 * The same ledger is the registry of review findings no fix pass took (S10, CR-4): a finding
 * outside the fix scope is recorded once, by its fingerprint, as `deferred` (Info, `kind: polish`:
 * recorded with a reason, never blocks ship) or `open` (Critical/Warning: blocks under enforcement).
 * `windowOutcome` names every entry in the review vocabulary `patched | backlog | deferred |
 * wontfix`; `windows list` reads them (planner, plan-checker, progress).
 *
 * LEAF MODULE — imports node:fs + node:path, the leaf frontmatter-fence.cjs (the one
 * frontmatter fence owner), plus two compiled sibling lib modules require()d at runtime:
 * workstream-inventory.cjs (the #4487 milestone stamp) and capability-lock.cjs (the #3780
 * cross-process ledger lock). No other src/ imports.
 *
 * Storage format (`.planning/WINDOWS.md`):
 *   ---
 *   schema_version: 1
 *   open_count: N
 *   waived_count: N
 *   fixed_count: N
 *   deferred_count: N   (absent in a ledger written before the `deferred` status)
 *   total_count: N
 *   last_updated: <ISO-8601>
 *   ---
 *   # Broken Windows Ledger
 *   <human-readable prose>
 *   ````json
 *   [ <entries array, canonical JSON> ]
 *   ````
 *
 * Frontmatter holds scalar counts (the FAST path the ship gate reads via jq
 * without parsing JSON). The JSON code block is the AUTHORITATIVE entries
 * source. The two must agree; read paths cross-check and fail closed on drift.
 *
 * Exports:
 *   Constants: REASON, LEDGER_FILE_NAME, SCHEMA_VERSION, KINDS
 *   Pure:      emptyLedger, parseLedger, renderLedger, appendWindow,
 *              markWaived, markFixed, openCount, findByStatus
 *   I/O:       cmdWindowsStatus, cmdWindowsAppend, cmdWindowsWaive,
 *              cmdWindowsMarkFixed
 *
 * Reasoning shape — every cmd* function returns JSON suitable for `--raw`:
 *   success: { ok: true,  ledger: <Ledger>, ... }
 *   failure: { ok: false, reason: <REASON.*>, message: <string> }
 * Failure throws an ExitError-shaped error carrying REASON so the gsd-tools
 * dispatcher's `--json-errors` mode emits it as a structured code (CONTRIBUTING.md
 * "Prohibited: Raw Text Matching"). The frozen REASON enum is the typed surface
 * tests assert against.
 */

import fs from 'node:fs';
import path from 'node:path';
import { locateFrontmatterFence } from './frontmatter-fence.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import workstreamInventory = require('./workstream-inventory.cjs');

// ─── Constants ─────────────────────────────────────────────────────────────

export const LEDGER_FILE_NAME = 'WINDOWS.md';
export const SCHEMA_VERSION = 1;

/**
 * Frozen reason enum. Tests assert against these — they are the typed surface
 * per CONTRIBUTING.md. Adding a new code requires updating this enum, the I/O
 * entry point that emits it, AND the test that locks Object.keys(REASON).sort()
 * — three coordinated changes that keep code and tests from drifting.
 */
export const REASON = Object.freeze({
  WINDOWS_OK: 'windows_ok',
  WINDOWS_LEDGER_MISSING: 'windows_ledger_missing',
  WINDOWS_LEDGER_MALFORMED: 'windows_ledger_malformed',
  WINDOWS_ID_NOT_FOUND: 'windows_id_not_found',
  WINDOWS_ALREADY_RESOLVED: 'windows_already_resolved',
  WINDOWS_WAIVE_REASON_EMPTY: 'windows_waive_reason_empty',
  WINDOWS_INVALID_KIND: 'windows_invalid_kind',
  WINDOWS_INVALID_FILE: 'windows_invalid_file',
  WINDOWS_INVALID_TEXT: 'windows_invalid_text',
  WINDOWS_INVALID_ID: 'windows_invalid_id',
  WINDOWS_APPEND_MISSING_FIELD: 'windows_append_missing_field',
  WINDOWS_USAGE: 'windows_usage',
  // #3689: the rendered markdown table disagreed with the fenced JSON (the
  // sole source of truth) at the pre-write seam — refuse rather than silently
  // reconcile by overwriting the operator's hand-edit or dropping a row.
  WINDOWS_LEDGER_TABLE_DRIFT: 'windows_ledger_table_drift',
  // #3780: the read-compute-write cycle is serialized on a cross-process
  // ledger lock; this fires only when another writer held the lock past the
  // whole bounded retry budget — a typed, actionable refusal instead of a
  // silently-lost mutation reported as success.
  WINDOWS_LEDGER_LOCK: 'windows_ledger_lock',
});

/** Allowed window kinds. Aligned with the issue's enumerated sources. */
export const KINDS = Object.freeze([
  'stub',
  'todo',
  'fixme',
  'skipped-test',
  'lint-warning',
  'unmet-truth',
  'unrun-verify',
  'deviation',
  'polish',
]);

const KIND_SET = new Set(KINDS);

// ─── Types ─────────────────────────────────────────────────────────────────

export type WindowKind =
  | 'stub'
  | 'todo'
  | 'fixme'
  | 'skipped-test'
  | 'lint-warning'
  | 'unmet-truth'
  | 'unrun-verify'
  | 'deviation'
  | 'polish';

export type WindowStatus = 'open' | 'waived' | 'fixed' | 'deferred';

/** The statuses an entry can still be resolved from (`windows fixed`, `windows waive`). */
const UNRESOLVED_STATUSES: ReadonlySet<WindowStatus> = new Set<WindowStatus>(['open', 'deferred']);

/** How serious the review finding behind an entry was; absent on an entry that is not a review finding. */
export type WindowSeverity = 'critical' | 'warning' | 'info';
const SEVERITY_SET: ReadonlySet<string> = new Set(['critical', 'warning', 'info']);

/**
 * The fate of a review finding, in the vocabulary of the review pipeline (`refuted` never reaches
 * the ledger — the composer drops a refuted finding before anything is recorded).
 *   patched   `fixed`     a fix landed
 *   wontfix   `waived`    the owner accepted it, with a reason
 *   deferred  `deferred`  outside the fix scope (Info), recorded with a reason; does not block ship
 *   backlog   `open`      not taken by the fix pass; blocks ship while `workflow.windows_enforce` is on
 */
export type WindowOutcome = 'patched' | 'wontfix' | 'deferred' | 'backlog';

export function windowOutcome(entry: Pick<WindowEntry, 'status'>): WindowOutcome {
  switch (entry.status) {
    case 'fixed': return 'patched';
    case 'waived': return 'wontfix';
    case 'deferred': return 'deferred';
    default: return 'backlog';
  }
}

export interface WindowEntry {
  id: number;
  kind: WindowKind;
  phase: string;
  file: string;        // '' when not applicable
  line: number | null; // null when not applicable
  description: string;
  status: WindowStatus;
  reason: string;      // required when 'waived' or 'deferred'; optional on a review finding left 'open' (why it was not taken)
  recorded_at: string; // ISO-8601
  resolved_at: string | null;
  // #4487: the workstream's resolved milestone version (e.g. "v2.0") at the
  // moment the entry was recorded, or null when it could not be resolved.
  // Phase numbers are unique only within one active phases/ directory --
  // `milestone complete` archives phases and frees their numbers for reuse,
  // so two milestones routinely produce entries under the same `phase`
  // value with nothing to distinguish them. Absence (on an entry recorded
  // before this field existed) reads as "recorded before this change" --
  // validateEntryShape below does NOT require this key, so existing ledgers
  // stay valid with no migration. Optional (not `| null` alone): a genuinely
  // absent key must survive parseLedger -> renderLedger as absent, not as an
  // explicit `null`, or every legacy entry picks up permanent JSON noise
  // the first time ANY entry in the ledger is touched (JSON.stringify drops
  // an `undefined` property but keeps an explicit `null` one).
  milestone?: string | null;
  // S10: an entry that records a review finding carries the finding's severity and its stable
  // fingerprint (`wr:<10hex>`, src/window-review.cts `findingFingerprint`), which also ends the
  // description. Optional for the same reason as `milestone`: an entry recorded before these
  // fields existed has neither key, and that must survive parse -> render untouched.
  severity?: WindowSeverity;
  fingerprint?: string;
}

/** Input shape for appendWindow — id/timestamps are assigned by the fn; status is `open` unless `deferred` is asked for. */
export type WindowInput = Pick<WindowEntry, 'kind' | 'phase' | 'description'> &
  Partial<Pick<WindowEntry, 'file' | 'line' | 'milestone' | 'severity' | 'fingerprint'>> & {
    status?: 'open' | 'deferred';
    /** Required with `status: 'deferred'`: why the finding was not taken. */
    reason?: string;
  };

export interface Ledger {
  schema_version: number;
  open_count: number;
  waived_count: number;
  fixed_count: number;
  deferred_count: number;
  total_count: number;
  last_updated: string;
  entries: WindowEntry[];
}

// ─── Errors ────────────────────────────────────────────────────────────────

/**
 * Error carrying a REASON code. gsd-tools.cjs's `--json-errors` mode catches
 * this and emits `{ ok: false, reason: err.reason, message: err.message }` to
 * stderr; otherwise the message goes to stderr as plain text and the exit
 * code is non-zero.
 */
export class WindowsError extends Error {
  reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'WindowsError';
    this.reason = reason;
  }
}

// ─── Pure: constructors + counts ───────────────────────────────────────────

export function emptyLedger(now: string): Ledger {
  return {
    schema_version: SCHEMA_VERSION,
    open_count: 0,
    waived_count: 0,
    fixed_count: 0,
    deferred_count: 0,
    total_count: 0,
    last_updated: now,
    entries: [],
  };
}

export function openCount(ledger: Ledger): number {
  return ledger.open_count;
}

export function findByStatus(ledger: Ledger, status: WindowStatus): WindowEntry[] {
  return ledger.entries.filter((e) => e.status === status);
}

function recomputeCounts(ledger: Ledger): Ledger {
  let open = 0, waived = 0, fixed = 0, deferred = 0;
  for (const e of ledger.entries) {
    if (e.status === 'open') open++;
    else if (e.status === 'waived') waived++;
    else if (e.status === 'fixed') fixed++;
    else if (e.status === 'deferred') deferred++;
  }
  return {
    ...ledger,
    open_count: open,
    waived_count: waived,
    fixed_count: fixed,
    deferred_count: deferred,
    total_count: ledger.entries.length,
  };
}

function validateKind(kind: unknown): asserts kind is WindowKind {
  if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_KIND,
      `Invalid window kind: ${JSON.stringify(kind)}. Allowed: ${KINDS.join(', ')}.`,
    );
  }
}

function validateDescription(description: unknown): string {
  if (typeof description !== 'string' || description.trim() === '') {
    throw new WindowsError(
      REASON.WINDOWS_APPEND_MISSING_FIELD,
      'Window description must be a non-empty string.',
    );
  }
  rejectBacktickRun(description, 'description');
  return description;
}

/**
 * Reject any string field that contains a 4-backtick run. The ledger's JSON
 * code block uses a 4-backtick fence; a 4-backtick run inside stringified
 * entry text would terminate the fence early and brick the next parse
 * (issue #1950 review H1). JSON.stringify does not escape backticks, so we
 * must catch them at validate time.
 */
function rejectBacktickRun(value: string, field: string): void {
  if (value.includes(FORBIDDEN_BACKTICK_RUN)) {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_TEXT,
      `Window ${field} contains a 4-backtick run, which would corrupt the ledger's JSON code fence.`,
    );
  }
}

function validateFile(file: unknown): string {
  if (file == null || file === '') return '';
  if (typeof file !== 'string') {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_FILE,
      'Window file must be a string when provided.',
    );
  }
  // Reject path traversal — the ledger is a project-local artifact; absolute or
  // parent-escaping paths serve no legitimate purpose and could mislead a human
  // reviewer into investigating the wrong location. Reject NUL bytes too.
  if (file.includes('\0')) {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_FILE,
      'Window file contains a NUL byte.',
    );
  }
  if (path.isAbsolute(file) || /(^|[/\\])\.\.([/\\]|$)/.test(file)) {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_FILE,
      `Window file rejects path traversal/absolute paths: ${file}`,
    );
  }
  return file;
}

function validateLine(line: unknown): number | null {
  if (line == null || line === '') return null;
  // Strict: number or numeric string only; reject garbage like "abc" (which
  // Number() would silently coerce to NaN → null, hiding type drift). Issue
  // #1950 review M2.
  const n = typeof line === 'number' ? line : Number(line);
  if (!Number.isInteger(n) || n < 1) {
    throw new WindowsError(
      REASON.WINDOWS_APPEND_MISSING_FIELD,
      `Window line must be a positive integer when provided (got: ${JSON.stringify(line)}).`,
    );
  }
  return n;
}

const FINGERPRINT_RE = /^wr:[0-9a-f]{10}$/;

function nextId(entries: WindowEntry[]): number {
  let max = 0;
  for (const e of entries) if (e.id > max) max = e.id;
  return max + 1;
}

/**
 * Append a window to the ledger. Assigns the next dense id (max+1), sets
 * status=open, timestamps via opts.now.
 *
 * Concurrency (issue #1950 review L2, superseded by #3780): as a PURE
 * function this operates on whatever ledger snapshot it is passed and cannot
 * see concurrent writers — serialization is the CALLER's job. The I/O entry
 * points below (cmdWindowsAppend/Waive/MarkFixed) now discharge that duty by
 * holding the cross-process ledger lock across their whole
 * read-compute-write cycle, so the previously-documented loss (two parallel
 * writers, second rename wins, first entry silently gone) can no longer
 * occur through the CLI.
 */
export function appendWindow(
  ledger: Ledger,
  input: WindowInput,
  opts: { now: string } = { now: new Date().toISOString() },
): { ledger: Ledger; entry: WindowEntry } {
  validateKind(input.kind);
  const description = validateDescription(input.description);
  const file = validateFile(input.file);
  const line = validateLine(input.line);

  const status = input.status ?? 'open';
  if (status !== 'open' && status !== 'deferred') {
    throw new WindowsError(REASON.WINDOWS_USAGE, `A window is recorded open or deferred; got ${JSON.stringify(status)}.`);
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (status === 'deferred' && reason === '') {
    throw new WindowsError(REASON.WINDOWS_APPEND_MISSING_FIELD, 'A deferred window requires a recorded reason.');
  }
  rejectBacktickRun(reason, 'reason');
  if (input.severity !== undefined && !SEVERITY_SET.has(input.severity)) {
    throw new WindowsError(REASON.WINDOWS_USAGE, `Unknown severity: ${JSON.stringify(input.severity)}.`);
  }
  if (input.fingerprint !== undefined && !FINGERPRINT_RE.test(input.fingerprint)) {
    throw new WindowsError(REASON.WINDOWS_USAGE, `A fingerprint is wr:<10 hex digits>; got ${JSON.stringify(input.fingerprint)}.`);
  }

  const id = nextId(ledger.entries);
  const entry: WindowEntry = {
    id,
    kind: input.kind,
    phase: String(input.phase ?? ''),
    file,
    line,
    description,
    status,
    reason,
    recorded_at: opts.now,
    resolved_at: null,
    milestone: input.milestone ?? null,
    ...(input.severity !== undefined ? { severity: input.severity } : {}),
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
  };

  const entries = [...ledger.entries, entry];
  const result = recomputeCounts({ ...ledger, entries, last_updated: opts.now });
  return { ledger: result, entry };
}

function findEntryOrFail(ledger: Ledger, id: number): WindowEntry {
  const entry = ledger.entries.find((e) => e.id === id);
  if (!entry) {
    throw new WindowsError(
      REASON.WINDOWS_ID_NOT_FOUND,
      `No window with id ${id}.`,
    );
  }
  return entry;
}

function assertOpen(entry: WindowEntry): void {
  if (!UNRESOLVED_STATUSES.has(entry.status)) {
    throw new WindowsError(
      REASON.WINDOWS_ALREADY_RESOLVED,
      `Window ${entry.id} is already ${entry.status} (resolved_at=${entry.resolved_at}).`,
    );
  }
}

export function markWaived(
  ledger: Ledger,
  id: number,
  reason: string,
  opts: { now: string } = { now: new Date().toISOString() },
): Ledger {
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new WindowsError(
      REASON.WINDOWS_WAIVE_REASON_EMPTY,
      'Waive requires a non-empty recorded reason.',
    );
  }
  const entry = findEntryOrFail(ledger, id);
  assertOpen(entry);

  const newStatus: WindowStatus = 'waived';
  const entries = ledger.entries.map((e) =>
    e.id === id
      ? { ...e, status: newStatus, reason, resolved_at: opts.now }
      : e,
  );
  return recomputeCounts({ ...ledger, entries, last_updated: opts.now });
}

export function markFixed(
  ledger: Ledger,
  id: number,
  opts: { now: string } = { now: new Date().toISOString() },
): Ledger {
  const entry = findEntryOrFail(ledger, id);
  assertOpen(entry);

  const newStatus: WindowStatus = 'fixed';
  const entries = ledger.entries.map((e) =>
    e.id === id
      ? { ...e, status: newStatus, resolved_at: opts.now }
      : e,
  );
  return recomputeCounts({ ...ledger, entries, last_updated: opts.now });
}

// ─── Pure: parse / render ──────────────────────────────────────────────────

// JSON-FENCE strategy (issue #1950 review H1): a description containing the
// 3-backtick markdown fence sequence would terminate the code block early
// inside JSON.stringify output (which does not escape backticks), corrupting
// the file and bricking the next parse. We use a 4-backtick fence which
// cannot collide with anything JSON.stringify can emit on its own (JSON has
// no 4-backtick operator), AND validate that no entry's text fields contain
// a 4-backtick run, so the rendered file is provably reparseable.
const JSON_FENCE_OPEN = '````json';
const JSON_FENCE_CLOSE = '````';
const FORBIDDEN_BACKTICK_RUN = '````';

/**
 * #3689: the ledger table's fixed header row literal. `renderTable` emits it
 * on both the empty and non-empty branches; `extractTableRegion` anchors on
 * it to bound the table region. Hoisted to one constant so the two surfaces
 * cannot drift (see "Generative Fix Divergence" — CONTRIBUTING.md).
 */
const TABLE_HEADER_LINE =
  '| id | phase | kind | file | line | description | status | reason | recorded_at | resolved_at |';

// Reader-side fence tolerance (#3657): CommonMark formatters (Prettier et al.)
// normalize the written 4-backtick fence down to the shortest legal width (3)
// whenever the block body holds no backtick run — and a canonical-JSON ledger
// body never does. Both widths are valid CommonMark, so the reader locates the
// block by a line-anchored 3+ fence and closes on a run at least as wide as
// the opening one (CommonMark: a shorter run does not close). The writer above
// is unchanged — 4 backticks stay what renderLedger emits (#1950 review H1).

type JsonBlockSpan = { bodyStart: number; bodyEnd: number; afterClose: number };
type JsonBlockLookup =
  | { ok: true; span: JsonBlockSpan }
  | { ok: false; reason: 'missing-open' | 'unterminated' };

/**
 * Locate the entries JSON block by CommonMark fence rules rather than a fixed
 * literal width. Both parseJsonBlock (strict) and writeLedgerAtomic's #2893
 * prose preservation (lenient) go through this one function so read tolerance
 * and splice tolerance cannot drift (#3657). A backtick-only line can never
 * occur inside a body: JSON.stringify renders strings single-line-escaped, so
 * an inline run inside a description is never a close-fence candidate.
 *
 * Disambiguation (#3657 security review): an entry description may contain
 * newlines and 3-backtick runs (append validation rejects only 4+ runs), and
 * renderTable renders descriptions into the prose ABOVE the JSON block — so
 * hostile or accidental text can plant a second json fence above the real
 * one. renderLedger always emits the entries block as the FINAL fenced
 * section, so spans are scanned in REVERSE: prefer the latest span whose
 * entries length equals the frontmatter total_count (the real block always
 * satisfies it — parseLedger cross-checks that invariant), else the latest
 * span whose body is a JSON array, else the first span so corrupt bodies keep
 * their fail-closed parse errors. A mirror planted below with identical
 * length and identical entries is indistinguishable by construction — and
 * harmless.
 */
function locateJsonBlock(raw: string, expectedTotal?: number): JsonBlockLookup {
  const spans: JsonBlockSpan[] = [];
  for (const open of raw.matchAll(/^(`{3,})json[ \t]*\r?$/gm)) {
    const width = open[1].length;
    const bodyStart = (open.index ?? 0) + open[0].length;
    for (const close of raw.slice(bodyStart).matchAll(/^(`{3,})[ \t]*\r?$/gm)) {
      if (close[1].length < width) continue;
      const bodyEnd = bodyStart + (close.index ?? 0);
      const closeLineEnd = raw.indexOf('\n', bodyEnd);
      spans.push({
        bodyStart,
        bodyEnd,
        afterClose: closeLineEnd === -1 ? raw.length : closeLineEnd + 1,
      });
      break; // CommonMark: the first qualifying close ends this fence block
    }
  }
  if (spans.length === 0) {
    const sawOpen = /^(`{3,})json[ \t]*\r?$/m.test(raw);
    return { ok: false, reason: sawOpen ? 'unterminated' : 'missing-open' };
  }
  const parseBody = (s: JsonBlockSpan): unknown => {
    try {
      return JSON.parse(raw.slice(s.bodyStart, s.bodyEnd).trim());
    } catch {
      return undefined;
    }
  };
  if (expectedTotal !== undefined) {
    for (let i = spans.length - 1; i >= 0; i--) {
      const body = parseBody(spans[i]);
      if (Array.isArray(body) && body.length === expectedTotal) {
        return { ok: true, span: spans[i] };
      }
    }
  }
  for (let i = spans.length - 1; i >= 0; i--) {
    if (Array.isArray(parseBody(spans[i]))) {
      return { ok: true, span: spans[i] };
    }
  }
  return { ok: true, span: spans[0] };
}

/**
 * Minimal strict frontmatter parser for flat scalar keys. Only supports the
 * shape this module emits: `key: <number|string>` per line. Throws on any
 * structural deviation — fail-closed on drift.
 */
function parseFrontmatterStrict(raw: string): Record<string, number | string> {
  // The block is the one the one fence owner finds (`locateFrontmatterFence`).
  const fence = locateFrontmatterFence(raw);
  if (!fence) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      'Ledger missing frontmatter opening ---',
    );
  }
  if (!fence.closed) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      'Ledger missing frontmatter closing ---',
    );
  }
  const yamlBody = raw.slice(fence.openEnd, fence.bodyEnd);
  const out: Record<string, number | string> = {};
  for (const rawLine of yamlBody.split(/\r?\n/)) {
    // #3116: strip a trailing CR per line (`.` never matches CR, so the key: value regex
    // below would fail on it) without touching the rest of `raw`, which parseJsonBlock also
    // slices by byte offset.
    const line = rawLine.replace(/\r$/, '');
    if (line.trim() === '') continue;
    const m = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (!m) {
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_MALFORMED,
        `Ledger frontmatter line is not key: value: ${JSON.stringify(line)}`,
      );
    }
    const [, key, valueStr] = m;
    const trimmed = valueStr.trim();
    if (/^-?\d+$/.test(trimmed)) {
      out[key] = Number(trimmed);
    } else if (/^-?\d+\.\d+$/.test(trimmed)) {
      out[key] = Number(trimmed);
    } else {
      // String — strip surrounding quotes if present.
      out[key] =
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
          ? trimmed.slice(1, -1)
          : trimmed;
    }
  }
  return out;
}

function parseJsonBlock(raw: string, expectedTotal?: number): WindowEntry[] {
  const span = locateJsonBlock(raw, expectedTotal);
  if (!span.ok) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      span.reason === 'missing-open'
        ? 'Ledger missing JSON code block for entries.'
        : 'Ledger JSON code block not terminated.',
    );
  }
  const jsonText = raw.slice(span.span.bodyStart, span.span.bodyEnd).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger JSON block failed to parse: ${(e as Error).message}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      'Ledger JSON block must be an array.',
    );
  }
  return parsed.map(validateEntryShape);
}

function validateEntryShape(e: unknown, i: number): WindowEntry {
  if (typeof e !== 'object' || e === null) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger entry ${i} is not an object.`,
    );
  }
  const o = e as Record<string, unknown>;
  const required = ['id', 'kind', 'phase', 'file', 'description', 'status', 'reason', 'recorded_at'];
  for (const k of required) {
    if (!(k in o)) {
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_MALFORMED,
        `Ledger entry ${i} missing required field: ${k}`,
      );
    }
  }
  if (typeof o.id !== 'number' || !Number.isInteger(o.id) || o.id < 1) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger entry ${i} has invalid id.`,
    );
  }
  if (typeof o.kind !== 'string' || !KIND_SET.has(o.kind)) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger entry ${i} has invalid kind: ${JSON.stringify(o.kind)}`,
    );
  }
  if (typeof o.status !== 'string' || !['open', 'waived', 'fixed', 'deferred'].includes(o.status)) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger entry ${i} has invalid status: ${JSON.stringify(o.status)}`,
    );
  }
  if (typeof o.description !== 'string' || typeof o.reason !== 'string') {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger entry ${i} has non-string description/reason.`,
    );
  }
  const phaseStr = typeof o.phase === 'string'
    ? o.phase
    : (o.phase == null ? '' : typeof o.phase === 'number' || typeof o.phase === 'boolean' ? String(o.phase) : '');
  const recordedStr = typeof o.recorded_at === 'string'
    ? o.recorded_at
    : (o.recorded_at == null ? '' : typeof o.recorded_at === 'number' || typeof o.recorded_at === 'boolean' ? String(o.recorded_at) : '');
  const resolvedStr = typeof o.resolved_at === 'string'
    ? o.resolved_at
    : (o.resolved_at == null ? null : typeof o.resolved_at === 'number' || typeof o.resolved_at === 'boolean' ? String(o.resolved_at) : null);
  return {
    id: o.id,
    kind: o.kind as WindowKind,
    phase: phaseStr,
    file: typeof o.file === 'string' ? o.file : '',
    line: o.line == null ? null : (Number(o.line) || null),
    description: o.description,
    status: o.status as WindowStatus,
    reason: o.reason,
    recorded_at: recordedStr,
    resolved_at: resolvedStr,
    // #4487: NOT in `required` above -- an entry recorded before this field
    // existed has no `milestone` key at all, and that must parse cleanly.
    // Preserve the absence itself -- by not materializing the property at
    // all, via the conditional spread below, rather than assigning it
    // `milestone: undefined` (an object literal property set to `undefined`
    // is still an OWN property; `'milestone' in entry` reads true either
    // way) -- so a genuinely absent key stays absent both to `in` and to
    // JSON.stringify on re-render. Collapsing absence to an explicit null
    // instead would stamp every legacy entry with permanent
    // `"milestone": null` noise the moment the ledger is next touched. A
    // genuinely-recorded-but-unresolvable milestone (set by appendWindow)
    // is still an explicit null and round-trips as one.
    ...('milestone' in o ? { milestone: typeof o.milestone === 'string' ? o.milestone : null } : {}),
    // S10: likewise absent on an entry that is not a review finding; a malformed value is dropped, not trusted.
    ...(typeof o.severity === 'string' && SEVERITY_SET.has(o.severity) ? { severity: o.severity as WindowSeverity } : {}),
    ...(typeof o.fingerprint === 'string' && FINGERPRINT_RE.test(o.fingerprint) ? { fingerprint: o.fingerprint } : {}),
  };
}

/**
 * #5418: when the frontmatter counts disagree with the parsed entries, the usual
 * cause is a hand-edited table: a row added to the rendered table (and the counts
 * bumped to match) while the fenced JSON block, the sole source of entries, was left
 * behind. Names the row ids the table and the JSON block disagree about so the
 * counts message does not point at the (correct) frontmatter. Returns '' when there
 * is nothing to add. Best-effort by design: it runs while a WindowsError is already
 * on its way out, so it must never throw and replace that error.
 */
/** Row ids spelled out in the divergence note; the rest are counted. */
const ROW_ID_LIST_LIMIT = 20;

function describeTableJsonDivergence(raw: string, entries: WindowEntry[]): string {
  try {
    // The hint is the PARSED entry count, not frontmatter total_count: the latter
    // is the number that is wrong here.
    const table = extractTableRegion(raw, entries.length);
    if (table === null) return '';
    const rowId = (line: string): string => (line.split('|')[1] ?? '').trim();
    // Ids are positive integers (the JSON side enforces it), so a first cell that is
    // not one — the `_(none)_` empty-ledger placeholder, a continuation line of a
    // multi-line description, control characters — is not a row id and is never
    // echoed into the message.
    const tableIds = new Set<string>();
    const tableLines = table.split('\n');
    for (let i = 2; i < tableLines.length; i++) {
      if (!tableLines[i].startsWith('|')) continue;
      const id = rowId(tableLines[i]);
      if (/^\d{1,15}$/.test(id)) tableIds.add(id);
    }
    const jsonIds = new Set(entries.map((e) => String(e.id)));
    const byNumber = (a: string, b: string): number => Number(a) - Number(b);
    const list = (ids: string[]): string => {
      const shown = ids.slice(0, ROW_ID_LIST_LIMIT).join(', ');
      return ids.length > ROW_ID_LIST_LIMIT ? `${shown} and ${ids.length - ROW_ID_LIST_LIMIT} more` : shown;
    };
    const tableOnly = [...tableIds].filter((id) => !jsonIds.has(id)).sort(byNumber);
    const jsonOnly = [...jsonIds].filter((id) => !tableIds.has(id)).sort(byNumber);
    const parts: string[] = [];
    if (tableOnly.length > 0) {
      parts.push(`row id(s) in the table but not in the fenced JSON block: ${list(tableOnly)}`);
    }
    if (jsonOnly.length > 0) {
      parts.push(`row id(s) in the fenced JSON block but not in the table: ${list(jsonOnly)}`);
    }
    if (parts.length === 0) return '';
    return ` The table and the fenced JSON block disagree (${parts.join('; ')}). The JSON block is the ` +
      'authoritative entries source: add the missing entries there (or remove the stray table rows) ' +
      'and keep the frontmatter counts in step with it.';
  } catch {
    return '';
  }
}

export function parseLedger(raw: string): Ledger {
  const fm = parseFrontmatterStrict(raw);
  if (fm.schema_version !== SCHEMA_VERSION) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger schema_version must be ${SCHEMA_VERSION}; got ${JSON.stringify(fm.schema_version)}.`,
    );
  }
  const requiredCounts = ['open_count', 'waived_count', 'fixed_count', 'total_count'];
  for (const k of requiredCounts) {
    const v = fm[k];
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_MALFORMED,
        `Ledger ${k} must be an integer; got ${JSON.stringify(v)}.`,
      );
    }
  }
  if (typeof fm.last_updated !== 'string') {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger last_updated must be a string; got ${JSON.stringify(fm.last_updated)}.`,
    );
  }

  const entries = parseJsonBlock(raw, typeof fm.total_count === 'number' ? fm.total_count : undefined);
  const ledger: Ledger = {
    schema_version: SCHEMA_VERSION,
    open_count: typeof fm.open_count === 'number' ? fm.open_count : 0,
    waived_count: typeof fm.waived_count === 'number' ? fm.waived_count : 0,
    fixed_count: typeof fm.fixed_count === 'number' ? fm.fixed_count : 0,
    // Absent in a ledger written before the `deferred` status: nothing could be deferred then.
    deferred_count: typeof fm.deferred_count === 'number' ? fm.deferred_count : 0,
    total_count: typeof fm.total_count === 'number' ? fm.total_count : 0,
    last_updated: typeof fm.last_updated === 'string' ? fm.last_updated : '',
    entries,
  };

  // Cross-check: frontmatter counts must agree with entries-derived counts.
  const recomputed = recomputeCounts(ledger);
  if (
    recomputed.open_count !== ledger.open_count ||
    recomputed.waived_count !== ledger.waived_count ||
    recomputed.fixed_count !== ledger.fixed_count ||
    recomputed.deferred_count !== ledger.deferred_count ||
    recomputed.total_count !== ledger.total_count
  ) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Ledger counts disagree with entries: frontmatter open/waived/fixed/deferred/total=` +
        `${ledger.open_count}/${ledger.waived_count}/${ledger.fixed_count}/${ledger.deferred_count}/${ledger.total_count}` +
        ` but entries yield ${recomputed.open_count}/${recomputed.waived_count}/${recomputed.fixed_count}/${recomputed.deferred_count}/${recomputed.total_count}.` +
        describeTableJsonDivergence(raw, entries),
    );
  }
  return ledger;
}

export function renderLedger(ledger: Ledger): string {
  const fm = [
    '---',
    `schema_version: ${ledger.schema_version}`,
    `open_count: ${ledger.open_count}`,
    `waived_count: ${ledger.waived_count}`,
    `fixed_count: ${ledger.fixed_count}`,
    `deferred_count: ${ledger.deferred_count}`,
    `total_count: ${ledger.total_count}`,
    `last_updated: ${ledger.last_updated}`,
    '---',
    '',
  ].join('\n');

  const header = [
    '# Broken Windows Ledger',
    '',
    '> Cross-phase defect register. With `workflow.windows_enforce` enabled, `/gsd-ship` blocks while `open_count > 0`.',
    '> Waive with `gsd-tools windows waive <id> "<reason>"` (reason required).',
    '> Mark fixed with `gsd-tools windows fixed <id>`.',
    '> `deferred` entries are review findings outside the fix scope, recorded with a reason; they do not block ship.',
    '',
  ].join('\n');

  const table = renderTable(ledger.entries);
  const jsonBlock = [JSON_FENCE_OPEN, JSON.stringify(ledger.entries, null, 2), JSON_FENCE_CLOSE, ''].join('\n');

  return [fm, header, table, '', jsonBlock].join('\n');
}

export function renderTable(entries: WindowEntry[]): string {
  if (entries.length === 0) {
    return [
      TABLE_HEADER_LINE,
      '|----|-------|------|------|------|-------------|--------|--------|-------------|-------------|',
      '| _(none)_ |  |  |  |  | _No windows recorded._ |  |  |  |  |',
    ].join('\n');
  }
  const rows = [
    TABLE_HEADER_LINE,
    '|----|-------|------|------|------|-------------|--------|--------|-------------|-------------|',
  ];
  for (const e of entries) {
    // Escape backslash FIRST, then pipe — markdown table cells treat `\` as
    // the escape introducer, so a description containing `\|` would render
    // as an escaped pipe (i.e. a literal `|` inside the cell) and split the
    // column. Escaping `\` → `\\` first makes the subsequent `\|` replacement
    // unambiguous. (CodeQL: js/incomplete-sanitization — issue #1950 PR #2441.)
    const cell = (s: string | number | null) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|');
    rows.push(
      [
        '|', cell(e.id), '|', cell(e.phase), '|', cell(e.kind), '|',
        cell(e.file), '|', cell(e.line ?? ''), '|',
        cell(e.description), '|', cell(e.status), '|',
        cell(e.reason), '|', cell(e.recorded_at), '|', cell(e.resolved_at), '|',
      ].join(' '),
    );
  }
  return rows.join('\n');
}

/**
 * #3689: extract the exact markdown table region a rendered ledger emits —
 * the text `renderTable` produced, byte-for-byte — from a raw ledger file.
 * Used by `writeLedgerAtomic`'s drift guard to compare the on-disk table
 * against `renderTable(<on-disk JSON entries>)` without a table parser.
 *
 * Locates the JSON block with the same tolerant `locateJsonBlock` helper the
 * rest of the module uses (#3657), so a formatter-normalized 3-backtick
 * fence still resolves. Everything before the opening fence line, with
 * trailing blank lines dropped, is the candidate region.
 *
 * #3689: the region is bounded by finding the LAST occurrence of the fixed
 * `TABLE_HEADER_LINE` literal (anchored at a line start) within that
 * candidate text, then taking everything from there through its end — NOT
 * by scanning backward for a contiguous run of `|`-prefixed lines. A `|`
 * prefix scan cannot bound the region: `validateDescription` rejects only
 * empty strings and 4-backtick runs, so a description may contain a raw
 * `\n`, and `renderTable`'s `cell()` escapes `\` and `|` but not newlines.
 * Such a description renders a row that physically spans multiple file
 * lines, and the continuation line does not start with `|` — a prefix scan
 * either truncates the table or, when the row's tail is the last pre-fence
 * line, returns null immediately, bricking every subsequent write with
 * `WINDOWS_LEDGER_TABLE_DRIFT` on a ledger nobody hand-edited. Anchoring on
 * the header instead includes any such row whole, so `renderTable`
 * regenerates byte-identical text for it and the drift comparison passes.
 *
 * Returns null when the JSON block cannot be located, or no header line is
 * present.
 *
 * `expectedTotal` (#3689 review finding 2) is threaded straight into
 * `locateJsonBlock` so callers with trailing prose can disambiguate the real
 * ledger block from an unrelated fenced JSON array a user pasted below the
 * closing fence — without it, `locateJsonBlock`'s no-hint fallback picks the
 * LATEST array-shaped span, which is the prose block, not the ledger, and
 * every drift comparison then binds to the wrong table/JSON pairing.
 */
export function extractTableRegion(raw: string, expectedTotal?: number): string | null {
  const span = locateJsonBlock(raw, expectedTotal);
  if (!span.ok) return null;
  // bodyStart sits right before the newline (or CR) ending the opening fence
  // line; walk back to the start of that line.
  const fenceLineStart = raw.lastIndexOf('\n', span.span.bodyStart - 1) + 1;
  const before = raw.slice(0, fenceLineStart).replace(/\r\n/g, '\n');
  let trimmedEnd = before.length;
  while (trimmedEnd > 0 && before[trimmedEnd - 1] === '\n') {
    trimmedEnd--;
  }
  const candidate = before.slice(0, trimmedEnd);
  // Find the LAST occurrence of TABLE_HEADER_LINE anchored at a line start —
  // a plain string scan rather than a regex, since the module is a leaf
  // (imports only node:fs/node:path) and cannot pull in the shared
  // escapeRegex() helper for a one-off fixed-literal search.
  let headerIndex = -1;
  let searchFrom = candidate.length;
  for (;;) {
    const idx = candidate.lastIndexOf(TABLE_HEADER_LINE, searchFrom);
    if (idx === -1) break;
    const atLineStart = idx === 0 || candidate[idx - 1] === '\n';
    const atLineEnd =
      idx + TABLE_HEADER_LINE.length === candidate.length ||
      candidate[idx + TABLE_HEADER_LINE.length] === '\n';
    if (atLineStart && atLineEnd) {
      headerIndex = idx;
      break;
    }
    // #3689: lastIndexOf clamps a negative position into [0, length] per
    // spec, so `searchFrom = -1` would re-search from 0 and re-find the same
    // rejected match at idx===0 forever. Stop explicitly once there is
    // nowhere left to search — this makes the bound strictly decrease each
    // iteration, so the loop terminates within candidate.length steps.
    if (idx === 0) break;
    searchFrom = idx - 1;
  }
  if (headerIndex === -1) return null;
  return candidate.slice(headerIndex);
}

/**
 * #3689: diff two `renderTable` outputs by row id (the first cell of each
 * data row), skipping the header + separator lines (always exactly two).
 * A row whose line text differs between the two tables, or that is present
 * in only one of them, contributes its id to the result — this is what lets
 * the drift-guard error message name the specific drifted/table-only row(s)
 * rather than just saying "the table disagrees".
 */
function diffTableRowIds(expectedTable: string, actualTable: string): string[] {
  const rowId = (line: string): string => (line.split('|')[1] ?? '').trim();
  const dataRows = (table: string): Map<string, string> => {
    const lines = table.split('\n');
    const map = new Map<string, string>();
    for (let i = 2; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith('|')) continue;
      map.set(rowId(line), line);
    }
    return map;
  };
  const expectedRows = dataRows(expectedTable);
  const actualRows = dataRows(actualTable);
  const ids = new Set<string>();
  for (const [id, line] of expectedRows) {
    if (actualRows.get(id) !== line) ids.add(id);
  }
  for (const id of actualRows.keys()) {
    if (!expectedRows.has(id)) ids.add(id);
  }
  return Array.from(ids).sort();
}

// ─── I/O entry points ──────────────────────────────────────────────────────

/**
 * The planning directory the ledger lives in: the active workstream's when one is set (GSD_WORKSTREAM
 * / --ws), else `.planning`. ONE owner of the path — every reader and writer of WINDOWS.md (this
 * module's commands, `recordWindows`, review-settle, the ship gate through `planningDir`) resolves
 * it here, so a finding settled under a workstream is closed where it was recorded.
 * Required lazily: a leaf module must not pull the workspace resolver in for lock-free readers.
 */
function ledgerPlanningDir(cwd: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ws = require('./planning-workspace.cjs') as { planningDir: (cwd: string) => string };
  return ws.planningDir(cwd);
}

/**
 * A hint, never a block: under an active workstream the ledger is that workstream's own, but an
 * entry recorded before the ledger became per-workstream sits in the project root's WINDOWS.md and
 * is invisible here — the ship gate included. Returns the line to show, or null when there is
 * nothing to say (no workstream, no root ledger, or an empty or unreadable one).
 */
export function rootLedgerNotice(cwd: string): string | null {
  const dir = path.resolve(ledgerPlanningDir(cwd));
  const root = path.resolve(path.join(cwd, '.planning'));
  if (dir === root) return null;
  let entries: WindowEntry[];
  try {
    entries = parseLedger(fs.readFileSync(path.join(root, LEDGER_FILE_NAME), 'utf8')).entries;
  } catch {
    return null;
  }
  if (entries.length === 0) return null;
  const open = entries.filter((e) => e.status === 'open').length;
  return `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} (${open} open) in the root ledger .planning/${LEDGER_FILE_NAME} are not visible under workstream ${path.basename(dir)}: the ledger is per workstream. Re-record them here (windows append) or run the command without the workstream.`;
}

function ledgerPath(cwd: string): string {
  return path.join(ledgerPlanningDir(cwd), LEDGER_FILE_NAME);
}

// ─── #3780: cross-process ledger mutation lock ─────────────────────────────

interface LedgerLockHandle { path: string; token: string; dev: number | null; ino: number | null }

interface LockModule {
  acquireLock: (
    lockPath: string,
    opts?: { maxAttempts?: number; waitForFresh?: boolean },
  ) => LedgerLockHandle | null;
  releaseLock: (handle: LedgerLockHandle | null) => void;
}

/**
 * The SHARED hardened cross-process lock primitive (single source of truth
 * for capability-lifecycle + capability-consent, extracted so locks cannot
 * diverge). Required LAZILY: capability-lock captures the process start time
 * at module load — a `ps` subprocess on macOS, PowerShell on win32 — and
 * this module is loaded by lock-free readers (`windows status`, the
 * /gsd-ship gate) that must not pay that per-invocation cost (#3780
 * review). `require` is cached, so writers pay it once per process.
 */
let _lockMod: LockModule | null = null;
function ledgerLock(): LockModule {
  if (_lockMod === null) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    _lockMod = require('./capability-lock.cjs') as LockModule;
    /* eslint-enable @typescript-eslint/no-require-imports */
  }
  return _lockMod;
}

/**
 * Budget mirrors capability-consent's CONSENT_LOCK_MAX_ATTEMPTS: two
 * genuinely-racing writers must SERIALIZE, not fail. The ledger's critical
 * section is sub-millisecond and the primitive backs off ~25-50ms per
 * attempt, so 50 attempts is orders of magnitude beyond any real contention
 * while keeping the worst case (a holder that never releases until the
 * primitive's own liveness/deadman protocol reclaims it) bounded at ~2s
 * before the typed refusal below.
 */
const LEDGER_LOCK_MAX_ATTEMPTS = 50;

function ledgerLockPath(cwd: string): string {
  return path.join(ledgerPlanningDir(cwd), '.WINDOWS.lock');
}

function acquireLedgerLock(cwd: string): LedgerLockHandle | null {
  return ledgerLock().acquireLock(ledgerLockPath(cwd), {
    maxAttempts: LEDGER_LOCK_MAX_ATTEMPTS,
    // A contended fresh/live holder is WAITED FOR (back off + retry), not
    // failed-fast — racing wave-level executors serialize (issue #3780).
    waitForFresh: true,
  });
}

function releaseLedgerLock(handle: LedgerLockHandle | null): void {
  ledgerLock().releaseLock(handle);
}

/**
 * Run `fn` (a full ledger read-compute-write cycle) while holding the
 * cross-process ledger lock. Throws a typed WindowsError — never falls back
 * to an unlocked mutation — when the lock cannot be acquired within the
 * budget, mirroring capability-consent finding 3: a locked store must refuse
 * the write rather than silently race for it. Readers (cmdWindowsStatus, the
 * ship gate) deliberately do NOT take this lock: the atomic rename already
 * gives them a whole-file snapshot.
 *
 * EXPORTED (#3780) because `withLedgerLock` is the ONE serialization seam
 * for WINDOWS.md: every writer of the ledger — the cmd* entry points here
 * and any sibling module with its own read-compute-write cycle on the same
 * file (refactor-trigger-command-router's strict-window record/resolve) —
 * must hold this lock, or the lost-update race #3780 fixed survives on that
 * path.
 */
export function withLedgerLock<T>(cwd: string, fn: () => T): T {
  const handle = acquireLedgerLock(cwd);
  if (!handle) {
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_LOCK,
      `Another writer holds the ledger lock at ${ledgerLockPath(cwd)}; WINDOWS.md ` +
        'mutations are serialized per project. Re-run the command once the other ' +
        'writer finishes — the lock is reclaimed automatically if its holder died.',
    );
  }
  try {
    return fn();
  } finally {
    releaseLedgerLock(handle);
  }
}

function readLedgerOrNull(cwd: string): Ledger | null {
  const p = ledgerPath(cwd);
  let raw: string;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e: unknown) {
    // ENOENT is the only "no ledger yet" case. Every other fs error (EACCES,
    // EPERM, EIO, ENOTDIR, EBADF, ...) must NOT be silently coerced to "empty
    // ledger" — that would fail the ship gate OPEN on an unreadable ledger,
    // contradicting the workflow's documented "fail closed on unreadable"
    // invariant (issue #1950 review H2). Propagate as malformed so the gate
    // blocks and the operator sees a real diagnostic.
    const code = (e && typeof e === 'object' && 'code' in e)
      ? String((e as { code?: unknown }).code)
      : '';
    if (code === 'ENOENT') return null;
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Could not read ledger at ${p} (${code || 'unknown fs error'}): ${(e as Error).message}.`,
    );
  }
  // parseLedger throws WindowsError on malformed content — caller surfaces it.
  return parseLedger(raw);
}

function ensurePlanningDir(cwd: string): void {
  const dir = ledgerPlanningDir(cwd);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Errnos that Windows throws transiently on rename when a reader or antivirus
 * scanner holds the target. We retry through these; anything else propagates.
 *
 * NOTE (issue #1950 review L3): the retry uses a short busy-wait rather than
 * setTimeout — this is a synchronous CLI path with no event loop to yield on,
 * and the cumulative wait is bounded at 25+50+100+200 = 375ms across 5 attempts.
 * If a future caller moves this onto an async path, swap to awaitable sleeps.
 */
const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 25;

function renameWithRetry(tmp: string, target: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err: unknown) {
      lastErr = err;
      const code = (err && typeof err === 'object' && 'code' in err) ? String((err as { code?: unknown }).code) : '';
      if (code && RENAME_RETRY_ERRNOS.has(code) && attempt < RENAME_MAX_ATTEMPTS - 1) {
        // Exponential-ish backoff: 25ms, 50ms, 100ms, 200ms.
        const delay = RENAME_BACKOFF_MS * Math.pow(2, attempt);
        const start = Date.now();
        while (Date.now() - start < delay) {
          // Busy-wait a very short time — Windows transient locks usually clear in <100ms.
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function writeLedgerAtomic(cwd: string, ledger: Ledger): void {
  ensurePlanningDir(cwd);
  const p = ledgerPath(cwd);
  const tmp = `${p}.${process.pid}.tmp`;

  // #2893: preserve any prose below the JSON ledger block. renderLedger
  // reconstructs frontmatter + header + table + JSON — it does not include
  // trailing prose that users may have written below the closing fence.
  // Without this, every append/waive/fixed silently destroys that prose.
  let trailingProse = '';
  // #3689: read the pre-image once into `existing` outside the catch, rather
  // than doing every subsequent step inside a bare try/catch, so that a
  // WindowsError thrown by the drift guard below propagates instead of being
  // swallowed by the ENOENT handler meant only for "no ledger yet".
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(p, 'utf8');
  } catch (e: unknown) {
    // #1950-H2 / #3689: ENOENT is the only "no ledger yet" case — mirror
    // readLedgerOrNull's discipline exactly. A bare catch here would let
    // EACCES/EIO/ENOTDIR/etc. fall through as "no pre-image", silently
    // skipping BOTH the #2893 prose preservation and the drift guard below
    // and proceeding to overwrite an unreadable file — a guard bypassable by
    // making the pre-image unreadable is not a guard.
    const code = (e && typeof e === 'object' && 'code' in e)
      ? String((e as { code?: unknown }).code)
      : '';
    if (code !== 'ENOENT') {
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_MALFORMED,
        `Could not read ledger at ${p} (${code || 'unknown fs error'}): ${(e as Error).message}.`,
      );
    }
    // File doesn't exist yet (first write) — no prose to preserve, and
    // nothing on disk to disagree with, so the drift guard below is skipped.
  }
  if (existing !== null) {
    // #3689 review finding 2 / #3689 bug discovery: both the #2893 prose
    // span AND the drift guard below must disambiguate `locateJsonBlock`
    // against the SAME pre-image ledger block, so this is computed ONCE,
    // hoisted above both uses. expectedTotal MUST be derived from the
    // PRE-IMAGE's own frontmatter (never `ledger.total_count`, which is
    // already post-mutation — e.g. N+1 on an append): #2893 exists precisely
    // because operators may paste prose below the closing fence, and that
    // prose can itself contain a fenced JSON array of a different length.
    // Passing the post-mutation total here (as a since-fixed #3689 review
    // pass once did for the guard alone) makes locateJsonBlock's expectedTotal
    // scan find nothing against the pre-image — no span has N+1 entries yet —
    // so it silently falls through to the no-hint fallback, which binds to
    // the LATEST array-shaped span: the prose block, not the ledger. Left
    // unfixed, that means the #2893 prose-preservation span itself would
    // resolve to the prose fence's `afterClose`, silently dropping
    // everything between the real ledger block and the prose block —
    // including the operator's own prose ABOVE that array — on every
    // append. This is exactly the failure #2893 was written to prevent,
    // reintroduced through the disambiguation hint; it is caught here by
    // deriving the hint from the pre-image, not the post-mutation ledger,
    // for BOTH call sites below. If the pre-image frontmatter cannot be
    // parsed unambiguously, that is itself the ambiguous case — fail closed
    // rather than falling back to the no-hint scan.
    let preImageExpectedTotal: number;
    try {
      const preFm = parseFrontmatterStrict(existing);
      if (typeof preFm.total_count !== 'number' || !Number.isInteger(preFm.total_count)) {
        throw new WindowsError(
          REASON.WINDOWS_LEDGER_MALFORMED,
          `Ledger frontmatter total_count in ${p} is not an integer; refusing to write — ` +
            'the ledger JSON block cannot be identified unambiguously.',
        );
      }
      preImageExpectedTotal = preFm.total_count;
    } catch (e) {
      if (e instanceof WindowsError) throw e;
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_MALFORMED,
        `Ledger frontmatter in ${p} could not be parsed (${(e as Error).message}); refusing ` +
          'to write — the ledger JSON block cannot be identified unambiguously.',
      );
    }

    // #2893: search for the CLOSING fence starting AFTER the opening fence.
    // The span is located with the same tolerant + disambiguated fence rules
    // parseJsonBlock uses (#3657), so a formatter-normalized 3-backtick ledger
    // keeps its prose too — a literal-width search here would find no block
    // and silently drop everything below the ledger on the next write. The
    // hint passed here is `preImageExpectedTotal` (pre-image derived, see
    // above) — NOT `ledger.total_count` — so this binds to the same span the
    // drift guard below does.
    const span = locateJsonBlock(existing, preImageExpectedTotal);
    if (span.ok) {
      const afterFence = existing.slice(span.span.afterClose);
      // Drop leading newlines; keep the rest as prose.
      trailingProse = afterFence.replace(/^(?:\r?\n)+/, '');
    }

    // #3689 review finding 2: refuse the write if the on-disk table has
    // drifted from the on-disk JSON — the source of truth — BEFORE anything
    // is regenerated. Baseline is the ON-DISK entries, not `ledger` (already
    // the post-mutation state: an appended entry or a changed status);
    // comparing against `ledger` would report drift on every legitimate
    // write.
    const onDiskEntries = parseJsonBlock(existing, preImageExpectedTotal);
    const expectedTable = renderTable(onDiskEntries);
    const actualTable = extractTableRegion(existing, preImageExpectedTotal);
    if (actualTable === null) {
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_TABLE_DRIFT,
        `Ledger table region could not be located in ${p}; refusing to write. Edit the ` +
          'fenced JSON block directly — the sole source of truth — or delete the corrupted ' +
          'table region and let gsd-tools regenerate it; never hand-edit the rendered table.',
      );
    }
    if (actualTable !== expectedTable) {
      const driftedIds = diffTableRowIds(expectedTable, actualTable);
      // #3689 review finding 3: a header/separator-only drift (e.g. a
      // hand-edited column name or mangled separator) produces no data-row
      // diffs, so driftedIds is empty — naming nothing would read "...for
      // row id(s): .". Say what actually differs instead.
      const driftDescription = driftedIds.length > 0
        ? `for row id(s): ${driftedIds.join(', ')}`
        : "in its header or separator row (no data row differs from the expected rendering)";
      throw new WindowsError(
        REASON.WINDOWS_LEDGER_TABLE_DRIFT,
        `Ledger table in ${p} disagrees with the fenced JSON entries (the sole source of ` +
          `truth) ${driftDescription}. Edit the fenced JSON block ` +
          'directly, or discard the table edit and re-run the command so gsd-tools ' +
          'regenerates the table; never hand-edit the rendered table.',
      );
    }
  }

  const rendered = renderLedger(ledger);
  const content = trailingProse ? `${rendered}${trailingProse}` : rendered;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    renameWithRetry(tmp, p);
  } catch (err) {
    // Clean up the orphaned tmp file so repeated failures don't accumulate
    // `.planning/WINDOWS.md.<pid>.tmp` files (issue #1950 review M1). Best-effort:
    // unlink failures (e.g., already gone) are swallowed.
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Emit a JSON result to stdout in the canonical shape. */
function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj, null, 2));
}

/**
 * The milestone an entry recorded now is stamped with — and the milestone `windows status` reports as current. ONE
 * function for both, so a reader comparing an entry's `milestone` with `current_milestone` cannot disagree with the
 * writer about where the milestone is read from (STATE.md first, ROADMAP fallback; the planning dir the ledger
 * itself lives in). A change of that directory (workstreams) is made here, once, and moves stamp and report together.
 */
export function currentMilestone(cwd: string): string | null {
  return workstreamInventory.readCurrentMilestoneVersion(
    path.join(cwd, '.planning', 'STATE.md'),
    path.join(cwd, '.planning', 'ROADMAP.md'),
  );
}

/** `gsd-tools windows status [--raw]`. */
export function cmdWindowsStatus(cwd: string, opts: { raw?: boolean } = {}): void {
  let ledger: Ledger;
  try {
    ledger = readLedgerOrNull(cwd) ?? emptyLedger(nowIso());
  } catch (e) {
    if (e instanceof WindowsError) throw e;
    throw new WindowsError(
      REASON.WINDOWS_LEDGER_MALFORMED,
      `Unexpected error reading ledger: ${(e as Error).message}`,
    );
  }
  void opts; // status output is JSON in both human and raw modes (single shape)
  // The milestone the writer would stamp on an entry recorded now: the SAME resolution (STATE.md first, ROADMAP
  // fallback) `windows append` uses, so a reader comparing an entry's `milestone` with it cannot disagree with the
  // writer about what "current" means (the planner's carried-findings read relies on this).
  const current_milestone = currentMilestone(cwd);
  const notice = rootLedgerNotice(cwd);
  emit({ ok: true, ledger, current_milestone, ...(notice !== null ? { notice } : {}) });
}

function currentMilestone(cwd: string): string | null {
  return workstreamInventory.readCurrentMilestoneVersion(
    path.join(ledgerPlanningDir(cwd), 'STATE.md'),
    path.join(ledgerPlanningDir(cwd), 'ROADMAP.md'),
  );
}

/** The ledger's entries, `[]` when there is no ledger; a malformed one throws its WindowsError. */
export function readLedgerEntries(cwd: string): WindowEntry[] {
  return (readLedgerOrNull(cwd) ?? emptyLedger(nowIso())).entries;
}

/**
 * One spelling of a phase number in the registry: integer part without leading zeros (`03` and `3`
 * are phase 3, `03.1` is `3.1`). Anything that is not a phase number (a window directory name) is
 * left alone. The review pipeline writes entries through this (other writers, e.g. the refactor
 * trigger, key their entries by their own padded phase) and `windows list --phase` compares through it.
 */
export function normalizePhaseLabel(phase: string): string {
  const m = /^(\d+)([A-Z]?(?:\.\d+)*)$/.exec(phase.trim());
  return m === null ? phase : `${String(Number(m[1]))}${m[2]}`;
}

export interface RecordWindowsResult {
  /** Entries recorded by this call, in input order. */
  appended: WindowEntry[];
  /** Inputs skipped because an entry with the same fingerprint already stands, whatever its status. */
  alreadyRecorded: number;
  /** Ids closed as fixed by this call (an id already resolved is skipped, not an error). */
  fixed: number[];
}

/**
 * Record review findings and close the ones a fix pass fixed, in ONE read-compute-write cycle under
 * the ledger lock (the only I/O path a review pipeline settles through). An input that carries a
 * `fingerprint` already held by an entry is skipped, so settling twice records once.
 */
export function recordWindows(cwd: string, batch: { append: readonly WindowInput[]; fixedIds?: readonly number[] }): RecordWindowsResult {
  return withLedgerLock(cwd, () => {
    let ledger: Ledger;
    try {
      ledger = readLedgerOrNull(cwd) ?? emptyLedger(nowIso());
    } catch (e) {
      if (e instanceof WindowsError) throw e;
      throw new WindowsError(REASON.WINDOWS_LEDGER_MALFORMED, (e as Error).message);
    }
    const now = nowIso();
    const milestone = currentMilestone(cwd);
    const held = new Set<string>();
    for (const e of ledger.entries) {
      const fp = entryFingerprint(e);
      if (fp !== null) held.add(fp);
    }
    const appended: WindowEntry[] = [];
    let alreadyRecorded = 0;
    for (const input of batch.append) {
      if (input.fingerprint !== undefined && held.has(input.fingerprint)) {
        alreadyRecorded++;
        continue;
      }
      const result = appendWindow(ledger, { milestone, ...input }, { now });
      ledger = result.ledger;
      appended.push(result.entry);
      if (input.fingerprint !== undefined) held.add(input.fingerprint);
    }
    const fixed: number[] = [];
    for (const id of batch.fixedIds ?? []) {
      const entry = ledger.entries.find((e) => e.id === id);
      if (entry === undefined || !UNRESOLVED_STATUSES.has(entry.status)) continue;
      ledger = markFixed(ledger, id, { now });
      fixed.push(id);
    }
    if (appended.length > 0 || fixed.length > 0) writeLedgerAtomic(cwd, ledger);
    return { appended, alreadyRecorded, fixed };
  });
}

/** The fingerprint of an entry: the structured field, else the `[wr:…]` a review-recorded description ends with. */
export function entryFingerprint(entry: Pick<WindowEntry, 'description' | 'fingerprint'>): string | null {
  if (entry.fingerprint !== undefined) return entry.fingerprint;
  return /\[(wr:[0-9a-f]{10})\]$/.exec(entry.description)?.[1] ?? null;
}

/** `gsd-tools windows append --kind K --phase N [--file F] [--line L] --description D [--status deferred --reason R] [--severity S] [--fingerprint wr:…]`. */
export function cmdWindowsAppend(
  cwd: string,
  args: string[],
  opts: { raw?: boolean } = {},
): void {
  void opts;
  const parsed = parseArgs(args, {
    flags: ['--kind', '--phase', '--file', '--line', '--description', '--status', '--reason', '--severity', '--fingerprint'],
    required: ['--kind', '--phase', '--description'],
  });

  // #3780: the whole read-compute-write cycle — snapshot, milestone stamp,
  // id allocation, atomic rename — holds the ledger lock, so two parallel
  // invocations can no longer compute the same nextId from the same snapshot
  // and silently lose the first append to the second rename.
  withLedgerLock(cwd, () => {
    let ledger: Ledger;
    try {
      ledger = readLedgerOrNull(cwd) ?? emptyLedger(nowIso());
    } catch (e) {
      if (e instanceof WindowsError) throw e;
      throw new WindowsError(REASON.WINDOWS_LEDGER_MALFORMED, (e as Error).message);
    }

    // #4487: stamp the workstream's resolved milestone at record time -- the
    // same STATE.md-first, ROADMAP-fallback resolution workstream-inventory.cts
    // already uses. Best-effort: an unreadable/missing STATE.md or ROADMAP.md
    // resolves to null, same as an entry recorded before this field existed.
    const milestone = currentMilestone(cwd);

    const result = appendWindow(
      ledger,
      {
        kind: parsed.values['--kind'] as WindowKind,
        phase: parsed.values['--phase'] ?? '',
        file: parsed.values['--file'] ?? '',
        line: parsed.values['--line'] == null ? null : Number(parsed.values['--line']),
        description: parsed.values['--description'] ?? '',
        milestone,
        ...(parsed.values['--status'] != null ? { status: parsed.values['--status'] as 'open' | 'deferred' } : {}),
        ...(parsed.values['--reason'] != null ? { reason: parsed.values['--reason'] } : {}),
        ...(parsed.values['--severity'] != null ? { severity: parsed.values['--severity'] as WindowSeverity } : {}),
        ...(parsed.values['--fingerprint'] != null ? { fingerprint: parsed.values['--fingerprint'] } : {}),
      },
      { now: nowIso() },
    );
    writeLedgerAtomic(cwd, result.ledger);
    emit({ ok: true, ledger: result.ledger, entry: result.entry });
  });
}

export interface WindowListItem {
  id: number;
  phase: string;
  kind: WindowKind;
  severity: WindowSeverity | null;
  fingerprint: string | null;
  file: string;
  line: number | null;
  description: string;
  status: WindowStatus;
  outcome: WindowOutcome;
  reason: string;
  milestone: string | null;
}

/**
 * The entries to read back, in id order. `statuses` defaults to the unresolved ones (`open`,
 * `deferred`) — what a planner must carry; `phase` keeps one phase's. Pure.
 */
export function listWindows(
  ledger: Ledger,
  opts: { statuses?: readonly WindowStatus[]; phase?: string; severities?: readonly WindowSeverity[] } = {},
): WindowListItem[] {
  const statuses = new Set<WindowStatus>(opts.statuses ?? ['open', 'deferred']);
  const phase = opts.phase === undefined ? undefined : normalizePhaseLabel(opts.phase);
  const severities = opts.severities === undefined ? null : new Set<WindowSeverity>(opts.severities);
  return ledger.entries
    // An entry with no severity is not a review finding (a stub, a TODO): a severity filter keeps it.
    .filter((e) => statuses.has(e.status)
      && (phase === undefined || normalizePhaseLabel(e.phase) === phase)
      && (severities === null || e.severity === undefined || severities.has(e.severity)))
    .map((e) => ({
      id: e.id,
      phase: e.phase,
      kind: e.kind,
      severity: e.severity ?? null,
      fingerprint: entryFingerprint(e),
      file: e.file,
      line: e.line,
      description: e.description,
      status: e.status,
      outcome: windowOutcome(e),
      reason: e.reason,
      milestone: e.milestone ?? null,
    }));
}

const LIST_STATUS_SET: ReadonlySet<string> = new Set(['open', 'deferred', 'waived', 'fixed']);

/** `gsd-tools windows list [--status open,deferred|all] [--phase N]` — the entries with their review-vocabulary `outcome`. */
export function cmdWindowsList(cwd: string, args: string[], opts: { raw?: boolean } = {}): void {
  void opts;
  const parsed = parseArgs(args, { flags: ['--status', '--phase', '--severity', '--limit'], required: [] });
  let severities: WindowSeverity[] | undefined;
  if (parsed.values['--severity'] != null) {
    const names = parsed.values['--severity'].split(',').map((n) => n.trim()).filter((n) => n !== '');
    if (names.length === 0 || names.some((n) => !SEVERITY_SET.has(n))) {
      throw new WindowsError(REASON.WINDOWS_USAGE, `--severity is critical, warning, info (comma-separated); got ${JSON.stringify(parsed.values['--severity'])}.`);
    }
    severities = names as WindowSeverity[];
  }
  let limit: number | undefined;
  if (parsed.values['--limit'] != null) {
    if (!/^[1-9]\d{0,8}$/.test(parsed.values['--limit'])) {
      throw new WindowsError(REASON.WINDOWS_USAGE, `--limit is a positive integer; got ${JSON.stringify(parsed.values['--limit'])}.`);
    }
    limit = Number(parsed.values['--limit']);
  }
  const wanted = parsed.values['--status'];
  let statuses: WindowStatus[] | undefined;
  if (wanted !== undefined && wanted !== 'all') {
    const names = wanted.split(',').map((n) => n.trim()).filter((n) => n !== '');
    const bad = names.find((n) => !LIST_STATUS_SET.has(n));
    if (names.length === 0 || bad !== undefined) {
      throw new WindowsError(REASON.WINDOWS_USAGE, `--status is open, deferred, waived, fixed (comma-separated) or all; got ${JSON.stringify(wanted)}.`);
    }
    statuses = names as WindowStatus[];
  } else if (wanted === 'all') {
    statuses = ['open', 'deferred', 'waived', 'fixed'];
  }
  let ledger: Ledger;
  try {
    ledger = readLedgerOrNull(cwd) ?? emptyLedger(nowIso());
  } catch (e) {
    if (e instanceof WindowsError) throw e;
    throw new WindowsError(REASON.WINDOWS_LEDGER_MALFORMED, `Unexpected error reading ledger: ${(e as Error).message}`);
  }
  const all = listWindows(ledger, { ...(statuses !== undefined ? { statuses } : {}), ...(parsed.values['--phase'] != null ? { phase: parsed.values['--phase'] } : {}), ...(severities !== undefined ? { severities } : {}) });
  const entries = limit === undefined ? all : all.slice(0, limit);
  const notice = rootLedgerNotice(cwd);
  emit({ ok: true, count: entries.length, total: all.length, entries, ...(notice !== null ? { notice } : {}) });
}

/** `gsd-tools windows waive <id> "<reason>"`. */
export function cmdWindowsWaive(
  cwd: string,
  args: string[],
  opts: { raw?: boolean } = {},
): void {
  void opts;
  const { positionals } = parseArgs(args, { flags: [], required: [], positionals: 2 });
  const idStr = positionals[0];
  const reason = positionals[1];

  const id = parseIdOrThrow(idStr);

  // #3780: same serialization as append — a concurrent append holding a stale
  // snapshot would otherwise overwrite the waive and resurrect the entry.
  withLedgerLock(cwd, () => {
    let ledger: Ledger;
    try {
      ledger = readLedgerOrNull(cwd) ?? emptyLedger(nowIso());
    } catch (e) {
      if (e instanceof WindowsError) throw e;
      throw new WindowsError(REASON.WINDOWS_LEDGER_MALFORMED, (e as Error).message);
    }

    const updated = markWaived(ledger, id, reason ?? '', { now: nowIso() });
    writeLedgerAtomic(cwd, updated);
    emit({ ok: true, ledger: updated });
  });
}

/** `gsd-tools windows fixed <id>`. */
export function cmdWindowsMarkFixed(
  cwd: string,
  args: string[],
  opts: { raw?: boolean } = {},
): void {
  void opts;
  const { positionals } = parseArgs(args, { flags: [], required: [], positionals: 1 });
  const id = parseIdOrThrow(positionals[0]);

  // #3780: same serialization as append — a concurrent writer holding a
  // stale snapshot would otherwise overwrite the resolved status.
  withLedgerLock(cwd, () => {
    let ledger: Ledger;
    try {
      ledger = readLedgerOrNull(cwd) ?? emptyLedger(nowIso());
    } catch (e) {
      if (e instanceof WindowsError) throw e;
      throw new WindowsError(REASON.WINDOWS_LEDGER_MALFORMED, (e as Error).message);
    }

    const updated = markFixed(ledger, id, { now: nowIso() });
    writeLedgerAtomic(cwd, updated);
    emit({ ok: true, ledger: updated });
  });
}

function parseIdOrThrow(raw: string | undefined): number {
  if (raw == null || raw === '') {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_ID,
      'Window id is required.',
    );
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new WindowsError(
      REASON.WINDOWS_INVALID_ID,
      `Window id must be a positive integer (got: ${JSON.stringify(raw)}).`,
    );
  }
  return n;
}

/** Minimal argv parser — flag values via `--flag value` or `--flag=value`. */
function parseArgs(
  args: string[],
  spec: { flags: string[]; required: string[]; positionals?: number },
): { values: Record<string, string | undefined>; positionals: string[] } {
  const values: Record<string, string | undefined> = {};
  const positionals: string[] = [];
  const flagSet = new Set(spec.flags);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a == null) continue;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const flagName = eq === -1 ? a : a.slice(0, eq);
      if (!flagSet.has(flagName)) {
        throw new WindowsError(
          REASON.WINDOWS_USAGE,
          `Unknown flag: ${flagName}`,
        );
      }
      if (eq !== -1) {
        values[flagName] = a.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (next == null || next.startsWith('--')) {
          if (!(flagName in values)) values[flagName] = undefined;
        } else {
          values[flagName] = next;
          i++;
        }
      }
    } else {
      positionals.push(a);
    }
  }

  for (const r of spec.required) {
    if (values[r] == null || values[r] === '') {
      throw new WindowsError(
        REASON.WINDOWS_USAGE,
        `Missing required flag: ${r}`,
      );
    }
  }

  const want = spec.positionals ?? 0;
  if (positionals.length < want) {
    throw new WindowsError(
      REASON.WINDOWS_USAGE,
      `Expected ${want} positional argument(s); got ${positionals.length}.`,
    );
  }

  return { values, positionals };
}
