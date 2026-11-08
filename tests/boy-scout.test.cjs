'use strict';

/**
 * The boy-scout lane, the owner's list and the phase-close ratchet check (line P of the November
 * 2026 usage review).
 *
 * Module: gsd-core/bin/lib/boy-scout.cjs (compiled from src/boy-scout.cts)
 * CLI:    gsd-tools code-health lane | findings | settle | status | milestone
 * Hooks:  execute:post (lane), phase complete (ratchets), milestone:pre (milestone)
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
const ratchets = require('../gsd-core/bin/lib/ratchets.cjs');
const scout = require('../gsd-core/bin/lib/boy-scout.cjs');

const NOW = new Date('2026-11-09T10:00:00.000Z');
const day = (n) => new Date(NOW.getTime() + n * 86_400_000);
const cfgOf = (over = {}) => ch.resolveHealthConfig((key) => over[key]);

let n = 0;
function card(over = {}) {
  n += 1;
  return {
    id: `dead-export:${String(n).padStart(10, '0')}`, class: 'dead-export', detector: 'knip', files: ['src/a.ts'], symbol: `s${n}`, line: 1,
    detail: `unused export s${n}`, span: null, origin: 'inherited', introduced_phase: null, hotspot: null, first_seen: NOW.toISOString(),
    last_seen: NOW.toISOString(), status: 'backlog', closed_at: null, disposition_reason: null, proof_cmd: 'knip', rule_id: null,
    queued: false, queued_at: null, approved: false, reopened: 0, ...over,
  };
}
function reg(...cards) {
  const r = ch.emptyRegister();
  for (const c of cards) r.cards[c.id] = c;
  return r;
}
const AUTO = { 'code_health.modes': { 'dead-export': 'auto-patch' } };

describe('selectLane: the zone', () => {
  test('only open cards in files the phase touched', () => {
    const inZone = card({ files: ['src/a.ts'] });
    const elsewhere = card({ files: ['src/other.ts'] });
    const taken = card({ status: 'taken' });
    const done = card({ status: 'fixed' });
    const skip = card({ status: 'not-fixing' });
    const sel = scout.selectLane(reg(inZone, elsewhere, taken, done, skip), ['src/a.ts'], cfgOf(AUTO), NOW);
    assert.deepEqual(sel.auto.map((c) => c.id), [inZone.id]);
    assert.deepEqual(sel.ask, []);
  });

  test('nothing is selected for an empty or unresolved zone', () => {
    const sel = scout.selectLane(reg(card()), [], cfgOf(AUTO), NOW);
    assert.deepEqual([sel.auto.length, sel.ask.length], [0, 0]);
  });

  test('introduced before inherited, then the hotter file', () => {
    const cold = card({ hotspot: 1 });
    const hot = card({ hotspot: 90 });
    const intro = card({ origin: 'introduced' });
    const sel = scout.selectLane(reg(cold, hot, intro), ['src/a.ts'], cfgOf(AUTO), NOW);
    assert.deepEqual(sel.auto.map((c) => c.id), [intro.id, hot.id, cold.id]);
  });
});

describe('selectLane: the budget, at limit-1, limit and limit+1', () => {
  const many = (k) => Array.from({ length: k }, () => card());
  for (const [count, taken] of [[2, 2], [3, 3], [4, 3]]) {
    test(`${count} cards with scout_max_edits 3: ${taken} taken`, () => {
      const sel = scout.selectLane(reg(...many(count)), ['src/a.ts'], cfgOf({ ...AUTO, 'code_health.scout_max_edits': 3 }), NOW);
      assert.equal(sel.auto.length, taken);
      assert.equal(sel.left.filter((l) => l.reason === 'budget-edits').length, count - taken);
    });
  }

  // A 15-line clone is estimated at 30 lines.
  const clones = () => [card({ class: 'duplicate-exact', span: 15 }), card({ class: 'duplicate-exact', span: 15 })];
  const dupAuto = { 'code_health.modes': { 'duplicate-exact': 'auto-patch' } };
  test('lines: two 30-line cards fit a 60 budget exactly (the limit)', () => {
    const sel = scout.selectLane(reg(...clones()), ['src/a.ts'], cfgOf({ ...dupAuto, 'code_health.scout_max_lines': 60 }), NOW);
    assert.deepEqual([sel.auto.length, sel.budget.estimatedLines], [2, 60]);
  });
  test('lines: a 59 budget refuses the second (limit-1 for the pair, limit+1 for the card)', () => {
    const sel = scout.selectLane(reg(...clones()), ['src/a.ts'], cfgOf({ ...dupAuto, 'code_health.scout_max_lines': 59 }), NOW);
    assert.equal(sel.auto.length, 1);
    assert.deepEqual(sel.left.map((l) => l.reason), ['budget-lines']);
  });
  test('lines: a 61 budget takes both', () => {
    const sel = scout.selectLane(reg(...clones()), ['src/a.ts'], cfgOf({ ...dupAuto, 'code_health.scout_max_lines': 61 }), NOW);
    assert.equal(sel.auto.length, 2);
  });
  test('a card bigger than the whole budget is never taken, however alone', () => {
    const sel = scout.selectLane(reg(card({ class: 'duplicate-exact', span: 100 })), ['src/a.ts'], cfgOf({ ...dupAuto, 'code_health.scout_max_lines': 60 }), NOW);
    assert.equal(sel.auto.length, 0);
  });
  test('estimateLines: a clone doubles its span, a dead export is 3, any other class 10', () => {
    assert.deepEqual([scout.estimateLines({ class: 'duplicate-exact', span: 7 }), scout.estimateLines({ class: 'dead-export', span: null }), scout.estimateLines({ class: 'x', span: null })], [14, 3, 10]);
  });
});

describe('selectLane: what the lane may edit and what goes to the owner', () => {
  test('ask-owner (the default for dead exports): queued, not edited', () => {
    const c = card();
    const sel = scout.selectLane(reg(c), ['src/a.ts'], cfgOf(), NOW);
    assert.deepEqual([sel.auto.length, sel.ask.map((x) => x.id)], [0, [c.id]]);
  });

  test('an owner-approved ask-owner card follows the auto path', () => {
    const sel = scout.selectLane(reg(card({ approved: true })), ['src/a.ts'], cfgOf(), NOW);
    assert.equal(sel.auto.length, 1);
  });

  test('report-only (a rule card, or a class below the precision floor) never leaves the register', () => {
    const rule = card({ class: 'rule-without-check' });
    const low = card({ class: 'dead-export' });
    const sel = scout.selectLane(reg(rule, low), ['src/a.ts'], cfgOf({ 'code_health.min_precision': 10 }), NOW);
    assert.deepEqual([sel.auto.length, sel.ask.length], [0, 0]);
    assert.deepEqual(sel.left.map((l) => l.reason), ['report-only', 'report-only']);
  });

  test('the owner list has a cap: queue_max-1 open leaves room for one, queue_max none', () => {
    const queued = (k) => Array.from({ length: k }, () => card({ queued: true, files: ['src/q.ts'] }));
    const cfg = cfgOf({ 'code_health.owner_queue_max': 3 });
    const one = scout.selectLane(reg(...queued(2), card(), card()), ['src/a.ts'], cfg, NOW);
    assert.deepEqual([one.ask.length, one.left.filter((l) => l.reason === 'owner-cap').length], [1, 1]);
    const none = scout.selectLane(reg(...queued(3), card()), ['src/a.ts'], cfg, NOW);
    assert.deepEqual([none.ask.length, none.left.map((l) => l.reason)], [0, ['owner-cap']]);
  });

  test('a card already on the list is not queued again', () => {
    const sel = scout.selectLane(reg(card({ queued: true })), ['src/a.ts'], cfgOf(), NOW);
    assert.deepEqual([sel.ask.length, sel.left.length], [0, 0]);
  });

  test('the selection is pure: it changes nothing until applySelection', () => {
    const c = card();
    const r = reg(c);
    scout.selectLane(r, ['src/a.ts'], cfgOf(AUTO), NOW);
    assert.equal(r.cards[c.id].status, 'backlog');
    const sel = scout.selectLane(r, ['src/a.ts'], cfgOf(AUTO), NOW);
    scout.applySelection(r, sel, NOW);
    assert.equal(r.cards[c.id].status, 'taken');
  });
});

describe('laneAnswer: the loop-hook stage contract', () => {
  const answer = (auto, ask, phase = '3') => scout.laneAnswer({ auto, ask, left: [], budget: { maxEdits: 3, maxLines: 60, estimatedLines: 9 } }, phase);

  test('something to edit: auto, handing audit-fix the code-health source with a count', () => {
    const a = answer([card(), card()], []);
    assert.equal(a.decision, 'auto');
    assert.deepEqual(a.next, { skill: 'audit-fix', args: '--source code-health --max 2 --phase 3' });
  });
  test('the next args stay inside the dispatcher\'s charset, whatever the phase looks like', () => {
    for (const phase of ['3', '03', '12.1', '3A', 'x; rm -rf /', null]) {
      const a = answer([card()], [], phase);
      assert.match(a.next.args, /^[A-Za-z0-9 ._,:/=@+-]*$/);
      assert.match(a.next.skill, /^[a-z][a-z0-9-]*$/);
    }
    assert.doesNotMatch(answer([card()], [], 'x; rm -rf /').next.args, /rm/);
  });
  test('only owner items: suggest, nothing is dispatched', () => {
    const a = answer([], [card()]);
    assert.deepEqual([a.decision, a.next], ['suggest', undefined]);
    assert.match(a.message, /1 card\(s\) put on your list/);
  });
  test('nothing at all: skip', () => {
    assert.deepEqual(answer([], []), { decision: 'skip', message: null });
  });
});

describe('laneFindings: what audit-fix reads', () => {
  test('taken cards with a commit type by class, the proof and the guards word for word', () => {
    const c = card({ status: 'taken', files: ['src/a.ts'] });
    const found = scout.laneFindings(reg(c, card()), cfgOf());
    assert.equal(found.length, 1);
    assert.deepEqual([found[0].id, found[0].commit_type, found[0].file_refs, found[0].severity], [c.id, 'refactor', ['src/a.ts'], 'medium']);
    assert.equal(found[0].constraints.some((x) => /never `fix:` or `feat:`/.test(x)), true);
    assert.equal(found[0].constraints.some((x) => /public API unchanged/.test(x)), true);
  });
});

describe('settleCard: the owner\'s answer', () => {
  test('approve moves a queued backlog card to the auto path; a taken one cannot be approved', () => {
    const c = card({ queued: true });
    const r = reg(c);
    assert.equal(scout.settleCard(r, c.id, 'approve', null, NOW).ok, true);
    assert.deepEqual([c.approved, c.queued], [true, false]);
    c.status = 'taken';
    assert.equal(scout.settleCard(r, c.id, 'approve', null, NOW).ok, false);
  });
  test('not-fixing needs a reason and keeps it', () => {
    const c = card();
    const r = reg(c);
    assert.equal(scout.settleCard(r, c.id, 'not-fixing', '  ', NOW).ok, false);
    assert.equal(scout.settleCard(r, c.id, 'not-fixing', null, NOW).ok, false);
    assert.equal(scout.settleCard(r, c.id, 'not-fixing', 'exported for the sdk consumers', NOW).ok, true);
    assert.deepEqual([c.status, c.disposition_reason], ['not-fixing', 'exported for the sdk consumers']);
  });
  test('release hands a taken card back; a backlog one cannot be released', () => {
    const c = card({ status: 'taken', approved: true });
    const r = reg(c);
    assert.equal(scout.settleCard(r, c.id, 'release', 'signature would change', NOW).ok, true);
    assert.deepEqual([c.status, c.approved], ['backlog', false]);
    assert.equal(scout.settleCard(r, c.id, 'release', null, NOW).ok, false);
  });
  test('fixed closes it and counts as a closed event; unknown ids are refused', () => {
    const c = card({ status: 'taken' });
    const r = reg(c);
    assert.equal(scout.settleCard(r, c.id, 'fixed', null, NOW).ok, true);
    assert.deepEqual([c.status, r.events.map((e) => e.kind)], ['fixed', ['closed']]);
    assert.equal(scout.settleCard(r, 'nope', 'fixed', null, NOW).ok, false);
  });
});

describe('the owner\'s list is derived from the files, nothing stored twice', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  test('a grown ratchet, a queued card and a card past its ttl; nothing else', () => {
    const run = (v) => () => ({ status: 0, stdout: `${v}\n`, stderr: '', error: null, signal: null });
    ratchets.addRatchet(tmp, { id: 'sup', cls: 'suppression', proofCmd: 'x', run: run(5), now: NOW });
    ratchets.checkRatchets(tmp, { run: run(7), now: day(1) });
    const queued = card({ queued: true });
    const old = card({ first_seen: day(-100).toISOString() });
    const young = card();
    const taken = card({ status: 'taken', first_seen: day(-100).toISOString() });
    const rule = card({ class: 'rule-without-check', first_seen: day(-100).toISOString() });
    ch.writeRegister(tmp, reg(queued, old, young, taken, rule));
    const d = scout.healthDecisions(tmp, cfgOf(), NOW);
    assert.deepEqual(d.map((x) => x.kind).sort(), ['card-over-ttl', 'card-queued', 'ratchet-grew']);
    assert.ok(d.every((x) => x.command.startsWith('gsd_run code-health ')));
    assert.equal(d.reduce((s, x) => s + x.minutes, 0), 2 + 3 + 3);
  });

  test('an accepted ratchet and an approved card are off the list', () => {
    const run = (v) => () => ({ status: 0, stdout: `${v}\n`, stderr: '', error: null, signal: null });
    ratchets.addRatchet(tmp, { id: 'sup', cls: 'suppression', proofCmd: 'x', run: run(5), now: NOW });
    ratchets.checkRatchets(tmp, { run: run(7), now: day(1) });
    ratchets.acceptRatchet(tmp, { id: 'sup', reason: 'vendor drop', run: run(7), now: day(1) });
    ch.writeRegister(tmp, reg(card({ queued: true, approved: true })));
    assert.deepEqual(scout.healthDecisions(tmp, cfgOf(), NOW), []);
  });

  test('ttl boundary: ttl days is not due, ttl+1 is', () => {
    ch.writeRegister(tmp, reg(card({ first_seen: NOW.toISOString() })));
    assert.equal(scout.healthDecisions(tmp, cfgOf(), day(45)).length, 0);
    assert.equal(scout.healthDecisions(tmp, cfgOf(), day(46)).length, 1);
  });

  test('missing or broken files give an empty list, not a crash', () => {
    assert.deepEqual(scout.healthDecisions(tmp, cfgOf(), NOW), []);
    fs.mkdirSync(path.join(tmp, '.planning/health'), { recursive: true });
    fs.writeFileSync(ch.registerPath(tmp), '{nope');
    fs.writeFileSync(ratchets.ratchetsPath(tmp), '{nope');
    assert.deepEqual(scout.healthDecisions(tmp, cfgOf(), NOW), []);
  });
});

describe('phaseClose: the ratchet check at a phase close', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
  });
  afterEach(() => cleanup(tmp));
  const on = (over = {}) => cfgOf({ 'code_health.enabled': true, ...over });
  const run = (v) => () => ({ status: 0, stdout: `${v}\n`, stderr: '', error: null, signal: null });
  const start = (v) => ratchets.addRatchet(tmp, { id: 'sup', cls: 'suppression', proofCmd: 'x', run: run(v), now: NOW });

  test('off: nothing is measured, nothing is written', () => {
    const res = scout.phaseClose(tmp, cfgOf(), { autonomous: false, run: run(1) });
    assert.deepEqual([res.line, res.refusal], [null, null]);
    assert.equal(fs.existsSync(ratchets.ratchetsPath(tmp)), false);
  });

  test('the first close of a JS project starts the seed counters and says so', () => {
    const res = scout.phaseClose(tmp, on(), { autonomous: false, run: run(4) });
    assert.deepEqual(res.seeded.sort(), ['as-any', 'skipped-tests', 'suppressions']);
    assert.match(res.line, /started counting/);
    assert.equal(res.refusal, null);
  });

  test('a project with ratchets is never reseeded, and a non-JS project is never seeded', () => {
    start(2);
    assert.deepEqual(scout.phaseClose(tmp, on(), { autonomous: false, run: run(2) }).seeded, []);
    const other = createTempProject();
    const res = scout.phaseClose(other, on(), { autonomous: false, run: run(1) });
    assert.deepEqual(res.seeded, []);
    cleanup(other);
  });

  test('seed_ratchets false leaves the file alone', () => {
    assert.deepEqual(scout.phaseClose(tmp, on({ 'code_health.seed_ratchets': false }), { autonomous: false, run: run(1) }).seeded, []);
  });

  test('advisory: growth is reported with the accepting command and never refuses', () => {
    start(5);
    const res = scout.phaseClose(tmp, on(), { autonomous: false, run: run(6) });
    assert.deepEqual(res.grew.map((r) => r.id), ['sup']);
    assert.equal(res.refusal, null);
    assert.match(res.line, /GREW: sup 5->6/);
    assert.match(res.line, /ratchet accept/);
  });

  test('gate: growth refuses a manual close', () => {
    start(5);
    const res = scout.phaseClose(tmp, on({ 'code_health.ratchet_mode': 'gate' }), { autonomous: false, run: run(6) });
    assert.match(res.refusal, /ratchet grew: sup 5->6/);
    assert.match(res.refusal, /code-health ratchet accept/);
  });

  test('gate in autonomous: no silent stop — growth goes to the owner\'s list and the run goes on', () => {
    start(5);
    const res = scout.phaseClose(tmp, on({ 'code_health.ratchet_mode': 'gate' }), { autonomous: true, run: run(6) });
    assert.equal(res.refusal, null);
    assert.equal(res.grew.length, 1);
    assert.deepEqual(scout.healthDecisions(tmp, on(), NOW).map((d) => d.kind), ['ratchet-grew']);
  });

  test('gate boundary: equal to the baseline is fine, one above refuses, one below tightens', () => {
    const gate = on({ 'code_health.ratchet_mode': 'gate' });
    start(5);
    assert.equal(scout.phaseClose(tmp, gate, { autonomous: false, run: run(5) }).refusal, null);
    assert.match(scout.phaseClose(tmp, gate, { autonomous: false, run: run(6) }).refusal, /grew/);
    const fell = scout.phaseClose(tmp, gate, { autonomous: false, run: run(4) });
    assert.deepEqual([fell.refusal, fell.tightened], [null, ['sup']]);
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.sup.baseline, 4, 'the floor follows the fall, so the next phase is judged against it');
  });

  test('a counter that could not be measured is named, and does not refuse', () => {
    start(5);
    const res = scout.phaseClose(tmp, on({ 'code_health.ratchet_mode': 'gate' }), { autonomous: false, run: () => ({ status: 127, stdout: '', stderr: '', error: null, signal: null }) });
    assert.match(res.line, /not measured: sup \(exit_127\)/);
    assert.equal(res.refusal, null);
  });

  test('a broken ratchets.json is said, not skipped', () => {
    fs.mkdirSync(path.join(tmp, '.planning'), { recursive: true });
    fs.writeFileSync(ratchets.ratchetsPath(tmp), '{nope');
    assert.match(scout.phaseClose(tmp, on(), { autonomous: false, run: run(1) }).line, /not valid JSON/);
  });

  test('the register numbers ride in the line', () => {
    start(1);
    ch.writeRegister(tmp, reg(card(), card({ first_seen: day(-60).toISOString() })));
    const res = scout.phaseClose(tmp, on(), { autonomous: false, now: NOW, run: run(1) });
    assert.match(res.line, /2 open card\(s\)/);
    assert.match(res.line, /1 past 45 days/);
  });
});

// A repository with one phase: a base commit, the phase scaffold, then the phase's work.
function phaseRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-scout-'));
  const git = (...args) => {
    const r = runGit(args, { cwd: dir, timeoutMs: GIT_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  };
  git('init', '--initial-branch=main');
  git('config', 'user.email', 't@t.io');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  write('.planning/config.json', JSON.stringify({ code_health: { enabled: true, modes: { 'dead-export': 'auto-patch' } } }));
  write('src/old.ts', 'export function legacy() {}\nexport function used() {}\n');
  git('add', '.');
  git('commit', '-m', 'chore: base');
  write('.planning/phases/03-demo/03-CONTEXT.md', 'context\n');
  git('add', '.');
  git('commit', '-m', 'docs(03): scaffold');
  write('src/old.ts', 'export function legacy() {}\nexport function used() {}\nexport function freshHelper() {}\n');
  write('src/new.ts', 'export function brandNew() {}\n');
  git('add', '.');
  git('commit', '-m', 'feat(03-01): work');
  const sha = git('rev-parse', 'HEAD');
  write('.planning/phases/03-demo/03-01-SUMMARY.md', `# Summary\n\n## Task Commits\n\n1. **Task 1: work** - \`${sha}\`\n\n## Next\n`);
  git('add', '.');
  git('commit', '-m', 'docs(03-01): summary');
  return { dir, git, write };
}

describe('readPhaseZone: the phase\'s own files and diff', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length > 0) cleanup(dirs.pop());
  });

  test('files the phase touched, and a diff that tells new from old', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    const zone = scout.readPhaseZone(repo.dir, '3');
    assert.deepEqual(zone.files.sort(), ['src/new.ts', 'src/old.ts']);
    assert.notEqual(zone.diff, null);
    assert.equal(ch.classifyOrigin({ file: 'src/new.ts', files: ['src/new.ts'], line: null, symbol: 'brandNew' }, zone.diff), 'introduced');
    assert.equal(ch.classifyOrigin({ file: 'src/old.ts', files: ['src/old.ts'], line: null, symbol: 'freshHelper' }, zone.diff), 'introduced');
    assert.equal(ch.classifyOrigin({ file: 'src/old.ts', files: ['src/old.ts'], line: null, symbol: 'legacy' }, zone.diff), 'inherited', 'old debt in a touched file is not the phase\'s');
  });

  test('a phase that cannot be found is an unresolved zone: no files, no diff, no blame', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    const zone = scout.readPhaseZone(repo.dir, '9');
    assert.deepEqual([zone.files, zone.diff], [[], null]);
    assert.ok(zone.reason);
  });

  test('the .planning tree is not part of the zone', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    assert.ok(scout.readPhaseZone(repo.dir, '3').files.every((f) => !f.startsWith('.planning')));
  });
});

describe('CLI: the lane, end to end, with a detector command that prints knip JSON', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length > 0) cleanup(dirs.pop());
  });

  function detector(repo, issues) {
    repo.write('knip-out.json', JSON.stringify({ issues }));
    const cfg = JSON.parse(fs.readFileSync(path.join(repo.dir, '.planning/config.json'), 'utf8'));
    cfg.code_health.detectors = { knip: 'cat knip-out.json' };
    repo.write('.planning/config.json', JSON.stringify(cfg));
  }
  const gsd = (repo, args) => runGsdTools(['code-health', ...args], repo.dir);

  test('lane: cards in the phase\'s files are taken, labelled by origin, and the answer hands audit-fix the source', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    detector(repo, [
      { file: 'src/new.ts', exports: [{ name: 'brandNew', line: 1 }] },
      { file: 'src/old.ts', exports: [{ name: 'legacy', line: 1 }, { name: 'freshHelper', line: 3 }] },
      { file: 'src/untouched.ts', exports: [{ name: 'faraway', line: 1 }] },
    ]);
    const res = gsd(repo, ['lane', '--phase', '3', '--raw']);
    assert.equal(res.success, true, res.error);
    const out = JSON.parse(res.output);
    assert.equal(out.decision, 'auto');
    assert.deepEqual(out.next, { skill: 'audit-fix', args: '--source code-health --max 3 --phase 3' });
    assert.deepEqual(out.selected.map((c) => c.origin).sort(), ['inherited', 'introduced', 'introduced']);
    const reg = ch.readRegister(repo.dir).register;
    assert.equal(Object.keys(reg.cards).length, 4, 'the register holds every finding, the lane takes the zone\'s');
    assert.equal(Object.values(reg.cards).filter((c) => c.status === 'taken').length, 3);
    const faraway = Object.values(reg.cards).find((c) => c.symbol === 'faraway');
    assert.deepEqual([faraway.origin, faraway.status], ['inherited', 'backlog']);
  });

  test('findings: the taken cards, as audit-fix reads them; settle fixed then a clean detector closes them for good', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    detector(repo, [{ file: 'src/new.ts', exports: [{ name: 'brandNew', line: 1 }] }]);
    gsd(repo, ['lane', '--phase', '3', '--raw']);
    const found = JSON.parse(gsd(repo, ['findings']).output);
    assert.equal(found.source, 'code-health');
    assert.equal(found.findings.length, 1);
    assert.equal(found.findings[0].commit_type, 'refactor');
    const id = found.findings[0].id;
    assert.equal(gsd(repo, ['settle', id, '--outcome', 'fixed']).success, true);
    detector(repo, []);
    gsd(repo, ['sync', '--tier', 'all', '--raw']);
    const card2 = ch.readRegister(repo.dir).register.cards[id];
    assert.equal(card2.status, 'fixed');
  });

  test('a fixed card whose item is still there comes back: the claim is checked by the detector, not believed', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    detector(repo, [{ file: 'src/new.ts', exports: [{ name: 'brandNew', line: 1 }] }]);
    gsd(repo, ['lane', '--phase', '3', '--raw']);
    const id = JSON.parse(gsd(repo, ['findings']).output).findings[0].id;
    gsd(repo, ['settle', id, '--outcome', 'fixed']);
    gsd(repo, ['sync', '--raw']);
    assert.deepEqual([ch.readRegister(repo.dir).register.cards[id].status, ch.readRegister(repo.dir).register.cards[id].reopened], ['backlog', 1]);
  });

  test('ask-owner: the card is queued, shows on the owner\'s list, and approve sends it down the auto path next time', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo.dir, '.planning/config.json'), 'utf8'));
    cfg.code_health.modes = {};
    repo.write('.planning/config.json', JSON.stringify(cfg));
    detector(repo, [{ file: 'src/new.ts', exports: [{ name: 'brandNew', line: 1 }] }]);
    const first = JSON.parse(gsd(repo, ['lane', '--phase', '3', '--raw']).output);
    assert.deepEqual([first.decision, first.queued.length], ['suggest', 1]);
    const id = first.queued[0].id;
    const status = JSON.parse(gsd(repo, ['status']).output);
    assert.equal(status.owner.length, 1);
    assert.equal(gsd(repo, ['settle', id, '--outcome', 'approve']).success, true);
    const second = JSON.parse(gsd(repo, ['lane', '--phase', '3', '--raw']).output);
    assert.deepEqual([second.decision, second.selected.length], ['auto', 1]);
  });

  test('settle not-fixing without a reason is refused; with one the card leaves every list', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    detector(repo, [{ file: 'src/new.ts', exports: [{ name: 'brandNew', line: 1 }] }]);
    gsd(repo, ['lane', '--phase', '3', '--raw']);
    const id = JSON.parse(gsd(repo, ['findings']).output).findings[0].id;
    assert.equal(gsd(repo, ['settle', id, '--outcome', 'release']).success, true);
    assert.equal(gsd(repo, ['settle', id, '--outcome', 'not-fixing']).success, false);
    assert.equal(gsd(repo, ['settle', id, '--outcome', 'not-fixing', '--reason', 'part of the public sdk']).success, true);
    const after = JSON.parse(gsd(repo, ['lane', '--phase', '3', '--raw']).output);
    assert.equal(after.decision, 'skip');
  });

  test('off by default: the lane and the milestone step answer skip and touch nothing', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    repo.write('.planning/config.json', '{}');
    for (const args of [['lane', '--phase', '3', '--raw'], ['milestone', '--milestone', 'v1.0', '--raw']]) {
      const out = JSON.parse(gsd(repo, args).output);
      assert.deepEqual([out.decision, out.disabled], ['skip', true]);
    }
    assert.equal(fs.existsSync(path.join(repo.dir, '.planning/health')), false);
  });

  test('a phase that is not a number is a usage error', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    assert.equal(gsd(repo, ['lane', '--phase', 'x;y', '--raw']).success, false);
    assert.equal(gsd(repo, ['lane', '--raw']).success, false);
  });

  test('an unresolvable phase labels nothing introduced and takes nothing', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    detector(repo, [{ file: 'src/new.ts', exports: [{ name: 'brandNew', line: 1 }] }]);
    const out = JSON.parse(gsd(repo, ['lane', '--phase', '9', '--raw']).output);
    assert.deepEqual([out.decision, out.zone.resolved], ['skip', false]);
    const card2 = Object.values(ch.readRegister(repo.dir).register.cards)[0];
    assert.equal(card2.origin, 'unknown');
  });

  test('milestone: every detector, the slow gates from the verify_gates roster, the numbers, one line', () => {
    const repo = phaseRepo();
    dirs.push(repo.dir);
    detector(repo, [{ file: 'src/old.ts', exports: [{ name: 'legacy', line: 1 }] }]);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo.dir, '.planning/config.json'), 'utf8'));
    cfg.workflow = { verify_gates: { quick: 'true', e2e: 'exit 3' } };
    cfg.code_health.slow_gates = 'e2e';
    repo.write('.planning/config.json', JSON.stringify(cfg));
    const out = JSON.parse(gsd(repo, ['milestone', '--milestone', 'v1.0', '--raw']).output);
    assert.equal(out.decision, 'suggest');
    assert.deepEqual(out.gates.ran.map((g) => [g.name, g.status]), [['e2e', 'fail']], 'only the slow check runs, and a red one is red');
    assert.deepEqual(out.gates.red, ['e2e']);
    assert.match(out.message, /milestone gates red: e2e/);
    assert.equal(out.metrics.open, 1);
    assert.ok(fs.existsSync(path.join(repo.dir, '.planning/health/milestone-gates.json')));
  });
});
