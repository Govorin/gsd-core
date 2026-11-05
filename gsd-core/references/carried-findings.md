# Carried findings — what a phase's plans must account for

A finding that an earlier review or window deferred does not stop existing because the phase that
promised it was planned without it. In asgard F-01 and F-02 were promised into the next batch and lost: the
planner never read the register, the checker never asked, and the executor was never told. This reference is
the one place that says what the planner and `gsd-plan-checker` read, and how a plan answers it. Both run it on
every `plan-phase`, manual or under `/gsd:autonomous` — there is no command to remember.

## What is read

Two sources, both existing records (load the `gsd_run` resolver first, as the agent already does):

1. **The cross-phase register.** `gsd_run windows status --raw` prints `{ ok, ledger: { entries: [...] } }`.
   Keep entries with `status: "open"`. Window reviews record their surviving Critical/Warning findings here as
   `kind: "deviation"` (`review window-deferred`); the executor records stubs, skipped tests and unmet truths.
   Entries of this phase and of earlier phases both count — `phase` on a window entry is the window's name, not
   a phase number, so do not filter on it. Show at most 25, newest first.
2. **This phase's review disposition.** `${PHASE_DIR}/*-REVIEW-DISPOSITION.md`, when it exists: rows
   `| CR-01 | critical | open | … |` whose disposition is `open` or `deferred`. (Written at `execute:post`
   only, so it exists when a phase is re-planned — gap closure — not on a first plan.)

Nothing found in either is the normal case; say so in one line and move on.

> **Expected extension (line C).** The register will gain a dedicated read — entries scoped to the phase that
> was promised them, with the promising phase named — and a CLI command for it. When it lands, replace the
> `windows status` filter in step 1 with that command; the rest of this file does not change. Until then the
> reads above are the whole contract.

## How a plan answers

The planner puts a `## Carried Findings` table in the affected PLAN.md, one row per finding, in the shape the
Review Dispositions Ledger already uses (`gsd-core/references/planner-reviews.md`):

```markdown
## Carried Findings

| Finding | Source | How handled |
|---------|--------|-------------|
| #4 stub in src/scene.rs:112 | WINDOWS.md | Plan 02, Task 3: replaced with the real node walk |
| CR-02 token not rotated | 03-REVIEW-DISPOSITION.md | Deferred to Phase 5: needs the new session store |
```

Every row ends in a task that fixes it, or a deferral with a reason and where it goes. A finding no plan names is
not handled — silence is the failure this reference exists to end.

## How the checker holds it

`gsd-plan-checker` reads the same two sources and checks the plans' tables: a finding with no row is a WARNING
(`dimension: review_incorporation`), a **Critical** finding with no row is a BLOCKER. A deferral with no reason,
or a "fixed by" row whose task does not touch the finding's file, is a WARNING. The checker never decides whether
a deferral is right — the owner does; it only requires that the choice be written down.
