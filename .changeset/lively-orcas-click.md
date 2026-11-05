---
type: Fixed
pr: 0
---
plan-checker now runs the ADR-22 source-grounding pass on every plan-phase check (new Dimension 13), not only in the optional cross-AI loop; the pass has one shared definition (references/plan-source-grounding.md), a missing symbol at the grep rung is an acknowledgement rather than a mandatory revision, and the checker no longer forbids checking that cited code exists.
