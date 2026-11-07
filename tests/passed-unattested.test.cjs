'use strict';

/**
 * `passed` is a word anyone can write with a general `frontmatter set`; the
 * owner of the verdict (`readVerificationStatus`, ADR-5057 §1) therefore reads
 * the report's own structure too: a report that says `passed` while it still
 * lists open `human_verification` / `behavior_unverified_items` reads
 * `passed_unattested` unless the phase's UAT attests them. `isPhaseComplete`
 * and `phase complete` read the same answer (SEAM.verification-isphasecomplete.owns),
 * and audit-open / audit-uat list the class so the milestone-close gate sees it.
 *
 * Leaks: TM-L21 (six phases rewritten to `passed` with 51 UAT rows pending),
 * TM-L07/L08/L12, GYL-L75 (override with a recomputed digest).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const {
  readVerificationStatus,
  isPhaseComplete,
  openManualItemCount,
} = require('../gsd-core/bin/lib/verification.cjs');

function mkPhaseDir(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-unattested-'));
  t.after(() => cleanup(parent));
  const phaseDir = path.join(parent, '01-foo');
  fs.mkdirSync(phaseDir);
  return phaseDir;
}

function writeReport(phaseDir, status, frontmatterLines) {
  fs.writeFileSync(
    path.join(phaseDir, '01-VERIFICATION.md'),
    ['---', `status: ${status}`, 'verifier_schema: 2', ...frontmatterLines, '---', '', '# Verification', ''].join('\n'),
  );
}

function writeUat(phaseDir, results) {
  const rows = results.flatMap((result, i) => [`### ${i + 1}. Check ${i + 1}`, 'expected: it works', `result: ${result}`, '']);
  fs.writeFileSync(path.join(phaseDir, '01-UAT.md'), ['---', 'status: complete', '---', '', '## Tests', '', ...rows].join('\n'));
}

const ONE_ITEM = ['human_verification:', '  - "open the map on a phone"'];

describe('passed_unattested: the owner reads the structure behind the word `passed`', () => {
  test('boundary 0 items: passed stays passed and the phase is complete', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'passed', ['human_verification: []']);
    assert.equal(readVerificationStatus(dir).status, 'passed');
    assert.equal(isPhaseComplete(dir).value.complete, true);
  });

  test('boundary 1 item, no UAT: passed reads passed_unattested and the phase is not complete', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'passed', ONE_ITEM);
    const read = readVerificationStatus(dir);
    assert.equal(read.status, 'passed_unattested');
    assert.equal(read.route, 'verify-work');
    assert.match(read.next_action, /--defer-human/);
    assert.equal(isPhaseComplete(dir).value.complete, false, 'isPhaseComplete must agree with the reader');
  });

  test('boundary 1 item with a passing UAT: passed stands (the verify-work flow)', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'passed', ONE_ITEM);
    writeUat(dir, ['pass']);
    assert.equal(readVerificationStatus(dir).status, 'passed');
    assert.equal(isPhaseComplete(dir).value.complete, true);
  });

  test('a UAT with a pending row does not attest', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'passed', ONE_ITEM);
    writeUat(dir, ['pass', 'pending']);
    assert.equal(readVerificationStatus(dir).status, 'passed_unattested');
  });

  test('behavior_unverified_items count like human_verification', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'passed', ['behavior_unverified: 1', 'behavior_unverified_items:', '  - "retry cancels the timer"']);
    assert.equal(readVerificationStatus(dir).status, 'passed_unattested');
  });

  test('a resolved entry is closed; an open one beside it still counts', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'passed', [
      'human_verification:',
      '  - truth: "closed one"',
      '    status: resolved',
    ]);
    assert.equal(readVerificationStatus(dir).status, 'passed', 'every entry resolved');
    writeReport(dir, 'passed', [
      'human_verification:',
      '  - truth: "closed one"',
      '    status: resolved',
      '  - truth: "open one"',
    ]);
    assert.equal(readVerificationStatus(dir).status, 'passed_unattested');
  });

  test('openManualItemCount: 0, 1 and 2 open items across both lists', () => {
    const fm = (lines) => ['---', 'status: passed', ...lines, '---', ''].join('\n');
    assert.equal(openManualItemCount(fm([])), 0);
    assert.equal(openManualItemCount(fm(ONE_ITEM)), 1);
    assert.equal(openManualItemCount(fm([...ONE_ITEM, 'behavior_unverified_items:', '  - "x"'])), 2);
  });

  test('human_needed and gaps_found keep their own routes', (t) => {
    const dir = mkPhaseDir(t);
    writeReport(dir, 'human_needed', ONE_ITEM);
    assert.equal(readVerificationStatus(dir).status, 'human_needed');
    writeReport(dir, 'gaps_found', ONE_ITEM);
    assert.equal(readVerificationStatus(dir).status, 'gaps_found');
  });
});

describe('passed_unattested: the milestone-close audit lists the class', () => {
  function seed(t, reportFm) {
    const tmpDir = createTempProject('gsd-unattested-audit-');
    t.after(() => cleanup(tmpDir));
    const dir = path.join(tmpDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(dir, { recursive: true });
    writeReport(dir, 'passed', reportFm);
    return { tmpDir, dir };
  }

  test('audit-open counts a passed report with open manual items as a verification gap', (t) => {
    const { tmpDir } = seed(t, ONE_ITEM);
    const r = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(r.success, r.error);
    const out = JSON.parse(r.output);
    assert.equal(out.counts.verification_gaps, 1);
    assert.equal(out.items.verification_gaps[0].status, 'passed_unattested');
  });

  test('audit-open stays clean for a passed report with no open item', (t) => {
    const { tmpDir } = seed(t, ['human_verification: []']);
    const r = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(r.success, r.error);
    assert.equal(JSON.parse(r.output).counts.verification_gaps, 0);
  });

  test('audit-uat lists the items of a passed_unattested report', (t) => {
    const { tmpDir } = seed(t, ONE_ITEM);
    const r = runGsdTools(['query', 'audit-uat'], tmpDir);
    assert.ok(r.success, r.error);
    const out = JSON.parse(r.output);
    assert.equal(out.summary.total_items, 1);
  });
});

describe('pre-stamp reports are grandfathered, stamped ones are judged (WR-01)', () => {
  // A report written before `verifier_schema` existed: `passed` over an open item, no stamp.
  const legacyReport = (dir) => fs.writeFileSync(
    path.join(dir, '01-VERIFICATION.md'),
    ['---', 'status: passed', ...ONE_ITEM, '---', '', '# Verification (with human-verification items for runtime behavior)', ''].join('\n'),
  );
  function project(t) {
    const tmpDir = createTempProject('gsd-grandfather-');
    t.after(() => cleanup(tmpDir));
    const dir = path.join(tmpDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(dir, { recursive: true });
    return { tmpDir, dir };
  }

  test('before the pass an unstamped report reads as it always did: passed, no audit gap', (t) => {
    const { tmpDir, dir } = project(t);
    legacyReport(dir);
    assert.equal(readVerificationStatus(dir).status, 'passed');
    assert.equal(isPhaseComplete(dir).value.complete, true);
    assert.equal(JSON.parse(runGsdTools(['audit-open', '--json'], tmpDir).output).counts.verification_gaps, 0);
  });

  test('the pass marks it legacy_attested once, prints one line, and a second run is a no-op', (t) => {
    const { tmpDir, dir } = project(t);
    legacyReport(dir);
    const first = runGsdTools(['verification', 'grandfather'], tmpDir);
    assert.ok(first.success, first.error);
    const out = JSON.parse(first.output);
    assert.equal(out.accepted.length, 1);
    assert.match(out.line, /^1 verification report\(s\) accepted as legacy/);
    assert.match(fs.readFileSync(path.join(dir, '01-VERIFICATION.md'), 'utf-8'), /legacy_attested: /);
    assert.equal(readVerificationStatus(dir).status, 'passed', 'still passed: accepted, not flagged');
    const second = JSON.parse(runGsdTools(['verification', 'grandfather'], tmpDir).output);
    assert.equal(second.already, true);
    assert.equal(second.accepted.length, 0);
  });

  test('after the pass, a fresh unmarked unstamped edit is judged (the TM-L21 hand edit)', (t) => {
    const { tmpDir, dir } = project(t);
    assert.ok(runGsdTools(['verification', 'grandfather'], tmpDir).success);
    legacyReport(dir);
    assert.equal(readVerificationStatus(dir).status, 'passed_unattested');
  });

  test('a stamped report is judged even before the pass', (t) => {
    const { dir } = project(t);
    writeReport(dir, 'passed', ONE_ITEM);
    assert.equal(readVerificationStatus(dir).status, 'passed_unattested');
  });

  test('--dry-run reports the count and writes nothing', (t) => {
    const { tmpDir, dir } = project(t);
    legacyReport(dir);
    const out = JSON.parse(runGsdTools(['verification', 'grandfather', '--dry-run'], tmpDir).output);
    assert.equal(out.accepted.length, 1);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, '01-VERIFICATION.md'), 'utf-8'), /legacy_attested/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', '.verification-grandfathered')), false);
  });

  test('an archived milestone is never judged, even stamped, and never counted by the audit', (t) => {
    const tmpDir = createTempProject('gsd-archived-');
    t.after(() => cleanup(tmpDir));
    const dir = path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-foo');
    fs.mkdirSync(dir, { recursive: true });
    writeReport(dir, 'passed', ONE_ITEM);
    assert.equal(readVerificationStatus(dir).status, 'passed');
    assert.equal(JSON.parse(runGsdTools(['audit-open', '--json'], tmpDir).output).counts.verification_gaps, 0);
    assert.equal(JSON.parse(runGsdTools(['verification', 'grandfather'], tmpDir).output).accepted.length, 0);
  });

  test('the first phase complete runs the pass and says so in one warning', (t) => {
    const { tmpDir, dir } = project(t);
    fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(dir, '01-01-SUMMARY.md'), '# Summary\n');
    legacyReport(dir); // written after the summary, so the legacy mtime check reads it fresh
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n- [ ] Phase 1: Foo\n\n### Phase 1: Foo\n**Goal:** g\n**Plans:** 1 plans\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State\n\n**Current Phase:** 01\n**Status:** In progress\n');
    const r = runGsdTools(['phase', 'complete', '1'], tmpDir);
    assert.ok(r.success, r.error);
    assert.ok(JSON.parse(r.output).warnings.some((w) => /1 verification report\(s\) accepted as legacy/.test(w)));
  });
});

describe('phase status reads passed_unattested like human_needed (IN-01)', () => {
  const { phaseStatusFromFacts, PHASE_STATUS } = require('../gsd-core/bin/lib/phase-status.cjs');
  const facts = (verificationStatus) => ({ planCount: 1, summaryCount: 1, complete: false, verificationStatus });
  test('both wait on the owner: NEEDS_REVIEW; gaps_found stays EXECUTED', () => {
    assert.equal(phaseStatusFromFacts(facts('human_needed')), PHASE_STATUS.NEEDS_REVIEW);
    assert.equal(phaseStatusFromFacts(facts('passed_unattested')), PHASE_STATUS.NEEDS_REVIEW);
    assert.equal(phaseStatusFromFacts(facts('gaps_found')), PHASE_STATUS.EXECUTED);
  });
});
