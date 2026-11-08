/**
 * `gsd_run check mn-contract-freeze` — the wave-post gate of the `contract-first` capability (F1): a file
 * of an approved contract plan changed after the approval, with no amendment that is a decision.
 *
 * The contract plan's `files_modified` (minus its `contract_open` stubs) are frozen at the commit stamped
 * in `contract_approved`; the executors of the other plans fill the contract in, they do not edit it. The
 * analysis is `analyzeContractFreeze` (src/contract-first.cts), the one `verify contract-freeze` prints.
 *
 * A phase with no contract plan, or whose contract plans are not approved yet, passes with nothing to say:
 * a project that never adopted contract-first hears nothing. A git that cannot compare the approval with
 * HEAD is could-not-look (the gate's `onError`), never a pass.
 */

import { gateUnreadable, gateVerdict } from './gate-verdict.cjs';
import type { GateResult, GateVerdict } from './gate-verdict.cjs';
import { MN_GATE_STATUS, mnPayload, mnPhaseCliArg, withMnPhase } from './gate-mn-support.cjs';
import type { MnGateInput } from './gate-mn-support.cjs';
import { analyzeContractFreeze, describeFreezeFindings } from './contract-first.cjs';

const VERB = 'mn-contract-freeze';

// This gate's verdicts, built here so its failing arms are visible in its own file to the
// positive-control lint (#5204); gate-mn-support owns the payload shape.
function mnPass(message: string, details: Record<string, unknown> = {}): GateVerdict {
  return gateVerdict('pass', false, mnPayload(MN_GATE_STATUS.PASS, message, details));
}
function mnFinding(message: string, details: Record<string, unknown> = {}): GateVerdict {
  return gateVerdict('block', true, mnPayload(MN_GATE_STATUS.FINDING, message, details));
}
function mnUnreadable(message: string, details: Record<string, unknown> = {}): GateVerdict {
  return gateUnreadable(true, mnPayload(MN_GATE_STATUS.UNRESOLVABLE, message, details));
}

/** `gsd_run check mn-contract-freeze <phase>` */
export function evaluateMnContractFreeze(input: MnGateInput): GateResult {
  return withMnPhase(VERB, input, ({ phaseDir, phaseArg }) => {
    const result = analyzeContractFreeze(input.projectDir, phaseDir);
    if (result.unreadable !== null) return mnUnreadable(`${VERB}: ${result.unreadable}`, { phaseDir });
    const details = { phaseDir, checked_plans: result.checked_plans, findings: result.findings };
    if (result.findings.length === 0) return mnPass('', details);
    return mnFinding(describeFreezeFindings(result.findings, mnPhaseCliArg(phaseArg)), details);
  });
}
