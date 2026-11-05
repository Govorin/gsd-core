# Plan source-grounding pass (ADR-22)

The one definition of the pass that verifies every existing symbol and path a plan relies on against the
project source, before approval — catching a hallucinated symbol at review time instead of execution time.
Read by `gsd-plan-checker` (Dimension 13, on every `plan-phase` check) and by
`workflows/plan-review-convergence.md` (the cross-AI loop). Gate: `plan_review.source_grounding`
(default on); when it is `false`, skip the pass.

## The pass

1. **Enumerate cited symbols.** List every referenced symbol by kind, quoting the plan line for each (coverage must be auditable): decorators (`@name`), classes/methods (`Class.method`), functions (`module.function`), CLI flags (`--name`), file paths, dataclass/struct fields.
2. **Exclude new artifacts.** Do NOT verify symbols the plan declares under its "Artifacts this phase produces" section — those are created by this phase, not references to existing code.
3. **Resolve each remaining symbol** using the effective authority adapter (resolved deterministically — see step 4a):
   - `grep` — ripgrep / Read the source; confirm the name appears as a real declaration.
   - `intel` — consult `.planning/intel/API-SURFACE.md` / `api-map.json` (only when `intel.enabled`).
   Record one verdict per symbol: **VERIFIED** (quote `file:line`), **MISSING** (adapter can check this language/kind and the symbol is absent), **AMBIGUOUS** (multiple candidates), or **UNCHECKABLE** (adapter cannot analyze this language/kind — e.g. non-JS under `intel`, or any signature under `grep`). Never treat UNCHECKABLE as verified or missing.
4a. **Resolve effective authority** (deterministic — replaces manual `intel.enabled` reasoning):
   ```bash
   EFFECTIVE_AUTHORITY=$(gsd_run drift-guard authority --raw)
   ```
4. **Severity & gating** — classify each symbol's verdict using the seam (do not apply the table manually):
   ```bash
   # For each symbol, e.g.:
   RESULT=$(gsd_run drift-guard severity --status <verdict> --authority "$EFFECTIVE_AUTHORITY")
   # $RESULT is JSON: {"severity":"…","hardBlock":true|false}
   ```
   - `hardBlock: true` (HIGH at authority `lsp`/`scip`) — stops the review cycle immediately; do not proceed until the plan author resolves the missing symbol.
   - `hardBlock: false`, severity `needs-acknowledgement` — plan proceeds only if the author confirms the symbol is genuinely new or dynamically resolved, and that acknowledgement is recorded.
   - `AMBIGUOUS` → MEDIUM. `UNCHECKABLE` → INFO.
   - Signature mismatches cannot be asserted under `grep`/`intel`; report the signature as UNCHECKABLE.
5. **Coverage block.** List every UNCHECKABLE/skipped symbol and why — a clean review must never silently mean "nothing was checked." In `plan-review-convergence` it is a "Verification coverage" section appended to `REVIEWS.md`; in `gsd-plan-checker` it closes the returned verdict.

## What the grep rung can and cannot close

At authority `grep` the pass proves that a **name** appears as a declaration. It does not prove a signature, a
field's type, or the shape of a port (PG-L02 — the checker cannot see that a plan's mock of a port has the
wrong shape). Those are UNCHECKABLE and must be listed as such, never reported VERIFIED. At `grep`/`intel`
authority a MISSING symbol is `needs-acknowledgement`, not a mandatory revision: the author states that the
symbol is new (and adds it under "Artifacts this phase produces") or dynamically resolved.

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
