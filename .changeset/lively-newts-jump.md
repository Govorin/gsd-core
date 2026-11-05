---
type: Fixed
pr: 0
---
The isolation guard now refuses a gsd-executor dispatch whose prompt names two or more plans (distinct `[gsd:dispatch … plan=…]` markers or distinct `.planning/**/<n>-PLAN.md` paths), reason code multiple_plans: one executor executes one plan. The `description` is free text and is never read, so quick, quick-batch and audit-fix dispatches that quote plans there or in prose pass (pinned by tests that replay their prompt shapes). Known boundary, accepted: a dispatch that names its plans by number only ("plans 23-29") carries no marker or path and is not caught; the hook is a tripwire for the observed batching, not a parser of intent.
