---
type: Added
pr: 0
---
The post-merge lint gate (Step C) is bounded by the new workflow.lint_gate_timeout (seconds, default 300; a timeout is a visible non-blocking warning). A lint failure is reported with its own wording and is deliberately not written to the wave-failure handoff file, so it neither feeds the step 5.8 test-failure escalation nor holds back plan tracking in 5.7: a project carrying lint debt is not told its tests are failing. Documented in docs/CLI-TOOLS.md and docs/CONFIGURATION.md.
