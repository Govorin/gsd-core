---
type: Fixed
pr: 0
---
The isolation guard now refuses a gsd-executor dispatch whose prompt names two or more plans (distinct `[gsd:dispatch … plan=…]` markers or distinct `.planning/**/<n>-PLAN.md` paths), reason code multiple_plans: one executor executes one plan. The `description` is free text and is never read, so quick, quick-batch and audit-fix dispatches that quote plans there or in prose pass (pinned by tests that replay their prompt shapes). Known boundary, accepted: a dispatch that names its plans by number only ("plans 23-29") carries no marker or path and is not caught, and neither is a second plan named without its `.planning/` prefix ("Execute .planning/phases/03/03-01-PLAN.md and 03-02-PLAN.md"); the plan scan is a linear pass with a 1 MB text and 1 KB token bound, so a hostile prompt cannot stall the hook; the hook is a tripwire for the observed batching, not a parser of intent.
