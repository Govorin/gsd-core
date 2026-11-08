---
type: Fixed
pr: 0
---
**A commit that loses the race for `.git/index.lock` to another agent is retried instead of failing** — every git call GSD makes retries a bounded number of times with a linear pause, only when git names the index lock (a timeout, a hook failure or a ref lock is returned as it came). `GSD_GIT_LOCK_RETRIES` (default 5, 0 = off) and `GSD_GIT_LOCK_RETRY_PAUSE_MS` (default 200) set the policy; a lock that outlives the retries fails with git's own message and is never deleted.
