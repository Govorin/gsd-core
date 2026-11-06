Apply response_language to all user-facing prose.

# Owner questions (plan-phase §13b)

Read by `plan-phase.md` §13b when the checker returned entries with `dimension: owner_question`
(severity INFO — plan-checker Dimension 7: a task rests on a `discuss --auto` default in a
numeric-limit, money/integrity, environment/deploy/acceptance or cross-screen category).

An INFO entry never forces a revision, and under `/gsd:autonomous` nobody reads the §12 advisory
lines as they scroll past. So the question is written down where the owner will find it, in the same
way in the manual and the autonomous path:

1. Append each one to `${context_path}` under a `## Owner Questions` heading (create it at the end of
   the file if absent), one line per question, skipping a decision id already listed:
   `- [ ] D-NN — {the question in one sentence} — default taken: {the default} — plans relying on it: {NN-MM, …}`
   If there is no CONTEXT.md, print the lines and skip the file.
2. Commit with `gsd_run query commit "docs({padded_phase}): owner questions from plan check" --files "${context_path}"`
   when `commit_docs` is true.
3. Add one line to the step 14 status: `Owner questions: {N} — see ${context_path} ## Owner Questions`.

The questions are never answered here and never block: the plans stand on the default until the owner
changes it, and changing it is a re-plan of the plans listed.
