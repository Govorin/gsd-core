# Plan source-grounding pass (ADR-22)

The one definition of the pass that verifies every existing symbol and path a plan relies on against the
project source, before approval — catching a hallucinated symbol at review time instead of execution time.
Read by `gsd-plan-checker` (Dimension 13, on every `plan-phase` check) and by
`workflows/plan-review-convergence.md` (the cross-AI loop). Gate: `plan_review.source_grounding`
(default on, absent = on): read it with
`gsd_run query config-get plan_review.source_grounding --raw 2>/dev/null || echo true` — the key is absent in most
projects and a bare `config-get` exits 1 then, which must never read as "off". When it is `false`, skip the pass.

## The pass

1. **Enumerate cited symbols.** List every referenced symbol by kind, quoting the plan line for each (coverage must be auditable): decorators (`@name`), classes/methods (`Class.method`), functions (`module.function`), CLI flags (`--name`), file paths, dataclass/struct fields.
2. **Exclude new artifacts.** Do NOT verify symbols the plan declares under its "Artifacts this phase produces" section — those are created by this phase, not references to existing code. A bullet there of the form `- dynamic: <symbol> — <how it resolves>` declares an existing symbol the grep rung cannot see (dispatch, re-export, generated code); it is excluded the same way.
3. **Resolve each remaining symbol** using the effective authority adapter (resolved deterministically — see step 4a):
   - `grep` — ripgrep / Read the source; confirm the name appears as a real declaration.
   - `intel` — consult `.planning/intel/API-SURFACE.md` / `api-map.json` (only when `intel.enabled`).
   Record one verdict per symbol: **VERIFIED** (quote `file:line`), **MISSING** (adapter can check this language/kind and the symbol is absent), **AMBIGUOUS** (multiple candidates), or **UNCHECKABLE** (adapter cannot analyze this language/kind — e.g. non-JS under `intel`, or any signature under `grep`). Never treat UNCHECKABLE as verified or missing.
4a. **Resolve effective authority** (deterministic — replaces manual `intel.enabled` reasoning):
   ```bash
   EFFECTIVE_AUTHORITY=$(gsd_run drift-guard authority --raw)
   ```
4. **Severity & gating** — classify with the seam (do not apply the table manually), and call it **only for MISSING and
   AMBIGUOUS** — VERIFIED is `none` and UNCHECKABLE is INFO by definition, so a call for them is wasted:
   ```bash
   # For each MISSING / AMBIGUOUS symbol, e.g.:
   RESULT=$(gsd_run drift-guard severity --status <verdict> --authority "$EFFECTIVE_AUTHORITY")
   # $RESULT is JSON: {"severity":"…","hardBlock":true|false}
   ```
   - `hardBlock: true` (HIGH at authority `lsp`/`scip`) — stops the review cycle immediately; do not proceed until the plan author resolves the missing symbol.
   - `hardBlock: false`, severity `needs-acknowledgement` — the plan proceeds. The author's acknowledgement (the symbol is genuinely new, or dynamically resolved) is recorded **in the plan**: under "Artifacts this phase produces" as the new symbol, or as a `- dynamic: …` bullet (step 2). A symbol recorded there is excluded on the next pass, so the advisory does not repeat; until then it stays an advisory.
   - `AMBIGUOUS` → MEDIUM. `UNCHECKABLE` → INFO.
   - Signature mismatches cannot be asserted under `grep`/`intel`; report the signature as UNCHECKABLE.
5. **Coverage block.** List every UNCHECKABLE/skipped symbol and why, and every `- dynamic:` symbol with the reason the plan gave (an excluded symbol must leave a trace — at `lsp`/`scip` authority a bare exclusion would be a bypass with none) — a clean review must never silently mean "nothing was checked." In `plan-review-convergence` it is a "Verification coverage" section appended to `REVIEWS.md`; in `gsd-plan-checker` it closes the returned verdict.

## Scope of one pass

- **Which symbols.** On a first check, every symbol the plan relies on (below). On a re-check after a revision — the
  prompt says the planner re-ran — only those on tasks the revision touched (the planner's reported changes, or
  the diff of the PLAN files since the previous check); verdicts for untouched tasks stand, except symbols an
  earlier pass left unchecked over the cap (next bullet). Resolve each unique
  symbol once per pass.
- **Cap and carry-over.** At most 60 symbols per pass. The checker is a fresh agent every iteration and remembers
  nothing, so the remainder is carried by a **file**, `${PHASE_DIR}/.grounding-unchecked`, through one command:

  ```bash
  printf '%s\n' "${SYMBOLS[@]}" | gsd_run drift-guard queue --file "${PHASE_DIR}/.grounding-unchecked" --raw
  # → { "check": [≤60 symbols to resolve now], "remaining": [...], "unchecked": N }
  ```

  Pipe in the symbols this pass wants (order of priority: `<read_first>` paths, **Import** symbols from PATTERNS.md,
  `<interfaces>` signatures, files a task modifies, the rest — only those of the touched tasks on a re-check). The
  command puts what earlier passes left over **first**, then these, resolves the first 60 into `check`, and writes
  the rest back to the file (removing the file when nothing is left). Resolve exactly `check`; list the `remaining`
  symbols in the coverage block as UNCHECKABLE ("over cap" — never silently dropped, never reported VERIFIED) and state
  `unchecked` in the verdict. A symbol past the cap is therefore delayed to a later pass, not exempt; the count falls
  by up to 60 each pass until it is zero.

## What the grep rung can and cannot close

At authority `grep` the pass proves that a **name** appears as a declaration. It does not prove a signature, a
field's type, or the shape of a port (PG-L02 — the checker cannot see that a plan's mock of a port has the
wrong shape). Those are UNCHECKABLE and must be listed as such, never reported VERIFIED.

At `grep`/`intel` authority a MISSING symbol is `needs-acknowledgement`, which ADR-22 fixes as an acknowledgement and
not a block (the rung produces false positives on dispatch, re-exports and generated code). So **at the default
authority nothing in this pass blocks a plan or forces a revision**; it surfaces the symbol so the author states
that it is new or dynamic, and a missing `<read_first>` path is visible, not enforced. The tiers that do block
(HIGH, `hardBlock`) exist only for authority `lsp`/`scip`, which this release does not ship. Tightening that
(for example making a missing `<read_first>` file a WARNING) would change a locked ADR-22 sub-decision and is
not done here.

## Reporting from `gsd-plan-checker` (Dimension 13)

The checker has three severities, so the pass's classes map to them:

| `drift-guard severity` | Checker severity | Consequence |
|---|---|---|
| `HIGH` (`hardBlock: true`) | BLOCKER | revision required |
| `MEDIUM` (AMBIGUOUS) | WARNING | revision recommended |
| `needs-acknowledgement`, `INFO` | INFO | advisory; shown before the final status, never forces a revision |

Emit one issue per MISSING / AMBIGUOUS symbol: `dimension: source_grounding`, `required_property: "Every existing
symbol the plan relies on resolves in the current tree"`, `description` naming the symbol, the plan line that
cites it and the verdict, `fix_hint` — one route (confirm it is new and declare it, or correct the name).

Symbols to enumerate for the checker are the ones the plan **relies on**: `<read_first>` paths, `<interfaces>`
signatures, the **Import** symbols PATTERNS.md names, and existing files under `<files>`/`files_modified` that a
task modifies. A file a task creates is an artifact, not a reference.
