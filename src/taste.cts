/**
 * The taste pass (line Q of the November 2026 usage review, `research-mn-taste-pilot.md`): the step
 * after the structural classes of the boy-scout lane (src/boy-scout.cts), on the same trigger
 * (`execute:post`, a manual run and `/gsd-autonomous` alike, D5), over the files the phase touched.
 *
 *   prepare   deterministic. The catalog's detectors run (a smell with no recorded norm does not: it
 *             becomes one question to the owner), their hits are cut to the phase's files, what the owner
 *             already answered is silenced, the rest is ranked and capped. Writes `pass.json` and tells the
 *             loop to run `audit-fix --source taste`: the judge (gsd-standards-reviewer, lens taste) and the
 *             refuter (gsd-finding-refuter, mode taste) are agents; no new agent exists for this.
 *   submit    deterministic. Reads the judge's cards and the refuter's verdicts. A card shows to the owner
 *             only if its quote reproduces in the file, it cites the project's own norm, and the refuter
 *             read its surroundings and did not refute it. A refuted card is not shown: it goes to the
 *             journal. No refutation, no card.
 *   answer    the owner's word: accept | reject | conscious (with a reason), stored with the place's
 *             fingerprint. `accept` makes an approved card of the debt register — the lane then edits it
 *             in its budget, in its own `refactor:` commit. `reject` and `conscious` silence the place; a
 *             class whose reject rate reaches the threshold switches itself off, and the owner's list says so.
 *   avoid     the places the owner marked as not to be copied: an accepted card is a confirmed smell until
 *             it is fixed. `gsd-pattern-mapper` and the planner read it, so a smell is not picked as the
 *             analog of the next file.
 *
 * Mechanical classes (an `auto-patch` smell with a detector command) are not judged here: they are
 * register classes (`withTaste`, src/code-health.cts), and the lane edits them in its budget.
 *
 * ADR-457 build-at-publish: source in src/taste.cts, compiled to gsd-core/bin/lib/taste.cjs (gitignored).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  AVOID_FILE, CLASS_PREFIX, MAX_JOURNAL, MAX_QUOTE_LINES, PASS_FILE, SMELL_ID_RE, VERDICTS,
  cardIdOf, classStats, fingerprint, normalizeText, readCatalog, readTasteRegistry, shouldDisable, silenced, tastePath, writeTasteRegistry,
} from './taste-catalog.cjs';
import type { AvoidEntry, Catalog, Norm, Registry, Smell, TasteCard, Verdict } from './taste-catalog.cjs';
import { cardId, loadHotspots, readRegister, runDetector, writeRegister } from './code-health.cjs';
import type { Card, HealthConfig, Register } from './code-health.cjs';
import { defaultRunProof } from './ratchets.cjs';
import type { RunProof } from './ratchets.cjs';
import { writeTextAtomic } from './window-review.cjs';
import { tryWithinRoot } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtilsMod = require('./core-utils.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLocatorMod = require('./phase-locator.cjs');

// ─── Candidates ──────────────────────────────────────────────────────────────

export interface Candidate {
  id: string;
  smell: string;
  title: string;
  file: string;
  line: number | null;
  symbol: string | null;
  fingerprint: string;
  /** The code around the hit, at most `MAX_QUOTE_LINES` lines: what the judge reads and quotes. */
  quote: string;
  detail: string;
  rule: Norm;
  justifiedWhen: string;
  smellWhen: string;
  hotspot: number | null;
}

export type LeftReason = 'cap-class' | 'cap-total' | 'owner-cap';

/** The code around a hit: at most `MAX_QUOTE_LINES` lines, the hit about a quarter in. */
export function quoteAround(text: string, line: number | null): { quote: string; lineText: string | null } {
  const lines = text.split(/\r?\n/);
  const at = line === null ? 0 : Math.min(Math.max(0, line - 1), Math.max(0, lines.length - 1));
  const start = Math.max(0, at - 3);
  return { quote: lines.slice(start, start + MAX_QUOTE_LINES).join('\n'), lineText: line === null ? null : (lines[at] ?? null) };
}

export interface Choice {
  chosen: Candidate[];
  left: Array<{ id: string; reason: LeftReason }>;
}

/**
 * Cap a ranked candidate list: at most `maxPerClass` of one smell, at most `maxCards` in all, and no
 * more than the owner's list has room for (`capacity`, what is left of `code_health.owner_queue_max`).
 * Pure; every cap is a `<=` on a count, so the tests sit on limit-1, limit and limit+1.
 */
export function selectCandidates(ranked: readonly Candidate[], opts: { maxCards: number; maxPerClass: number; capacity: number }): Choice {
  const chosen: Candidate[] = [];
  const left: Choice['left'] = [];
  const perClass = new Map<string, number>();
  const ceiling = Math.min(opts.maxCards, Math.max(0, opts.capacity));
  const ceilingReason: LeftReason = opts.capacity < opts.maxCards ? 'owner-cap' : 'cap-total';
  for (const c of ranked) {
    const n = perClass.get(c.smell) ?? 0;
    if (n >= opts.maxPerClass) left.push({ id: c.id, reason: 'cap-class' });
    else if (chosen.length >= ceiling) left.push({ id: c.id, reason: ceilingReason });
    else {
      chosen.push(c);
      perClass.set(c.smell, n + 1);
    }
  }
  return { chosen, left };
}

/** Room on the owner's list for taste cards: the cap is on the whole list (queued health cards count too). */
export function ownerCapacity(cfg: Pick<HealthConfig, 'ownerQueueMax'>, register: Register, taste: Registry): number {
  const queued = Object.values(register.cards).filter((c) => c.queued && c.status === 'backlog' && !c.approved).length;
  const open = Object.values(taste.cards).filter((c) => c.status === 'open').length;
  return Math.max(0, cfg.ownerQueueMax - queued - open);
}

function readFileSafe(cwd: string, file: string): string | null {
  const abs = tryWithinRoot(file, cwd);
  if (abs === null) return null;
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

// ─── Review intake: the way back into the catalog ────────────────────────────

/** `**Catalog candidate:** <name>` lines of a review: an antipattern the reviewer met that the catalog has no smell for. */
export function candidatesFromReview(text: string, catalog: Catalog, known: ReadonlySet<string>, source: string): Array<{ id: string; title: string; evidence: string }> {
  const out: Array<{ id: string; title: string; evidence: string }> = [];
  const titles = new Set(catalog.smells.flatMap((s) => [s.id, normalizeText(s.title).toLowerCase()]));
  let heading = '';
  for (const raw of text.split(/\r?\n/)) {
    const h = /^###\s+(.+)$/.exec(raw);
    if (h !== null) {
      heading = h[1].trim();
      continue;
    }
    const m = /^\*\*Catalog candidate:\*\*\s*(.+)$/.exec(raw.trim());
    if (m === null) continue;
    const title = m[1].trim().slice(0, 120);
    const id = coreUtilsMod.generateSlugInternal(title, 48) ?? '';
    if (!SMELL_ID_RE.test(id) || known.has(id) || titles.has(id) || titles.has(normalizeText(title).toLowerCase()) || out.some((x) => x.id === id)) continue;
    out.push({ id, title, evidence: `${source}${heading === '' ? '' : ` — ${heading}`}`.slice(0, 200) });
  }
  return out;
}

function reviewFilesOf(cwd: string, phase: string | null): string[] {
  if (phase === null) return [];
  try {
    const found = phaseLocatorMod.findPhaseInternal(cwd, phase, undefined, phaseLocatorMod.phaseDirectoryOptions(cwd)) as { directory?: string } | null;
    if (found === null || found.directory === undefined || found.directory === '') return [];
    const dir = path.resolve(cwd, found.directory);
    const out: string[] = [];
    for (const n of fs.readdirSync(dir)) {
      if (/-REVIEW\.md$/.test(n)) out.push(path.join(dir, n));
      if (/-REVIEW-parts$/.test(n)) for (const p of fs.readdirSync(path.join(dir, n))) if (/\.md$/.test(p) && !/REFUTATION/.test(p)) out.push(path.join(dir, n, p));
    }
    return out;
  } catch {
    return [];
  }
}

export function addCandidate(reg: Registry, c: { id: string; title: string; evidence: string }, source: string, now: Date): boolean {
  if (reg.candidates[c.id] !== undefined) return false;
  reg.candidates[c.id] = { id: c.id, title: c.title, source, evidence: c.evidence, addedAt: now.toISOString() };
  return true;
}

// ─── The pass ────────────────────────────────────────────────────────────────

export interface PassFile {
  version: 1;
  phase: string | null;
  at: string;
  candidates: Candidate[];
  left: Array<{ id: string; reason: LeftReason }>;
  /** Hits of report-only smells inside the zone: counted, never judged. */
  reported: Record<string, number>;
  unmeasured: Array<{ smell: string; reason: string }>;
  /** What the owner declared deliberate: the judge and the refuter read it before they call anything a smell. */
  allow: Array<{ smell: string; file: string; symbol: string | null; reason: string | null }>;
}

export interface StageAnswer {
  decision: 'auto' | 'suggest' | 'skip';
  message: string | null;
  next?: { skill: string; args: string };
}

export interface PrepareResult {
  answer: StageAnswer;
  pass: PassFile;
  normQuestions: string[];
  intake: string[];
  problems: string[];
}

export interface PrepareOptions {
  phase: string | null;
  zoneFiles: readonly string[];
  now: Date;
  run?: RunProof;
}

function refreshAccepted(reg: Registry, register: Register): void {
  for (const c of Object.values(reg.cards)) {
    if (c.status !== 'accepted') continue;
    const rc = register.cards[cardId({ class: `${CLASS_PREFIX}${c.smell}`, files: [c.file], symbol: c.symbol })];
    if (rc !== undefined && rc.status === 'fixed') c.status = 'fixed';
  }
}

/** Run the catalog's judged detectors over the phase's files and write what the judge is to read. */
export function preparePass(cwd: string, cfg: HealthConfig, opts: PrepareOptions): PrepareResult | { error: string } {
  const empty = (): PassFile => ({ version: 1, phase: opts.phase, at: opts.now.toISOString(), candidates: [], left: [], reported: {}, unmeasured: [], allow: [] });
  const cat = readCatalog(cwd);
  if (!cat.ok) return { error: cat.reason };
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { error: read.reason };
  const registry = read.registry;
  const reg = readRegister(cwd);
  if (!reg.ok) return { error: reg.reason };
  const run = opts.run ?? defaultRunProof;
  const pass = empty();
  const problems = [...cat.problems];

  // The way back: a review of this phase met an antipattern the catalog lacks.
  const known = new Set(Object.keys(registry.candidates));
  const intake: string[] = [];
  for (const f of reviewFilesOf(cwd, opts.phase)) {
    let text: string;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const c of candidatesFromReview(text, cat.catalog, known, path.relative(cwd, f).split(path.sep).join('/'))) {
      if (addCandidate(registry, c, 'review', opts.now)) {
        known.add(c.id);
        intake.push(c.id);
      }
    }
  }

  refreshAccepted(registry, reg.register);
  const zone = new Set(opts.zoneFiles);
  const hotspots = loadHotspots(cwd);
  const ranked: Candidate[] = [];
  const normQuestions: string[] = [];
  for (const sm of cat.catalog.smells) {
    if (sm.norm === null) {
      normQuestions.push(sm.id);
      continue;
    }
    if (sm.mode === 'auto-patch' || sm.command === null) continue;
    const off = registry.disabled[sm.id] !== undefined || sm.mode === 'report-only';
    const cls = `${CLASS_PREFIX}${sm.id}`;
    const key = `items:${cls}`;
    const ran = runDetector(cwd, key, cls, { ...cfg, detectors: { ...cfg.detectors, [key]: sm.command } }, run);
    if (ran.status !== 'ok') {
      pass.unmeasured.push({ smell: sm.id, reason: ran.reason ?? ran.status });
      continue;
    }
    const inZone = ran.items.filter((i) => i.files.some((f) => zone.has(f)) || zone.has(i.file));
    if (off) {
      pass.reported[sm.id] = inZone.length;
      continue;
    }
    const seen = new Set<string>();
    for (const item of inZone) {
      const text = readFileSafe(cwd, item.file);
      if (text === null) continue;
      const { quote, lineText } = quoteAround(text, item.line);
      if (silenced(registry, sm.id, item.file, item.symbol, lineText)) continue;
      const fp = fingerprint(sm.id, item.file, item.symbol, lineText);
      const id = cardIdOf(sm.id, fp);
      if (seen.has(id) || registry.cards[id]?.status === 'open') continue;
      seen.add(id);
      ranked.push({ id, smell: sm.id, title: sm.title, file: item.file, line: item.line, symbol: item.symbol, fingerprint: fp, quote, detail: item.detail, rule: sm.norm, justifiedWhen: sm.justifiedWhen, smellWhen: sm.smellWhen, hotspot: hotspots.get(item.file) ?? null });
    }
  }
  ranked.sort((a, b) => (b.hotspot ?? -1) - (a.hotspot ?? -1) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.id.localeCompare(b.id));
  const choice = selectCandidates(ranked, { maxCards: cfg.tasteMaxCards, maxPerClass: cfg.tasteMaxPerClass, capacity: ownerCapacity(cfg, reg.register, registry) });
  pass.candidates = choice.chosen;
  pass.left = choice.left;
  pass.allow = Object.values(registry.answers).filter((a) => a.verdict === 'conscious').slice(-50).map((a) => ({ smell: a.smell, file: a.file, symbol: a.symbol, reason: a.reason }));
  writeTextAtomic(tastePath(cwd, PASS_FILE), `${JSON.stringify(pass, null, 2)}\n`);
  writeTasteRegistry(cwd, registry);
  writeAvoid(cwd);

  const parts: string[] = [];
  if (pass.candidates.length > 0) parts.push(`${pass.candidates.length} candidate(s) to judge in the files this phase touched`);
  if (normQuestions.length > 0) parts.push(`${normQuestions.length} smell(s) have no recorded norm and wait on you`);
  if (intake.length > 0) parts.push(`${intake.length} new smell candidate(s) from the reviews (retro reads them)`);
  const message = parts.length === 0 ? null : `Taste: ${parts.join('; ')}.`;
  const answer: StageAnswer = pass.candidates.length === 0
    ? { decision: message === null ? 'skip' : 'suggest', message }
    : { decision: 'auto', message, next: { skill: 'audit-fix', args: `--source taste${opts.phase === null ? '' : ` --phase ${opts.phase}`}` } };
  return { answer, pass, normQuestions, intake, problems };
}

// ─── Submit: the judge's cards, the refuter's verdicts ───────────────────────

export interface Verdicts {
  verdict: 'UPHELD' | 'REFUTED';
  evidence: string;
}

/** The refuter's output: `### <card id>: <title>` then `verdict:` and `evidence:`. A heading with no verdict line is not a verdict. */
export function parseRefutation(text: string): Map<string, Verdicts> {
  const out = new Map<string, Verdicts>();
  let id: string | null = null;
  let verdict: Verdicts['verdict'] | null = null;
  const flush = (evidence: string): void => {
    if (id !== null && verdict !== null) out.set(id, { verdict, evidence: evidence.trim() });
  };
  let evidence = '';
  for (const line of text.split(/\r?\n/)) {
    const h = /^###\s+(taste-[a-z0-9-]+:[0-9a-f]{10})\b/.exec(line);
    if (h !== null) {
      flush(evidence);
      id = h[1];
      verdict = null;
      evidence = '';
      continue;
    }
    const v = /^verdict:\s*(UPHELD|REFUTED)\b/.exec(line.trim());
    if (v !== null && id !== null && verdict === null) {
      verdict = v[1] as Verdicts['verdict'];
      continue;
    }
    const e = /^evidence:\s*(.*)$/.exec(line.trim());
    if (e !== null && id !== null) evidence = e[1];
  }
  flush(evidence);
  return out;
}

export interface SubmitOptions {
  now: Date;
  tokens: number | null;
  /** The judge's output, parsed: `{ cards: [...], candidates?: [{ title, evidence }] }`. */
  judged: unknown;
  refutation: string;
}

export interface SubmitResult {
  shown: string[];
  refuted: string[];
  /** Cards that were not shown, with the reason. */
  skipped: Array<{ id: string; reason: string }>;
  candidates: string[];
}

const CONFIDENCE = ['low', 'med', 'high'];

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** Quote lines, trimmed and non-empty-aware: the run of lines that has to appear, in order and contiguous, in the file. */
export function quoteReproduces(fileText: string, quote: string): boolean {
  const want = quote.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  if (want.length === 0) return false;
  const have = fileText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((w, k) => have[i + k] === w)) return true;
  }
  return false;
}

/** Take the judge's cards through the refuter's verdicts into the registry; the owner's list shows what survives. */
export function submitPass(cwd: string, cfg: HealthConfig, opts: SubmitOptions): SubmitResult | { error: string } {
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { error: read.reason };
  const registry = read.registry;
  const reg = readRegister(cwd);
  if (!reg.ok) return { error: reg.reason };
  let pass: PassFile;
  try {
    pass = JSON.parse(fs.readFileSync(tastePath(cwd, PASS_FILE), 'utf8')) as PassFile;
  } catch {
    return { error: `${PASS_FILE} is missing: run \`code-health taste --phase <N>\` first` };
  }
  const result: SubmitResult = { shown: [], refuted: [], skipped: [], candidates: [] };
  const cards = opts.judged !== null && typeof opts.judged === 'object' ? (opts.judged as { cards?: unknown }).cards : undefined;
  if (!Array.isArray(cards)) return { error: 'the judge\'s file has no "cards" array' };
  const verdicts = parseRefutation(opts.refutation);
  const capacity = ownerCapacity(cfg, reg.register, registry);
  let shownTotal = 0;
  const perClass = new Map<string, number>();
  const at = opts.now.toISOString();
  for (const raw of cards) {
    const r = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const id = str(r['id']) ?? '?';
    const skip = (reason: string): void => void result.skipped.push({ id, reason });
    const cand = pass.candidates.find((c) => c.id === id);
    if (cand === undefined) { skip('not a candidate of this pass'); continue; }
    const rule = r['rule'] !== null && typeof r['rule'] === 'object' ? (r['rule'] as Record<string, unknown>) : {};
    const fields = { quote: str(r['quote']), proposal: str(r['proposal']), risk: str(r['risk']), proof: str(r['proof']), evidenceCmd: str(r['evidence_cmd']), counter: str(r['counter']), cite: str(rule['cite']) };
    const missing = Object.entries(fields).filter(([, v]) => v === null).map(([k]) => k);
    const confidence = str(r['confidence']);
    if (confidence === null || !CONFIDENCE.includes(confidence)) missing.push('confidence');
    if (missing.length > 0 || fields.quote === null) { skip(`missing or invalid: ${missing.join(', ')}`); continue; }
    if (r['smell'] !== cand.smell) { skip('smell differs from the candidate'); continue; }
    if (fields.cite !== cand.rule.cite) { skip(`the cited rule is not the project's norm (${cand.rule.cite})`); continue; }
    if (fields.quote.split(/\r?\n/).length > MAX_QUOTE_LINES) { skip(`quote is longer than ${MAX_QUOTE_LINES} lines`); continue; }
    const file = readFileSafe(cwd, cand.file);
    if (file === null || !quoteReproduces(file, fields.quote)) { skip('the quote does not reproduce in the file'); continue; }
    const v = verdicts.get(id);
    if (v === undefined) { skip('no refutation: the refuter has not read this card\'s surroundings'); continue; }
    if (v.verdict === 'REFUTED') {
      registry.journal.push({ at, card: id, smell: cand.smell, file: cand.file, evidence: v.evidence });
      result.refuted.push(id);
      continue;
    }
    if (registry.cards[id]?.status === 'open') { skip('already on the owner\'s list'); continue; }
    const n = perClass.get(cand.smell) ?? 0;
    if (n >= cfg.tasteMaxPerClass) { skip('cap-class'); continue; }
    if (shownTotal >= Math.min(cfg.tasteMaxCards, capacity)) { skip(capacity < cfg.tasteMaxCards ? 'owner-cap' : 'cap-total'); continue; }
    registry.cards[id] = {
      id, smell: cand.smell, file: cand.file, line: cand.line, symbol: cand.symbol, fingerprint: cand.fingerprint, quote: fields.quote, rule: cand.rule,
      proposal: fields.proposal as string, risk: fields.risk as string, proof: fields.proof as string, evidenceCmd: fields.evidenceCmd as string,
      confidence: confidence as TasteCard['confidence'], counter: fields.counter as string, phase: pass.phase, createdAt: at, status: 'open', answeredAt: null, reason: null,
    };
    perClass.set(cand.smell, n + 1);
    shownTotal++;
    result.shown.push(id);
  }
  const extra = opts.judged !== null && typeof opts.judged === 'object' ? (opts.judged as { candidates?: unknown }).candidates : undefined;
  if (Array.isArray(extra)) {
    const cat = readCatalog(cwd);
    const known = new Set(Object.keys(registry.candidates));
    const catalog: Catalog = cat.ok ? cat.catalog : { version: 1, smells: [] };
    for (const e of extra) {
      const title = e !== null && typeof e === 'object' ? str((e as Record<string, unknown>)['title']) : null;
      if (title === null) continue;
      const evidence = str((e as Record<string, unknown>)['evidence']) ?? 'judge';
      for (const c of candidatesFromReview(`### judge\n**Catalog candidate:** ${title}`, catalog, known, 'taste judge')) {
        if (addCandidate(registry, { ...c, evidence }, 'judge', opts.now)) {
          known.add(c.id);
          result.candidates.push(c.id);
        }
      }
    }
  }
  registry.journal = registry.journal.slice(-MAX_JOURNAL);
  registry.passes.push({ at, phase: pass.phase, candidates: pass.candidates.length, judged: cards.length, shown: result.shown.length, refuted: result.refuted.length, tokens: opts.tokens });
  writeTasteRegistry(cwd, registry);
  writeAvoid(cwd);
  return result;
}

// ─── The owner's answer ──────────────────────────────────────────────────────

export interface AnswerResult {
  card: TasteCard;
  /** The class crossed its reject threshold with this answer. */
  disabled: boolean;
}

export function answerCard(cwd: string, cfg: HealthConfig, id: string, verdict: string, reason: string | null, now: Date): AnswerResult | { error: string } {
  if (!(VERDICTS as readonly string[]).includes(verdict)) return { error: `verdict must be one of ${VERDICTS.join(', ')}` };
  const v = verdict as Verdict;
  if (v === 'conscious' && (reason === null || reason.trim() === '')) return { error: '`conscious` needs a reason: it becomes the exception of the rule, written where the next reader (and the refuter) will see it' };
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { error: read.reason };
  const registry = read.registry;
  const card = registry.cards[id];
  if (card === undefined) return { error: `no taste card ${id}` };
  if (card.status !== 'open') return { error: `card ${id} is ${card.status}: only an open card takes an answer` };
  const at = now.toISOString();
  registry.answers[card.fingerprint] = { verdict: v, smell: card.smell, file: card.file, symbol: card.symbol, reason: reason?.trim() ?? null, at, card: id };
  registry.history.push({ at, card: id, smell: card.smell, verdict: v });
  card.answeredAt = at;
  card.reason = reason?.trim() ?? null;
  card.status = v === 'accept' ? 'accepted' : v === 'reject' ? 'rejected' : 'conscious';
  if (v === 'accept') {
    const reg = readRegister(cwd);
    if (!reg.ok) return { error: reg.reason };
    const cls = `${CLASS_PREFIX}${card.smell}`;
    const rid = cardId({ class: cls, files: [card.file], symbol: card.symbol });
    const prior = reg.register.cards[rid];
    const fresh: Card = {
      id: rid, class: cls, detector: 'taste', files: [card.file], symbol: card.symbol, line: card.line, detail: `${card.proposal} (rule: ${card.rule.cite})`, span: null,
      origin: 'inherited', introduced_phase: null, hotspot: loadHotspots(cwd).get(card.file) ?? null, first_seen: prior?.first_seen ?? at, last_seen: at,
      status: 'backlog', closed_at: null, disposition_reason: null, proof_cmd: card.evidenceCmd, rule_id: null, queued: false, queued_at: null, approved: true, reopened: prior === undefined ? 0 : prior.reopened + 1,
    };
    reg.register.cards[rid] = fresh;
    reg.register.events.push({ at, kind: 'added', id: rid, class: cls });
    writeRegister(cwd, reg.register);
  }
  let disabled = false;
  if (registry.disabled[card.smell] === undefined) {
    const st = classStats(registry, card.smell);
    if (shouldDisable(st, cfg.tasteMinSample, cfg.tasteDisablePct)) {
      registry.disabled[card.smell] = { at, reject: st.reject, total: st.total, acked: false };
      disabled = true;
    }
  }
  writeTasteRegistry(cwd, registry);
  writeAvoid(cwd);
  return { card, disabled };
}

/** The owner read the switch-off event. The class stays off. */
export function ackClass(cwd: string, smell: string): { ok: true } | { ok: false; reason: string } {
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { ok: false, reason: read.reason };
  const d = read.registry.disabled[smell];
  if (d === undefined) return { ok: false, reason: `${smell} is not switched off` };
  d.acked = true;
  writeTasteRegistry(cwd, read.registry);
  return { ok: true };
}

/** Switch a class back on; the answers so far no longer count against it. */
export function reenableClass(cwd: string, smell: string, now: Date): { ok: true } | { ok: false; reason: string } {
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { ok: false, reason: read.reason };
  if (read.registry.disabled[smell] === undefined) return { ok: false, reason: `${smell} is not switched off` };
  delete read.registry.disabled[smell];
  read.registry.reset[smell] = now.toISOString();
  writeTasteRegistry(cwd, read.registry);
  return { ok: true };
}

// ─── Do not copy: the places the planner and the pattern mapper keep out of their analogs ─────

/**
 * The list of places no new code may take as its model: a card the owner accepted (a confirmed smell,
 * until it is fixed), a hit of a mechanical class that still stands in the register, and what the owner
 * added by hand. A place the owner called deliberate (`conscious`) or not a smell (`reject`) is not here.
 * Derived and sorted: the same state gives the same file, so nothing is stored twice.
 */
export function avoidEntries(cwd: string): AvoidEntry[] {
  const out = new Map<string, AvoidEntry>();
  const put = (e: AvoidEntry): void => void out.set(`${e.path}|${e.symbol ?? ''}|${e.smell ?? ''}`, e);
  const read = readTasteRegistry(cwd);
  if (!read.ok) return [];
  const cat = readCatalog(cwd);
  const titles = new Map((cat.ok ? cat.catalog.smells : []).map((s: Smell) => [s.id, s.title]));
  for (const c of Object.values(read.registry.cards)) {
    if (c.status === 'accepted') put({ path: c.file, symbol: c.symbol, reason: `${titles.get(c.smell) ?? c.smell} (${c.rule.cite})`, source: 'accepted-card', smell: c.smell });
  }
  const reg = readRegister(cwd);
  if (reg.ok) {
    for (const c of Object.values(reg.register.cards)) {
      if (!c.class.startsWith(CLASS_PREFIX) || (c.status !== 'backlog' && c.status !== 'taken')) continue;
      const smell = c.class.slice(CLASS_PREFIX.length);
      const sm = (cat.ok ? cat.catalog.smells : []).find((s: Smell) => s.id === smell);
      for (const f of c.files) put({ path: f, symbol: c.symbol, reason: `${titles.get(smell) ?? smell}${sm?.norm ? ` (${sm.norm.cite})` : ''}`, source: c.detector === 'taste' ? 'accepted-card' : 'autopatch-card', smell });
    }
  }
  for (const e of read.registry.avoid) put(e);
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.symbol ?? '').localeCompare(b.symbol ?? '') || (a.smell ?? '').localeCompare(b.smell ?? ''));
}

/** Write the derived list; the pattern mapper and the planner read it through `code-health taste avoid`. */
export function writeAvoid(cwd: string): AvoidEntry[] {
  const entries = avoidEntries(cwd);
  writeTextAtomic(tastePath(cwd, AVOID_FILE), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  return entries;
}

/** The entries whose path a text (PATTERNS.md, a PLAN.md) names — an analog the owner said not to copy. */
export function avoidHits(entries: readonly AvoidEntry[], text: string): AvoidEntry[] {
  return entries.filter((e) => {
    let from = 0;
    for (;;) {
      const i = text.indexOf(e.path, from);
      if (i === -1) return false;
      const before = i === 0 ? '' : text[i - 1];
      const after = text[i + e.path.length] ?? '';
      if (!/[A-Za-z0-9_./-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true;
      from = i + 1;
    }
  });
}

export function addAvoid(cwd: string, target: string, reason: string, now: Date): { ok: true } | { ok: false; reason: string } {
  void now;
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { ok: false, reason: read.reason };
  if (reason.trim() === '') return { ok: false, reason: 'a place not to copy needs its reason' };
  const [file, symbol] = target.split('#');
  if (file === undefined || file === '') return { ok: false, reason: 'usage: taste avoid add <path>[#symbol] --reason "<why>"' };
  const key = (e: AvoidEntry): string => `${e.path}|${e.symbol ?? ''}`;
  const entry: AvoidEntry = { path: file, symbol: symbol === undefined || symbol === '' ? null : symbol, reason: reason.trim(), source: 'owner', smell: null };
  read.registry.avoid = [...read.registry.avoid.filter((e) => key(e) !== key(entry)), entry];
  writeTasteRegistry(cwd, read.registry);
  writeAvoid(cwd);
  return { ok: true };
}

export function dropAvoid(cwd: string, target: string): { ok: true; dropped: number } | { ok: false; reason: string } {
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { ok: false, reason: read.reason };
  const [file, symbol] = target.split('#');
  const before = read.registry.avoid.length;
  read.registry.avoid = read.registry.avoid.filter((e) => !(e.path === file && (symbol === undefined || e.symbol === symbol)));
  writeTasteRegistry(cwd, read.registry);
  writeAvoid(cwd);
  return { ok: true, dropped: before - read.registry.avoid.length };
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

export interface ClassMetrics {
  smell: string;
  accepted: number;
  rejected: number;
  conscious: number;
  refuted: number;
  open: number;
  /** (rejected + refuted) out of everything judged: the share of what was said that nobody wanted. */
  noise_pct: number | null;
  disabled: boolean;
}

export interface TasteMetrics {
  classes: ClassMetrics[];
  passes: number;
  /** Mean tokens a pass reported (`submit --tokens`), over the passes that reported. */
  tokens_per_pass: number | null;
  candidates_open: number;
}

export function tasteMetrics(cwd: string): TasteMetrics | { error: string } {
  const read = readTasteRegistry(cwd);
  if (!read.ok) return { error: read.reason };
  const r = read.registry;
  const smells = new Set<string>([...Object.values(r.cards).map((c) => c.smell), ...r.history.map((h) => h.smell), ...r.journal.map((j) => j.smell), ...Object.keys(r.disabled)]);
  const classes: ClassMetrics[] = [...smells].sort().map((smell) => {
    const accepted = r.history.filter((h) => h.smell === smell && h.verdict === 'accept').length;
    const rejected = r.history.filter((h) => h.smell === smell && h.verdict === 'reject').length;
    const conscious = r.history.filter((h) => h.smell === smell && h.verdict === 'conscious').length;
    const refuted = r.journal.filter((j) => j.smell === smell).length;
    const total = accepted + rejected + conscious + refuted;
    return { smell, accepted, rejected, conscious, refuted, open: Object.values(r.cards).filter((c) => c.smell === smell && c.status === 'open').length, noise_pct: total === 0 ? null : Math.round(((rejected + refuted) * 100) / total), disabled: r.disabled[smell] !== undefined };
  });
  const toks = r.passes.map((p) => p.tokens).filter((t): t is number => t !== null);
  return { classes, passes: r.passes.length, tokens_per_pass: toks.length === 0 ? null : Math.round(toks.reduce((a, b) => a + b, 0) / toks.length), candidates_open: Object.keys(r.candidates).length };
}
