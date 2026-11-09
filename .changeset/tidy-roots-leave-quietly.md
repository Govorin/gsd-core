---
type: Fixed
pr: 0
---
**A cancelled or killed `npm test` no longer leaves its `gsd-test-run-*` temp root behind** — the runner removes the root on SIGINT, SIGTERM and SIGHUP too (exit code 128+signal), marks each root with its owner pid, and at the next start removes roots whose owner is dead (a root with no mark, after six hours). Hundreds of leaked directories had filled a 10 GB volume.
