# Config advisor: apply at a phase or milestone start

Run once, right after the workflow's init call and before any other work. The owner does not have
to remember which knobs exist: the advisor reads this project's own `.planning/` signals and
switches on the ones they ask for. Same in the manual path and in `/gsd:autonomous`; never a question.

```bash
ADVISED=$(gsd_run config-advise --apply --json 2>/dev/null) || ADVISED=""
```

Read `ADVISED` in-context (an `@file:` pointer is read first; no `jq` pipeline). It is `{applied, newly_declined, line, commit, instructions}`.

- `instructions` is not null: print it as one line too. It says that CLAUDE.md / AGENTS.md / `.planning` docs name paths, scripts or symbols that are not there, are stale or oversized; advisory, proofs in `gsd_run validate instructions`. Never a question, never a stop.

- `line` is not null: print it as one line (in `response_language` when set) — what was enabled, why, and the command that rolls it back.
- `commit` is not null: commit it on its own, never inside a phase commit:
  `gsd_run commit "<commit.message>" --files .planning/config.json` (the path in `commit.files`).
- An empty or failing result is silent and non-blocking: advice never stops a phase.

The owner's refusal is remembered. A knob the advisor enabled and the owner later switched off is
recorded in `advisor.declined` and never enabled again. To refuse one up front:
`gsd_run config-advise --decline <rule>` (`plan_chunked`, `code_review_point`, `verify_gates`,
`live_dom_uat`, `spec_phase`).

The commit lands on the branch the workflow is on. `config.json` carries no phase token, so
`git.branching_strategy: phase|milestone` does not switch branches for it: in autonomous that is the
branch the run stands on, which is where the phase it enables knobs for will be built.
