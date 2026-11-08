---
type: Added
pr: 0
---
**Config advisor switches contract-first on** — the new `contract_first` rule fires for a project with a `ports` or `dtos` directory or a story file (within 9 levels, `node_modules` and build output skipped) and writes `workflow.contract_first` together with `workflow.architecture_design`, whose DESIGN.md says which phase needs a contract, at a phase or milestone start, in a commit of its own. A project that set either key to `false` keeps it off.
