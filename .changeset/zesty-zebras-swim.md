---
type: Added
pr: 0
---
init plan-phase and init phase-op report discuss_bypass, read from the files: an (INSERTED) phase with no CONTEXT.md and no DISCUSSION-LOG.md, or a CONTEXT.md with neither a DISCUSSION-LOG.md nor a generating stamp. plan-phase routes it back to discuss-phase; insert-phase and add-phase now point at discuss-phase, and smart discuss stamps its CONTEXT.md.
