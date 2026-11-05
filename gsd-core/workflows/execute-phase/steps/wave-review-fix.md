**A wave review adds to the phase-end review, never replaces it.** The `execute:post` review still runs after the last wave, with its `--fix --auto` chain in autonomous and its `REVIEW-DISPOSITION.md` ledger; the wave review only reads each wave's own diff while it is fresh.

After the wave's `code-review` step, read REVIEW.md's frontmatter. When it reports critical or warning findings, fix them now, before step 5.8 and before the next wave starts:

```
Skill(skill="gsd-code-review", args="${PHASE_NUMBER} --fix")
```

The wave that introduced a defect repairs it while its diff is in scope, instead of the next wave building on it. A single `--fix` pass, not the `--auto` loop: the phase-end review re-checks. A failed or skipped fix is non-blocking, like everything at this point.
