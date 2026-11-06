**A Critical the fix left is a blocker, and it goes through `handle_blocker`** — the signal file, the `## Needs Human` / `## Deferred Items` record, the released hold and the STOPPED banner all live there; do not stop on your own.

Reached when `gsd_run review critical-left --phase-dir "${PHASE_DIR}" --raw` printed a count above 0 after `code-review --fix --auto` (the iteration cap, or a fixer that wrote no report). Go to handle_blocker with:

- **description:** `{N} Critical left; run: gsd_run review critical-left --phase-dir ${PHASE_DIR}`
- **options:** `Skip this phase|Stop` — pass `--options "Skip this phase|Stop"` to `state signal-waiting` and present only options 2 and 3. **Never offer "Fix and retry"**: re-running discuss, plan or execute does not re-run the review or the fix, so it cannot clear a Critical the fixer already failed on.

Both options then run handle_blocker unchanged: clear the signal (`gsd_run state signal-resume`), "Skip this phase" appends the phase to `## Deferred Items` with the description as its reason, "Stop" releases the hold (`gsd_run query auto-chain clear --owner autonomous`) and prints the STOPPED banner.
