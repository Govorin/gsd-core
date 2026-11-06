# Carried findings — what a phase's plans must account for

A finding that an earlier review or window deferred does not stop existing because the phase that
promised it was planned without it. In asgard F-01 and F-02 were promised into the next batch and lost: the
planner never read the register, the checker never asked, and the executor was never told. This reference is
the one place that says what the planner and `gsd-plan-checker` read, and how a plan answers it. Both run it on
every `plan-phase`, manual or under `/gsd:autonomous` — there is no command to remember.

## What is read

Two sources, both existing records (load the `gsd_run` resolver first, as the agent already does):

1. **The cross-phase register** (`.planning/WINDOWS.md`). Window reviews record their surviving Critical/Warning
   findings here (`kind: deviation`, via `review window-deferred`); the executor records stubs, skipped tests and
   unmet truths. Keep an entry only if **all** hold: it is unresolved (`open`, or `deferred` once the register has
   that status), it belongs to the **current milestone** (`milestone` equals the `current_milestone` that `windows status`
   prints — the writer's own resolution, STATE.md first and ROADMAP fallback; never compare against another source
   such as `init.milestone-op`, which resolves differently and silently empties the list when they disagree), and `kind` is not `lint-warning` (lint noise is not a promise). Show at most 25, newest first.
   Two cases are not silent skips: when `current_milestone` is null nothing can be compared, so the milestone
   filter is not applied; and an entry whose own `milestone` is null (recorded when STATE.md had no `milestone:`
   field) but whose `phase` is this phase is kept and graded INFO "milestone unknown" — it may be a promise of this
   phase, and dropping it unseen is the failure this reference exists to end.
   An entry's `phase` is this phase's number for entries the executor recorded and a window's name for window
   reviews, so compare it to this phase's number after normalisation (below) and treat any other value as "not this phase" (below).
2. **This phase's review disposition.** `${PHASE_DIR}/*-REVIEW-DISPOSITION.md`, when it exists: rows
   `| CR-01 | critical | open | … |` whose disposition is `open` or `deferred`. (Written at `execute:post`
   only, so it exists when a phase is re-planned — gap closure — not on a first plan.)

Nothing found in either is the normal case; say so in one line and move on.

### The read command — the one step that is replaced when line C merges

**Today** (`windows status` exists on every base):

```bash
gsd_run windows status --raw    # { ok, ledger: { entries: [{ id, kind, phase, file, line, description, status, milestone, … }] } }
```

filter the entries yourself by the rule above. Entries carry no severity, so only REVIEW-DISPOSITION rows can be
Critical.

**After the register format of line C is merged** (not on this base — do not call it before): one read replaces the
command and the hand filter —

```bash
gsd_run windows list --status open,deferred --severity critical,warning --raw   # { ok, count, entries: [{ id, phase, kind, severity, fingerprint, file, line, description, status, outcome, reason, milestone }] }
```

(`--status all` to include resolved; unresolved are the default). `--severity critical,warning` is what carries into
plans: Info entries stay in the register, including `deferred` ones, and are not dragged into a plan. `phase` is stored as it was
recorded (`03` and `3` can both occur), so never compare it as a string: compare the two after the same
normalisation (`normalizePhaseName` — zero-pad the integer part, so `3` and `03` are one phase, `3.1` and `03.1` too), or
let the command do it with `--phase <N>`, whose own normalisation is the one that counts. Then keep the
milestone and `kind != lint-warning` filters, which `windows list` does not apply for you (take the current
milestone from `windows status`'s `current_milestone`, the writer's resolver, not a third source), and read **Critical from the entry's own `severity`** as well as
from disposition rows. A `deferred` entry carries a `reason`; the fingerprint `wr:<10hex>` is how a plan row names
it. Nothing else in this file changes.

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

`gsd-plan-checker` reads the same two sources and checks the plans' tables:

| Finding without a row | Checker severity |
|---|---|
| A **Critical** REVIEW-DISPOSITION row of this phase (or, with line C, a register entry whose `severity` is `critical` and whose `phase` is this phase) | BLOCKER |
| Any other open entry or row of this phase | WARNING (`dimension: review_incorporation`) |
| An entry of **another phase** or window, or a `deferred` entry that already carries its `reason` | INFO |
| A `deferred` entry with **no** reason | INFO, naming the register line to fix |
| An entry of this phase whose `milestone` is null | INFO "milestone unknown" |

Only a finding of *this* phase can force a revision: a WARNING for something the planner of this phase never saw
would loop the revision cycle (up to 3 iterations) on a row it cannot honestly answer. The checker also
flags a deferral row with no reason, or a "fixed by" row whose task does not touch the finding's file, as WARNING. It never decides whether a
deferral is right — the owner does; it only requires that the choice be written down.
