---
type: Changed
pr: 0
---
With workflow.windows_enforce on (default off), /gsd-ship now also blocks on the findings the review pipeline records as open: a Critical or Warning no fix pass took, and a same-class site the fixer left in another file. Info is recorded deferred and never blocks. Clear an entry with windows fixed or windows waive with a reason. In autonomous the gate stops the run with the list of open entries. windows list gains --severity and --limit.
