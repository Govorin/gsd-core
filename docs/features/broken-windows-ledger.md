---
id: 158
title: Broken-Windows Ledger
group: v1.7.0 Features
---

**Behavior:** A cross-phase defect register at `.planning/WINDOWS.md` accumulates stubs, TODOs, skipped tests, unrun verifies, and unmet truths (#1950). `/gsd-ship` blocks while any entry is `open`; an entry can be `waived` only with a recorded reason (auditable) or marked `fixed` (removed from the blocking set). `/gsd-progress` surfaces the open + waived counts.

**Commands:** `gsd-tools windows status | list | append | waive | fixed`.

**Config:** `workflow.windows_enforce` (gate active, default `false` — opt-in enforcement). Enable with `gsd config-set workflow.windows_enforce true`. Tracking (the ledger itself, populated by the executor and by the review pipeline) is always on; only the ship gate is opt-in.

**Review findings (S10):** the code-review pipeline records every finding no fix pass took, so none leaves a review without a status. The default fix scope is Critical + Warning, so an Info is recorded `deferred` (kind `polish`, reason "not selected by fix scope (info)") and never blocks ship. A Critical or Warning the fix did not take, and a same-class site the fixer's sweep left in another file, are recorded `open` (kind `deviation`) and **do block `/gsd-ship` while `workflow.windows_enforce` is on** (default `false`). Entries come from the window review, `code-review --fix`, `phase.complete`, and the code-review `milestone:pre` step; each carries a fingerprint, so a finding is recorded once. To clear a blocking one: fix it (`windows fixed <id>`, or a later fix pass closes it) or accept it with a reason (`windows waive <id> "<reason>"`). In autonomous there is no one to ask: the ship gate stops the run with the exact list of open entries. `gsd-tools windows list [--status open,deferred|all] [--phase N] [--severity critical,warning] [--limit N]` reads entries back with their review-vocabulary `outcome` (`patched`, `backlog`, `deferred`, `wontfix`); with no filter every unresolved entry is returned, Info included, so a planner reads `--severity critical,warning`.

**Backward compatibility:** A project with no `.planning/WINDOWS.md` reports `open_count: 0` and ships cleanly; the gate only activates once windows are recorded.

**Milestone attribution (#4487):** each entry carries a `milestone` field, stamped at record time from the workstream's resolved milestone version (STATE.md `milestone:` frontmatter, or the ROADMAP.md in-progress marker as a fallback). Phase numbers are unique only within one active `phases/` directory — `milestone complete` frees them for reuse — so this is what lets an entry be attributed to the milestone it was actually recorded under, even after that milestone is archived and its phase numbers reused. `null` when no milestone could be resolved, including every entry recorded before this field existed.

**Configuration:** `graphify.graph_path`
