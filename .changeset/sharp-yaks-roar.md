---
type: Added
pr: 0
---
mn-verify-gate: after each wave, the mn-undeclared-exports gate lists the exported types the phase plans added (per commit, never the range to HEAD) that their 'Artifacts this phase produces' section never declared (TC-5, invented types). Advisory by default, metric undeclared_exports counts types only (functions and constants are listed as undeclared_values); workflow.undeclared_exports_block halts the wave. Boundaries: TS/JS destructuring exports (`export const { a } = obj`) and the keys of a module.exports object are not read, a name added and removed inside one plan still counts, and with the block on the check runs twice per wave (advisory and blocking entry).
