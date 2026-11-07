---
type: Fixed
pr: 0
---
The instruction-file block now reaches every executor and reviewer spawn point that has an init: execute-phase and execute-plan executors, quick and quick-batch executors, the quick reviewer, audit-fix, the code-review-fix fixer and re-review, and the window review lenses (init code-review needs no phase). init quick and init quick-batch serve instruction_files_block too. Agents that get no block read ./CLAUDE.md and say so in their report. Not covered: planner and researcher prompts in quick-batch and plan-phase, which still name ./CLAUDE.md.
