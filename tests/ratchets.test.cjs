'use strict';

/**
 * Ratchets (line P of the November 2026 usage review; research-continuous-code-health H3).
 *
 * Module: gsd-core/bin/lib/ratchets.cjs (compiled from src/ratchets.cts)
 * CLI:    gsd-tools code-health ratchet list | check | add | accept | seed
 *
 * Contract under test: a counter that may only go down. The baseline moves down by itself
 * (`tighten`), up only through `accept` with a reason; an unmeasured counter is never "unchanged".
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const ratchets = require('../gsd-core/bin/lib/ratchets.cjs');

/** A runner whose answer per command is scripted: a number prints a count, an object is a raw run. */
function scripted(table) {
  return (command) => {
    const v = table[command];
    if (typeof v === 'number') return { status: 0, stdout: `${v}\n`, stderr: '', error: null, signal: null };
    return { status: 0, stdout: '', stderr: '', error: null, signal: null, ...v };
  };
}

const NOW = new Date('2026-11-09T10:00:00.000Z');
const LATER = new Date('2026-11-12T10:00:00.000Z');

describe('parseCount', () => {
  test('a bare integer on the last line, or {"count": N}', () => {
    assert.equal(ratchets.parseCount('12\n'), 12);
    assert.equal(ratchets.parseCount('banner\n   7  \n'), 7);
    assert.equal(ratchets.parseCount('{"count": 4}'), 4);
    assert.equal(ratchets.parseCount('0'), 0);
  });
  test('no count is null, never zero', () => {
    assert.equal(ratchets.parseCount(''), null);
    assert.equal(ratchets.parseCount('nothing here'), null);
    assert.equal(ratchets.parseCount('{"count": -1}'), null);
    assert.equal(ratchets.parseCount('{"count": "3"}'), null);
    assert.equal(ratchets.parseCount('3 files\n'), null);
  });
});

describe('measure: only "could not run" and "no count" are unmeasured', () => {
  const m = (res) => ratchets.measure('x', '.', () => ({ status: 0, stdout: '', stderr: '', error: null, signal: null, ...res }), 1000);
  test('a non-zero exit that still printed a count is a measurement (grep -c exits 1 on zero matches)', () => {
    assert.deepEqual(m({ status: 1, stdout: '0\n' }), { ok: true, value: 0 });
  });
  test('127, 126, a signal, a timeout, a spawn error and a missing count are all unmeasured', () => {
    assert.equal(m({ status: 127, stdout: '5' }).ok, false);
    assert.equal(m({ status: 126, stdout: '5' }).ok, false);
    assert.equal(m({ status: null, signal: 'SIGKILL' }).reason, 'signal_SIGKILL');
    assert.equal(m({ error: { code: 'ETIMEDOUT' } }).reason, 'timeout');
    assert.equal(m({ error: { code: 'ENOENT' } }).reason, 'spawn_ENOENT');
    assert.equal(m({ status: 0, stdout: 'ok' }).reason, 'no_count_printed');
    assert.equal(m({ status: 2, stdout: 'ok' }).reason, 'exit_2_no_count');
  });
});

describe('judge: the boundary at baseline-1, baseline, baseline+1', () => {
  test('below tightens, equal is the same, above grew, null is unmeasured', () => {
    assert.equal(ratchets.judge(5, 4), 'tightened');
    assert.equal(ratchets.judge(5, 5), 'same');
    assert.equal(ratchets.judge(5, 6), 'grew');
    assert.equal(ratchets.judge(5, null), 'unmeasured');
    assert.equal(ratchets.judge(0, 1), 'grew');
  });
  test('severity: grew is high, unmeasured medium, tightened info, same none (ADR-22 levels)', () => {
    assert.deepEqual(
      ['grew', 'unmeasured', 'tightened', 'same'].map((v) => ratchets.VERDICT_SEVERITY[v]),
      ['high', 'medium', 'info', null],
    );
  });
});

describe('the register', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  test('add starts at the measured value; a second add of the same id is refused', () => {
    const run = scripted({ count: 7 });
    const r = ratchets.addRatchet(tmp, { id: 'sup', cls: 'suppression', proofCmd: 'count', run, now: NOW });
    assert.equal(r.ok, true);
    assert.equal(r.ratchet.baseline, 7);
    assert.equal(ratchets.addRatchet(tmp, { id: 'sup', cls: 'x', proofCmd: 'count', run, now: NOW }).ok, false);
  });

  test('a counter that cannot be measured cannot start: no baseline is invented', () => {
    const res = ratchets.addRatchet(tmp, { id: 'broken', cls: 'x', proofCmd: 'nope', run: scripted({ nope: { status: 127 } }), now: NOW });
    assert.equal(res.ok, false);
    assert.match(res.reason, /exit_127/);
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.broken, undefined);
  });

  test('an id outside the grammar and an empty proof are refused', () => {
    assert.equal(ratchets.addRatchet(tmp, { id: 'Bad Id', cls: 'x', proofCmd: 'c', run: scripted({ c: 1 }) }).ok, false);
    assert.equal(ratchets.addRatchet(tmp, { id: 'ok', cls: 'x', proofCmd: '  ', run: scripted({}) }).ok, false);
  });

  test('check does not write the baseline; --tighten lowers it and never raises it', () => {
    ratchets.addRatchet(tmp, { id: 'a', cls: 'x', proofCmd: 'a', run: scripted({ a: 10 }), now: NOW });
    const grew = ratchets.checkRatchets(tmp, { run: scripted({ a: 12 }), now: LATER, tighten: true });
    assert.deepEqual(grew.report.grew, ['a']);
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.a.baseline, 10, 'growth never raises the floor');
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.a.value, 12, 'but the measured value is recorded');

    const same = ratchets.checkRatchets(tmp, { run: scripted({ a: 10 }), now: LATER, tighten: true });
    assert.equal(same.report.rows[0].verdict, 'same');

    const fell = ratchets.checkRatchets(tmp, { run: scripted({ a: 8 }), now: LATER });
    assert.equal(fell.report.rows[0].verdict, 'tightened');
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.a.baseline, 10, 'without --tighten the file keeps the floor');

    ratchets.checkRatchets(tmp, { run: scripted({ a: 8 }), now: LATER, tighten: true });
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.a.baseline, 8);
  });

  test('an unmeasured counter is unmeasured, and its recorded value is not overwritten', () => {
    ratchets.addRatchet(tmp, { id: 'a', cls: 'x', proofCmd: 'a', run: scripted({ a: 3 }), now: NOW });
    const res = ratchets.checkRatchets(tmp, { run: scripted({ a: { status: 127 } }), now: LATER });
    assert.deepEqual(res.report.unmeasured, ['a']);
    assert.equal(res.report.rows[0].severity, 'medium');
    assert.equal(ratchets.readRatchets(tmp).file.ratchets.a.value, 3);
  });

  test('age is whole days since creation', () => {
    ratchets.addRatchet(tmp, { id: 'a', cls: 'x', proofCmd: 'a', run: scripted({ a: 3 }), now: NOW });
    const res = ratchets.checkRatchets(tmp, { run: scripted({ a: 3 }), now: LATER });
    assert.equal(res.report.rows[0].age_days, 3);
  });

  test('accept needs a reason, needs growth, and keeps the history', () => {
    ratchets.addRatchet(tmp, { id: 'a', cls: 'x', proofCmd: 'a', run: scripted({ a: 10 }), now: NOW });
    assert.match(ratchets.acceptRatchet(tmp, { id: 'a', reason: '  ', run: scripted({ a: 11 }) }).reason, /reason/);
    assert.match(ratchets.acceptRatchet(tmp, { id: 'a', reason: 'migration', run: scripted({ a: 10 }) }).reason, /nothing to accept/);
    assert.match(ratchets.acceptRatchet(tmp, { id: 'a', reason: 'migration', run: scripted({ a: 9 }) }).reason, /nothing to accept/);
    assert.match(ratchets.acceptRatchet(tmp, { id: 'missing', reason: 'r', run: scripted({}) }).reason, /no ratchet/);
    const ok = ratchets.acceptRatchet(tmp, { id: 'a', reason: 'vendor import, removed in v2', by: 'owner', run: scripted({ a: 14 }), now: LATER });
    assert.equal(ok.ok, true);
    assert.equal(ok.ratchet.baseline, 14);
    assert.deepEqual(ok.ratchet.accepted.map((x) => [x.from, x.to, x.reason, x.by]), [[10, 14, 'vendor import, removed in v2', 'owner']]);
  });

  test('accept refuses what it cannot measure', () => {
    ratchets.addRatchet(tmp, { id: 'a', cls: 'x', proofCmd: 'a', run: scripted({ a: 10 }), now: NOW });
    assert.match(ratchets.acceptRatchet(tmp, { id: 'a', reason: 'r', run: scripted({ a: { status: 127 } }) }).reason, /could not be measured/);
  });

  test('the accepted history is capped', () => {
    ratchets.addRatchet(tmp, { id: 'a', cls: 'x', proofCmd: 'a', run: scripted({ a: 0 }), now: NOW });
    for (let i = 1; i <= ratchets.MAX_ACCEPTED + 3; i++) {
      assert.equal(ratchets.acceptRatchet(tmp, { id: 'a', reason: `r${i}`, run: scripted({ a: i }), now: LATER }).ok, true);
    }
    const r = ratchets.readRatchets(tmp).file.ratchets.a;
    assert.equal(r.accepted.length, ratchets.MAX_ACCEPTED);
    assert.equal(r.accepted[r.accepted.length - 1].reason, `r${ratchets.MAX_ACCEPTED + 3}`);
  });

  test('a malformed or unreadable file is a refusal, never an empty register', () => {
    const file = ratchets.ratchetsPath(tmp);
    fs.writeFileSync(file, '{ not json');
    assert.equal(ratchets.readRatchets(tmp).ok, false);
    fs.writeFileSync(file, JSON.stringify({ ratchets: { a: { id: 'a', proof_cmd: '', baseline: 1 } } }));
    assert.equal(ratchets.readRatchets(tmp).ok, false);
    fs.writeFileSync(file, JSON.stringify({ ratchets: { a: { id: 'b', proof_cmd: 'x', baseline: 1 } } }));
    assert.equal(ratchets.readRatchets(tmp).ok, false, 'a key that disagrees with its id');
    assert.equal(ratchets.checkRatchets(tmp, { run: scripted({}) }).ok, false);
  });

  test('an absent file is an empty register', () => {
    const r = ratchets.readRatchets(tmp);
    assert.deepEqual([r.ok, r.exists, Object.keys(r.file.ratchets)], [true, false, []]);
  });
});

describe('seed counters', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  test('three counters a TS project already has; each proof is a plain git grep the owner can run', () => {
    assert.deepEqual(ratchets.SEED_RATCHETS.map((s) => s.id), ['suppressions', 'as-any', 'skipped-tests']);
    for (const s of ratchets.SEED_RATCHETS) assert.match(s.proofCmd, /^git grep /);
  });

  test('seed adds what is missing and leaves an existing counter alone', () => {
    const run = (cmd) => ({ status: 0, stdout: `${cmd.includes('any') ? 4 : 2}\n`, stderr: '', error: null, signal: null });
    ratchets.addRatchet(tmp, { id: 'as-any', cls: 'type-escape', proofCmd: 'keep', run: () => ({ status: 0, stdout: '99\n', stderr: '', error: null, signal: null }), now: NOW });
    const added = ratchets.seedRatchets(tmp, { run, now: NOW });
    assert.deepEqual(added.sort(), ['skipped-tests', 'suppressions']);
    assert.equal(ratchets.readRatchets(tmp).file.ratchets['as-any'].baseline, 99);
  });

  test('isJsProject reads package.json or tsconfig.json at the root', () => {
    assert.equal(ratchets.isJsProject(tmp), false);
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), '{}');
    assert.equal(ratchets.isJsProject(tmp), true);
  });

  test('the seeded git-grep proofs really count (and exclude vendored and declaration files)', () => {
    const { runGit } = require('./helpers/process-seam.cjs');
    const { createTempGitProject } = require('./helpers.cjs');
    const repo = createTempGitProject();
    fs.mkdirSync(path.join(repo, 'src'));
    fs.mkdirSync(path.join(repo, 'node_modules'));
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'const a = x as any;\n// eslint-disable-next-line\nit.skip("x", () => {});\n');
    fs.writeFileSync(path.join(repo, 'src/b.d.ts'), 'declare const b: any;\n');
    fs.writeFileSync(path.join(repo, 'node_modules/c.ts'), 'const c = y as any;\n');
    runGit(['add', '-A'], { cwd: repo, timeoutMs: GIT_TIMEOUT_MS });
    const seeded = ratchets.seedRatchets(repo, { now: NOW });
    assert.deepEqual(seeded.sort(), ['as-any', 'skipped-tests', 'suppressions']);
    const r = ratchets.readRatchets(repo).file.ratchets;
    assert.deepEqual([r.suppressions.baseline, r['as-any'].baseline, r['skipped-tests'].baseline], [1, 1, 1]);
    cleanup(repo);
  });
});

describe('CLI: code-health ratchet', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  const gsd = (args) => runGsdTools(['code-health', ...args], tmp);

  test('add, check, accept and list through the command, with a reason kept', () => {
    const add = gsd(['ratchet', 'add', 'todos', '--cmd', 'echo 3', '--class', 'todo']);
    assert.equal(add.success, true, add.error);
    assert.equal(JSON.parse(add.output).baseline, 3);
    const check = JSON.parse(gsd(['ratchet', 'check']).output);
    assert.equal(check.rows[0].verdict, 'same');
    const noReason = gsd(['ratchet', 'accept', 'todos']);
    assert.equal(noReason.success, false);
    const list = JSON.parse(gsd(['ratchet', 'list']).output);
    assert.equal(list[0].id, 'todos');
  });

  test('add of a command that prints no count fails and writes nothing', () => {
    const res = gsd(['ratchet', 'add', 'bad', '--cmd', 'echo hello']);
    assert.equal(res.success, false);
    assert.equal(fs.existsSync(ratchets.ratchetsPath(tmp)), false);
  });
});
