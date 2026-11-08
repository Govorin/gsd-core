/**
 * The fix a blocked agent is told, per gate (line N, November 2026 usage review): every gate verb
 * that can stop a step names the ACTION that clears it, as a `fix` field on the blocking payload.
 *
 * A gate's own `message` says what is wrong, in the words of the arm that found it. A message that
 * only describes ("2 files changed that no plan declared") leaves the agent to guess the remedy,
 * and the guess is often the cheapest one: delete the check, narrow its scope, accept the risk.
 * `fix` is the gate's answer to "what do I do now", one sentence, stable per verb, so it can be
 * asserted. It is attached by the check router (`attachGateFix`) to a blocking verdict that does not
 * carry its own `fix`; a gate with a more precise remedy for one arm sets `fix` itself and wins.
 *
 * `GATE_FIX` is the registry the contract test walks: every verb the router dispatches (the mn
 * gates, the router's own switch) and every `check.query` a capability registers must have an entry
 * here, so a new gate without a fix fails `tests/check-fix-contract.test.cjs`. In production a verb
 * with no entry (`gateFixFor` is null) leaves the verdict as the gate produced it: a blocked
 * verdict is never lost to a missing hint; the contract test is what keeps that case empty.
 * Pure: no I/O, no imports beyond the verdict module.
 */

import type { GateResult, GateVerdict } from './gate-verdict.cjs';
import { gateVerdict, isGateUsageFailure } from './gate-verdict.cjs';

export const GATE_FIX: Readonly<Record<string, string>> = Object.freeze({
  // ── the mn gates (src/gate-mn-dispatch.cts) ──
  'mn-plan-status': 'Set a valid `status:` in the plan frontmatter (a blocked plan also needs `blocked_reason:`, a superseded one `superseded_by:`), then re-run the gate.',
  'mn-orphan-plans': 'Give each orphan plan a SUMMARY (finish it) or mark it `status: superseded` with `superseded_by:`, or delete a plan that was never meant to run.',
  'mn-uat-open': 'Run the open manual items in the phase UAT file and record each result, or defer an item with a reason; do not ship while one is unrun.',
  'mn-blast-radius': 'Add each undeclared path to the owning PLAN.md `files_modified`, or revert the stray change; then re-run the gate.',
  'mn-contract-drift': 'Make the code match the signature the plan declares (or correct the plan when the plan was wrong), then re-run the gate.',
  'mn-migration-safety': 'Make the flagged migration reversible, or declare the irreversible operation explicitly in the plan; then re-run the gate.',
  'mn-clean-state': 'Commit or revert the uncommitted files the gate lists so the tree is clean, then re-run the gate.',
  'mn-wave-collision': 'Move one of the colliding plans to a later wave or split the shared file between them, then re-run the gate.',
  'mn-wave-solve': 'Break the dependency cycle between the plans the gate names (drop or invert one `depends_on`), then re-run the gate.',
  'mn-assertion-ratchet': 'Restore the removed assertions; if they are genuinely obsolete, say so in the plan deviation notes and re-record the baseline with `gsd_run mn assertion-baseline`.',
  'mn-mutation-spot-check': 'Add or strengthen the tests that let the mutants survive, then re-run `gsd_run verify mutation`.',
  'mn-baseline': 'Record the baseline with `gsd_run verify baseline --phase <N>` (or `--accept <why>` to start on a known red base), then re-run the gate.',
  'mn-verify-gates': 'Fix the failing check the gate names, or set `workflow.verify_gates` to the checks this project runs; then run `gsd_run verify gates --phase <N>`.',
  'mn-failure-paths': 'Add the missing failure-path tests or error handling the gate lists, then re-run the gate.',
  'mn-tool-preflight': 'Grant the tool the plan needs to the executor (`agent_tools` / the agent file) and reinstall as the gate describes, or drop the tool from the plan.',
  'mn-undeclared-exports': 'Declare each new export under "## Artifacts this phase produces" in its plan, or import the existing type instead of adding a new one.',
  'mn-contract-freeze': 'Revert the change to the frozen contract file, or re-approve the contract with `gsd_run verify contract-decide` before changing it.',
  'mn-requirements-review': 'Revise the requirement the critical finding is about, or accept the risk with a written reason in the journal; then re-run the gate.',
  // ── the router's own switch (src/check-command-router.cts) ──
  'api-coverage-verify-pre': 'Produce COVERAGE.md listing every capability of the external API as INTEGRATE or OPT-OUT with a reason (consolidate duplicates into one file), then re-run the gate.',
  'architecture-diagrams': 'Correct each identifier the DESIGN.md diagram names that the code does not declare and the design does not introduce (`gsd_run diagrams check` lists them), then re-run the gate.',
  'auto-mode':'Nothing blocks here: read `auto_chain_active` from the payload; run `gsd_run check auto-mode` again after the autonomous run starts or stops.',
  'decision-coverage-plan': 'Make the plans cover each locked decision the gate lists (add a task that implements it, or cite it in the plan), then re-run the gate.',
  'decision-coverage-verify': 'Implement or explicitly defer each decision the gate lists as uncovered; advisory, it does not stop verification.',
  'evaluation-scope': 'Pass a phase, plan or quick id that has commits (`--phase N`, `--plan P-N` or `--quick ID`) so the scope can be resolved.',
  'gap-analysis-plan-post': 'Add a plan task for each uncovered requirement the gate lists, or mark it out of scope in the roadmap; advisory.',
  'milestone-review': 'Run `/gsd-code-review --since` over the unreviewed commits and fix, refute or accept each Critical finding with a reason, then re-run the gate.',
  'predicate': 'Satisfy the condition the predicate names in its message, then re-run the gate; do not edit the capability predicate to pass it.',
  'prohibition-enforcement': 'Wire the mechanical check (node test or lint rule) for the prohibition so it fails first and passes after the fix, then re-run the gate.',
  'tdd-red-evidence': 'Re-run the target test to record an intentional RED failure before writing the GREEN code, then re-run the gate.',
  'tdd-review-checkpoint': 'Restore the test/feat/refactor commit sequence the gate names for each `type: tdd` plan; advisory.',
  'ui-plan-gate': 'Run `/gsd-ui-phase` to produce the phase UI-SPEC.md before planning the frontend work, then re-run the gate.',
  'ui-safety-gate': 'Bring the UI files the gate lists into line with the phase UI-SPEC.md, or update the spec if the change is intended.',
  'verify-command-paths': 'Correct each `<automated>` verify command whose path does not exist, or create the file it points to.',
  'verify-failure-directions': 'Add a `<fails_when>` to each `<automated>` verify command the gate lists, stating when it must fail.',
  'verify-schema-drift': 'Run the database push command for the schema change (the gate names it), or set `GSD_SKIP_SCHEMA_CHECK=true` only when no push is needed.',
  'verify-codebase-drift': 'Run `/gsd-map-codebase` to refresh STRUCTURE.md; advisory, it does not block.',
  'verify-context-drift': 'Regenerate the stale upstream artifact the gate names (research, patterns, validation or spec) from the current CONTEXT.md.',
});

/** The fix for a gate verb, or null when none is registered (production: never lose a verdict to a missing hint). */
export function gateFixFor(verb: string): string | null {
  return Object.prototype.hasOwnProperty.call(GATE_FIX, verb) ? (GATE_FIX[verb] ?? null) : null;
}

/** Does this verdict stop a step: its own `block` decision, whatever the outcome that carried it. */
export function isBlockingVerdict(result: GateResult): result is GateVerdict {
  return !isGateUsageFailure(result) && result.block === true;
}

/**
 * `result` with the gate's `fix` appended to its payload when it blocks and names no fix of its
 * own. A passing, advisory or non-blocking verdict is returned unchanged (same object), so no
 * output a gate already produced moves; the key is appended last, so no existing key moves either.
 */
export function attachGateFix(verb: string, result: GateVerdict): GateVerdict;
export function attachGateFix(verb: string, result: GateResult): GateResult;
export function attachGateFix(verb: string, result: GateResult): GateResult {
  if (!isBlockingVerdict(result)) return result;
  if (typeof result.payload['fix'] === 'string' && result.payload['fix'] !== '') return result;
  const fix = gateFixFor(verb);
  if (fix === null) return result;
  return gateVerdict(result.outcome, result.block, { ...result.payload, fix });
}
