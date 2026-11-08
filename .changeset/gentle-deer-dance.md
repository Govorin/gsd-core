---
type: Added
pr: 0
---
**UI skills and per-task skills** — `ui.skills` / `ui.paths` load design and anti-slop skills for the executor, reviewers and fixers of tasks that touch UI files; a plan names extra skills with `skills:` / `<skills>` (`query agent-skills <agent> --plan <PLAN.md>`, run per plan by execute-phase); `gsd-tools skills doctor` reports configured skills that are not installed. A project without `ui.*` is unchanged.
