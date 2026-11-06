/**
 * Deferred Verification — the STATE.md record of a phase closed with its manual
 * items open (`phase complete <N> --defer-human "<reason>"`, autonomous's
 * `human_needed` arm) or with its gaps deferred (autonomous's gaps arm).
 *
 * The verification report stays `human_needed` / `passed_unattested` /
 * `gaps_found`: the owner (`readVerificationStatus`) never calls such a phase
 * passed, and the milestone close holds the items through `audit-open`. This
 * table is the disclosure record, and autonomous reads it as the "skip this
 * phase on re-entry" map — so a write must never lose a row.
 *
 * Pure string-in / string-out, Node built-ins only. Rows are read cell by cell
 * (`splitTableRow`): a ragged row — the three-cell shape autonomous used to
 * write — is migrated positionally (Phase, State, Resume, Reason), never dropped.
 *
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/deferred-verification.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { collectSection, replaceSection } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { escapeCell, splitTableRow, isDelimiterRow } from './markdown-table.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspaceMod = require('./planning-workspace.cjs');
const { planningDir } = planningWorkspaceMod;
import { parseNamedArgsOrExit } from './command-arg-projection.cjs';
import { platformReadSync, platformWriteSync } from './shell-command-projection.cjs';

/** The `State` cells autonomous writes (workflows/autonomous.md, Deferred Verification table). */
const DEFERRED_HUMAN_STATE = 'verification_deferred_human';
const DEFERRED_GAPS_STATE = 'verification_deferred_gaps';

const DEFERRED_SECTION_HEADING = 'Deferred Verification';
const COLUMNS = ['Phase', 'State', 'Resume', 'Reason'] as const;

interface DeferredVerificationRow {
  phase: string;
  state: string;
  resume: string;
  reason: string;
}

/** `02` and `2` name the same phase; `2.1` stays distinct from `2`. */
function phaseKey(phase: string): string {
  return phase.trim().replace(/^0+(?=\d)/, '');
}

function renderTable(rows: readonly DeferredVerificationRow[]): string {
  const cells = (r: DeferredVerificationRow): string =>
    `| ${[r.phase, r.state, r.resume, r.reason].map((c) => escapeCell(c === '' ? '—' : c)).join(' | ')} |`;
  return [
    `| ${COLUMNS.join(' | ')} |`,
    `|${COLUMNS.map((c) => '-'.repeat(c.length + 2)).join('|')}|`,
    ...rows.map(cells),
  ].join('\n');
}

/** One body line of the table → a row, positionally; `null` for the header and the delimiter. */
function rowOf(line: string, index: number): DeferredVerificationRow | null {
  const cells = splitTableRow(line);
  if (index === 0 || isDelimiterRow(cells)) return null;
  return {
    phase: cells[0] ?? '',
    state: cells[1] ?? DEFERRED_HUMAN_STATE,
    resume: cells[2] ?? '',
    reason: cells[3] ?? '—',
  };
}

/**
 * Add (or replace, by phase) one row of STATE.md's `## Deferred Verification`
 * table. Existing rows are read line by line and keep their order; a row with
 * fewer than four cells gets `—` as its reason. A table written before the
 * `Reason` column existed is migrated the same way. The section is created at
 * the end of the file when absent. Every other byte of STATE.md stays untouched.
 */
function recordDeferredVerification(
  stateContent: string,
  entry: { phase: string; reason: string; state?: string; resume?: string },
): string {
  const row: DeferredVerificationRow = {
    phase: entry.phase,
    state: entry.state ?? DEFERRED_HUMAN_STATE,
    resume: entry.resume ?? `/gsd:verify-work ${entry.phase}`,
    reason: entry.reason,
  };
  const section = collectSection(stateContent, (h: HeadingToken) => h.text.trim() === DEFERRED_SECTION_HEADING);

  if (!section) {
    const eol = /\r\n/.test(stateContent) ? '\r\n' : '\n';
    const lead = stateContent.length === 0 || stateContent.endsWith('\n') ? '' : eol;
    return `${stateContent}${lead}${eol}## ${DEFERRED_SECTION_HEADING}${eol}${eol}${renderTable([row]).split('\n').join(eol)}${eol}`;
  }

  const eol = /\r\n/.test(section.body) ? '\r\n' : '\n';
  const lines = section.body.split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim().startsWith('|'));
  const existing: DeferredVerificationRow[] = [];
  let tableEnd = first;
  if (first !== -1) {
    while (tableEnd + 1 < lines.length && lines[tableEnd + 1].trim().startsWith('|')) tableEnd++;
    lines.slice(first, tableEnd + 1).forEach((line, i) => {
      const r = rowOf(line, i);
      if (r) existing.push(r);
    });
  }
  const table = renderTable([...existing.filter((r) => phaseKey(r.phase) !== phaseKey(row.phase)), row]).split('\n');
  const newLines = first === -1
    ? [...lines.filter((l, i) => i < lines.length - 1 || l.trim() !== ''), '', ...table, '']
    : [...lines.slice(0, first), ...table, ...lines.slice(tableEnd + 1)];
  return replaceSection(stateContent, section, newLines.join(eol));
}

/**
 * Remove the `## Deferred Verification` section (heading, table and any prose under it) and return
 * it, so `milestone complete` can archive it with the milestone: a deferral names a phase NUMBER,
 * and the next milestone may reuse those numbers (`--reset-phase-numbers`).
 */
function takeDeferredVerification(stateContent: string): { content: string; section: string | null } {
  const section = collectSection(stateContent, (h: HeadingToken) => h.text.trim() === DEFERRED_SECTION_HEADING);
  if (!section) return { content: stateContent, section: null };
  const removed = stateContent.slice(section.heading.offset, section.bodyEnd);
  const rest = stateContent.slice(0, section.heading.offset) + stateContent.slice(section.bodyEnd).replace(/^(\r?\n)+/, '');
  return { content: rest, section: removed };
}

/**
 * The phase numbers STATE.md's table defers — what autonomous skips on re-entry.
 * Read through the same row parser as the writer, so a ragged row still counts.
 */
function deferredPhases(stateContent: string, state?: string): string[] {
  const section = collectSection(stateContent, (h: HeadingToken) => h.text.trim() === DEFERRED_SECTION_HEADING);
  if (!section) return [];
  const rows = section.body.split(/\r?\n/).filter((l) => l.trim().startsWith('|'));
  return rows.map((l, i) => rowOf(l, i)).filter((r): r is DeferredVerificationRow => r !== null && (state === undefined || r.state === state)).map((r) => r.phase);
}

/**
 * `verification defer <phase> --state <s> --resume <cmd> --reason <text>` — the one writer of
 * the table for autonomous's gap arm (the human arm goes through `phase complete --defer-human`).
 */
function cmdVerificationDefer(cwd: string, phase: string | undefined, tokens: string[], raw: boolean): void {
  const args = parseNamedArgsOrExit(tokens, {
    valueFlags: ['state', 'resume', 'reason'],
    positionals: 0,
  }, io.error);
  const { state, resume, reason } = args as unknown as Record<string, string | null>;
  if (!phase) io.error('verification defer: phase number required');
  if (state !== DEFERRED_HUMAN_STATE && state !== DEFERRED_GAPS_STATE) {
    io.error(`verification defer: --state must be ${DEFERRED_HUMAN_STATE} or ${DEFERRED_GAPS_STATE}`);
  }
  if (!reason || reason.trim() === '') io.error('verification defer: --reason is required');
  const statePath = path.join(planningDir(cwd), 'STATE.md');
  if (!fs.existsSync(statePath)) io.error('verification defer: STATE.md not found');
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy: state.cjs is a heavy module
  const { withStateLock } = require('./state.cjs') as { withStateLock: (p: string, fn: () => void) => void };
  withStateLock(statePath, () => {
    const before = platformReadSync(statePath) ?? '';
    const after = recordDeferredVerification(before, {
      phase: phase as string,
      reason: (reason as string).trim(),
      state: state as string,
      ...(resume ? { resume } : {}),
    });
    if (after !== before) platformWriteSync(statePath, after);
  });
  io.output({ deferred: true, phase, state }, raw, 'true');
}

export = {
  DEFERRED_HUMAN_STATE,
  DEFERRED_GAPS_STATE,
  recordDeferredVerification,
  deferredPhases,
  phaseKey,
  takeDeferredVerification,
  cmdVerificationDefer,
};
