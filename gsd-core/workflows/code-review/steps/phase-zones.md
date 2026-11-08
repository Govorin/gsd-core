<step name="phase_zones">
A phase review is built from the window review's parts (F2, CR-1): correctness per zone of at most 40 files (`code_review.window_max_files_per_batch`), the standards lens always, then the refuter. One agent per report, each in a fresh context, in parallel. The composed `<NN>-REVIEW.md` has the frontmatter every phase-review consumer reads, carries `unit: phase` and no `tip`/`base`: it is never window coverage, so the milestone gate (ADR-5208 §10) still asks for a real window review.

**Split** (run by `spawn_reviewer` before its Agent call). `review phase-zones` writes `${PHASE_DIR}/${PADDED_PHASE}-REVIEW-parts/zones.json` and prints one `label<TAB>lens<TAB>report path` line per report; a correctness report's `files` are in `zones.json`.

```bash
ZONES_LIST="${PHASE_DIR}/.review-scope.txt"
printf '%s\n' "${REVIEW_FILES[@]}" > "$ZONES_LIST"
gsd_run review phase-zones --phase-dir "${PHASE_DIR}" --files-from "$ZONES_LIST" --depth "${REVIEW_DEPTH}" --raw || exit $?
rm -f "$ZONES_LIST"
PARTS_DIR="${PHASE_DIR}/${PADDED_PHASE}-REVIEW-parts"
```

**Standards lens** — spawn it in the same message as the correctness agents. It reads every file of `zones.json` and writes its own report:

```
Agent(subagent_type="gsd-standards-reviewer", model="{resolved model}", prompt="
<config>
lens: standards
review_path: {standards report path}
base: ${DIFF_BASE}
files:
{every file of zones.json, one '  - path' line each}
</config>

Phase review, standards lens: the files above, as they are now (cumulative change: git diff ${DIFF_BASE} -- <file>). Write findings to {standards report path}. Do NOT commit, do NOT spawn agents.
${INSTRUCTION_FILES_BLOCK}
${AGENT_SKILLS_REVIEWER}")
```

A lens agent that fails is not retried: its report stays missing and `phase-compose` names it — the review is then `incomplete`, never `clean`.

**Verify and compose** (after every agent returned). When a written report holds a `### CR-`/`WR-`/`IN-`/`BL-` finding, spawn `gsd-finding-refuter` in review mode exactly as `steps/window-scope.md` step 4 (`<mode>review</mode>`, the report paths, `base: ${DIFF_BASE}`, `tip: HEAD`) and write what it returns, verbatim, to `${PARTS_DIR}/REFUTATION.md`; without it every finding is `unverified`. Then:

```bash
gsd_run review phase-compose --phase-dir "${PHASE_DIR}" || exit $?
```

This writes `${REVIEW_PATH}`; continue at `commit_review`, which also commits `${PARTS_DIR}` when `commit_docs` is on.
</step>
