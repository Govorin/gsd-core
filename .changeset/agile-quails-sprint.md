---
type: Added
pr: 0
---
The planner and plan-checker now read the cross-phase register (open WINDOWS.md entries) and the phase's deferred review findings: every carried finding needs a row in the plan's Carried Findings table, a fixing task or a reasoned deferral, and plan-checker flags a missing row (Critical is a blocker). One shared reference defines the reads, so the planned dedicated register read replaces a single step.
