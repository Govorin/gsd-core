---
type: Added
pr: 0
---
**Plan refresh before each wave** — the `drift` capability registers `verify plan-refresh` at `execute:wave:pre` (on by default, `workflow.plan_refresh`): the next wave's `<read_first>` paths and `<interfaces>` names are resolved against HEAD, minus what the plans themselves create, and an unresolved reference is printed as an ADR-22 `needs-acknowledgement` advisory naming the plan and the reference. It runs in `/gsd-execute-phase` and in `/gsd-autonomous` alike (the latter runs the former) and never blocks the wave.
