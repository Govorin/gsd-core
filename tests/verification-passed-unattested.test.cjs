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
    ['---', `status: ${status}`, ...frontmatterLines, '---', '', '# Verification', ''].join('\n'),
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
