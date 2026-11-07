---
type: Added
pr: 0
---
**The config advisor applies its advice itself** — `gsd-tools config-advise --apply` runs at the start of plan-phase, execute-phase and every autonomous phase: it switches on the knobs the project's artifacts ask for (per-wave review, verify gates, chunked planning, live-DOM UAT, spec-phase) in a commit of its own, prints one line with the way back, and remembers an owner who switched one off (`advisor.applied`, `advisor.declined`; `config-advise --decline <rule>`). New signals: a phase with 8 plan summaries and no REVIEW.md, a UI-SPEC with a DOM framework, two gaps_found phases without a SPEC.md.
