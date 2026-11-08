/**
 * The taste catalog and the taste registry (line Q of the November 2026 usage review,
 * `research-mn-taste-pilot.md` §1, §5.3, §6). GSD does not know what good taste is; a project does.
 * The mechanism and the formats live in the core, the content is project data:
 *
 *   .planning/taste/catalog.json    the project's smells: a name, the NORM it declared and where, when a
 *                                   hit is justified and when it is a smell, a mode, a structural proxy
 *                                   (a detector command printing `{"items":[...]}`) when one exists.
 *   .planning/taste/registry.json   the owner's answers (accept | reject | conscious, with the place's
 *                                   fingerprint), the cards waiting on them, the refuted cards (a journal,
 *                                   never shown), classes switched off by their reject rate, pass metrics.
 *
 * Three rules that come straight out of the pilot:
 *   - a smell whose norm the project never wrote down raises NO finding. It raises one question to the
 *     owner: write the norm down (`norm: null` here). Judging by the shape of nearby code is how a
 *     reviewer ends up waging war against a deliberate decision (4 of 4 refutations in the pilot);
 *   - a class edits code only if it is mechanical and measured precise (the lane's precision floor); a
 *     judged class is `ask-owner` and reaches the owner only after a refuter read its surroundings;
 *   - a class the owner keeps rejecting switches itself off, and says so on the owner's list.
 *
 * This module holds the state and the pure rules (no agent, no detector run): `taste.cts` runs a pass.
 * It does not import `code-health.cts` at run time — `code-health.cts` imports it, to turn the catalog
 * into detector classes of the register the boy-scout lane already works.
 *
 * ADR-457 build-at-publish: source in src/taste-catalog.cts, compiled to gsd-core/bin/lib/taste-catalog.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeTextAtomic } from './window-review.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');

const { planningDir } = planningWorkspaceMod;

export const TASTE_DIR = 'taste';
export const CATALOG_FILE = 'catalog.json';
export const REGISTRY_FILE = 'registry.json';
export const PASS_FILE = 'pass.json';
export const AVOID_FILE = 'avoid-analogs.json';
/** The register class of a smell: `taste-<smell id>`. */
export const CLASS_PREFIX = 'taste-';
export const SMELL_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
export const MAX_JOURNAL = 500;
export const MAX_HISTORY = 1000;
export const MAX_PASSES = 100;
export const MAX_QUOTE_LINES = 12;

export type TasteMode = 'auto-patch' | 'ask-owner' | 'report-only';
const MODES: readonly string[] = ['auto-patch', 'ask-owner', 'report-only'];
export type Verdict = 'accept' | 'reject' | 'conscious';
export const VERDICTS: readonly Verdict[] = Object.freeze(['accept', 'reject', 'conscious']);

// ─── The catalog ─────────────────────────────────────────────────────────────

export interface Norm {
  text: string;
  /** Where the project declared it: `CODE_STYLE.md:204`, an ADR, a lint rule id. */
  cite: string;
}

export interface Smell {
  id: string;
  title: string;
  /** The project's norm, or null: the project has not written it down, so there is nothing to find. */
  norm: Norm | null;
  /** When a hit is fine (the criterion the judge and the refuter apply). */
  justifiedWhen: string;
  /** When it is a smell. */
  smellWhen: string;
  mode: TasteMode;
  /** A command printing `{"items":[{"file","line"?,"symbol"?,"detail"?}]}`; null: no structural proxy. */
  command: string | null;
  /** The proxy in words, for a smell whose detector is a project script not yet wired. */
  proxy: string | null;
  /** Out of 10, on a hand-checked sample: what an `auto-patch` class has to prove. */
  precision: number | null;
  /** What an auto-patch does, in one sentence. */
  patch: string | null;
  commitType: 'refactor' | 'docs' | 'chore';
}

export interface Catalog {
  version: 1;
  smells: Smell[];
}

export type CatalogRead = { ok: true; catalog: Catalog; exists: boolean; problems: string[] } | { ok: false; reason: string };

export function tastePath(cwd: string, file: string): string {
  return path.join(planningDir(cwd), TASTE_DIR, file);
}

function s(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** One smell from its JSON, or the reason it is not one. */
export function parseSmell(raw: unknown): { ok: true; smell: Smell } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not an object' };
  const r = raw as Record<string, unknown>;
  const id = s(r['id']);
  if (id === null || !SMELL_ID_RE.test(id)) return { ok: false, reason: `id ${JSON.stringify(r['id'])} must match ${SMELL_ID_RE}` };
  const title = s(r['title']);
  if (title === null) return { ok: false, reason: `${id}: a smell needs a title` };
  const mode = s(r['mode']) ?? 'report-only';
  if (!MODES.includes(mode)) return { ok: false, reason: `${id}: mode must be one of ${MODES.join(', ')}` };
  let norm: Norm | null = null;
  const rn = r['norm'];
  if (rn !== null && rn !== undefined) {
    const text = rn !== null && typeof rn === 'object' ? s((rn as Record<string, unknown>)['text']) : null;
    const cite = rn !== null && typeof rn === 'object' ? s((rn as Record<string, unknown>)['cite']) : null;
    if (text === null || cite === null) return { ok: false, reason: `${id}: norm needs both "text" and "cite" (where the project declared it), or null` };
    norm = { text, cite };
  }
  const det = r['detector'];
  const command = det !== null && typeof det === 'object' ? s((det as Record<string, unknown>)['command']) : null;
  const proxy = det !== null && typeof det === 'object' ? s((det as Record<string, unknown>)['proxy']) : s(r['proxy']);
  const p = r['precision'];
  const precision = typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 10 ? p : null;
  const ct = s(r['commit_type']);
  const commitType = ct === 'docs' || ct === 'chore' ? ct : 'refactor';
  return { ok: true, smell: { id, title, norm, justifiedWhen: s(r['justified_when']) ?? '', smellWhen: s(r['smell_when']) ?? '', mode: mode as TasteMode, command, proxy, precision, patch: s(r['patch']), commitType } };
}

/** An absent catalog is an empty one; an unreadable one is a refusal; a bad smell is dropped and reported, never guessed at. */
export function readCatalog(cwd: string): CatalogRead {
  let text: string;
  try {
    text = fs.readFileSync(tastePath(cwd, CATALOG_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, catalog: { version: 1, smells: [] }, exists: false, problems: [] };
    return { ok: false, reason: `${CATALOG_FILE} cannot be read: ${(e as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `${CATALOG_FILE} is not valid JSON: ${(e as Error).message}` };
  }
  const list = parsed !== null && typeof parsed === 'object' ? (parsed as { smells?: unknown }).smells : undefined;
  if (!Array.isArray(list)) return { ok: false, reason: `${CATALOG_FILE} has no "smells" array` };
  const smells: Smell[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of list.entries()) {
    const one = parseSmell(raw);
    if (!one.ok) {
      problems.push(`smells[${i}]: ${one.reason}`);
      continue;
    }
    if (seen.has(one.smell.id)) {
      problems.push(`smells[${i}]: duplicate id ${one.smell.id}`);
      continue;
    }
    seen.add(one.smell.id);
    smells.push(one.smell);
  }
  return { ok: true, catalog: { version: 1, smells }, exists: true, problems };
}

/** Record the norm of a smell the project had not written down: the owner's answer to the norm question. */
export function setNorm(cwd: string, smellId: string, norm: Norm): { ok: true } | { ok: false; reason: string } {
  let doc: { smells?: Array<Record<string, unknown>> };
  try {
    doc = JSON.parse(fs.readFileSync(tastePath(cwd, CATALOG_FILE), 'utf8')) as typeof doc;
  } catch {
    return { ok: false, reason: `${CATALOG_FILE} is missing or unreadable` };
  }
  const entry = (doc.smells ?? []).find((x) => x['id'] === smellId);
  if (entry === undefined) return { ok: false, reason: `no smell ${smellId} in the catalog` };
  if (norm.text.trim() === '' || norm.cite.trim() === '') return { ok: false, reason: 'a norm needs its text and where the project declared it' };
  entry['norm'] = { text: norm.text.trim(), cite: norm.cite.trim() };
  writeTextAtomic(tastePath(cwd, CATALOG_FILE), `${JSON.stringify(doc, null, 2)}\n`);
  return { ok: true };
}

// ─── The registry ────────────────────────────────────────────────────────────

export type CardStatus = 'open' | 'accepted' | 'rejected' | 'conscious' | 'fixed';

export interface TasteCard {
  id: string;
  smell: string;
  file: string;
  line: number | null;
  symbol: string | null;
  fingerprint: string;
  /** At most `MAX_QUOTE_LINES` lines of the code, as the judge quoted them (and as they reproduce in the file). */
  quote: string;
  rule: Norm;
  proposal: string;
  risk: string;
  /** How the executor proves the change safe: a command or a test, never "it looks right". */
  proof: string;
  evidenceCmd: string;
  confidence: 'low' | 'med' | 'high';
  counter: string;
  phase: string | null;
  createdAt: string;
  status: CardStatus;
  answeredAt: string | null;
  reason: string | null;
}

export interface Answer {
  verdict: Verdict;
  smell: string;
  file: string;
  symbol: string | null;
  reason: string | null;
  at: string;
  card: string;
}

export interface HistoryRow {
  at: string;
  card: string;
  smell: string;
  verdict: Verdict;
}

export interface JournalRow {
  at: string;
  card: string;
  smell: string;
  file: string;
  /** What the refuter looked at and what it showed. */
  evidence: string;
}

export interface Disabled {
  at: string;
  reject: number;
  total: number;
  /** The owner has read the event (`taste ack`); the class stays off until `taste reenable`. */
  acked: boolean;
}

export interface PassRow {
  at: string;
  phase: string | null;
  candidates: number;
  judged: number;
  shown: number;
  refuted: number;
  tokens: number | null;
}

export interface AvoidEntry {
  path: string;
  symbol: string | null;
  reason: string;
  /** `accepted-card` | `autopatch-card` | `owner`. */
  source: string;
  smell: string | null;
}

export interface SmellCandidate {
  id: string;
  title: string;
  source: string;
  evidence: string;
  addedAt: string;
}

export interface Registry {
  version: 1;
  cards: Record<string, TasteCard>;
  /** fingerprint → the owner's answer (reject and conscious silence the place; accept follows its card). */
  answers: Record<string, Answer>;
  history: HistoryRow[];
  journal: JournalRow[];
  disabled: Record<string, Disabled>;
  /** smell id → ISO time: answers before it do not count for the class (set by `reenable`). */
  reset: Record<string, string>;
  passes: PassRow[];
  avoid: AvoidEntry[];
  candidates: Record<string, SmellCandidate>;
}

export function emptyTasteRegistry(): Registry {
  return { version: 1, cards: {}, answers: {}, history: [], journal: [], disabled: {}, reset: {}, passes: [], avoid: [], candidates: {} };
}

export type RegistryRead = { ok: true; registry: Registry } | { ok: false; reason: string };

function obj(v: unknown): Record<string, never> {
  return (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, never>;
}
function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

export function readTasteRegistry(cwd: string): RegistryRead {
  let text: string;
  try {
    text = fs.readFileSync(tastePath(cwd, REGISTRY_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, registry: emptyTasteRegistry() };
    return { ok: false, reason: `${REGISTRY_FILE} cannot be read: ${(e as Error).message}` };
  }
  try {
    const p = JSON.parse(text) as Record<string, unknown>;
    if (p === null || typeof p !== 'object') return { ok: false, reason: `${REGISTRY_FILE} is not an object` };
    return {
      ok: true,
      registry: {
        version: 1, cards: obj(p['cards']), answers: obj(p['answers']), history: arr(p['history']), journal: arr(p['journal']),
        disabled: obj(p['disabled']), reset: obj(p['reset']), passes: arr(p['passes']), avoid: arr(p['avoid']), candidates: obj(p['candidates']),
      },
    };
  } catch (e) {
    return { ok: false, reason: `${REGISTRY_FILE} is not valid JSON: ${(e as Error).message}` };
  }
}

export function writeTasteRegistry(cwd: string, r: Registry): void {
  const sortKeys = <T,>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  const out: Registry = {
    version: 1, cards: sortKeys(r.cards), answers: sortKeys(r.answers), history: r.history.slice(-MAX_HISTORY), journal: r.journal.slice(-MAX_JOURNAL),
    disabled: sortKeys(r.disabled), reset: sortKeys(r.reset), passes: r.passes.slice(-MAX_PASSES), avoid: r.avoid, candidates: sortKeys(r.candidates),
  };
  writeTextAtomic(tastePath(cwd, REGISTRY_FILE), `${JSON.stringify(out, null, 2)}\n`);
}

// ─── Places ──────────────────────────────────────────────────────────────────

export function normalizeText(t: string): string {
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * The fingerprint of a place: the smell, the file and the symbol, or — a place with no symbol — the text
 * of the flagged line with its whitespace collapsed. Not the line number: an edit above must not make an
 * answered place a new question, and a place whose text changed IS a new place.
 */
export function fingerprint(smell: string, file: string, symbol: string | null, lineText: string | null): string {
  const basis = symbol ?? normalizeText(lineText ?? '');
  return crypto.createHash('sha1').update(`${smell}|${file}|${basis}`).digest('hex').slice(0, 16);
}

/** The id of a card or a candidate: the smell and the head of the place's fingerprint. */
export function cardIdOf(smell: string, fp: string): string {
  return `${CLASS_PREFIX}${smell}:${fp.slice(0, 10)}`;
}

/** `smell|symbol`: what a `conscious` answer also silences — the same symbol under the same smell elsewhere. */
export function similarKey(smell: string, symbol: string | null): string | null {
  return symbol === null ? null : `${smell}|${symbol}`;
}

/** Is this place silenced by an answer? `reject` and `conscious` always; `accept` only while its card is still open work. */
export function silenced(reg: Registry, smell: string, file: string, symbol: string | null, lineText: string | null): boolean {
  const fp = fingerprint(smell, file, symbol, lineText);
  const a = reg.answers[fp];
  if (a !== undefined) {
    if (a.verdict === 'accept') return reg.cards[cardIdOf(smell, fp)]?.status === 'accepted';
    return true;
  }
  const key = similarKey(smell, symbol);
  if (key === null) return false;
  return Object.values(reg.answers).some((x) => x.verdict === 'conscious' && similarKey(x.smell, x.symbol) === key);
}

// ─── The reject rate ─────────────────────────────────────────────────────────

export interface ClassStats {
  accept: number;
  reject: number;
  conscious: number;
  total: number;
}

/** What the owner said about a class since it was last (re)enabled. */
export function classStats(reg: Registry, smell: string): ClassStats {
  const since = reg.reset[smell];
  const st: ClassStats = { accept: 0, reject: 0, conscious: 0, total: 0 };
  for (const h of reg.history) {
    if (h.smell !== smell || (since !== undefined && h.at <= since)) continue;
    st[h.verdict]++;
    st.total++;
  }
  return st;
}

/**
 * The switch-off rule: at least `minSample` answers, and `pct` percent or more of them `reject`. Integer
 * arithmetic, so 30% of 10 is exactly 3 and a class at 29 of 100 stays on. The pilot (§5.3) took 30%, not
 * the 10% of the structural classes: a taste detector measured at 0 to 25% precision could never be
 * enabled at 10%.
 */
export function shouldDisable(st: Pick<ClassStats, 'reject' | 'total'>, minSample: number, pct: number): boolean {
  return st.total >= minSample && st.reject * 100 >= pct * st.total;
}

// ─── The catalog as classes of the register ──────────────────────────────────

export interface TasteClass {
  /** `taste-<smell id>`, the card class in the debt register. */
  id: string;
  smell: string;
  title: string;
  /** What the owner or the class's measured state allows: a disabled class is `report-only`. */
  mode: TasteMode;
  precision: number;
  commitType: 'refactor' | 'docs' | 'chore';
  /** Only an `auto-patch` smell with a command is detected by the register's own sync (the lane edits it). */
  command: string | null;
  /** A judged class: its precision is the judge-and-refuter pass, not the structural floor. */
  judged: boolean;
}

/**
 * The catalog as the classes the lane already works. A smell with no recorded norm is `report-only`:
 * there is nothing to enforce. `auto-patch` needs a norm, a command and a measured precision (the lane's
 * floor then decides); an `ask-owner` smell is judged, so its accepted cards follow the auto path.
 * Never throws: a project with no catalog, or a broken one, has no taste classes.
 */
export function tasteClasses(cwd: string): TasteClass[] {
  const cat = readCatalog(cwd);
  if (!cat.ok) return [];
  const reg = readTasteRegistry(cwd);
  const disabled = reg.ok ? reg.registry.disabled : {};
  return cat.catalog.smells.map((sm) => {
    const off = disabled[sm.id] !== undefined || sm.norm === null;
    const mode: TasteMode = off ? 'report-only' : sm.mode;
    const mechanical = mode === 'auto-patch';
    return {
      id: `${CLASS_PREFIX}${sm.id}`, smell: sm.id, title: sm.title, mode,
      precision: mechanical ? (sm.precision ?? 0) : 10,
      commitType: sm.commitType, command: mechanical ? sm.command : null, judged: !mechanical,
    };
  });
}
