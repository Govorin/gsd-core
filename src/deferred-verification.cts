/**
 * Deferred Verification — the STATE.md record of a phase closed with its manual
 * items still open (`phase complete <N> --defer-human "<reason>"`, and
 * autonomous's `human_needed` arm).
 *
 * The verification report stays `human_needed` / `passed_unattested`: the owner
 * (`readVerificationStatus`) never calls such a phase passed, and the milestone
 * close holds the items through `audit-open` (`verification_gaps`) and
 * `complete-milestone`'s per-item acknowledge. This table is the disclosure
 * record: which phase, why it was deferred, and the command that settles it.
 *
 * Pure string-in / string-out, Node built-ins only. The table is read and
 * written through the markdown-table seam (ADR-2143), never by hand.
 *
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/deferred-verification.cjs.
 */

import { collectSection, replaceSection } from './markdown-sectionizer.cjs';
import type { HeadingToken } from './markdown-sectionizer.cjs';
import { parseMarkdownTable, escapeCell } from './markdown-table.cjs';

/** The `State` cell autonomous already writes (workflows/autonomous.md, Deferred Verification table). */
const DEFERRED_HUMAN_STATE = 'verification_deferred_human';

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

/**
 * Add (or replace, by phase) the phase's row of STATE.md's `## Deferred
 * Verification` table. A table written before the `Reason` column existed (the
 * three-column shape autonomous used to write) is migrated: its rows keep their
 * cells and get `—` as the reason. The section is created at the end of the
 * file when absent. Every other byte of STATE.md stays untouched.
 */
function recordDeferredVerification(
  stateContent: string,
  entry: { phase: string; reason: string },
): string {
  const row: DeferredVerificationRow = {
    phase: entry.phase,
    state: DEFERRED_HUMAN_STATE,
    resume: `/gsd:verify-work ${entry.phase}`,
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
  const parsed = first === -1 ? null : parseMarkdownTable(lines.slice(first).join('\n'));
  const existing: DeferredVerificationRow[] = [];
  let tableEnd = first;
  if (first !== -1) {
    while (tableEnd + 1 < lines.length && lines[tableEnd + 1].trim().startsWith('|')) tableEnd++;
    if (parsed && parsed.ok) {
      for (const r of parsed.value.rows) {
        existing.push({
          phase: r['Phase'] ?? '',
          state: r['State'] ?? DEFERRED_HUMAN_STATE,
          resume: r['Resume'] ?? '',
          reason: r['Reason'] ?? '—',
        });
      }
    }
  }
  const kept = existing.filter((r) => phaseKey(r.phase) !== phaseKey(row.phase));
  const table = renderTable([...kept, row]).split('\n');
  const newLines = first === -1
    ? [...lines.filter((l, i) => i < lines.length - 1 || l.trim() !== ''), '', ...table, '']
    : [...lines.slice(0, first), ...table, ...lines.slice(tableEnd + 1)];
  return replaceSection(stateContent, section, newLines.join(eol));
}

export = {
  DEFERRED_HUMAN_STATE,
  recordDeferredVerification,
};
