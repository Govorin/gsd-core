'use strict';

/**
 * The runner's temp root must not survive the run that made it (scripts/run-tests.cjs).
 *
 * `process.on('exit')` removes the root on a normal end, but a run that is cancelled (SIGINT/SIGTERM)
 * or killed (SIGKILL) never reaches it, so `gsd-test-run-*` directories piled up until a 10 GB volume
 * ran out of space (403 of them, ENOSPC, 2026-11-08). What is pinned:
 *   - the cleanup also runs on SIGINT / SIGTERM / SIGHUP and exits 128+signal (a real child that
 *     signals itself, and fake-process rows for each signal);
 *   - the reaper removes roots whose owner pid is dead, spares a live owner's root and the run's own,
 *     and for a root with no owner file applies an age threshold at limit-1 / limit / limit+1;
 *   - the owner file is not swept between chunks and does not count as a leak.
 * Clock, liveness, removal and the process are all injected: nothing waits on real time.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { runNode } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const RUNNER_PATH = path.join(__dirname, '..', 'scripts', 'run-tests.cjs');
const runner = require('../scripts/run-tests.cjs');

const SELF_SIGNAL_PROBE_TIMEOUT_MS = 30000;

function makeRoot(base, name, ownerPid) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  if (ownerPid !== undefined) fs.writeFileSync(path.join(dir, runner.RUN_ROOT_OWNER_FILE), `${ownerPid}\n`);
  return dir;
}

describe('reapStaleRunTempRoots', () => {
  test('removes a root whose owner is dead, spares a live owner and the run\'s own root', (t) => {
    const base = createTempDir('gsd-reap-owner-');
    t.after(() => cleanup(base));
    makeRoot(base, 'gsd-test-run-dead', 111);
    makeRoot(base, 'gsd-test-run-live', 222);
    const own = makeRoot(base, 'gsd-test-run-own', 111);
    makeRoot(base, 'unrelated-dir', 111);

    const removed = runner.reapStaleRunTempRoots(base, { keep: own, isAlive: (pid) => pid === 222 });
    assert.deepEqual(removed, ['gsd-test-run-dead']);
    assert.equal(fs.existsSync(path.join(base, 'gsd-test-run-dead')), false);
    assert.equal(fs.existsSync(path.join(base, 'gsd-test-run-live')), true, 'a parallel run still owns it');
    assert.equal(fs.existsSync(own), true, 'never its own root');
    assert.equal(fs.existsSync(path.join(base, 'unrelated-dir')), true, 'only gsd-test-run-* is ours to remove');
  });

  const AGE_MS = 1000;
  const NOW_MS = 1_000_000_000_000;
  for (const [delta, expectRemoved, label] of [[AGE_MS - 1, false, 'limit-1'], [AGE_MS, true, 'limit'], [AGE_MS + 1, true, 'limit+1']]) {
    test(`a root with no owner file is removed only at ${AGE_MS} ms of age (${label}: ${delta} ms)`, (t) => {
      const base = createTempDir('gsd-reap-age-');
      t.after(() => cleanup(base));
      const dir = makeRoot(base, 'gsd-test-run-unmarked');
      const mtime = new Date(NOW_MS - delta);
      fs.utimesSync(dir, mtime, mtime);

      const removed = runner.reapStaleRunTempRoots(base, { isAlive: () => true, now: NOW_MS, minAgeMs: AGE_MS });
      assert.equal(removed.length === 1, expectRemoved);
      assert.equal(fs.existsSync(dir), !expectRemoved);
    });
  }

  test('an unreadable base directory reaps nothing and does not throw', () => {
    assert.deepEqual(runner.reapStaleRunTempRoots(path.join(__dirname, 'no-such-dir-for-reap')), []);
  });

  test('a removal that fails is skipped, not fatal, and not reported as removed', (t) => {
    const base = createTempDir('gsd-reap-fail-');
    t.after(() => cleanup(base));
    makeRoot(base, 'gsd-test-run-wedged', 1);
    const removed = runner.reapStaleRunTempRoots(base, { isAlive: () => false, remove: () => { throw new Error('EBUSY'); } });
    assert.deepEqual(removed, []);
  });
});

describe('installRunTempRootCleanup', () => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    test(`${signal} removes the root and exits ${code}`, () => {
      const proc = new EventEmitter();
      const exits = [];
      proc.exit = (c) => exits.push(c);
      const removed = [];
      runner.installRunTempRootCleanup('/fake/root', proc, (p) => removed.push(p));

      proc.emit(signal);
      assert.deepEqual(removed, ['/fake/root']);
      assert.deepEqual(exits, [code]);
    });
  }

  test('a normal exit removes the root without forcing an exit code', () => {
    const proc = new EventEmitter();
    proc.exit = () => assert.fail('exit must not be called from the exit handler');
    const removed = [];
    runner.installRunTempRootCleanup('/fake/root', proc, (p) => removed.push(p));
    proc.emit('exit');
    assert.deepEqual(removed, ['/fake/root']);
  });

  test('a removal that throws does not stop the process from exiting on a signal', () => {
    const proc = new EventEmitter();
    const exits = [];
    proc.exit = (c) => exits.push(c);
    runner.installRunTempRootCleanup('/fake/root', proc, () => { throw new Error('EBUSY'); });
    proc.emit('SIGTERM');
    assert.deepEqual(exits, [143]);
  });

  test('a real process terminated by SIGTERM leaves no root behind', (t) => {
    const outer = createTempDir('gsd-reap-real-');
    t.after(() => cleanup(outer));
    const probe = `
      const runner = require(${JSON.stringify(RUNNER_PATH)});
      const root = runner.setupRunTempRoot();
      runner.installRunTempRootCleanup(root);
      process.stderr.write('ROOT=' + root + '\\n');
      process.kill(process.pid, 'SIGTERM');
      setTimeout(() => {}, 20000);
    `;
    const r = runNode(['-e', probe], {
      timeoutMs: SELF_SIGNAL_PROBE_TIMEOUT_MS,
      env: { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer },
    });
    const match = /ROOT=(.+)/.exec(r.stderr || '');
    assert.ok(match, `the probe announced its root: ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(r.exitCode, 143, 'exit code is 128 + SIGTERM');
    assert.equal(fs.existsSync(match[1]), false, 'the root is gone');
  });
});

describe('owner file and the sweep', () => {
  test('setupRunTempRoot marks its root and the sweep spares the mark', (t) => {
    const outer = createTempDir('gsd-reap-mark-');
    t.after(() => cleanup(outer));
    const probe = `
      const fs = require('fs'); const path = require('path');
      const runner = require(${JSON.stringify(RUNNER_PATH)});
      const root = runner.setupRunTempRoot();
      fs.mkdirSync(path.join(root, 'leaked-fixture'));
      const swept = runner.sweepRunTempRoot(root);
      console.log(JSON.stringify({
        root, swept,
        owner: fs.readFileSync(path.join(root, runner.RUN_ROOT_OWNER_FILE), 'utf8').trim(),
        pid: process.pid,
      }));
    `;
    const r = runNode(['-e', probe], {
      timeoutMs: SELF_SIGNAL_PROBE_TIMEOUT_MS,
      env: { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer },
    });
    assert.equal(r.exitCode, 0, r.stderr.slice(-300));
    const out = JSON.parse(r.stdout.trim().split(/\n/).pop());
    assert.equal(out.swept, 1, 'only the leaked fixture is swept');
    assert.equal(out.owner, String(out.pid), 'the owner file names the creating pid');
    cleanup(out.root);
  });
});
