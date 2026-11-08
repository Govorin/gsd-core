# Planner: project rules by ID (`<rules>`)

Applies only when the project keeps a rules registry (config `rules_registry`, else
`.plans/rules-registry/merged.json`). `gsd_run rules validate` says whether it exists; without one,
skip this file — a plan that names rule IDs then gets a `verify plan-structure` warning and nothing
is delivered.

## What goes in a task

- **Judgement rules only.** `gsd_run rules list --files <the task's files>` prints the registry's
  `semantic` rules that apply there (ID, strength, text). A rule a linter or a test already enforces
  is not listed and does not belong in the task: the check speaks for itself.
- **Per task, `<rules>ID, ID</rules>` inside the `<task>` — at most 8.** Name the rules that task can
  actually break; a longer list is not read, and `verify plan-structure` rejects it. A plan-wide rule
  goes once in frontmatter `rules: [ID]` (also at most 8).
- **IDs, never prose.** Do not paraphrase or copy a rule into the action. The executor's prompt
  carries the registry's own text, with its reason and its exceptions, word for word, and the
  SUMMARY answers by ID (`rules: {ID: followed | n/a | "deviated: why"}`); `verify-summary` fails a
  SUMMARY that skips one.
- Take IDs only from `rules list` / the registry. An ID the registry does not know is a warning
  and is not delivered.

## Why reasons and exceptions matter

A rule without its reason is applied by the shape of nearby code, and the shape is wrong exactly at
the rule's exception. `gsd_run rules show <ID>` prints what the executor will read, including
`why: not recorded` / `exceptions: not recorded` when the registry never wrote them down. If a rule
you need shows that, say so in the plan's objective instead of guessing either one; the owner
completes the registry (`gsd_run rules validate` counts the gaps).
