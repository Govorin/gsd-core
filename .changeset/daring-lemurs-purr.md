---
type: Added
pr: 0
---
The post-merge gate of every wave now runs the project's own lint (Step C): the command is workflow.verify_gates.lint, read by the new read-only verify lint-command verb (exit 0 configured, 66 no lint check, 69 unreadable roster) and never guessed; a project that names no lint check gets a visible warning and the step is skipped. A lint failure is reported but is not counted as a wave test failure.
