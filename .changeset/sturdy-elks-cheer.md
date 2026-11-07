---
type: Fixed
pr: 0
---
**The per-wave code review no longer replaces the phase-end review** — `workflow.code_review_point: execute:wave:post` now adds a review per wave and fixes its critical and warning findings before the next wave; the phase-end review, `/gsd-autonomous`'s `--fix --auto` and the REVIEW-DISPOSITION ledger stay on in both settings.

**Cost note:** projects that already had `execute:wave:post` now also get the phase-end review (over the whole phase, `--whole-phase`), one more reviewer pass per phase.
