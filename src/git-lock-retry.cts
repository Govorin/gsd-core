/**
 * Bounded retry for git's index lock — the one failure parallel agents cause each other.
 *
 * Several executors and reviewers write to one `.git`; two of them reaching `git add` / `git commit`
 * in the same moment make the loser fail with `Unable to create '.../index.lock': File exists`. The
 * lock is held for milliseconds, so waiting and asking again succeeds. Measured over 30 days: 32
 * agent runs in 12 sessions hit it, and once the failure was read as "the rollback happened" when
 * nothing had been rolled back (a mutation check in get-your-look-up, 95-REVIEW-2).
 *
 * The rule is narrow on purpose. It retries ONLY on the recognised signature, ONLY when git actually
 * answered (a timed-out or unspawnable git says nothing about a lock), and a lock that outlives the
 * attempts is returned as the original failure — the caller sees git's own words, never a swallowed
 * error. A stale lock (a crashed git left it) is not removed here: deleting a file another process
 * may own is the operator's call, so the exhausted failure keeps the lock path for them.
 *
 * Deterministic: the pause before retry N is `pauseMs * N` (linear, no jitter), and the wait goes
 * through the `Clock` seam so a test drives it without real time.
 */

import { realClock } from './clock.cjs';
import type { Clock } from './clock.cjs';

/** Retries after the first attempt. 0 turns the retry off. */
export const GIT_LOCK_RETRY_DEFAULT_ATTEMPTS = 5;
/** Base pause in ms; retry N waits `pauseMs * N`. Five retries wait 3 s in total. */
export const GIT_LOCK_RETRY_DEFAULT_PAUSE_MS = 200;
/** Hard ceiling on either knob: a typo must not stall a commit for minutes. */
export const GIT_LOCK_RETRY_MAX_ATTEMPTS = 20;
export const GIT_LOCK_RETRY_MAX_PAUSE_MS = 5_000;

export const GIT_LOCK_RETRY_ENV = Object.freeze({
  attempts: 'GSD_GIT_LOCK_RETRIES',
  pauseMs: 'GSD_GIT_LOCK_RETRY_PAUSE_MS',
});

export interface GitLockRetryPolicy {
  attempts: number;
  pauseMs: number;
  clock?: Clock;
}

/** The part of a spawn result the lock check reads. */
export interface GitRunResult {
  exitCode: number;
  stderr: string;
  error: Error | null;
  timedOut: boolean;
}

// git's wording, locale pinned by execGit: `Unable to create '/r/.git/index.lock': File exists.`
// (also `.git/worktrees/<n>/index.lock`) and the older companion line `Another git process seems
// to be running in this repository`. Both name the INDEX lock; a ref or config lock is a different
// writer and is not retried here.
const INDEX_LOCK_PATTERN = /Unable to create '[^']*index\.lock': File exists/;
const ANOTHER_PROCESS_PATTERN = /Another git process seems to be running in this repository/;

/** True when git answered, failed, and named the index lock as the reason. */
export function isIndexLockFailure(result: GitRunResult): boolean {
  if (result.exitCode === 0 || result.timedOut || result.error !== null) return false;
  return INDEX_LOCK_PATTERN.test(result.stderr) || ANOTHER_PROCESS_PATTERN.test(result.stderr);
}

function boundedInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) return fallback;
  return Math.min(Number(raw.trim()), max);
}

/**
 * The policy from the environment (`GSD_GIT_LOCK_RETRIES`, `GSD_GIT_LOCK_RETRY_PAUSE_MS`), clamped.
 * An unparseable value falls back to the default rather than switching the protection off.
 */
export function gitLockRetryPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): GitLockRetryPolicy {
  return {
    attempts: boundedInt(env[GIT_LOCK_RETRY_ENV.attempts], GIT_LOCK_RETRY_DEFAULT_ATTEMPTS, GIT_LOCK_RETRY_MAX_ATTEMPTS),
    pauseMs: boundedInt(env[GIT_LOCK_RETRY_ENV.pauseMs], GIT_LOCK_RETRY_DEFAULT_PAUSE_MS, GIT_LOCK_RETRY_MAX_PAUSE_MS),
  };
}

/**
 * Run `run` once; while it fails on the index lock and retries remain, wait and run it again.
 * Returns the last result — success, a non-lock failure (never retried) or the final lock failure.
 */
export function withIndexLockRetry<T extends GitRunResult>(run: () => T, policy: GitLockRetryPolicy): T {
  const clock = policy.clock ?? realClock;
  const attempts = Math.max(0, Math.floor(policy.attempts));
  let result = run();
  for (let retry = 1; retry <= attempts && isIndexLockFailure(result); retry++) {
    clock.sleep(policy.pauseMs * retry);
    result = run();
  }
  return result;
}
