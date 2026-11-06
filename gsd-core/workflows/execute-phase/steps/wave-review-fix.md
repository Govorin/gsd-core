**A wave review adds to the phase-end review, never replaces it.** The `execute:post` review still runs after the last wave, over the whole phase (`--whole-phase`), with its `--fix --auto` chain in autonomous and its `REVIEW-DISPOSITION.md` ledger; the wave review only reads each wave's own diff while it is fresh.

**Before** dispatching the wave's `code-review` step, fingerprint the phase's REVIEW.md. The content is compared, not a commit: with `commit_docs: false` or an ignored `.planning/` the review is never committed, and a commit comparison would read every review as "nothing written".

```bash
# gsd-handoff:begin wave-review-before
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
cat "${PHASE_DIR}"/*-REVIEW.md 2>/dev/null | cksum > "$_GSD_HANDOFF/wave-review-before"
# gsd-handoff:end wave-review-before
```

**After** the review, decide whether there is a fresh review to fix:

```bash
# gsd-handoff:begin wave-review-after
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"
WAVE_REVIEW_TEXT=$(cat "${PHASE_DIR}"/*-REVIEW.md 2>/dev/null)
WAVE_REVIEW_BEFORE=$(cat "$_GSD_HANDOFF/wave-review-before" 2>/dev/null)
WAVE_REVIEW_AFTER=$(cat "${PHASE_DIR}"/*-REVIEW.md 2>/dev/null | cksum)
if [ -z "$WAVE_REVIEW_TEXT" ]; then WAVE_FIX=skip-empty
elif [ "$WAVE_REVIEW_AFTER" = "$WAVE_REVIEW_BEFORE" ]; then WAVE_FIX=skip-unchanged
else WAVE_FIX=fix; fi
echo "WAVE_FIX=${WAVE_FIX}"
# gsd-handoff:end wave-review-after
```

`skip-empty` (no REVIEW.md, or an empty one) and `skip-unchanged` (the review wrote nothing: an empty scope, or it failed) mean REVIEW.md is absent or a PAST review whose findings were already fixed or are on the ledger — do not fix it, skip the rest. On `fix`, read REVIEW.md's frontmatter; with critical or warning findings fix them now, before step 5.8 and before the next wave starts:

```
Skill(skill="gsd-code-review", args="${PHASE_NUMBER} --fix")
```

The wave that introduced a defect repairs it while its diff is in scope, instead of the next wave building on it. A single `--fix` pass, not the `--auto` loop: the phase-end review re-checks the whole phase. A failed or skipped fix is non-blocking, like everything at this point.
