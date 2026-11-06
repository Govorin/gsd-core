**A wave review adds to the phase-end review, never replaces it.** The `execute:post` review still runs after the last wave, over the whole phase (`--whole-phase`), with its `--fix --auto` chain in autonomous and its `REVIEW-DISPOSITION.md` ledger; the wave review only reads each wave's own diff while it is fresh.

**Before** dispatching the wave's `code-review` step, fingerprint the phase's REVIEW.md (`<padded phase>-REVIEW.md` itself, never a glob: a sibling such as `05-EVAL-REVIEW.md` is a different review). The content is compared, not a commit: with `commit_docs: false` or an ignored `.planning/` the review is never committed, and a commit comparison would read every review as "nothing written".

```bash
# gsd-handoff:begin wave-review-before
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
PADDED_PHASE=${PADDED_PHASE:-$(basename "${PHASE_DIR}" | sed 's/-.*//')}
_wr_sum() { if command -v cksum >/dev/null 2>&1; then cksum; elif command -v shasum >/dev/null 2>&1; then shasum -a 256; elif command -v md5 >/dev/null 2>&1; then md5; else echo no-hash-tool; fi; }
if [ -f "${PHASE_DIR}/${PADDED_PHASE}-REVIEW.md" ]; then _wr_sum < "${PHASE_DIR}/${PADDED_PHASE}-REVIEW.md" > "$_GSD_HANDOFF/wave-review-before"; else echo none > "$_GSD_HANDOFF/wave-review-before"; fi
# gsd-handoff:end wave-review-before
```

**After** the review, decide whether there is a fresh review to fix:

```bash
# gsd-handoff:begin wave-review-after
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"
PADDED_PHASE=${PADDED_PHASE:-$(basename "${PHASE_DIR}" | sed 's/-.*//')}
_wr_sum() { if command -v cksum >/dev/null 2>&1; then cksum; elif command -v shasum >/dev/null 2>&1; then shasum -a 256; elif command -v md5 >/dev/null 2>&1; then md5; else echo no-hash-tool; fi; }
WAVE_REVIEW_FILE="${PHASE_DIR}/${PADDED_PHASE}-REVIEW.md"
WAVE_REVIEW_BEFORE=$(cat "$_GSD_HANDOFF/wave-review-before" 2>/dev/null)
if [ ! -s "$WAVE_REVIEW_FILE" ]; then WAVE_FIX=skip-empty
elif [ -z "$WAVE_REVIEW_BEFORE" ] || [ "$WAVE_REVIEW_BEFORE" = no-hash-tool ]; then
  WAVE_FIX=skip-unknown; echo "WARNING: no fingerprint of REVIEW.md from before the review (before block skipped, or no cksum/shasum/md5 in PATH) - not fixing a review that may be stale" >&2
elif [ "$(_wr_sum < "$WAVE_REVIEW_FILE")" = "$WAVE_REVIEW_BEFORE" ]; then WAVE_FIX=skip-unchanged
else WAVE_FIX=fix; fi
echo "WAVE_FIX=${WAVE_FIX}"
# gsd-handoff:end wave-review-after
```

`skip-empty` (no REVIEW.md, or an empty one), `skip-unchanged` (the review wrote nothing: an empty scope, or it failed) and `skip-unknown` (no fingerprint from before; say so) mean there is no fresh review to fix: REVIEW.md is absent, a PAST review whose findings were already fixed or are on the ledger, or of unknown age — do not fix it, skip the rest. On `fix`, read REVIEW.md's frontmatter; with critical or warning findings fix them now, before step 5.8 and before the next wave starts:

```
Skill(skill="gsd-code-review", args="${PHASE_NUMBER} --fix")
```

The wave that introduced a defect repairs it while its diff is in scope, instead of the next wave building on it. A single `--fix` pass, not the `--auto` loop: the phase-end review re-checks the whole phase. A failed or skipped fix is non-blocking, like everything at this point.
