'use strict';

/**
 * Bounded retry for `.git/index.lock` (src/git-lock-retry.cts, used by `execGit`).
 *
 * Parallel agents share one `.git`; the loser of a race for the index lock fails in milliseconds
 * with `Unable to create '.../index.lock': File exists`. What is pinned:
 *   - only that signature is retried: a timeout, a spawn error, a hook failure and a ref lock are
 *     returned as they came, never retried and never masked;
 *   - the attempt count at limit-1 / limit / limit+1: a lock that clears on the last permitted retry
 *     succeeds, one more failure returns the ORIGINAL git failure;
 *   - the pause grows linearly (200, 400, ...) through the Clock seam, so nothing here waits;
 *   - the policy knobs (env) are clamped, and 0 switches the retry off;
 *   - against real git: a held `.git/index.lock` released by the injected clock's sleep lets
 *     `execGit(['add'])` succeed, and a lock that is never released leaves git's own message.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject } = require('./helpers.cjs');
const retry = require('../gsd-core/bin/lib/git-lock-retry.cjs');
const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');

const LOCK_STDERR = "fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository";

function result(over = {}) {
  return { exitCode: 128, stdout: '', stderr: LOCK_STDERR, signal: null, error: null, timedOut: false, ...over };
}
const OK = result({ exitCode: 0, stderr: '' });

function recordingClock() {
  const sleeps = [];
  return { sleeps, clock: { sleep: (ms) => sleeps.push(ms), now: () => 0, nowIso: () => '', today: () => '', localToday: () => '' } };
}

/** A run() that fails `failures` times on the lock, then succeeds. */
function lockThenOk(failures) {
  const state = { runs: 0 };
  const run = () => {
    state.runs += 1;
    return state.runs <= failures ? result() : OK;
  };
  return { state, run };
}

describe('isIndexLockFailure', () => {
  test('recognises the index-lock message and the companion line', () => {
    assert.equal(retry.isIndexLockFailure(result()), true);
    assert.equal(retry.isIndexLockFailure(result({ stderr: 'Another git process seems to be running in this repository, e.g.' })), true);
    assert.equal(retry.isIndexLockFailure(result({ stderr: "Unable to create '/r/.git/worktrees/a/index.lock': File exists." })), true);
  });

  test('does not recognise anything that is not the index lock', () => {
    assert.equal(retry.isIndexLockFailure(OK), false, 'success');
    assert.equal(retry.isIndexLockFailure(result({ stderr: "Unable to create '/r/.git/refs/heads/x.lock': File exists." })), false, 'a ref lock is another writer');
    assert.equal(retry.isIndexLockFailure(result({ stderr: 'pre-commit hook failed' })), false, 'a hook failure');
    assert.equal(retry.isIndexLockFailure(result({ timedOut: true })), false, 'a timeout says nothing about a lock');
    assert.equal(retry.isIndexLockFailure(result({ error: new Error('spawn git ENOENT') })), false, 'git never ran');
  });
});

describe('withIndexLockRetry attempts', () => {
  const ATTEMPTS = 3;
  for (const [failures, label] of [[ATTEMPTS - 1, 'limit-1'], [ATTEMPTS, 'limit']]) {
    test(`a lock that clears after ${failures} failures succeeds (${label}) with ${failures} pauses`, () => {
      const { state, run } = lockThenOk(failures);
      const { clock, sleeps } = recordingClock();
      const out = retry.withIndexLockRetry(run, { attempts: ATTEMPTS, pauseMs: 100, clock });
      assert.equal(out.exitCode, 0);
      assert.equal(state.runs, failures + 1);
      assert.deepEqual(sleeps, [100, 200, 300].slice(0, failures), 'linear pause, one per retry');
    });
  }

  test(`a lock that outlives the attempts returns git's own failure (limit+1)`, () => {
    const { state, run } = lockThenOk(ATTEMPTS + 1);
    const { clock, sleeps } = recordingClock();
    const out = retry.withIndexLockRetry(run, { attempts: ATTEMPTS, pauseMs: 100, clock });
    assert.equal(out.exitCode, 128);
    assert.equal(out.stderr, LOCK_STDERR, 'the original message, not a summary of it');
    assert.equal(state.runs, ATTEMPTS + 1, 'one attempt plus ATTEMPTS retries, no more');
    assert.deepEqual(sleeps, [100, 200, 300]);
  });

  test('attempts 0 runs once and never pauses', () => {
    const { state, run } = lockThenOk(5);
    const { clock, sleeps } = recordingClock();
    const out = retry.withIndexLockRetry(run, { attempts: 0, pauseMs: 100, clock });
    assert.equal(out.exitCode, 128);
    assert.equal(state.runs, 1);
    assert.deepEqual(sleeps, []);
  });

  test('a failure that is not the lock is returned at once, unretried', () => {
    let runs = 0;
    const { clock, sleeps } = recordingClock();
    const out = retry.withIndexLockRetry(() => { runs += 1; return result({ stderr: 'error: pathspec did not match' }); }, { attempts: ATTEMPTS, pauseMs: 100, clock });
    assert.equal(out.exitCode, 128);
    assert.equal(runs, 1);
    assert.deepEqual(sleeps, []);
  });

  test('a lock failure that turns into another failure stops retrying on the new one', () => {
    const answers = [result(), result({ stderr: 'error: nothing to commit' })];
    let i = 0;
    const { clock, sleeps } = recordingClock();
    const out = retry.withIndexLockRetry(() => answers[i++], { attempts: ATTEMPTS, pauseMs: 100, clock });
    assert.equal(out.stderr, 'error: nothing to commit');
    assert.deepEqual(sleeps, [100]);
  });
});

describe('gitLockRetryPolicyFromEnv', () => {
  test('defaults, an explicit value, 0, clamping, and garbage', () => {
    const d = retry.gitLockRetryPolicyFromEnv({});
    assert.equal(d.attempts, retry.GIT_LOCK_RETRY_DEFAULT_ATTEMPTS);
    assert.equal(d.pauseMs, retry.GIT_LOCK_RETRY_DEFAULT_PAUSE_MS);
    assert.equal(retry.gitLockRetryPolicyFromEnv({ GSD_GIT_LOCK_RETRIES: '2', GSD_GIT_LOCK_RETRY_PAUSE_MS: '50' }).attempts, 2);
    assert.equal(retry.gitLockRetryPolicyFromEnv({ GSD_GIT_LOCK_RETRIES: '0' }).attempts, 0, '0 switches it off');
    assert.equal(retry.gitLockRetryPolicyFromEnv({ GSD_GIT_LOCK_RETRIES: String(retry.GIT_LOCK_RETRY_MAX_ATTEMPTS + 1) }).attempts, retry.GIT_LOCK_RETRY_MAX_ATTEMPTS);
    assert.equal(retry.gitLockRetryPolicyFromEnv({ GSD_GIT_LOCK_RETRY_PAUSE_MS: String(retry.GIT_LOCK_RETRY_MAX_PAUSE_MS + 1) }).pauseMs, retry.GIT_LOCK_RETRY_MAX_PAUSE_MS);
    assert.equal(retry.gitLockRetryPolicyFromEnv({ GSD_GIT_LOCK_RETRIES: 'many' }).attempts, retry.GIT_LOCK_RETRY_DEFAULT_ATTEMPTS, 'garbage keeps the protection on');
  });
});

describe('execGit against a real index lock', () => {
  let tmp;
  let lock;
  beforeEach(() => {
    tmp = createTempGitProject();
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'a\n');
    lock = path.join(tmp, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
  });
  afterEach(() => cleanup(tmp));

  test('a lock released while execGit waits lets the add succeed', () => {
    const { clock, sleeps } = recordingClock();
    const releasing = { ...clock, sleep: (ms) => { sleeps.push(ms); fs.rmSync(lock, { force: true }); } };
    const out = execGit(['add', 'a.txt'], { cwd: tmp, lockRetry: { attempts: 3, pauseMs: 10, clock: releasing } });
    assert.equal(out.exitCode, 0, out.stderr);
    assert.deepEqual(sleeps, [10], 'one wait was enough');
  });

  test('a lock that is never released fails with git\'s own message after the attempts', () => {
    const { clock, sleeps } = recordingClock();
    const out = execGit(['add', 'a.txt'], { cwd: tmp, lockRetry: { attempts: 2, pauseMs: 10, clock } });
    assert.notEqual(out.exitCode, 0);
    assert.match(out.stderr, /index\.lock/);
    assert.deepEqual(sleeps, [10, 20]);
    assert.equal(fs.existsSync(lock), true, 'the lock is the owner\'s to remove, never deleted here');
  });
});
