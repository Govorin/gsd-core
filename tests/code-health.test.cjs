'use strict';

/**
 * Code health: detector classes, adapters, the origin label and the debt register (line P of the
 * November 2026 usage review; research-continuous-code-health H2, H10; census precision 9 to 10).
 *
 * Module: gsd-core/bin/lib/code-health.cjs (compiled from src/code-health.cts)
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup } = require('./helpers.cjs');
const ch = require('../gsd-core/bin/lib/code-health.cjs');

const verifyGates = require('../gsd-core/bin/lib/verify-gates.cjs');
const { createTempGitProject, createTempDir, runGsdTools } = require('./helpers.cjs');
const curator = require('../gsd-core/bin/lib/review-curator.cjs');
const st = require('../gsd-core/bin/lib/session-transcript.cjs');

const NOW = new Date('2026-11-09T10:00:00.000Z');
const day = (n) => new Date(NOW.getTime() + n * 86_400_000);

const cfgOf = (over = {}) => ch.resolveHealthConfig((key) => over[key]);

describe('config: absent keys give the conservative defaults', () => {
  test('defaults', () => {
    const cfg = cfgOf();
    assert.deepEqual(
      [cfg.enabled, cfg.scout, cfg.ratchetMode, cfg.minPrecision, cfg.scoutMaxEdits, cfg.scoutMaxLines, cfg.ownerQueueMax, cfg.ttlDays],
      [false, true, 'advisory', 9, 3, 60, 10, 45],
    );
  });
  test('a non-positive or non-integer budget falls back, not to zero (zero would mean "no limit" to a careless reader)', () => {
    const cfg = cfgOf({ 'code_health.scout_max_edits': 0, 'code_health.scout_max_lines': 1.5, 'code_health.debt_ttl_days': -3 });
    assert.deepEqual([cfg.scoutMaxEdits, cfg.scoutMaxLines, cfg.ttlDays], [3, 60, 45]);
  });
  test('slow classes and slow gates are comma lists', () => {
    const cfg = cfgOf({ 'code_health.slow_classes': 'dead-export, duplicate-exact', 'code_health.slow_gates': 'e2e' });
    assert.deepEqual([cfg.slowClasses, cfg.slowGates], [['dead-export', 'duplicate-exact'], ['e2e']]);
  });
});

describe('detector class contract', () => {
  test('the built-in classes carry id, detectors, precision and a mode', () => {
    for (const c of Object.values(ch.BUILTIN_CLASSES)) {
      assert.ok(c.id && c.detectors.length > 0 && c.precision >= 0 && c.precision <= 10);
      assert.ok(ch.DETECTOR_MODES.includes(c.mode));
    }
    assert.equal(ch.BUILTIN_CLASSES['dead-export'].mode, 'ask-owner', 'removing an export changes the surface: the owner');
    assert.equal(ch.BUILTIN_CLASSES['duplicate-exact'].mode, 'ask-owner');
    assert.equal(ch.BUILTIN_CLASSES['rule-without-check'].mode, 'report-only');
  });

  test('precision floor: min_precision-1 reports only, min_precision may act (boundary)', () => {
    const base = { id: 'x', title: 'x', detectors: ['items:x'], mode: 'auto-patch', commitType: 'refactor', builtin: false };
    const cfg = cfgOf({ 'code_health.min_precision': 9 });
    assert.equal(ch.effectiveClass({ ...base, precision: 8 }, cfg).effectiveMode, 'report-only');
    assert.equal(ch.effectiveClass({ ...base, precision: 9 }, cfg).effectiveMode, 'auto-patch');
    assert.equal(ch.effectiveClass({ ...base, precision: 10 }, cfg).effectiveMode, 'auto-patch');
  });

  test('a project raises a class by config, and a precision override is range-checked', () => {
    const cfg = cfgOf({ 'code_health.modes': { 'dead-export': 'auto-patch' }, 'code_health.precision': { 'dead-export': '11' } });
    const c = ch.effectiveClass(ch.BUILTIN_CLASSES['dead-export'], cfg);
    assert.equal(c.mode, 'auto-patch');
    assert.equal(c.precision, 9, '11 is out of range: the measured default stays');
    assert.equal(ch.effectiveClass(ch.BUILTIN_CLASSES['dead-export'], cfgOf({ 'code_health.modes': { 'dead-export': 'yolo' } })).mode, 'ask-owner');
  });

  test('a project class from `items:<id>` is report-only until it states its precision', () => {
    const detectors = { 'items:unused-import': 'node list.js' };
    const none = ch.classesFor(cfgOf({ 'code_health.detectors': detectors, 'code_health.modes': { 'unused-import': 'auto-patch' } }));
    assert.equal(none.find((c) => c.id === 'unused-import').effectiveMode, 'report-only');
    const stated = ch.classesFor(cfgOf({ 'code_health.detectors': detectors, 'code_health.modes': { 'unused-import': 'auto-patch' }, 'code_health.precision': { 'unused-import': '10' } }));
    assert.equal(stated.find((c) => c.id === 'unused-import').effectiveMode, 'auto-patch');
  });
});

describe('adapters turn a tool\'s JSON into items', () => {
  test('knip: exports and types of each issue', () => {
    const items = ch.parseKnip({ files: ['dead.ts'], issues: [{ file: 'src/a.ts', exports: [{ name: 'foo', line: 3 }], types: [{ name: 'Bar', line: 9 }] }, { file: 'src/b.ts', exports: [] }] });
    assert.deepEqual(items.map((i) => [i.class, i.file, i.symbol, i.line]), [['dead-export', 'src/a.ts', 'foo', 3], ['dead-export', 'src/a.ts', 'Bar', 9]]);
  });
  test('knip: junk is skipped, not thrown on', () => {
    assert.deepEqual(ch.parseKnip(null), []);
    assert.deepEqual(ch.parseKnip({ issues: 'x' }), []);
    assert.deepEqual(ch.parseKnip({ issues: [null, { exports: [{ name: 'x' }] }, { file: 'a.ts', exports: [{}] }] }), []);
  });
  test('jscpd: a pair of files with the span in lines', () => {
    const items = ch.parseJscpd({ duplicates: [{ lines: 14, firstFile: { name: './src/a.ts', start: 10 }, secondFile: { name: 'src/b.ts' } }] });
    assert.equal(items.length, 1);
    assert.deepEqual([items[0].class, items[0].files, items[0].line, items[0].lines], ['duplicate-exact', ['src/a.ts', 'src/b.ts'], 10, 14]);
  });
  test('fallow: reads through the repo\'s own normalizer', () => {
    const items = ch.parseFallow({
      dead_code: { unused_exports: [{ path: 'src/a.ts', export_name: 'foo', line: 4 }] },
      duplication: { clone_groups: [{ instances: [{ file: 'src/a.ts', start_line: 1 }, { file: 'src/c.ts', start_line: 8 }] }] },
    });
    assert.deepEqual(items.map((i) => [i.class, i.symbol, i.files]), [['dead-export', 'foo', ['src/a.ts']], ['duplicate-exact', null, ['src/a.ts', 'src/c.ts']]]);
  });
  test('generic items contract: an array or {items}, with files for a group', () => {
    const items = ch.parseItems({ items: [{ file: 'a.ts', symbol: 's', files: ['b.ts'] }, { nofile: 1 }] }, 'my-class');
    assert.deepEqual(items.map((i) => [i.class, i.files]), [['my-class', ['a.ts', 'b.ts']]]);
    assert.equal(ch.parseItems([{ file: 'x.ts' }], 'c').length, 1);
  });
  test('parseJsonOutput skips a banner before the JSON and gives undefined for none', () => {
    assert.deepEqual(ch.parseJsonOutput('tool v1\n{"a":1}'), { a: 1 });
    assert.equal(ch.parseJsonOutput('no json here'), undefined);
    assert.equal(ch.parseJsonOutput('{broken'), undefined);
  });
});

describe('runDetector: an unmeasured detector concludes nothing', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));
  const run = (res) => () => ({ status: 0, stdout: '', stderr: '', error: null, signal: null, ...res });
  const cfg = cfgOf({ 'code_health.detectors': { knip: 'knip-cmd' } });

  test('a tool that exits 1 BECAUSE it found things is still measured', () => {
    const r = ch.runDetector(tmp, 'knip', 'dead-export', cfg, run({ status: 1, stdout: '{"issues":[{"file":"a.ts","exports":[{"name":"x","line":1}]}]}' }));
    assert.equal(r.status, 'ok');
    assert.equal(r.items.length, 1);
  });
  test('not found, timeout, signal and no JSON are unmeasured, each with its reason', () => {
    assert.deepEqual([127, 126].map((s) => ch.runDetector(tmp, 'knip', 'dead-export', cfg, run({ status: s })).status), ['unmeasured', 'unmeasured']);
    assert.equal(ch.runDetector(tmp, 'knip', 'dead-export', cfg, run({ error: { code: 'ETIMEDOUT' } })).reason, 'timeout');
    assert.equal(ch.runDetector(tmp, 'knip', 'dead-export', cfg, run({ status: null, signal: 'SIGKILL' })).status, 'unmeasured');
    assert.equal(ch.runDetector(tmp, 'knip', 'dead-export', cfg, run({ stdout: 'all good' })).reason, 'no_json_printed');
  });
  test('no configured command and the tool is not a dependency: absent, nothing runs', () => {
    let ran = false;
    const r = ch.runDetector(tmp, 'jscpd', 'duplicate-exact', cfgOf(), () => {
      ran = true;
      return { status: 0, stdout: '', stderr: '', error: null, signal: null };
    });
    assert.equal(r.status, 'absent');
    assert.equal(ran, false);
  });
  test('the tool in devDependencies runs its default command', () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ devDependencies: { jscpd: '4.0.0' } }));
    let seen = null;
    ch.runDetector(tmp, 'jscpd', 'duplicate-exact', cfgOf(), (cmd) => {
      seen = cmd;
      return { status: 0, stdout: '{"duplicates":[]}', stderr: '', error: null, signal: null };
    });
    assert.match(seen, /jscpd/);
  });
  test('an adapter\'s other classes are filtered out (fallow yields two)', () => {
    const out = '{"dead_code":{"unused_exports":[{"path":"a.ts","export_name":"x"}]},"duplication":{"clone_groups":[{"instances":[{"file":"a.ts"},{"file":"b.ts"}]}]}}';
    const r = ch.runDetector(tmp, 'fallow', 'duplicate-exact', cfgOf({ 'code_health.detectors': { fallow: 'fallow' } }), run({ stdout: out }));
    assert.deepEqual(r.items.map((i) => i.class), ['duplicate-exact']);
  });
});

const DIFF = [
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,3 @@',
  '+export function fresh() {}',
  '+export const x = 1;',
  '+',
  'diff --git a/src/old.ts b/src/old.ts',
  '--- a/src/old.ts',
  '+++ b/src/old.ts',
  '@@ -10,0 +11,2 @@ context',
  '+export function added() {}',
  '+const helper = 2;',
  '@@ -40 +42 @@',
  '-old',
  '+export const changed = 3;',
  'diff --git a/src/gone.ts b/src/gone.ts',
  'deleted file mode 100644',
  '--- a/src/gone.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-x',
  '-y',
].join('\n');

describe('origin: introduced by the phase or inherited', () => {
  const diff = ch.parseDiff(DIFF, 'base');
  const item = (over) => ({ file: 'src/old.ts', files: ['src/old.ts'], line: null, symbol: null, ...over });

  test('parseDiff: a new file is added, added line numbers follow the hunk headers', () => {
    assert.equal(diff.files.get('src/new.ts').added, true);
    assert.equal(diff.files.get('src/old.ts').added, false);
    assert.deepEqual([...diff.files.get('src/old.ts').addedLines], [11, 12, 42]);
    assert.equal(diff.files.has('src/gone.ts'), false, 'a deleted file has no added lines');
  });
  test('a file the phase created: introduced', () => {
    assert.equal(ch.classifyOrigin(item({ file: 'src/new.ts', files: ['src/new.ts'], symbol: 'whatever' }), diff), 'introduced');
  });
  test('a line the phase added: introduced; an old line in a touched file: inherited', () => {
    assert.equal(ch.classifyOrigin(item({ line: 11 }), diff), 'introduced');
    assert.equal(ch.classifyOrigin(item({ line: 42 }), diff), 'introduced');
    assert.equal(ch.classifyOrigin(item({ line: 10 }), diff), 'inherited');
    assert.equal(ch.classifyOrigin(item({ line: 13 }), diff), 'inherited');
  });
  test('a symbol the added lines mention: introduced, as a whole word only', () => {
    assert.equal(ch.classifyOrigin(item({ symbol: 'added' }), diff), 'introduced');
    assert.equal(ch.classifyOrigin(item({ symbol: 'add' }), diff), 'inherited', '"add" is not "added"');
    assert.equal(ch.classifyOrigin(item({ symbol: 'helper' }), diff), 'introduced');
  });
  test('a file the phase did not touch: inherited — old debt is never the phase\'s', () => {
    assert.equal(ch.classifyOrigin(item({ file: 'src/untouched.ts', files: ['src/untouched.ts'], line: 1 }), diff), 'inherited');
  });
  test('no diff to judge by: unknown, never introduced on a guess', () => {
    assert.equal(ch.classifyOrigin(item({ line: 11 }), null), 'unknown');
  });
  test('a clone is the phase\'s when any of its files is new', () => {
    assert.equal(ch.classifyOrigin({ file: 'src/untouched.ts', files: ['src/untouched.ts', 'src/new.ts'], line: 1, symbol: null }, diff), 'introduced');
    assert.equal(ch.classifyOrigin({ file: 'src/a.ts', files: ['src/a.ts', 'src/b.ts'], line: 1, symbol: null }, diff), 'inherited');
  });
});

const mk = (over = {}) => ({ class: 'dead-export', file: 'src/a.ts', files: ['src/a.ts'], line: 1, symbol: 'foo', detail: 'unused export foo', lines: null, ...over });
const sync = (reg, items, extra = {}) => ch.syncClass(reg, { cls: 'dead-export', detector: 'knip', measured: true, items, proofCmd: 'knip', diff: null, hotspots: new Map(), phase: '3', now: NOW, ...extra });

describe('the register: sync, age, close', () => {
  test('a new item becomes a backlog card with an id stable across line moves', () => {
    const reg = ch.emptyRegister();
    const r = sync(reg, [mk()]);
    assert.equal(r.added.length, 1);
    const card = Object.values(reg.cards)[0];
    assert.deepEqual([card.status, card.origin, card.first_seen, card.queued, card.approved], ['backlog', 'unknown', NOW.toISOString(), false, false]);
    assert.equal(ch.cardId(mk({ line: 99 })), ch.cardId(mk({ line: 1 })));
    assert.notEqual(ch.cardId(mk({ symbol: 'bar' })), ch.cardId(mk()));
    assert.deepEqual(reg.events.map((e) => e.kind), ['added']);
  });

  test('a second sync updates last_seen and keeps the origin the card was born with', () => {
    const reg = ch.emptyRegister();
    const diff = ch.parseDiff(DIFF, 'base');
    sync(reg, [mk({ file: 'src/new.ts', files: ['src/new.ts'] })], { diff, phase: '3' });
    sync(reg, [mk({ file: 'src/new.ts', files: ['src/new.ts'] })], { diff: null, phase: '4', now: day(5) });
    const card = Object.values(reg.cards)[0];
    assert.deepEqual([card.origin, card.introduced_phase, card.last_seen, card.first_seen], ['introduced', '3', day(5).toISOString(), NOW.toISOString()]);
  });

  test('a card whose origin was unknown gets judged when a diff finally exists', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk({ file: 'src/new.ts', files: ['src/new.ts'] })]);
    sync(reg, [mk({ file: 'src/new.ts', files: ['src/new.ts'] })], { diff: ch.parseDiff(DIFF, 'b'), phase: '5' });
    assert.equal(Object.values(reg.cards)[0].origin, 'introduced');
  });

  test('an item that is gone closes its card; one that comes back reopens it', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    const closed = sync(reg, [], { now: day(2) });
    const card = Object.values(reg.cards)[0];
    assert.deepEqual([closed.closed.length, card.status, card.closed_at], [1, 'fixed', day(2).toISOString()]);
    const back = sync(reg, [mk()], { now: day(3) });
    assert.deepEqual([back.reopened.length, card.status, card.reopened], [1, 'backlog', 1]);
  });

  test('a detector that could not measure opens and closes nothing', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    const r = sync(reg, [], { measured: false });
    assert.deepEqual([r.closed.length, r.added.length], [0, 0]);
    assert.equal(Object.values(reg.cards)[0].status, 'backlog');
  });

  test('closing is per class: another class\'s cards are untouched', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    sync(reg, [mk({ class: 'duplicate-exact', files: ['a', 'b'], symbol: null })], { cls: 'duplicate-exact', detector: 'jscpd' });
    sync(reg, [], { cls: 'duplicate-exact', detector: 'jscpd' });
    assert.deepEqual(Object.values(reg.cards).map((c) => [c.class, c.status]).sort(), [['dead-export', 'backlog'], ['duplicate-exact', 'fixed']]);
  });

  test('a not-fixing card stays put while its item is there, and closes when it goes', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    const card = Object.values(reg.cards)[0];
    card.status = 'not-fixing';
    card.disposition_reason = 'public API of the sdk';
    sync(reg, [mk()], { now: day(1) });
    assert.equal(card.status, 'not-fixing');
    sync(reg, [], { now: day(2) });
    assert.equal(card.status, 'fixed');
  });

  test('the hot spot is the hottest file of the card', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk({ files: ['src/a.ts', 'src/b.ts'] })], { hotspots: new Map([['src/a.ts', 10], ['src/b.ts', 40]]) });
    assert.equal(Object.values(reg.cards)[0].hotspot, 40);
  });

  test('a clone group lists at most MAX_CARD_FILES files', () => {
    const reg = ch.emptyRegister();
    const files = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`);
    sync(reg, [mk({ files, file: files[0], symbol: null })]);
    assert.equal(Object.values(reg.cards)[0].files.length, ch.MAX_CARD_FILES);
  });
});

describe('no graveyard: pruning and the time to live', () => {
  test('closed cards leave after the retention window, boundary day and day+1', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    sync(reg, [], { now: NOW });
    assert.equal(ch.pruneRegister(reg, day(ch.FIXED_RETENTION_DAYS)).length, 0, 'exactly the window: kept');
    assert.equal(ch.pruneRegister(reg, day(ch.FIXED_RETENTION_DAYS + 1)).length, 1, 'past it: gone');
    assert.deepEqual(Object.keys(reg.cards), []);
  });

  test('an open card is never pruned, however old', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    assert.equal(ch.pruneRegister(reg, day(1000)).length, 0);
  });

  test('over_ttl: ttl days is fine, ttl+1 is due; not-fixing and rule cards are not due', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    sync(reg, [mk({ class: 'rule-without-check', file: 'rules.json', files: ['rules.json'], symbol: 'R1' })], { cls: 'rule-without-check', detector: 'rules-registry' });
    assert.equal(ch.registerMetrics(reg, day(45), 45).over_ttl.length, 0);
    assert.equal(ch.registerMetrics(reg, day(46), 45).over_ttl.length, 1, 'the rule card is the retro\'s, not a debt to escalate');
    Object.values(reg.cards).find((c) => c.class === 'dead-export').status = 'not-fixing';
    assert.equal(ch.registerMetrics(reg, day(100), 45).over_ttl.length, 0);
  });

  test('closed/added is computed from the event log over 30 days', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk({ symbol: 'a' }), mk({ symbol: 'b' }), mk({ symbol: 'c' })]);
    sync(reg, [mk({ symbol: 'c' })], { now: day(1) });
    const m = ch.registerMetrics(reg, day(2), 45);
    assert.deepEqual([m.open, m.added_30d, m.closed_30d, m.closed_per_added], [1, 3, 2, 0.67]);
    const later = ch.registerMetrics(reg, day(40), 45);
    assert.deepEqual([later.added_30d, later.closed_30d, later.closed_per_added], [0, 0, null], 'events past 30 days are out of the window');
  });

  test('median age of the open cards, and the origin split', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk({ symbol: 'a' })], { now: NOW });
    sync(reg, [mk({ symbol: 'a' }), mk({ symbol: 'b' }), mk({ symbol: 'c' })], { now: day(10) });
    const m = ch.registerMetrics(reg, day(20), 45);
    assert.equal(m.median_age_days, 10);
    assert.equal(m.by_origin.unknown, 3);
  });

  test('rank: introduced first, then the hotter file, then the older card', () => {
    const base = { class: 'dead-export', first_seen: NOW.toISOString(), id: '', origin: 'inherited', hotspot: null };
    const cards = [
      { ...base, id: 'old-cold' },
      { ...base, id: 'hot', hotspot: 50 },
      { ...base, id: 'new-intro', origin: 'introduced', first_seen: day(5).toISOString() },
      { ...base, id: 'newer-cold', first_seen: day(3).toISOString() },
    ];
    assert.deepEqual(ch.rankCards(cards, day(10)).map((c) => c.id), ['new-intro', 'hot', 'old-cold', 'newer-cold']);
  });
});

describe('the file', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  test('round trip, and an unreadable register is a refusal, not an empty one', () => {
    const reg = ch.emptyRegister();
    sync(reg, [mk()]);
    ch.writeRegister(tmp, reg);
    assert.equal(Object.keys(ch.readRegister(tmp).register.cards).length, 1);
    fs.writeFileSync(ch.registerPath(tmp), '{nope');
    assert.equal(ch.readRegister(tmp).ok, false);
    fs.writeFileSync(ch.registerPath(tmp), '{"cards": 5}');
    assert.equal(ch.readRegister(tmp).ok, false);
  });

  test('the event log is capped', () => {
    const reg = ch.emptyRegister();
    for (let i = 0; i < ch.MAX_EVENTS + 20; i++) reg.events.push({ at: NOW.toISOString(), kind: 'added', id: `x${i}`, class: 'c' });
    ch.writeRegister(tmp, reg);
    assert.equal(ch.readRegister(tmp).register.events.length, ch.MAX_EVENTS);
  });
});

describe('rules pipeline: a rule with no check is a card the retro takes', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
    fs.mkdirSync(path.join(tmp, '.plans/rules-registry'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.plans/rules-registry/merged.json'), JSON.stringify({
      rules: [
        { id: 'R-NOCHECK', text: 'No default exports', checkable: 'mechanical' },
        { id: 'R-ENFORCED', text: 'No console.log', checkable: 'mechanical', enforcement: ['eslint no-console'] },
        { id: 'R-RATCHET', text: 'Few any', checkable: 'mechanical', ratchet: 'as-any' },
        { id: 'R-JUDGE', text: 'Names say intent', checkable: 'semantic' },
        { id: 'R-UNSTATED', text: 'Keep modules small' },
      ],
    }));
  });
  afterEach(() => cleanup(tmp));

  test('gaps: checkable rules with no enforcement and no ratchet; a semantic rule is a reviewer\'s by design', () => {
    assert.deepEqual(ch.ruleGaps(tmp, null).map((g) => g.id), ['R-NOCHECK', 'R-UNSTATED']);
  });

  test('syncRegister opens a rule-without-check card per gap, and closes it when the rule gets a check', () => {
    const cfg = cfgOf();
    const first = ch.syncRegister(tmp, cfg, { tier: 'all', phase: null, diff: null, now: NOW });
    assert.equal(first.ok, true);
    const cards = Object.values(ch.readRegister(tmp).register.cards).filter((c) => c.class === 'rule-without-check');
    assert.deepEqual(cards.map((c) => [c.symbol, c.rule_id, c.status]).sort(), [['R-NOCHECK', 'R-NOCHECK', 'backlog'], ['R-UNSTATED', 'R-UNSTATED', 'backlog']]);

    const file = path.join(tmp, '.plans/rules-registry/merged.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
    reg.rules[0].enforcement = ['oxlint no-default-export'];
    fs.writeFileSync(file, JSON.stringify(reg));
    ch.syncRegister(tmp, cfg, { tier: 'all', phase: null, diff: null, now: day(1) });
    const after = Object.values(ch.readRegister(tmp).register.cards).find((c) => c.symbol === 'R-NOCHECK');
    assert.equal(after.status, 'fixed', 'the added check closes the candidate');
  });

  test('tier: a slow class is skipped at the fast tier and runs at the slow one', () => {
    const cfg = cfgOf({ 'code_health.slow_classes': 'rule-without-check' });
    const fast = ch.syncRegister(tmp, cfg, { tier: 'fast', phase: null, diff: null, now: NOW });
    assert.equal(fast.report.classes.find((c) => c.class === 'rule-without-check').status, 'skipped-tier');
    const slow = ch.syncRegister(tmp, cfg, { tier: 'slow', phase: null, diff: null, now: NOW });
    assert.equal(slow.report.classes.find((c) => c.class === 'rule-without-check').status, 'ok');
    assert.equal(slow.report.classes.find((c) => c.class === 'dead-export').status, 'skipped-tier');
  });

  test('no registry, no gaps', () => {
    fs.unlinkSync(path.join(tmp, '.plans/rules-registry/merged.json'));
    assert.deepEqual(ch.ruleGaps(tmp, null), []);
  });
});

describe('syncRegister end to end with injected detectors', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  test('knip finds, the register keeps, an unmeasured run changes nothing, a clean run closes', () => {
    const cfg = cfgOf({ 'code_health.detectors': { knip: 'knip' } });
    const out = (items) => () => ({ status: 1, stdout: JSON.stringify({ issues: items }), stderr: '', error: null, signal: null });
    const found = ch.syncRegister(tmp, cfg, { tier: 'all', phase: '2', diff: null, now: NOW, run: out([{ file: 'src/a.ts', exports: [{ name: 'foo', line: 1 }] }]) });
    assert.equal(found.report.classes.find((c) => c.class === 'dead-export').added, 1);
    assert.equal(found.report.metrics.open, 1);

    ch.syncRegister(tmp, cfg, { tier: 'all', phase: '2', diff: null, now: day(1), run: () => ({ status: 127, stdout: '', stderr: '', error: null, signal: null }) });
    assert.equal(ch.registerMetrics(ch.readRegister(tmp).register, day(1), 45).open, 1, 'a tool that could not run closes nothing');

    ch.syncRegister(tmp, cfg, { tier: 'all', phase: '2', diff: null, now: day(2), run: out([]) });
    assert.equal(ch.registerMetrics(ch.readRegister(tmp).register, day(2), 45).open, 0);
  });
});

describe('gate tiers: resolveRoster honours code_health.slow_gates (line P, item 6)', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  const write = (cfg) => fs.writeFileSync(path.join(tmp, '.planning/config.json'), JSON.stringify(cfg));
  const roster = { tests: 'npm test', typecheck: 'tsc', e2e: 'npm run e2e' };

  test('without the key every check runs at the phase (nothing changes for a project that never opted in)', () => {
    write({ workflow: { verify_gates: roster } });
    assert.deepEqual(verifyGates.resolveRoster(tmp).checks.map((c) => c.name), ['tests', 'typecheck', 'e2e']);
  });

  test('a named check leaves the phase tier and the others stay', () => {
    write({ workflow: { verify_gates: roster }, code_health: { slow_gates: 'e2e' } });
    assert.deepEqual(verifyGates.resolveRoster(tmp).checks.map((c) => c.name), ['tests', 'typecheck']);
  });

  test('a comma list with spaces; a name not in the roster is harmless', () => {
    write({ workflow: { verify_gates: roster }, code_health: { slow_gates: ' e2e , typecheck, ghost' } });
    assert.deepEqual(verifyGates.resolveRoster(tmp).checks.map((c) => c.name), ['tests']);
  });

  test('every check slow: a phase tier of nothing is refused with its own reason, not recorded as green', () => {
    write({ workflow: { verify_gates: { e2e: 'npm run e2e' } }, code_health: { slow_gates: 'e2e' } });
    const res = verifyGates.resolveRoster(tmp);
    assert.equal(res.ok, false);
    assert.equal(res.verdict.payload.reason, 'no_phase_tier_checks');
  });

  test('boundary: one fast check left is enough', () => {
    write({ workflow: { verify_gates: { tests: 'npm test', e2e: 'npm run e2e' } }, code_health: { slow_gates: 'e2e' } });
    assert.deepEqual(verifyGates.resolveRoster(tmp).checks.map((c) => c.name), ['tests']);
  });

  test('an unreadable key leaves the roster whole: the tier never hides a check by accident', () => {
    write({ workflow: { verify_gates: roster }, code_health: { slow_gates: 5 } });
    assert.equal(verifyGates.resolveRoster(tmp).checks.length, 3);
  });
});

const RETRO_RULES = {
  rules: [
    { id: 'R-NODEFAULT', text: 'No default exports', why: 'rename-safe imports', checkable: 'mechanical' },
    { id: 'R-NOLOG', text: 'No console.log in src', checkable: 'mechanical', enforcement: ['oxlint no-console'] },
    { id: 'R-NAMES', text: 'Names say intent', checkable: 'semantic' },
  ],
};

function withRetroRules(prefix) {
  const project = createTempGitProject(prefix);
  fs.mkdirSync(path.join(project, '.plans/rules-registry'), { recursive: true });
  fs.writeFileSync(path.join(project, '.plans/rules-registry/merged.json'), JSON.stringify(RETRO_RULES));
  return project;
}

describe('retro hand-off: rule gaps as guard groups', () => {
  const gaps = [{ id: 'R-NODEFAULT', text: 'No default exports', file: '.plans/rules-registry/merged.json' }];

  test('a group per gap, with a ref the curator\'s own pattern accepts', () => {
    const [g] = ch.ruleGapGroups(gaps);
    assert.match(g.ref, /^review-guard:[0-9a-f]{10}$/);
    assert.deepEqual([g.kind, g.guardedBy], ['rule-without-check', 'no automatic check']);
    assert.match(g.title, /^R-NODEFAULT: No default exports/);
    assert.equal(g.ref, curator.guardRef('rule-without-check', 'R-NODEFAULT'), 'stable for as long as the rule stays unchecked');
  });

  test('review classes come first: they have findings behind them', () => {
    const summary = { total: 1, reviewOnly: 1, weak: 0, mechanism: 0, unstated: 0, groups: [{ ref: 'review-guard:aaaaaaaaaa', kind: 'review-only', title: 't', findings: 1, files: 1, reviews: 1, guardedBy: 'review only', example: 'x' }] };
    const merged = ch.withRuleGaps(summary, gaps);
    assert.deepEqual(merged.groups.map((g) => g.kind), ['review-only', 'rule-without-check']);
    assert.equal(summary.groups.length, 1, 'the input is not changed');
  });
});

describe('retro prepare carries the unchecked rules; a candidate may cite them', () => {
  test('prepare counts them in reviewGuards, journals the refs, and the validator accepts a candidate that cites one', (t) => {
    const project = withRetroRules('rules-retro-');
    const sessions = createTempDir('rules-retro-sessions-');
    const home = createTempDir('rules-retro-home-');
    t.after(() => {
      cleanup(project);
      cleanup(sessions);
      cleanup(home);
    });
    const dir = path.join(sessions, st.encodeProjectDirName(fs.realpathSync(project)));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sess-1.jsonl'), `${JSON.stringify({ uuid: 's-1', timestamp: '2026-10-04T00:00:00Z', type: 'user', userType: 'external', message: { content: 'add a test' } })}\n`);
    const env = { GSD_RUNTIME: 'claude', GSD_HOME: home };
    const run = (args) => runGsdTools(['--json-errors', 'retro', ...args], project, env);

    const prep = run(['prepare', '--sessions-dir', sessions]);
    assert.equal(prep.success, true, prep.error);
    const out = JSON.parse(prep.output);
    assert.equal(out.reviewGuards, 1, 'only R-NODEFAULT: R-NOLOG has a check and R-NAMES is a reviewer\'s by design');
    const bundle = JSON.parse(fs.readFileSync(path.join(project, out.bundle), 'utf-8'));
    assert.deepEqual(bundle.guards.groups.map((g) => g.kind), ['rule-without-check']);
    assert.deepEqual(bundle.evidence.guards, [curator.guardRef('rule-without-check', 'R-NODEFAULT')]);

    fs.writeFileSync(path.join(project, out.candidates), JSON.stringify({
      version: 2,
      candidates: [{
        id: 'cand-1', severity: 'medium', category: 'mechanical', layer: 'project', title: 'Check R-NODEFAULT', signals: bundle.evidence.guards, existing: null,
        target: 'eslint.config.js', change: 'Add the no-default-export rule at error', patch: null, verify: 'npx oxlint src --deny no-default-export',
      }],
    }));
    const cand = run(['candidates', '--retro', out.stem]);
    assert.equal(cand.success, true, cand.error);
    assert.deepEqual(JSON.parse(cand.output).valid.map((c) => c.id), ['cand-1']);
  });
});

describe('closing: the card follows the rule', () => {
  test('code-health rules lists the gaps; adding an enforcement makes the gap, and the card, go away', (t) => {
    const project = withRetroRules('rules-close-');
    t.after(() => cleanup(project));
    const gsd = (args) => runGsdTools(['code-health', ...args], project);
    assert.deepEqual(JSON.parse(gsd(['rules']).output).gaps.map((g) => g.id), ['R-NODEFAULT']);

    const file = path.join(project, '.plans/rules-registry/merged.json');
    const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
    rules.rules[0].enforcement = ['oxlint no-default-export'];
    fs.writeFileSync(file, JSON.stringify(rules));
    assert.equal(JSON.parse(gsd(['rules']).output).count, 0);
  });
});
