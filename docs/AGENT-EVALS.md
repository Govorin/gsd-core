# Agent meta-review pilot (F9)

A manual pilot that measures whether `gsd-verifier`, `gsd-code-reviewer` and `gsd-plan-checker`
catch the defects that previously slipped past them, and which sections of their prompts carry
that ability. It exists because the three agents sit at their size caps: every added byte has to
be paid for by a cut, and a cut needs evidence that the removed text was not doing work.

This is an eval harness, not shipped runtime surface. It never edits `agents/*.md` and is not part
of `npm test` (a live run costs money).

## What is here

| Piece | Path |
|---|---|
| Case library (selection, anchors, grading, ablation, summary) | `scripts/agent-eval-lib.cjs` |
| Case builder, deterministic from a seed | `scripts/build-agent-eval-cases.cjs` |
| Runner and CLI (dry and external-command adapters) | `scripts/eval-agents.cjs` |
| Live adapter for `claude -p` | `scripts/eval-agent-claude.cjs` |
| Committed cases, 15 per agent | `tests/evals/<agent>/*.json`, `manifest.json` |
| Tests (no model calls) | `tests/agent-eval.test.cjs` |

## The cases

Source: the 229 recorded leaks of the November 2026 usage review (`merged-leaks.json`, field `id`).
Each agent is scoped by the leak's `should_catch`:

| Agent | `should_catch` |
|---|---|
| `gsd-verifier` | `verify` |
| `gsd-code-reviewer` | `phase-review`, `wave-review` |
| `gsd-plan-checker` | `plan-check` |

Window-review lens agents are out of scope for the pilot.

Per agent: **10 leak cases** (the agent must report the defect) and **5 clean controls** (the unit
after the fix, where the defect must not be reported; this measures noise). Selection prefers P1
then P2, leaks with evidence, defects over approaches, and spreads across projects. Projects are
split once, by seeded hash: about 40% are **held out** (`split: "holdout"`), so a prompt change is
judged on repositories it was not tuned on. Leak cases take about 40% from held-out projects and
the controls prefer them; a short pool is never padded (`gsd-plan-checker` has no held-out clean
control with seed 1).

A case holds the leak text as `expect.finding`, a list of **anchors** (requirement ids, code
identifiers and paths pulled from the leak) and the fixture reference (`fixture.evidence`, the
commits and files the leak was proved from). Grading is deterministic: the report passes if it
mentions at least `anchor_min` anchors, case-insensitively. A leak case passes when flagged, a
clean control passes when not flagged. A case without anchors can only be graded by a judge
(`--judge-cmd`); otherwise it is counted as ungraded.

Anchor matching is a coarse proxy. It can pass a report that names an anchor while calling it fine,
and miss a report that states the fact in other words. Read the transcripts of every miss before
trusting a number, and use a narrow judge ("does the report name this fact?") for the final call.

### Rebuilding the cases

```bash
node scripts/build-agent-eval-cases.cjs \
  --leaks /path/to/merged-leaks.json --seed 1            # rewrite tests/evals
node scripts/build-agent-eval-cases.cjs \
  --leaks /path/to/merged-leaks.json --seed 1 --check    # exit 1 on drift
```

The committed files were built with seed 1.

## Fixtures: the manual part

The builder cannot recreate the repository state a leak happened in. Each case has
`fixture.materialized: false`. To run it live, check out the pre-fix state (leak cases) or the
post-fix state (clean controls) from `fixture.evidence`, then map the case id to the checkout:

```json
{ "verifier.clean.GYL-L27": { "path": "/abs/path/to/checkout-before-fix" } }
```

Cases without a mapping are skipped and reported as `skipped`. Estimate 15 to 30 minutes per case.

## Running

Pipeline check, free and deterministic (the dry adapter finds every leak and nothing else with
`--dry-mode oracle`, nothing with `silent`, everything with `noisy`):

```bash
node scripts/eval-agents.cjs --agent gsd-verifier --ablate all --runs 3
```

Live baseline, three runs per case, with a cost ceiling counted in agent calls (the run is refused
before any call when the plan exceeds it):

```bash
node scripts/eval-agents.cjs --agent gsd-verifier --runs 3 --max-runs 45 \
  --adapter exec --agent-cmd "node scripts/eval-agent-claude.cjs" --fixtures fixtures.local.json
```

Section ablation: one extra variant per top-level `<section>` of the agent prompt, each with that
section cut out. Calls scale as cases x variants x runs; `gsd-verifier` has 11 sections, so
15 x 12 x 3 = 540 calls. Ablate a chosen few first:

```bash
node scripts/eval-agents.cjs --agent gsd-plan-checker --runs 3 --max-runs 180 \
  --ablate role,adversarial_stance,upstream_input \
  --adapter exec --agent-cmd "node scripts/eval-agent-claude.cjs" --fixtures fixtures.local.json
```

`--json` prints the full summary. The adapter contract: the runner writes
`{ agent, variant: { name, removed, prompt }, case, run, cwd }` as JSON on stdin and expects
`{ "report": "...", "tokens": 0 }` on stdout; the judge gets `{ case, report }` and answers
`{ "flagged": true }`. Commands are split on whitespace and spawned without a shell.

## Reading the summary

Per variant: `recall@1` (leaks flagged on the first run), `pass^k` (leaks flagged on every run;
stricter), `FP` (flagged share of runs on clean controls), the same recall on the held-out slice,
`skipped`, tokens. Per ablated section: bytes saved, recall delta, FP delta against the full prompt,
and `load-bearing` (recall fell or noise rose). That flag is a hypothesis: with 10 leak cases one
case moves recall by 10 points, so treat a delta below about 20 points as noise and re-run before
cutting anything.

Acceptance for a prompt change, from the pilot design: held-out recall rises, FP on controls does
not, pass^k does not fall; two iterations without improvement end the loop. Any added text must be
paid for by a cut, so the section table above is the shopping list for cuts.

## Limits of this pilot

- Live numbers have not been collected yet; the repository ships the harness, the cases and the
  dry run. The first live baseline is a manual step before the next release.
- Anchors are heuristics extracted from Russian free text; some cases rely on the judge.
- Misses may not be the prompt's fault: 135 of the 229 leaks are in the `gsd-surface` layer and
  part of them need a workflow or check change instead. Diagnose misses from transcripts before
  editing a prompt.
