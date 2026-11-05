---
type: Added
pr: 0
---
Every code-review finding now ends with a status. WINDOWS.md gains a deferred status and finding fingerprints, window review stops dropping Info, and review window-settle, review settle-windows and review settle record each finding no fix pass fixed (Info as deferred, Critical and Warning as open, reason not selected by fix scope) from the window review, the code-review milestone:pre step, code-review --fix and phase.complete. The milestone-review gate blocks a finding with no status, and windows list reads the registry back with its review-vocabulary outcome.
