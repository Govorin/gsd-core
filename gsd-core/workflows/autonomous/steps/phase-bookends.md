**Phase bookends** — run at the START of every phase (before 3a) and again at the END of every phase (the iterate step). Neither asks a question or stops the run (D1: phases are not blocked by the owner's list).

**Start only — config advisor.** Read and follow `gsd-core/references/config-advise-apply.md`: it switches on the knobs this project's artifacts ask for and prints one line. It is the same call the manual path makes at the start of plan-phase and execute-phase, so an autonomous run gets the same configuration a manual one would.

**Start and end — owner debt.** One line of what is waiting on the owner:

```bash
OWNER_DEBT=$(gsd_run query audit-uat --pick summary.owner_debt.line 2>/dev/null) || OWNER_DEBT=""
```

If `OWNER_DEBT` is empty or `null`, print nothing. Otherwise print `◆ Owner debt: ${OWNER_DEBT}` (in `response_language` when set) and go on. The items are the `device` and `owner-decision` entries of VERIFICATION `human_verification:` (and open UAT rows); `automatable` ones are gaps of their phase and are not counted. They are collected on the owner's list and gate the close of the milestone, not the next phase. Full table: `/gsd:progress` (Verification Debt).
