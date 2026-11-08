'use strict';

/**
 * The taste pass (line Q of the November 2026 usage review): a project's catalog of smells, judged only
 * in the files a phase touched, refuted before the owner sees a card, answered in three values, switched
 * off by its own reject rate, and kept out of the analogs the pattern mapper and the planner take.
 *
 * Modules: gsd-core/bin/lib/taste-catalog.cjs, taste.cjs (compiled from src/taste-catalog.cts, src/taste.cts),
 *          and the taste parts of code-health.cjs / boy-scout.cjs
 * CLI:     gsd-tools code-health taste [--phase N] | submit | answer | norm | avoid | candidate | ack | reenable | metrics
 * Hook:    execute:post, right after `code-health lane`
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup, createTempProject, runGsdTools } = require('./helpers.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const ch = require('../gsd-core/bin/lib/code-health.cjs');
const tc = require('../gsd-core/bin/lib/taste-catalog.cjs');
const taste = require('../gsd-core/bin/lib/taste.cjs');
const scout = require('../gsd-core/bin/lib/boy-scout.cjs');

const NOW = new Date('2026-11-09T10:00:00.000Z');
const later = (n) => new Date(NOW.getTime() + n * 60_000);
const KEYS = { 'code_health.enabled': true };
const cfgFor = (cwd, over = {}) => ch.withTaste(ch.resolveHealthConfig((key) => ({ ...KEYS, ...over })[key]), tc.tasteClasses(cwd));

const NORM = { text: 'a chain that only wraps a value is a map: use mapRight', cite: 'CODE_STYLE.md:204' };
function smell(over = {}) {
  return {
    id: 'chain-as-map', title: 'chain that is a map', norm: NORM, justified_when: 'the callback can fail', smell_when: 'the callback always returns right(..)',
    mode: 'ask-owner', detector: { command: 'detect-chain' }, ...over,
  };
}
const SRC = ['export function a() {', '  return load()', '    .chain((x) => right(x.id))', '    .run();', '}', ''].join('\n');
const stub = (items) => () => ({ status: 0, stdout: JSON.stringify({ items }), stderr: '', error: null, signal: null });

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}
function project(smells, files = { 'src/a.ts': SRC }) {
  const dir = createTempProject();
  write(dir, '.planning/taste/catalog.json', { version: 1, smells });
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  return dir;
}
const hit = (over = {}) => ({ file: 'src/a.ts', line: 3, detail: 'chain(x => right(..))', ...over });

/** The judge's card for a candidate, as `submit` wants it. */
function judged(c, over = {}) {
  return {
    id: c.id, smell: c.smell, quote: c.quote, rule: { cite: c.rule.cite }, proposal: 'use mapRight', risk: 'none: a pure wrap',
    proof: 'nx typecheck and the spec beside it', evidence_cmd: 'git grep -n "right(x.id)" -- src/a.ts', confidence: 'high', counter: 'reads fine as it is', ...over,
  };
}
const upheld = (...ids) => ids.map((id) => `### ${id}: title\nverdict: UPHELD\nevidence: read the docblock and CLAUDE.md, nothing covers this\n`).join('\n');
const refuted = (id, why = 'docblock says the seam is deliberate') => `### ${id}: title\nverdict: REFUTED\nevidence: ${why}\n`;

function pass(dir, cfg, run) {
  const res = taste.preparePass(dir, cfg, { phase: '3', zoneFiles: ['src/a.ts'], now: NOW, run });
  assert.ok(!('error' in res), res.error);
  return res;
}

// ─── The catalog ─────────────────────────────────────────────────────────────

describe('the catalog: a smell is data the project wrote, with the norm it declared', () => {
  test('a smell carries its norm and where it was declared; a norm without a place is refused', () => {
    assert.equal(tc.parseSmell(smell()).ok, true);
    const noCite = tc.parseSmell(smell({ norm: { text: 'x' } }));
    assert.equal(noCite.ok, false);
    assert.match(noCite.reason, /norm needs both/);
    assert.equal(tc.parseSmell(smell({ norm: null })).smell.norm, null, 'null is the honest "not written down"');
  });

  test('id, mode and title are checked; a bad entry is dropped and reported, the rest still load', () => {
    const dir = project([smell(), smell({ id: 'Bad Id' }), smell({ id: 'x2', mode: 'fix-it' }), smell({ title: '' , id: 'x3' }), smell()]);
    const read = tc.readCatalog(dir);
    assert.equal(read.ok, true);
    assert.deepEqual(read.catalog.smells.map((s) => s.id), ['chain-as-map']);
    assert.equal(read.problems.length, 4);
    assert.match(read.problems.join('\n'), /duplicate id chain-as-map/);
    cleanup(dir);
  });

  test('no catalog is an empty one; a broken file is a refusal, never an empty catalog', () => {
    const dir = createTempProject();
    assert.deepEqual(tc.readCatalog(dir), { ok: true, catalog: { version: 1, smells: [] }, exists: false, problems: [] });
    write(dir, '.planning/taste/catalog.json', '{nope');
    assert.equal(tc.readCatalog(dir).ok, false);
    write(dir, '.planning/taste/catalog.json', '{"smells": 3}');
    assert.equal(tc.readCatalog(dir).ok, false);
    cleanup(dir);
  });

  test('setNorm writes the owner\'s answer to the norm question into the catalog', () => {
    const dir = project([smell({ norm: null })]);
    assert.equal(tc.readCatalog(dir).catalog.smells[0].norm, null);
    assert.equal(tc.setNorm(dir, 'chain-as-map', { text: 'n', cite: '' }).ok, false);
    assert.equal(tc.setNorm(dir, 'nope', NORM).ok, false);
    assert.equal(tc.setNorm(dir, 'chain-as-map', NORM).ok, true);
    assert.deepEqual(tc.readCatalog(dir).catalog.smells[0].norm, NORM);
    cleanup(dir);
  });
});

describe('the catalog as classes of the debt register', () => {
  test('an auto-patch smell with a command is a register detector class with the catalog\'s precision', () => {
    const dir = project([smell({ mode: 'auto-patch', precision: 9 })]);
    const cfg = cfgFor(dir);
    assert.equal(cfg.detectors['items:taste-chain-as-map'], 'detect-chain');
    const cls = ch.classesFor(cfg).find((c) => c.id === 'taste-chain-as-map');
    assert.deepEqual([cls.effectiveMode, cls.precision, cls.commitType], ['auto-patch', 9, 'refactor']);
    cleanup(dir);
  });

  test('the structural floor still holds: an auto-patch smell measured below it only reports', () => {
    const dir = project([smell({ mode: 'auto-patch', precision: 8 })]);
    assert.equal(ch.classesFor(cfgFor(dir)).find((c) => c.id === 'taste-chain-as-map').effectiveMode, 'report-only');
    cleanup(dir);
  });

  test('a judged smell is a class with no register detector; its precision is the judge and the refuter, not the floor', () => {
    const dir = project([smell()]);
    const cfg = cfgFor(dir);
    assert.equal(cfg.detectors['items:taste-chain-as-map'], undefined);
    const cls = ch.classesFor(cfg).find((c) => c.id === 'taste-chain-as-map');
    assert.deepEqual([cls.effectiveMode, cls.detectors], ['ask-owner', []]);
    cleanup(dir);
  });

  test('a smell with no recorded norm is report-only: nothing to enforce', () => {
    const dir = project([smell({ norm: null, mode: 'auto-patch', precision: 10 })]);
    assert.equal(ch.classesFor(cfgFor(dir)).find((c) => c.id === 'taste-chain-as-map').effectiveMode, 'report-only');
    cleanup(dir);
  });

  test('a class the owner\'s answers switched off is report-only, even where the config asks for auto-patch', () => {
    const dir = project([smell({ mode: 'auto-patch', precision: 10 })]);
    const reg = tc.emptyTasteRegistry();
    reg.disabled['chain-as-map'] = { at: NOW.toISOString(), reject: 3, total: 10, acked: false };
    tc.writeTasteRegistry(dir, reg);
    const cfg = cfgFor(dir, { 'code_health.modes': { 'taste-chain-as-map': 'auto-patch' } });
    assert.equal(ch.classesFor(cfg).find((c) => c.id === 'taste-chain-as-map').effectiveMode, 'report-only');
    cleanup(dir);
  });

  test('the register sync fills cards of a mechanical taste class from its command, and the lane takes them in its budget', () => {
    const dir = project([smell({ mode: 'auto-patch', precision: 9 })]);
    const cfg = cfgFor(dir);
    const res = ch.syncRegister(dir, cfg, { tier: 'fast', phase: '3', diff: null, now: NOW, run: stub([hit()]) });
    assert.equal(res.ok, true);
    const cards = Object.values(ch.readRegister(dir).register.cards).filter((c) => c.class === 'taste-chain-as-map');
    assert.equal(cards.length, 1);
    const sel = scout.selectLane(ch.readRegister(dir).register, ['src/a.ts'], cfg, NOW);
    assert.deepEqual(sel.auto.map((c) => c.class), ['taste-chain-as-map']);
    cleanup(dir);
  });

  test('a project with no catalog has no taste classes and the register sync is what it was', () => {
    const dir = createTempProject();
    assert.deepEqual(tc.tasteClasses(dir), []);
    assert.equal(ch.classesFor(cfgFor(dir)).some((c) => c.id.startsWith('taste-')), false);
    cleanup(dir);
  });
});

// ─── The owner's answers: places, silence, the reject rate ───────────────────

describe('a place and its fingerprint', () => {
  test('the fingerprint holds across a line move and changes with the text of the place', () => {
    const a = tc.fingerprint('s', 'src/a.ts', null, '  .chain((x) => right(x.id))');
    assert.equal(a, tc.fingerprint('s', 'src/a.ts', null, '.chain((x)   =>   right(x.id))'));
    assert.notEqual(a, tc.fingerprint('s', 'src/a.ts', null, '.chain((x) => right(x.name))'));
    assert.notEqual(a, tc.fingerprint('other', 'src/a.ts', null, '.chain((x) => right(x.id))'));
    assert.equal(tc.fingerprint('s', 'f', 'Sym', 'one'), tc.fingerprint('s', 'f', 'Sym', 'two'), 'a symbol names the place, not its text');
  });

  function answered(verdict, extra = {}) {
    const reg = tc.emptyTasteRegistry();
    const fp = tc.fingerprint('s', 'src/a.ts', 'Sym', null);
    reg.answers[fp] = { verdict, smell: 's', file: 'src/a.ts', symbol: 'Sym', reason: 'r', at: 'x', card: tc.cardIdOf('s', fp), ...extra };
    return reg;
  }
  test('reject and conscious silence the place for good', () => {
    assert.equal(tc.silenced(answered('reject'), 's', 'src/a.ts', 'Sym', null), true);
    assert.equal(tc.silenced(answered('conscious'), 's', 'src/a.ts', 'Sym', null), true);
    assert.equal(tc.silenced(tc.emptyTasteRegistry(), 's', 'src/a.ts', 'Sym', null), false);
  });
  test('conscious also silences the same symbol under the same smell elsewhere (the reason is the rule\'s exception); reject does not', () => {
    assert.equal(tc.silenced(answered('conscious'), 's', 'src/other.ts', 'Sym', null), true);
    assert.equal(tc.silenced(answered('conscious'), 'another-smell', 'src/other.ts', 'Sym', null), false);
    assert.equal(tc.silenced(answered('reject'), 's', 'src/other.ts', 'Sym', null), false);
  });
  test('accept silences only while its card is open work: once fixed, the same hit is a new question', () => {
    const reg = answered('accept');
    const id = tc.cardIdOf('s', tc.fingerprint('s', 'src/a.ts', 'Sym', null));
    reg.cards[id] = { id, status: 'accepted' };
    assert.equal(tc.silenced(reg, 's', 'src/a.ts', 'Sym', null), true);
    reg.cards[id].status = 'fixed';
    assert.equal(tc.silenced(reg, 's', 'src/a.ts', 'Sym', null), false);
  });
});

describe('the switch-off rule: at least the sample, and the reject share at the threshold', () => {
  // minSample 10, 30 percent: limit-1, limit, limit+1 on each axis.
  const cases = [
    [{ reject: 3, total: 9 }, false, 'sample limit-1 (9 answers, 33%)'],
    [{ reject: 3, total: 10 }, true, 'sample limit (10 answers, 30% exactly)'],
    [{ reject: 4, total: 11 }, true, 'sample limit+1 (11 answers, 36%)'],
    [{ reject: 29, total: 100 }, false, 'rate limit-1 (29%)'],
    [{ reject: 30, total: 100 }, true, 'rate limit (30%)'],
    [{ reject: 31, total: 100 }, true, 'rate limit+1 (31%)'],
    [{ reject: 2, total: 10 }, false, '20% of a full sample'],
    [{ reject: 0, total: 0 }, false, 'nothing answered'],
  ];
  for (const [stats, want, label] of cases) {
    test(label, () => assert.equal(tc.shouldDisable(stats, 10, 30), want));
  }
  test('answers before a re-enable do not count against the class', () => {
    const reg = tc.emptyTasteRegistry();
    reg.history = [1, 2, 3].map((n) => ({ at: `2026-11-0${n}T00:00:00.000Z`, card: `c${n}`, smell: 's', verdict: 'reject' }));
    reg.history.push({ at: '2026-11-05T00:00:00.000Z', card: 'c5', smell: 's', verdict: 'accept' });
    assert.deepEqual(tc.classStats(reg, 's'), { accept: 1, reject: 3, conscious: 0, total: 4 });
    reg.reset.s = '2026-11-04T00:00:00.000Z';
    assert.deepEqual(tc.classStats(reg, 's'), { accept: 1, reject: 0, conscious: 0, total: 1 });
  });
});

// ─── Caps ────────────────────────────────────────────────────────────────────

describe('selectCandidates: the caps, at limit-1, limit and limit+1', () => {
  const cands = (n, smellOf = (i) => `s${i}`) => Array.from({ length: n }, (_, i) => ({ id: `taste-x:${i}`, smell: smellOf(i) }));
  for (const [count, shown] of [[4, 4], [5, 5], [6, 5]]) {
    test(`${count} candidates with taste_max_cards 5: ${shown} judged`, () => {
      const c = taste.selectCandidates(cands(count), { maxCards: 5, maxPerClass: 2, capacity: 99 });
      assert.equal(c.chosen.length, shown);
      assert.deepEqual(c.left.map((l) => l.reason), Array(count - shown).fill('cap-total'));
    });
  }
  for (const [count, shown] of [[1, 1], [2, 2], [3, 2]]) {
    test(`${count} of one smell with taste_max_per_class 2: ${shown} judged`, () => {
      const c = taste.selectCandidates(cands(count, () => 'one'), { maxCards: 9, maxPerClass: 2, capacity: 99 });
      assert.equal(c.chosen.length, shown);
      assert.deepEqual(c.left.map((l) => l.reason), Array(count - shown).fill('cap-class'));
    });
  }
  for (const [capacity, shown] of [[2, 2], [3, 3], [4, 3]]) {
    test(`owner list room ${capacity} with 3 candidates: ${shown} judged`, () => {
      const c = taste.selectCandidates(cands(3), { maxCards: 9, maxPerClass: 9, capacity: capacity - (capacity === 4 ? 1 : 0) });
      assert.equal(c.chosen.length, shown);
    });
  }
  test('a full owner list takes nothing and says it is the owner cap', () => {
    const c = taste.selectCandidates(cands(2), { maxCards: 5, maxPerClass: 2, capacity: 0 });
    assert.deepEqual([c.chosen.length, c.left.map((l) => l.reason)], [0, ['owner-cap', 'owner-cap']]);
  });
  test('the cap is on the whole list: queued health cards and open taste cards use the room', () => {
    const reg = ch.emptyRegister();
    reg.cards.a = { queued: true, status: 'backlog', approved: false };
    reg.cards.b = { queued: true, status: 'backlog', approved: true };
    const tr = tc.emptyTasteRegistry();
    tr.cards.t1 = { status: 'open' };
    tr.cards.t2 = { status: 'accepted' };
    assert.equal(taste.ownerCapacity({ ownerQueueMax: 10 }, reg, tr), 8);
    assert.equal(taste.ownerCapacity({ ownerQueueMax: 2 }, reg, tr), 0);
  });
  test('config reaches the caps', () => {
    const cfg = ch.resolveHealthConfig((k) => ({ 'code_health.taste_max_cards': 7, 'code_health.taste_max_per_class': 3, 'code_health.taste_min_sample': 4, 'code_health.taste_disable_pct': 50 })[k]);
    assert.deepEqual([cfg.tasteMaxCards, cfg.tasteMaxPerClass, cfg.tasteMinSample, cfg.tasteDisablePct], [7, 3, 4, 50]);
    const dflt = ch.resolveHealthConfig(() => undefined);
    assert.deepEqual([dflt.taste, dflt.tasteMaxCards, dflt.tasteMaxPerClass, dflt.tasteMinSample, dflt.tasteDisablePct], [true, 5, 2, 10, 30]);
  });
});

// ─── The pass ────────────────────────────────────────────────────────────────

describe('preparePass: detectors over the phase\'s files only', () => {
  let dir;
  afterEach(() => cleanup(dir));

  test('a hit in the zone is a candidate with a quote of at most 12 lines, the norm and the criterion; a hit outside is not', () => {
    dir = project([smell()], { 'src/a.ts': SRC, 'src/b.ts': SRC });
    const res = pass(dir, cfgFor(dir), stub([hit(), hit({ file: 'src/b.ts' })]));
    assert.equal(res.pass.candidates.length, 1);
    const c = res.pass.candidates[0];
    assert.deepEqual([c.file, c.smell, c.rule.cite, c.justifiedWhen], ['src/a.ts', 'chain-as-map', 'CODE_STYLE.md:204', 'the callback can fail']);
    assert.ok(c.quote.split('\n').length <= 12);
    assert.match(c.quote, /right\(x\.id\)/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.planning/taste/pass.json'), 'utf8')).candidates.map((x) => x.id), [c.id]);
  });

  test('the answer hands audit-fix the taste source with the phase; nothing to judge is a skip', () => {
    dir = project([smell()]);
    const withHit = pass(dir, cfgFor(dir), stub([hit()]));
    assert.equal(withHit.answer.decision, 'auto');
    assert.deepEqual(withHit.answer.next, { skill: 'audit-fix', args: '--source taste --phase 3' });
    assert.match(withHit.answer.next.args, /^[A-Za-z0-9 ._,:/=@+-]*$/, 'the dispatcher\'s charset');
    const none = pass(dir, cfgFor(dir), stub([]));
    assert.deepEqual([none.answer.decision, none.answer.message], ['skip', null]);
  });

  test('a smell with no recorded norm raises no finding, only a question to the owner', () => {
    dir = project([smell({ norm: null })]);
    let ran = 0;
    const res = pass(dir, cfgFor(dir), () => { ran++; return stub([hit()])(); });
    assert.deepEqual([res.pass.candidates.length, ran, res.normQuestions], [0, 0, ['chain-as-map']]);
    assert.match(res.answer.message, /no recorded norm/);
    const ask = scout.healthDecisions(dir, cfgFor(dir), NOW).filter((d) => d.kind === 'taste-norm');
    assert.equal(ask.length, 1);
    assert.match(ask[0].command, /taste norm chain-as-map --text/);
  });

  test('an auto-patch smell is the lane\'s, a report-only one is counted and not judged', () => {
    dir = project([smell({ id: 'mech', mode: 'auto-patch', precision: 9 }), smell({ id: 'quiet', mode: 'report-only' })]);
    const res = pass(dir, cfgFor(dir), stub([hit()]));
    assert.equal(res.pass.candidates.length, 0);
    assert.deepEqual(res.pass.reported, { quiet: 1 });
  });

  test('a detector that cannot run is reported as unmeasured and judges nothing', () => {
    dir = project([smell()]);
    const res = pass(dir, cfgFor(dir), () => ({ status: 127, stdout: '', stderr: '', error: null, signal: null }));
    assert.deepEqual([res.pass.candidates.length, res.pass.unmeasured], [0, [{ smell: 'chain-as-map', reason: 'exit_127' }]]);
  });

  test('a place the owner rejected or called deliberate does not come back; the conscious list goes to the judge', () => {
    dir = project([smell()]);
    const first = pass(dir, cfgFor(dir), stub([hit()])).pass.candidates[0];
    const reg = tc.readTasteRegistry(dir).registry;
    reg.answers[first.fingerprint] = { verdict: 'conscious', smell: first.smell, file: first.file, symbol: null, reason: 'public slot', at: NOW.toISOString(), card: first.id };
    tc.writeTasteRegistry(dir, reg);
    const again = pass(dir, cfgFor(dir), stub([hit()]));
    assert.equal(again.pass.candidates.length, 0);
    assert.deepEqual(again.pass.allow.map((a) => a.reason), ['public slot']);
  });

  test('candidates are capped per smell and in all, hotter files first', () => {
    const many = Array.from({ length: 4 }, (_, i) => hit({ line: 3, symbol: `S${i}` }));
    dir = project([smell()]);
    const res = pass(dir, cfgFor(dir), stub(many));
    assert.equal(res.pass.candidates.length, 2, 'taste_max_per_class');
    assert.deepEqual(res.pass.left.map((l) => l.reason), ['cap-class', 'cap-class']);
  });

  test('a registry that cannot be read is a refusal, not an empty registry', () => {
    dir = project([smell()]);
    write(dir, '.planning/taste/registry.json', '{nope');
    const res = taste.preparePass(dir, cfgFor(dir), { phase: '3', zoneFiles: ['src/a.ts'], now: NOW, run: stub([hit()]) });
    assert.match(res.error, /registry\.json is not valid JSON/);
  });
});

// ─── Submit: the judge, the refuter ──────────────────────────────────────────

describe('submitPass: a card is shown only after the refuter read its surroundings and did not refute it', () => {
  let dir;
  let cand;
  let cfg;
  beforeEach(() => {
    dir = project([smell()]);
    cfg = cfgFor(dir);
    cand = pass(dir, cfg, stub([hit()])).pass.candidates[0];
  });
  afterEach(() => cleanup(dir));
  const submit = (cards, refutation, extra = {}) => taste.submitPass(dir, cfg, { now: NOW, tokens: null, judged: { cards, ...extra }, refutation });

  test('an upheld card is on the owner\'s list with the rule, the proposal, the risk, the proof and the counter-argument', () => {
    const res = submit([judged(cand)], upheld(cand.id));
    assert.deepEqual([res.shown, res.refuted, res.skipped], [[cand.id], [], []]);
    const card = tc.readTasteRegistry(dir).registry.cards[cand.id];
    assert.deepEqual([card.status, card.rule.cite, card.confidence, card.counter], ['open', 'CODE_STYLE.md:204', 'high', 'reads fine as it is']);
    const d = scout.healthDecisions(dir, cfg, NOW).find((x) => x.kind === 'taste-card');
    assert.equal(d.id, cand.id);
    assert.match(d.command, /taste answer .* --verdict accept\|reject\|conscious/);
  });

  test('a refuted card is not shown: it goes to the journal with the evidence', () => {
    const res = submit([judged(cand)], refuted(cand.id));
    assert.deepEqual([res.shown, res.refuted], [[], [cand.id]]);
    const reg = tc.readTasteRegistry(dir).registry;
    assert.deepEqual([reg.cards[cand.id], reg.journal.length, reg.journal[0].evidence], [undefined, 1, 'docblock says the seam is deliberate']);
    assert.equal(scout.healthDecisions(dir, cfg, NOW).filter((d) => d.kind === 'taste-card').length, 0);
  });

  test('no refutation, no card: a card nobody refuted is held back, never shown', () => {
    const res = submit([judged(cand)], '');
    assert.deepEqual([res.shown, res.skipped.map((s) => s.reason)], [[], ['no refutation: the refuter has not read this card\'s surroundings']]);
  });

  test('a heading without a verdict line is not a verdict', () => {
    assert.equal(taste.parseRefutation(`### ${cand.id}: t\nevidence: x\n`).size, 0);
    const parsed = taste.parseRefutation(`${upheld(cand.id)}\n${refuted('taste-other-smell:abcdef0123')}`);
    assert.deepEqual([...parsed.keys()], [cand.id, 'taste-other-smell:abcdef0123']);
    assert.equal(parsed.get(cand.id).verdict, 'UPHELD');
  });

  test('the cited rule has to be the project\'s own, and the quote has to reproduce in the file', () => {
    assert.match(submit([judged(cand, { rule: { cite: 'my taste' } })], upheld(cand.id)).skipped[0].reason, /not the project's norm/);
    assert.match(submit([judged(cand, { quote: '  .chain(() => right(invented))' })], upheld(cand.id)).skipped[0].reason, /does not reproduce/);
  });

  test('a card needs every field: proof, counter-argument and confidence included', () => {
    for (const field of ['proposal', 'risk', 'proof', 'evidence_cmd', 'counter', 'confidence', 'quote']) {
      const card = judged(cand);
      delete card[field];
      const res = submit([card], upheld(cand.id));
      assert.equal(res.shown.length, 0, field);
      assert.match(res.skipped[0].reason, /missing or invalid/, field);
    }
    assert.match(submit([judged(cand, { confidence: 'certain' })], upheld(cand.id)).skipped[0].reason, /confidence/);
  });

  test('a card that is not a candidate of this pass, or names another smell, is refused', () => {
    assert.match(submit([judged(cand, { id: 'taste-chain-as-map:0000000000' })], upheld('taste-chain-as-map:0000000000')).skipped[0].reason, /not a candidate/);
    assert.match(submit([judged(cand, { smell: 'other' })], upheld(cand.id)).skipped[0].reason, /smell differs/);
  });

  test('a quote of 12 lines passes the length check, 13 does not (limit, limit+1)', () => {
    const long = Array.from({ length: 13 }, (_, i) => `// line ${i}`);
    write(dir, 'src/long.ts', `${long.join('\n')}\n`);
    const p = taste.preparePass(dir, cfg, { phase: '3', zoneFiles: ['src/long.ts'], now: NOW, run: stub([hit({ file: 'src/long.ts', line: 1 })]) });
    const c = p.pass.candidates[0];
    // The quote of the candidate itself is capped; ask for more than the cap as the judge might.
    assert.ok(c.quote.split('\n').length <= 12);
    const ok = taste.submitPass(dir, cfg, { now: NOW, tokens: null, judged: { cards: [judged(c, { quote: long.slice(0, 12).join('\n') })] }, refutation: upheld(c.id) });
    assert.deepEqual(ok.shown, [c.id]);
    const over = taste.submitPass(dir, cfg, { now: NOW, tokens: null, judged: { cards: [judged(c, { quote: long.join('\n') })] }, refutation: upheld(c.id) });
    assert.match(over.skipped[0].reason, /longer than 12 lines/);
  });

  test('the judge may name an antipattern the catalog lacks: it becomes a catalog candidate, not a card', () => {
    const res = submit([], '', { candidates: [{ title: 'Boolean flag parameter', evidence: 'src/a.ts:3' }, { title: 'chain that is a map' }] });
    assert.deepEqual(res.candidates, ['boolean-flag-parameter']);
    assert.equal(tc.readTasteRegistry(dir).registry.candidates['boolean-flag-parameter'].source, 'judge');
  });

  test('pass metrics: how many were judged, shown and refuted, and the tokens the pass reported', () => {
    taste.submitPass(dir, cfg, { now: NOW, tokens: 4200, judged: { cards: [judged(cand)] }, refutation: refuted(cand.id) });
    const m = taste.tasteMetrics(dir);
    assert.deepEqual([m.passes, m.tokens_per_pass], [1, 4200]);
    assert.deepEqual(m.classes.map((c) => [c.smell, c.refuted, c.noise_pct]), [['chain-as-map', 1, 100]]);
  });

  test('without a pass file there is nothing to submit', () => {
    cleanup(path.join(dir, '.planning/taste/pass.json'));
    assert.match(submit([], '').error, /pass\.json is missing/);
  });
});

describe('submitPass: the caps hold at submit time too', () => {
  for (const [count, shown] of [[1, 1], [2, 2], [3, 2]]) {
    test(`${count} upheld cards of one smell, taste_max_per_class 2: ${shown} shown`, () => {
      const dir = project([smell()]);
      const cfg = cfgFor(dir, { 'code_health.taste_max_per_class': 9 });
      const items = Array.from({ length: count }, (_, i) => hit({ symbol: `S${i}` }));
      const cands = pass(dir, cfg, stub(items)).pass.candidates;
      assert.equal(cands.length, count);
      const res = taste.submitPass(dir, cfgFor(dir), { now: NOW, tokens: null, judged: { cards: cands.map((c) => judged(c)) }, refutation: upheld(...cands.map((c) => c.id)) });
      assert.equal(res.shown.length, shown);
      cleanup(dir);
    });
  }
  for (const [room, shown] of [[1, 1], [2, 2], [3, 2]]) {
    test(`owner list with room for ${room}, 2 upheld cards: ${shown} shown`, () => {
      const dir = project([smell()]);
      const cfg = cfgFor(dir);
      const cands = pass(dir, cfg, stub([hit({ symbol: 'A' }), hit({ symbol: 'B' })])).pass.candidates;
      const roomCfg = cfgFor(dir, { 'code_health.owner_queue_max': room });
      const res = taste.submitPass(dir, roomCfg, { now: NOW, tokens: null, judged: { cards: cands.map((c) => judged(c)) }, refutation: upheld(...cands.map((c) => c.id)) });
      assert.equal(res.shown.length, shown);
      cleanup(dir);
    });
  }
});

// ─── The owner's answers ─────────────────────────────────────────────────────

describe('answerCard: accept | reject | conscious', () => {
  let dir;
  let cfg;
  let cand;
  beforeEach(() => {
    dir = project([smell()]);
    cfg = cfgFor(dir);
    cand = pass(dir, cfg, stub([hit()])).pass.candidates[0];
    taste.submitPass(dir, cfg, { now: NOW, tokens: null, judged: { cards: [judged(cand)] }, refutation: upheld(cand.id) });
  });
  afterEach(() => cleanup(dir));

  test('accept makes an approved card of the register: the boy-scout lane edits it in its budget, in a refactor commit', () => {
    const res = taste.answerCard(dir, cfg, cand.id, 'accept', null, NOW);
    assert.equal(res.card.status, 'accepted');
    const register = ch.readRegister(dir).register;
    const rc = Object.values(register.cards)[0];
    assert.deepEqual([rc.class, rc.approved, rc.status, rc.files, rc.proof_cmd.slice(0, 8)], ['taste-chain-as-map', true, 'backlog', ['src/a.ts'], 'git grep']);
    const sel = scout.selectLane(register, ['src/a.ts'], cfgFor(dir), NOW);
    assert.deepEqual(sel.auto.map((c) => c.id), [rc.id]);
    assert.equal(scout.laneFindings({ ...register, cards: { [rc.id]: { ...rc, status: 'taken' } } }, cfgFor(dir))[0].commit_type, 'refactor');
    assert.equal(scout.healthDecisions(dir, cfg, NOW).filter((d) => d.kind === 'taste-card').length, 0, 'answered cards leave the owner\'s list');
  });

  test('reject: not a smell here; the place stays silent next pass', () => {
    taste.answerCard(dir, cfg, cand.id, 'reject', null, NOW);
    assert.equal(pass(dir, cfg, stub([hit()])).pass.candidates.length, 0);
    assert.equal(Object.keys(ch.readRegister(dir).register.cards).length, 0, 'nothing enters the register');
  });

  test('conscious needs a reason, keeps it with the place, and silences it', () => {
    assert.match(taste.answerCard(dir, cfg, cand.id, 'conscious', '  ', NOW).error, /needs a reason/);
    assert.equal(taste.answerCard(dir, cfg, cand.id, 'conscious', 'public slot of the client config', NOW).card.status, 'conscious');
    assert.equal(tc.readTasteRegistry(dir).registry.answers[cand.fingerprint].reason, 'public slot of the client config');
    assert.equal(pass(dir, cfg, stub([hit()])).pass.candidates.length, 0);
  });

  test('the verdict is one of three, and a card is answered once', () => {
    assert.match(taste.answerCard(dir, cfg, cand.id, 'maybe', null, NOW).error, /accept, reject, conscious/);
    assert.match(taste.answerCard(dir, cfg, 'taste-nope:0000000000', 'reject', null, NOW).error, /no taste card/);
    taste.answerCard(dir, cfg, cand.id, 'reject', null, NOW);
    assert.match(taste.answerCard(dir, cfg, cand.id, 'accept', null, NOW).error, /is rejected/);
  });

  test('once the register card is fixed the next pass closes the taste card and the same hit is a new question', () => {
    taste.answerCard(dir, cfg, cand.id, 'accept', null, NOW);
    const register = ch.readRegister(dir).register;
    Object.values(register.cards)[0].status = 'fixed';
    ch.writeRegister(dir, register);
    const again = pass(dir, cfg, stub([hit()]));
    assert.equal(tc.readTasteRegistry(dir).registry.cards[cand.id].status, 'fixed');
    assert.equal(again.pass.candidates.length, 1);
  });
});

describe('a class the owner keeps rejecting switches itself off, out loud', () => {
  function rejectN(dir, cfg, n, accept = 0) {
    const items = Array.from({ length: n + accept }, (_, i) => hit({ symbol: `S${i}` }));
    const big = cfgFor(dir, { 'code_health.taste_max_per_class': 99, 'code_health.taste_max_cards': 99, 'code_health.owner_queue_max': 99 });
    const cands = pass(dir, big, stub(items)).pass.candidates;
    taste.submitPass(dir, big, { now: NOW, tokens: null, judged: { cards: cands.map((c) => judged(c)) }, refutation: upheld(...cands.map((c) => c.id)) });
    const events = cands.map((c, i) => taste.answerCard(dir, cfg, c.id, i < n ? 'reject' : 'accept', null, later(i)));
    return events;
  }
  // 10 answers is the sample; 3 of 10 is 30%.
  for (const [rejects, accepts, off, label] of [
    [2, 7, false, '9 answers, 22% rejected: too few answers'],
    [3, 6, false, '9 answers, 33% rejected: still below the sample (limit-1)'],
    [2, 8, false, '10 answers, 20% rejected: below the rate'],
    [3, 7, true, '10 answers, 30% rejected: the limit'],
    [4, 7, true, '11 answers, 36% rejected: limit+1'],
  ]) {
    test(label, () => {
      const dir = project([smell()]);
      const cfg = cfgFor(dir);
      const events = rejectN(dir, cfg, rejects, accepts);
      const reg = tc.readTasteRegistry(dir).registry;
      assert.equal(reg.disabled['chain-as-map'] !== undefined, off);
      assert.equal(events.some((e) => e.disabled), off);
      const d = scout.healthDecisions(dir, cfg, NOW).filter((x) => x.kind === 'taste-disabled');
      assert.equal(d.length, off ? 1 : 0);
      if (off) {
        assert.match(d[0].text, /switched itself off: \d+ of \d+ answers were rejections/);
        assert.equal(ch.classesFor(cfgFor(dir)).find((c) => c.id === 'taste-chain-as-map').effectiveMode, 'report-only');
      }
      cleanup(dir);
    });
  }

  test('acknowledging the event removes it from the list; the class stays off until re-enabled, and then counts afresh', () => {
    const dir = project([smell()]);
    const cfg = cfgFor(dir);
    rejectN(dir, cfg, 3, 7);
    assert.equal(taste.ackClass(dir, 'chain-as-map').ok, true);
    assert.equal(scout.healthDecisions(dir, cfg, NOW).filter((x) => x.kind === 'taste-disabled').length, 0);
    assert.equal(tc.readTasteRegistry(dir).registry.disabled['chain-as-map'].acked, true);
    assert.equal(pass(dir, cfgFor(dir), stub([hit({ symbol: 'Fresh' })])).pass.candidates.length, 0, 'a disabled class judges nothing');
    assert.equal(taste.reenableClass(dir, 'chain-as-map', later(60)).ok, true);
    assert.deepEqual(tc.classStats(tc.readTasteRegistry(dir).registry, 'chain-as-map'), { accept: 0, reject: 0, conscious: 0, total: 0 });
    assert.equal(pass(dir, cfgFor(dir), stub([hit({ symbol: 'Fresh' })])).pass.candidates.length, 1);
    assert.equal(taste.reenableClass(dir, 'chain-as-map', later(61)).ok, false);
    cleanup(dir);
  });

  test('metrics count accepted, rejected, conscious and refuted per class, and the noise share', () => {
    const dir = project([smell()]);
    rejectN(dir, cfgFor(dir), 3, 7);
    const c = taste.tasteMetrics(dir).classes[0];
    assert.deepEqual([c.accepted, c.rejected, c.conscious, c.noise_pct, c.disabled], [7, 3, 0, 30, true]);
    cleanup(dir);
  });
});

// ─── Do not copy ─────────────────────────────────────────────────────────────

describe('the avoid list: places the pattern mapper and the planner must not take as an analog', () => {
  let dir;
  let cfg;
  beforeEach(() => {
    dir = project([smell(), smell({ id: 'mech', title: 'mechanical one', mode: 'auto-patch', precision: 9 })], { 'src/a.ts': SRC, 'src/b.ts': SRC });
    cfg = cfgFor(dir);
  });
  afterEach(() => cleanup(dir));

  function accepted() {
    const cand = pass(dir, cfg, stub([hit()])).pass.candidates[0];
    taste.submitPass(dir, cfg, { now: NOW, tokens: null, judged: { cards: [judged(cand)] }, refutation: upheld(cand.id) });
    taste.answerCard(dir, cfg, cand.id, 'accept', null, NOW);
    return cand;
  }

  test('nothing marked, nothing listed', () => {
    assert.deepEqual(taste.avoidEntries(dir), []);
  });

  test('an accepted card is a confirmed smell until fixed; a conscious or rejected place is not listed', () => {
    const cand = accepted();
    const entries = taste.avoidEntries(dir);
    assert.deepEqual(entries.map((e) => [e.path, e.source, e.smell]), [['src/a.ts', 'accepted-card', 'chain-as-map']]);
    assert.match(entries[0].reason, /CODE_STYLE\.md:204/);
    const reg = tc.readTasteRegistry(dir).registry;
    reg.cards[cand.id].status = 'conscious';
    tc.writeTasteRegistry(dir, reg);
    const register = ch.readRegister(dir).register;
    Object.values(register.cards)[0].status = 'fixed';
    ch.writeRegister(dir, register);
    assert.deepEqual(taste.avoidEntries(dir), [], 'fixed and deliberate places are fine to copy');
  });

  test('a hit of a mechanical class that still stands is a place not to copy', () => {
    ch.syncRegister(dir, cfg, { tier: 'fast', phase: '3', diff: null, now: NOW, run: stub([hit({ file: 'src/b.ts' })]) });
    assert.deepEqual(taste.avoidEntries(dir).map((e) => [e.path, e.source]), [['src/b.ts', 'autopatch-card']]);
  });

  test('the owner can mark a place by hand and unmark it; a reason is required', () => {
    assert.equal(taste.addAvoid(dir, 'src/legacy.ts#Old', '  ', NOW).ok, false);
    assert.equal(taste.addAvoid(dir, 'src/legacy.ts#Old', 'a migration in flight', NOW).ok, true);
    assert.deepEqual(taste.avoidEntries(dir).map((e) => [e.path, e.symbol, e.source]), [['src/legacy.ts', 'Old', 'owner']]);
    assert.equal(taste.dropAvoid(dir, 'src/legacy.ts#Old').dropped, 1);
    assert.deepEqual(taste.avoidEntries(dir), []);
  });

  test('the file the agents read is derived: the same state gives the same bytes', () => {
    accepted();
    taste.writeAvoid(dir);
    const a = fs.readFileSync(path.join(dir, '.planning/taste/avoid-analogs.json'), 'utf8');
    taste.writeAvoid(dir);
    assert.equal(fs.readFileSync(path.join(dir, '.planning/taste/avoid-analogs.json'), 'utf8'), a);
  });

  test('avoidHits finds an excluded path named in PATTERNS.md or a plan, and not a longer path that merely contains it', () => {
    const entries = [{ path: 'src/a.ts', symbol: null, reason: 'r', source: 'owner', smell: null }];
    assert.equal(taste.avoidHits(entries, '**Analog:** `src/a.ts`').length, 1);
    assert.equal(taste.avoidHits(entries, 'Analog: src/a.ts.').length, 1);
    assert.equal(taste.avoidHits(entries, 'see src/a.tsx and libs/src/a.ts').length, 0);
    assert.equal(taste.avoidHits(entries, 'nothing here').length, 0);
  });
});

// ─── The way back: a new antipattern becomes a candidate of the catalog ──────

describe('catalog candidates: a review or a retro names an antipattern the catalog lacks', () => {
  const catalog = { version: 1, smells: [{ id: 'chain-as-map', title: 'chain that is a map' }] };
  test('a review finding marked as a catalog candidate yields one; a known smell, by id or title, does not', () => {
    const text = [
      '### WR-01: flag argument', '**Catalog candidate:** Boolean flag parameter', '',
      '### WR-02: again', '**Catalog candidate:** boolean flag parameter', '',
      '### IN-01: known', '**Catalog candidate:** chain that is a map', '', '### IN-02: plain smell', '**Smell:** Middle Man',
    ].join('\n');
    const got = taste.candidatesFromReview(text, catalog, new Set(), 'REVIEW.md');
    assert.deepEqual(got.map((c) => [c.id, c.title, c.evidence]), [['boolean-flag-parameter', 'Boolean flag parameter', 'REVIEW.md — WR-01: flag argument']]);
    assert.deepEqual(taste.candidatesFromReview(text, catalog, new Set(['boolean-flag-parameter']), 'REVIEW.md'), []);
  });

  test('the pass takes them from the phase\'s review files; code-health rules hands them to the retro like a rule with no check', () => {
    const dir = project([smell()]);
    write(dir, '.planning/phases/03-demo/03-REVIEW.md', '### WR-01: flag\n**Catalog candidate:** Boolean flag parameter\n');
    const res = pass(dir, cfgFor(dir), stub([]));
    assert.deepEqual(res.intake, ['boolean-flag-parameter']);
    const gaps = ch.ruleGaps(dir, null);
    assert.deepEqual(gaps.map((g) => g.id), ['taste-candidate:boolean-flag-parameter']);
    assert.match(gaps[0].text, /new smell "Boolean flag parameter"/);
    const groups = ch.ruleGapGroups(gaps);
    assert.equal(groups[0].kind, 'rule-without-check', 'the channel the retro already reads');
    assert.equal(pass(dir, cfgFor(dir), stub([])).intake.length, 0, 'once per candidate');
    cleanup(dir);
  });
});

// ─── CLI, end to end, and the trigger ────────────────────────────────────────

function phaseRepo(smells) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-taste-'));
  const git = (...args) => {
    const r = runGit(args, { cwd: dir, timeoutMs: GIT_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '--initial-branch=main');
  git('config', 'user.email', 't@t.io');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  write(dir, '.planning/config.json', { code_health: { enabled: true } });
  write(dir, '.planning/taste/catalog.json', { version: 1, smells });
  write(dir, 'src/old.ts', SRC);
  write(dir, 'src/other.ts', SRC);
  git('add', '.');
  git('commit', '-m', 'chore: base');
  write(dir, '.planning/phases/03-demo/03-CONTEXT.md', 'context\n');
  git('add', '.');
  git('commit', '-m', 'docs(03): scaffold');
  write(dir, 'src/old.ts', `${SRC}export const touched = 1;\n`);
  git('add', '.');
  git('commit', '-m', 'feat(03-01): work');
  const sha = git('rev-parse', 'HEAD');
  write(dir, '.planning/phases/03-demo/03-01-SUMMARY.md', `# Summary\n\n## Task Commits\n\n1. **Task 1: work** - \`${sha}\`\n\n## Next\n`);
  git('add', '.');
  git('commit', '-m', 'docs(03-01): summary');
  return dir;
}

describe('CLI: code-health taste, end to end', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length > 0) cleanup(dirs.pop());
  });
  const gsd = (dir, args) => runGsdTools(['code-health', ...args], dir);
  function repoWithDetector() {
    const dir = phaseRepo([smell({ detector: { command: 'cat taste-out.json' } })]);
    dirs.push(dir);
    write(dir, 'taste-out.json', { items: [hit({ file: 'src/old.ts' }), hit({ file: 'src/other.ts' })] });
    return dir;
  }

  test('the step judges only the phase\'s files and hands audit-fix the taste source', () => {
    const dir = repoWithDetector();
    const res = gsd(dir, ['taste', '--phase', '3', '--raw']);
    assert.equal(res.success, true, res.error);
    const out = JSON.parse(res.output);
    assert.equal(out.decision, 'auto');
    assert.deepEqual(out.next, { skill: 'audit-fix', args: '--source taste --phase 3' });
    assert.deepEqual(out.candidates.map((c) => c.file), ['src/old.ts']);
  });

  test('off by default and with code_health.taste false: a skip, nothing written', () => {
    const dir = repoWithDetector();
    write(dir, '.planning/config.json', { code_health: { enabled: true, taste: false } });
    const out = JSON.parse(gsd(dir, ['taste', '--phase', '3', '--raw']).output);
    assert.deepEqual([out.decision, out.disabled], ['skip', true]);
    assert.equal(fs.existsSync(path.join(dir, '.planning/taste/pass.json')), false);
    write(dir, '.planning/config.json', {});
    assert.equal(JSON.parse(gsd(dir, ['taste', '--phase', '3', '--raw']).output).disabled, true);
  });

  test('judge, refute, submit, answer: the whole way through the CLI', () => {
    const dir = repoWithDetector();
    gsd(dir, ['taste', '--phase', '3', '--raw']);
    const cand = JSON.parse(fs.readFileSync(path.join(dir, '.planning/taste/pass.json'), 'utf8')).candidates[0];
    write(dir, '.planning/taste/judged.json', { cards: [judged(cand)] });
    write(dir, '.planning/taste/refutation.md', upheld(cand.id));
    const sub = gsd(dir, ['taste', 'submit', '--cards', '.planning/taste/judged.json', '--refutation', '.planning/taste/refutation.md', '--tokens', '3100']);
    assert.equal(sub.success, true, sub.error);
    assert.deepEqual(JSON.parse(sub.output).shown, [cand.id]);
    const status = JSON.parse(gsd(dir, ['status']).output);
    assert.deepEqual(status.owner.map((o) => o.kind), ['taste-card']);
    const ans = gsd(dir, ['taste', 'answer', cand.id, '--verdict', 'accept']);
    assert.equal(ans.success, true, ans.error);
    assert.equal(JSON.parse(ans.output).status, 'accepted');
    const avoid = JSON.parse(gsd(dir, ['taste', 'avoid']).output);
    assert.deepEqual(avoid.entries.map((e) => e.path), ['src/old.ts']);
    const check = JSON.parse(gsd(dir, ['taste', 'avoid', '--check', 'src/other.ts']).output);
    assert.deepEqual(check.hits, []);
    write(dir, '.planning/PATTERNS.md', '**Analog:** `src/old.ts` (closest)\n');
    assert.equal(JSON.parse(gsd(dir, ['taste', 'avoid', '--check', '.planning/PATTERNS.md']).output).hits.length, 1);
    const m = JSON.parse(gsd(dir, ['taste', 'metrics']).output);
    assert.deepEqual([m.passes, m.tokens_per_pass, m.classes[0].accepted], [1, 3100, 1]);
  });

  test('answering without a reason where one is required, or with a wrong verdict, is a usage error', () => {
    const dir = repoWithDetector();
    assert.equal(gsd(dir, ['taste', 'answer', 'taste-x:0000000000', '--verdict', 'maybe']).success, false);
    assert.equal(gsd(dir, ['taste', 'answer']).success, false);
  });

  test('norm: the owner\'s answer to the norm question writes the catalog and the smell starts to find', () => {
    const dir = phaseRepo([smell({ norm: null, detector: { command: 'cat taste-out.json' } })]);
    dirs.push(dir);
    write(dir, 'taste-out.json', { items: [hit({ file: 'src/old.ts' })] });
    const first = JSON.parse(gsd(dir, ['taste', '--phase', '3', '--raw']).output);
    assert.deepEqual([first.candidates.length, first.norm_questions], [0, ['chain-as-map']]);
    assert.equal(gsd(dir, ['taste', 'norm', 'chain-as-map', '--text', NORM.text, '--cite', NORM.cite]).success, true);
    assert.equal(JSON.parse(gsd(dir, ['taste', '--phase', '3', '--raw']).output).candidates.length, 1);
  });

  test('candidate add / list / drop, and the retro channel', () => {
    const dir = repoWithDetector();
    assert.equal(gsd(dir, ['taste', 'candidate', 'add', 'god-object', '--title', 'God object', '--evidence', 'retro 2026-11-09']).success, true);
    assert.deepEqual(JSON.parse(gsd(dir, ['taste', 'candidate', 'list']).output).map((c) => c.id), ['god-object']);
    assert.deepEqual(JSON.parse(gsd(dir, ['rules']).output).gaps.map((g) => g.id), ['taste-candidate:god-object']);
    assert.equal(gsd(dir, ['taste', 'candidate', 'add', 'chain-as-map', '--title', 'x', '--evidence', 'y']).success, false, 'already in the catalog');
    assert.equal(gsd(dir, ['taste', 'candidate', 'drop', 'god-object']).success, true);
    assert.deepEqual(JSON.parse(gsd(dir, ['taste', 'candidate', 'list']).output), []);
  });
});

describe('the trigger: the pass runs at execute:post right after the lane, for a manual run and for autonomous', () => {
  test('both are steps of the same capability at the same point, lane first, and the planner is told to keep the avoided places out', () => {
    const dir = createTempProject();
    write(dir, '.planning/config.json', { code_health: { enabled: true } });
    const res = runGsdTools(['loop', 'render-hooks', 'execute:post', '--raw'], dir);
    assert.equal(res.success, true, res.error);
    const commands = JSON.parse(res.output).activeHooks.filter((h) => h.kind === 'step' && h.capId === 'code-health').map((h) => h.ref.command);
    assert.deepEqual(commands, ['code-health lane', 'code-health taste']);
    const plan = JSON.parse(runGsdTools(['loop', 'render-hooks', 'plan:pre', '--raw'], dir).output).activeHooks;
    const contribution = plan.find((h) => h.kind === 'contribution' && h.capId === 'code-health');
    assert.equal(contribution.into, 'planner');
    assert.match(contribution.fragment.inline, /code-health taste avoid/);
    cleanup(dir);
  });

  test('with the mechanism off, neither the step nor the contribution is active', () => {
    const dir = createTempProject();
    write(dir, '.planning/config.json', {});
    const commands = JSON.parse(runGsdTools(['loop', 'render-hooks', 'execute:post', '--raw'], dir).output).activeHooks.filter((h) => h.capId === 'code-health');
    assert.deepEqual(commands, []);
    cleanup(dir);
  });
});
