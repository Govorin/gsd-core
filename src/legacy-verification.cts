/**
 * Legacy verification reports — the one-time `verification grandfather` pass.
 *
 * `passed_unattested` (a `passed` report that still lists open manual items no UAT
 * attests) is judged for every report a verifier of the current format wrote
 * (`verifier_schema: 2`). Reports written before the stamp existed were never held to
 * that rule, and a historical `passed` with a "(with human-verification items …)"
 * note must not turn into a milestone-close gap overnight. This pass accepts, once
 * per project, the active pre-stamp reports as they stand: it writes
 * `legacy_attested: <date>` into each report that says `passed` over open items no UAT
 * attests, then drops `.planning/.verification-grandfathered`. From then on a
 * pre-stamp report without the marker (a fresh hand edit) is judged like a stamped one.
 * Archived milestones are never touched: their verdicts are history.
 *
 * ADR-457 build-at-publish: compiled by tsc to gsd-core/bin/lib/legacy-verification.cjs.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- verification.cjs is an export= CommonJS module
import verificationMod = require('./verification.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspaceMod = require('./planning-workspace.cjs');
const { planningDir } = planningWorkspaceMod;
import { parseNamedArgsOrExit } from './command-arg-projection.cjs';
import { realClock } from './clock.cjs';

const {
  listVerificationReports, readReportStatus, unattestedManualItemCount,
  VERIFICATION_STATUS, VERIFIER_SCHEMA_KEY, CURRENT_VERIFIER_SCHEMA, LEGACY_ATTESTED_KEY, GRANDFATHERED_FILE,
} = verificationMod;
const { extractFrontmatter, spliceFrontmatter } = frontmatterMod;

interface GrandfatherResult {
  /** True when the project had already been grandfathered: nothing was read or written. */
  already: boolean;
  accepted: string[];
  line: string;
}

/** The marker file's path for a project. */
function markerPath(cwd: string): string {
  return path.join(planningDir(cwd), GRANDFATHERED_FILE);
}

/**
 * Accept the active pre-stamp reports once. `dryRun` reports what would be accepted and
 * writes nothing (including the marker file).
 */
function grandfatherLegacyReports(cwd: string, opts: { dryRun?: boolean } = {}): GrandfatherResult {
  if (fs.existsSync(markerPath(cwd))) return { already: true, accepted: [], line: 'verification reports already grandfathered' };
  const today = realClock.localToday();
  const accepted: string[] = [];
  const { reports } = listVerificationReports(cwd);
  for (const report of reports) {
    if (report.milestone !== undefined) continue; // archived
    let content: string;
    try {
      content = fs.readFileSync(report.filePath, 'utf-8');
    } catch {
      continue;
    }
    let status: string | null;
    try {
      status = readReportStatus(content, report.filePath).status;
    } catch {
      continue;
    }
    if (status !== VERIFICATION_STATUS.PASSED) continue;
    const fm = extractFrontmatter(content, report.filePath) as Record<string, unknown>;
    if (Number(fm[VERIFIER_SCHEMA_KEY]) >= CURRENT_VERIFIER_SCHEMA || fm[LEGACY_ATTESTED_KEY] !== undefined) continue;
    if (unattestedManualItemCount(report.phaseDir, content, { ignoreGrace: true }) === 0) continue;
    accepted.push(path.relative(cwd, report.filePath).split(path.sep).join('/'));
    if (opts.dryRun) continue;
    fm[LEGACY_ATTESTED_KEY] = today;
    fs.writeFileSync(report.filePath, spliceFrontmatter(content, fm as Parameters<typeof spliceFrontmatter>[1]));
  }
  if (!opts.dryRun) fs.writeFileSync(markerPath(cwd), `${today}\n`);
  return {
    already: false,
    accepted,
    line: `${accepted.length} verification report(s) accepted as legacy (passed over open manual items, written before verifier_schema ${CURRENT_VERIFIER_SCHEMA})`,
  };
}

/** `verification grandfather [--dry-run]` */
function cmdVerificationGrandfather(cwd: string, tokens: string[], raw: boolean): void {
  const args = parseNamedArgsOrExit(tokens, { valueFlags: [], booleanFlags: ['dry-run'], positionals: 0 } as never, io.error);
  const result = grandfatherLegacyReports(cwd, { dryRun: args['dry-run'] === true });
  io.output(result, raw, result.line);
}

export = {
  grandfatherLegacyReports,
  cmdVerificationGrandfather,
};
