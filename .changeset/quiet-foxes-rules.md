---
type: Added
pr: 0
---
**Project rules by ID** — a project keeps its rules in a registry (`rules_registry`, default `.plans/rules-registry/merged.json`; per rule `id`, `text`, `why`, `exceptions`, `scope`, `enforcement`, `ratchet`). A plan names the judgement rules a task can break with `<rules>ID, ID</rules>` (at most 8 per task, `verify plan-structure` rejects 9); `query agent-skills gsd-executor --plan <PLAN.md>` appends their text word for word with the reason and exceptions, and the SUMMARY answers by ID (`rules: {ID: followed | n/a | "deviated: why"}`), which `verify-summary` requires. `gsd-tools rules validate|list|show` reads the registry; `retro` reads the same file through the same resolver. No registry, no change.
