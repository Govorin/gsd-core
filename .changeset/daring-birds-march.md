---
type: Fixed
pr: 0
---
discuss_bypass stays silent when workflow.skip_discuss is true (the owner chose to skip) and when the phase already has PLAN files (re-planning), so autonomous no longer overwrites a hand-written CONTEXT.md with the skip_discuss minimal context or re-discusses a planned phase.
