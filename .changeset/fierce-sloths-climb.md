---
type: Fixed
pr: 0
---
Smart discuss now reads a phase's existing hand-written CONTEXT.md and proposes its decisions as the answers (keeping D-NN ids, deferred ideas and refs) instead of overwriting it, the infrastructure shortcut never replaces an existing file, and the plan-phase discuss-bypass step records an inserted phase's 'plan without discussion' choice in a stamped CONTEXT.md so it is not asked again.
