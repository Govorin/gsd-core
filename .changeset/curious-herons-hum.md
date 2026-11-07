---
type: Changed
pr: 0
---
The WINDOWS.md ledger is now per workstream: under an active workstream it lives in the workstream's planning directory, where the ship gate reads it, instead of always in the root .planning. Entries recorded earlier from a workstream session stay in the root ledger; windows status and windows list print a notice naming how many are hidden, and nothing is migrated. A review finding is identified by phase, file and normalized title, so a reworded finding is a new one; close the stale entry with windows fixed or windows waive. A critical left after the --auto cap now goes through autonomous handle_blocker with Skip and Stop only, so the signal file, the STATE record and the hold release happen.
