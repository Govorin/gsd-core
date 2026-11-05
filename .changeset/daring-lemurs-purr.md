---
type: Added
pr: 0
---
The post-merge gate of every wave now runs the project's own lint (Step C): the command is workflow.verify_gates.lint, read by the new read-only verify lint-command verb and never guessed; a project that names no lint check gets a visible warning and the step is skipped. A lint failure is recorded as a wave failure like a build or test failure.
