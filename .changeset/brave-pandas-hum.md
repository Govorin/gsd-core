---
type: Fixed
pr: 0
---
Executors and reviewers now read every project instruction file, not one CLAUDE.md: init execute-phase and init code-review return instruction_files (all CLAUDE.md and AGENTS.md from the repository root down to the planning root, nested apps/*/CLAUDE.md, .claude/CLAUDE.md and claude_md_path, absolute paths built from the plan root so a worktree outside the cwd tree still gets them). The reviewer, code-fixer and standards-reviewer inherit the executor agent_skills when they have no key of their own, a violated explicit project rule is a Warning rather than Info, and REVIEW.md lists the instruction files and skills the reviewer actually opened (standards_sources).
