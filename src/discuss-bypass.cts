/**
 * Discuss-bypass signal (I1 + I2).
 *
 * A phase can reach planning without anyone having discussed it: `phase insert` leaves a Goal
 * placeholder and points at plan-phase, and an orchestrator that skips discuss can hand-write
 * CONTEXT.md. Downstream, the planner and checker take a hand-written CONTEXT.md for the owner's
 * decisions. The act of skipping leaves no trace except in the files, so the files are read:
 *
 *   - `inserted-without-discuss` — the ROADMAP heading carries `(INSERTED)` and the phase has
 *     neither CONTEXT.md nor DISCUSSION-LOG.md. (The old `inserted_placeholder` guess — a Goal
 *     placeholder — did not fire when the orchestrator filled Goal and Requirements by hand
 *     right after `phase insert`.)
 *   - `context-without-log` — CONTEXT.md exists, DISCUSSION-LOG.md does not, and CONTEXT.md
 *     names no generating path. Every shipped writer other than discuss-phase (PRD express, ADR
 *     ingest, skip_discuss, smart discuss) stamps `**Source:**` or `**Mode:**`; discuss-phase
 *     writes the log. A CONTEXT.md with neither was written by hand.
 *
 * The signal is advice with a route (`discuss-phase`), never a block: fix-up phases legitimately
 * plan without a discussion. It is silent where skipping is not a bypass: `workflow.skip_discuss` is the
 * owner's standing choice to skip, and a phase that already has PLAN files is being re-planned (gap
 * closure, reviews, revision) — discussing it now would overwrite decisions its plans already carry.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseId = require('./phase-id.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');

const { scopeToPhase } = phaseId;
const { findContextMdIn } = planningWorkspace;

export const DISCUSS_BYPASS_KIND = Object.freeze({
  INSERTED_WITHOUT_DISCUSS: 'inserted-without-discuss',
  CONTEXT_WITHOUT_LOG: 'context-without-log',
} as const);

export type DiscussBypassKind = (typeof DISCUSS_BYPASS_KIND)[keyof typeof DISCUSS_BYPASS_KIND];

export interface DiscussBypass {
  kind: DiscussBypassKind;
  /** The step that closes the gap. Always discuss-phase: the signal never proposes skipping it. */
  route: 'discuss-phase';
  reason: string;
}

export interface DiscussBypassInput {
  /** The ROADMAP heading text of the phase (the part after `Phase N:`), or null when unknown. */
  phaseHeading: string | null;
  /** The phase directory's file names, already scoped to the phase. */
  files: readonly string[];
  /** CONTEXT.md text, or null when there is no CONTEXT.md. */
  contextText: string | null;
  /** `workflow.skip_discuss` — the owner chose to skip discuss; not a bypass. */
  skipDiscuss?: boolean;
  /** The phase already has PLAN files: it is being re-planned, not entering planning. */
  hasPlans?: boolean;
}

const INSERTED_RE = /\(INSERTED\)/i;
const DISCUSSION_LOG_RE = /(^|-)DISCUSSION-LOG\.md$/;
/** `**Source:**` / `**Mode:**` at the start of a line: the stamp every generating path writes. */
const PROVENANCE_RE = /^\*\*(?:Source|Mode):\*\*/m;

/** Pure: decide the signal from the facts. */
export function detectDiscussBypass(input: DiscussBypassInput): DiscussBypass | null {
  if (input.skipDiscuss === true || input.hasPlans === true) return null;
  const hasLog = input.files.some((f) => DISCUSSION_LOG_RE.test(f));
  const hasContext = input.contextText !== null;

  if (INSERTED_RE.test(input.phaseHeading ?? '') && !hasContext && !hasLog) {
    return {
      kind: DISCUSS_BYPASS_KIND.INSERTED_WITHOUT_DISCUSS,
      route: 'discuss-phase',
      reason: 'inserted phase with no CONTEXT.md and no DISCUSSION-LOG.md',
    };
  }
  if (hasContext && !hasLog && !PROVENANCE_RE.test(input.contextText as string)) {
    return {
      kind: DISCUSS_BYPASS_KIND.CONTEXT_WITHOUT_LOG,
      route: 'discuss-phase',
      reason: 'CONTEXT.md has no DISCUSSION-LOG.md and names no generating path (**Source:** / **Mode:**) — written by hand',
    };
  }
  return null;
}

/** Read the phase directory and decide. A phase with no directory has no files: only the inserted rule can fire. */
export function discussBypassFacts(
  phaseDirAbs: string | null,
  phaseHeading: string | null,
  opts: { skipDiscuss?: boolean; hasPlans?: boolean } = {},
): DiscussBypass | null {
  let files: string[] = [];
  let contextText: string | null = null;
  if (phaseDirAbs) {
    try {
      files = scopeToPhase(fs.readdirSync(phaseDirAbs), path.basename(phaseDirAbs));
      const contextFile = findContextMdIn(files);
      if (contextFile) contextText = fs.readFileSync(path.join(phaseDirAbs, contextFile), 'utf8');
    } catch {
      // An unreadable phase directory is reported by the init payload's own context_read_error;
      // a signal built from files that could not be read would be a guess.
      return null;
    }
  }
  return detectDiscussBypass({ phaseHeading, files, contextText, ...opts });
}
