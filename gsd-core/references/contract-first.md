# Contract first

Read by plan-phase §7.85, by execute-phase's partial-wave step and by autonomous's contract-wait step,
and only while the `contract-first` capability is active (`workflow.contract_first`). The state is the
CLI's (`src/contract-first.cts`); this file says what to do in each state. The manual path and
`/gsd-autonomous` walk the same states in the same order: they differ only in who decides.

A phase whose DESIGN.md `## Contracts` declares a signature that crosses a plan boundary gets ONE plan of
`type: contract` (wave 0), executed and gated before the other plans are planned. The planner of those
plans then reads compiled code in HEAD, not prose about it. A phase that declares none is unchanged
(`state: none`).

## The loop (plan-phase §7.85)

```bash
AUTO_CHAIN=$(gsd_run query check auto-mode --pick auto_chain_active 2>/dev/null); AUTO_CHAIN="${AUTO_CHAIN:-false}"
gsd_run verify contract-need --phase "${PHASE_NUMBER}" --raw
```

Read `state`, do its row, read the state again. Skip the loop on `--gaps` and `--reviews` (replanning what exists). Stop at `none` or `done` and go on to step 8.

| state | meaning | do |
|---|---|---|
| `none` | nothing crosses a plan boundary | go on |
| `plan` | DESIGN.md declares a signature, no contract plan | spawn `gsd-planner` for the CONTRACT PLAN only (below) |
| `execute` | the contract plan has no SUMMARY | `Skill(skill="gsd-execute-phase", args="${PHASE_NUMBER} --wave 0 --no-transition ${IN_AUTONOMOUS}")`; `${IN_AUTONOMOUS}` is `--in-autonomous` when it was passed to plan-phase. Execute-phase stops after the contract wave (its partial-wave step) |
| `gate` | no gate record, or the contract files changed since it | `gsd_run verify contract-gate --phase "${PHASE_NUMBER}" --raw` |
| `revise` | the record says the typecheck is not green, or the contract tests are not red | one fix pass: `gsd-executor` on the contract plan with `reason` as the defect, then `gate` again. After two passes stop: manual, ask; autonomous, `handle_blocker` |
| `approve` | gate good, no decision | Decision below |
| `amend` | a decision rejected it | change the files, `gate`, then `--decision amend` |
| `done` | approved | go on |

Commit the plan files a verb rewrote (`gsd_run query commit "docs(${PADDED_PHASE}): contract <state>" --files <files from the answer>`).

## The contract plan

Only forms, no behaviour: branded ids and enums, DTOs, ports with their error contracts, fakes, red contract
tests (error code, status, response shape), and for UI an empty story per state. Frontmatter:

```yaml
type: contract
wave: 0
contract_class: internal   # external when a consumer lives outside the repo: a DTO or event that leaves
                           # the process, a public route, a database schema. Absent counts as external.
files_modified: [...]      # every file; these are frozen once approved
contract_open: [...]       # stubs the executors fill (fakes, stories); not frozen
```

Symbols come from DESIGN.md `## Contracts`: import what the project already has before declaring a
shape. A shape the contract lacks later is an amendment, not a new type in an ordinary plan. The gate
commands are `contract.gate.typecheck` (else the `typecheck` check of `workflow.verify_gates`) and
`contract.gate.tests`; `contract.paths` names the layers a contract plan may touch and
`contract.external_paths` the ones that make a plan external.

## Decision

`gsd_run verify contract-decide --phase "${PHASE_NUMBER}" --decision approve|reject|amend|defer --by owner|agent [--reason "..."]`

- **Manual** (`AUTO_CHAIN` false): show the contract files' diff since the contract plan's first commit and
  ask: approve, reject with a reason, or change. Approve is `--by owner`; reject is `--decision reject`.
- **Autonomous** (`AUTO_CHAIN` true), `class: internal`: run `gsd-standards-reviewer` (lens `standards`,
  `review_path` `${PHASE_DIR}/${PADDED_PHASE}-CONTRACT-REVIEW.md`, `tip` HEAD, `base` the parent of the first
  commit `gsd_run check evaluation-scope --plan "${PHASE_NUMBER}-00" --commits-only --raw` lists, `prepass`
  `{"files": [the plan's files_modified]}`), then `gsd-finding-refuter` (mode `review`) on its report. No
  upheld finding: `--decision approve --by agent`. Otherwise `--decision reject --by agent --reason` with the
  upheld findings, and the state is `amend`. The approval is a label, not the owner's decision: it is on the
  owner's list and the milestone does not close until the owner confirms or rejects it.
- **Autonomous**, `class: external`: do not decide (`--by agent` is refused). The phase waits in the owner's
  list (`audit-uat` `owner_debt`, shown by `progress` and `next`). End plan-phase printing the line
  `CONTRACT AWAITING OWNER`; autonomous continues with a phase that does not depend on this one.
- The owner clears the list with `--decision approve --by owner` (confirms an agent approval too),
  `reject --reason`, or `defer --reason`. `phase complete` refuses a phase whose contract plan has no
  approval or was rejected.

## After the approval

Plan the rest of the phase against HEAD. Every ordinary plan lists the contract plan in `depends_on` (so it lands in wave 1 or later). The planner cites the contract's symbols in `<interfaces>` and `<read_first>`. The files of the contract plan are frozen: `check mn-contract-freeze` runs after every wave
(`execute:wave:post`) and blocks a change since the approval. An executor that needs a different shape does
not edit the file: it stops with deviation `contract_amendment` and its reason; run `gate`, then
`--decision amend --by owner|agent --reason` (an external contract: the owner; it needs a gate record with a green typecheck taken after the change). More amendments than about
three in ten phases means the contract is written too early.
