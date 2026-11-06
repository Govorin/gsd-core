# Assumptions Log gate — what closes a risky `[ASSUMED]` row

The one definition read by `gsd-planner` (which closes rows) and `gsd-plan-checker` Dimension 11 (which holds
the plans to it). RESEARCH.md's `## Assumptions Log` lists every `[ASSUMED]` claim; a plan must not quietly
stand on a claim that would cost real rework if wrong.

## 1. The row's risk

Read the **first token** of the `Risk if Wrong` cell (case-insensitive, leading punctuation and emphasis marks
skipped, ending at the first space or punctuation). The vocabulary below is the whole grammar; the three
expressions are the executable form of it (`tests/assumptions-log-contract.test.cjs` runs them on real log
formats):

```
low:    /^[^\p{L}\p{N}]*(?:low|none|нет|низк\p{L}*)(?![\p{L}\p{N}])/iu
medium: /^[^\p{L}\p{N}]*(?:medium|med|сред\p{L}*)(?![\p{L}\p{N}])/iu
high:   /^[^\p{L}\p{N}]*(?:high|высок\p{L}*)(?![\p{L}\p{N}])/iu
```

So `low. reversible — …`, `Medium: one task`, `низкий`, `высокий` and `none` all parse. Try `low`, then `medium`, then
`high`. A cell whose first token is in none of them (an empty cell, or old free text such as `If the plan instead…`)
counts as **`high`, defaulted**. A defaulted `high` is a conservative reading, not a finding: it can only matter if a
task actually cites the row (section 2), and it is never matched by key terms. Only `low` rows are exempt from
everything below.

## 2. When a task "stands on" a row

- its `<action>` cites the row's A-id (`A3`) — always; or
- the row is an **explicit** `high` (token `high`/`высок…`, not defaulted) and the `<action>` names the row's symbol
  or key terms (the thing the claim is about).

A row no task stands on is not closed and not a finding: the checker reports only rows that tasks stand on.
Archived logs (`.planning/milestones/*-phases/…`, shipped phases) are not read: they describe finished work.

## 3. What closes a row

Before the first task that stands on it, one of:

1. an earlier **spike** task (section 4) that probes the claim; or
2. acceptance the **owner** recorded — in CONTEXT.md, in the row, or as an answered `owner_question`. Never the
   planner's own acceptance, and never a `checkpoint:human-verify` for a non-package claim (it would stop an
   unattended run for something a probe can settle).

The checker's finding is a BLOCKER only for a row that is **not `low`**, that a task **stands on**, and that neither
closes.

## 4. The spike task

A spike is `type="auto"`, named `Spike: A{n} {claim}`. It runs the cheapest real probe of the claim (a command, a
call, a measurement). Its `<acceptance_criteria>` assert the expected observation as an exit code, so a refuted
claim fails the task and the tasks after it do not run. It creates nothing: `<files>` is `none` (or a throwaway probe
script in a temp location), and plan-checker Dimension 2 does not require files of a `Spike:` task. The executor
pastes the probe's output verbatim under `## Spike results` in the plan's SUMMARY — that is where the result is
recorded.

## 5. Packages are not closed by a spike

For an `[ASSUMED]` or `[SUS]` package the `checkpoint:human-verify` task with `gate="blocking-human"` is the owner's
decision, and `gsd-core/references/checkpoints.md` says it is never bypassed and stops for a human in auto mode too.
That stays true under `/gsd:autonomous` and `--auto`: the run stops at the checkpoint, and a package that the
owner has not accepted is not installed. A registry check may only **add** a stop (`SUS`/`SLOP`); no script, spike or
registry result replaces the human. A package row is closed by its checkpoint only, and a spike never closes it.
