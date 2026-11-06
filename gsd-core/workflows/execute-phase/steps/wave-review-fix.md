**A wave review adds to the phase-end review, never replaces it.** The `execute:post` review still runs after the last wave, over the whole phase (`--whole-phase`), with its `--fix --auto` chain in autonomous and its `REVIEW-DISPOSITION.md` ledger; the wave review only reads each wave's own diff while it is fresh.

**Before** dispatching the wave's `code-review` step, note which commit last touched the phase's REVIEW.md:

```bash
# gsd-handoff:begin wave-review-before
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
git log -1 --format=%H -- "${PHASE_DIR}"/*-REVIEW.md > "$_GSD_HANDOFF/wave-review-before" 2>/dev/null || : > "$_GSD_HANDOFF/wave-review-before"
# gsd-handoff:end wave-review-before
```

**After** the review, read the same commit again. When it is unchanged the review wrote nothing (an empty scope, or it failed): REVIEW.md is a PAST review whose findings were already fixed or are on the ledger, so do not fix it again — skip the rest. When it moved, read its frontmatter; with critical or warning findings fix them now, before step 5.8 and before the next wave starts:

```
Skill(skill="gsd-code-review", args="${PHASE_NUMBER} --fix")
```

The wave that introduced a defect repairs it while its diff is in scope, instead of the next wave building on it. A single `--fix` pass, not the `--auto` loop: the phase-end review re-checks the whole phase. A failed or skipped fix is non-blocking, like everything at this point.
