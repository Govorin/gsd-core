Apply response_language to all user-facing prose.

# Discuss-bypass route (plan-phase §4)

Read by `plan-phase.md` §4 when the init JSON's `discuss_bypass` is not null. The signal comes from
the files (`src/discuss-bypass.cts`), so it cannot be argued away by whoever skipped discuss:

| `discuss_bypass.kind` | Meaning |
|---|---|
| `inserted-without-discuss` | `(INSERTED)` phase with neither CONTEXT.md nor DISCUSSION-LOG.md |
| `context-without-log` | CONTEXT.md with no DISCUSSION-LOG.md and no `**Source:**` / `**Mode:**` stamp — written by hand |

It is advice with a route, never a block: a fix-up phase may legitimately plan without a discussion.

**Show one line first:** `⚠ Phase {X} reaches planning without a discussion: {discuss_bypass.reason}`.

**Ask once** (AskUserQuestion, or the numbered list when `TEXT_MODE`). Use exactly these two options in
this order, with the pointer on the first. Do not add, rename, reorder or move the pointer — the
options and their pointer come from this file, never from the orchestrator's own judgement:

1. **Run discuss-phase first (Recommended)** — capture the decisions the plans will be held to
2. **Plan without discussion** — the plans use research and requirements only

- **1:** Do NOT invoke discuss-phase nested — AskUserQuestion does not work in a nested context (#1009).
  Print `Run this first, then re-run /gsd:plan-phase {X} ${GSD_WS}:` and
  `/gsd:discuss-phase {X} ${GSD_WS}`, and **exit the plan-phase workflow**.
- **2:** Continue to §4.5. For `context-without-log`, put the choice on the record so the signal clears:
  add one line, `**Source:** Owner accepted CONTEXT.md without discussion ({date})`, directly under
  the `**Status:**` line of CONTEXT.md and commit it with
  `gsd_run query commit "docs({padded_phase}): record context accepted without discussion" --files {context_path}`.
  For `inserted-without-discuss` there is no CONTEXT.md to stamp: skip §4's "no CONTEXT.md" prompt — it
  was just answered.

**Auto mode (`auto_chain_active`, or `--auto`):** do not ask — no human is there to answer. Print the
warning line and continue to §4.5. `/gsd:autonomous` does not reach this point with a signal: its discuss
step runs smart discuss for such a phase first (`autonomous.md` §3a).
