---
type: Fixed
pr: 0
---
autonomous no longer skips discuss for a phase whose CONTEXT.md was written by hand (no DISCUSSION-LOG.md, no generating stamp): it runs smart discuss with the file's decisions as the proposed answers, and discuss is never delegated to a subagent that cannot ask.
