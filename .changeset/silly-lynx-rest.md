---
type: Fixed
pr: 0
---
execute-plan and quick-batch now name instruction_files_block in their init extraction lists, so the substitution in the executor prompt no longer relies on the model guessing the field; the fixer and the compact reviewer limit their 'do not load full AGENTS.md' rule to AGENTS.md files found in skills.
