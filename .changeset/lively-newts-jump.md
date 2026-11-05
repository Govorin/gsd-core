---
type: Fixed
pr: 0
---
The isolation guard now refuses a gsd-executor dispatch that names two or more plans (distinct dispatch markers or distinct *-PLAN.md files), reason code multiple_plans: one executor executes one plan. Quick, quick-batch, audit-fix and execute-plan dispatch shapes are unaffected.
