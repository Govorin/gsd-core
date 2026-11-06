'use strict';

/**
 * `phase complete <N> --defer-human "<reason>"` (D1, November 2026 review): a
 * phase is never blocked on a human. The phase closes in ROADMAP/STATE, the
 * report stays `human_needed` / `passed_unattested` (the owner never calls it
 * passed), STATE.md records the reason, and `audit-open` keeps listing the items
 * so the milestone close — not the phase — waits for the owner.
 *
 * Leaks: TM-L21, PG-L23, GYL 93-95 (15 manual items, 0 passed, autonomous
 * stopped or rewrote `passed` by hand).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { recordDeferredVerification } = require('../gsd-core/bin/lib/deferred-verification.cjs');

const ITEMS = ['human_verification:', '  - "open the map on a phone"', '  - "check the receipt printer"'];

function writeFixture(tmpDir, status, frontmatterLines = ITEMS) {
  const planningDir = path.join(tmpDir, '.planning');
  const phase1Dir = path.join(planningDir, 'phases', '01-foundation');
  fs.mkdirSync(phase1Dir, { recursive: true });
  fs.mkdirSync(path.join(planningDir, 'phases', '02-api'), { recursive: true });
  fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), [
    '# Roadmap', '', '- [ ] Phase 1: Foundation', '- [ ] Phase 2: API', '',
    '### Phase 1: Foundation', '**Goal:** Setup', '**Plans:** 1 plans', '',
    '### Phase 2: API', '**Goal:** Build API', '',
    '## Progress', '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |',
    '| 02. API | 0/1 | Not started | - |', '',
  ].join('\n'));
  fs.writeFileSync(path.join(planningDir, 'STATE.md'), [
    '# State', '', '**Current Phase:** 01', '**Current Phase Name:** Foundation',
    '**Status:** In progress', '**Current Plan:** 01-01', '**Last Activity:** 2025-01-01',
    '**Last Activity Description:** Working on phase 1', '',
  ].join('\n'));
  fs.writeFileSync(path.join(phase1Dir, '01-01-PLAN.md'), '# Plan\n');
  fs.writeFileSync(path.join(phase1Dir, '01-01-SUMMARY.md'), '# Summary\n');
  if (status !== null) {
    fs.writeFileSync(path.join(phase1Dir, '01-VERIFICATION.md'),
      ['---', `status: ${status}`, 'verifier_schema: 2', ...frontmatterLines, '---', '', '# Verification', ''].join('\n'));
  }
  return {
    roadmap: path.join(planningDir, 'ROADMAP.md'),
    state: path.join(planningDir, 'STATE.md'),
    report: path.join(phase1Dir, '01-VERIFICATION.md'),
  };
}

describe('phase complete --defer-human', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('human_needed + reason closes the phase, records the reason, leaves the report human_needed', () => {
    const f = writeFixture(tmpDir, 'human_needed');
    const reportBefore = fs.readFileSync(f.report, 'utf-8');

    const r = runGsdTools(['phase', 'complete', '1', '--defer-human', 'device check left for the owner'], tmpDir);
    assert.equal(r.success, true, r.error);
    const out = JSON.parse(r.output);
    assert.deepEqual(out.deferred_human, { reason: 'device check left for the owner', items: 2 });
    assert.equal(out.next_phase, '02');

    assert.match(fs.readFileSync(f.roadmap, 'utf-8'), /- \[x\] Phase 1: Foundation/);
    const state = fs.readFileSync(f.state, 'utf-8');
    assert.match(state, /\*\*Current Phase:\*\* 02/);
    assert.match(state, /## Deferred Verification/);
    assert.match(state, /\| 1 \| verification_deferred_human \| \/gsd:verify-work 1 \| device check left for the owner \|/);

    assert.equal(fs.readFileSync(f.report, 'utf-8'), reportBefore, 'the report is not rewritten');
    const status = JSON.parse(runGsdTools(['verification', 'status', path.dirname(f.report)], tmpDir).output);
    assert.equal(status.status, 'human_needed', 'the owner never calls a deferred phase passed');
    assert.equal(status.open_manual_items, 2);
  });

  test('the query form execute-phase calls (`query phase.complete`) carries the flag', () => {
    const f = writeFixture(tmpDir, 'human_needed');
    const r = runGsdTools(['query', 'phase.complete', '1', '--defer-human', 'device'], tmpDir);
    assert.equal(r.success, true, r.error);
    assert.match(fs.readFileSync(f.state, 'utf-8'), /verification_deferred_human/);
  });

  test('without the flag the same report still refuses (the phase gate is unchanged)', () => {
    const f = writeFixture(tmpDir, 'human_needed');
    const before = fs.readFileSync(f.roadmap, 'utf-8');
    const r = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);
    assert.equal(r.success, false);
    assert.equal(JSON.parse(r.error).reason, 'phase_verification_incomplete');
    assert.equal(fs.readFileSync(f.roadmap, 'utf-8'), before);
  });

  test('a hand-written passed over open items refuses, and defers the same way', () => {
    const f = writeFixture(tmpDir, 'passed');
    const refused = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);
    assert.equal(refused.success, false, 'passed with open manual items and no UAT must not close the phase');
    assert.match(JSON.parse(refused.error).message, /open manual items/);

    const deferred = runGsdTools(['phase', 'complete', '1', '--defer-human', 'owner decides at close'], tmpDir);
    assert.equal(deferred.success, true, deferred.error);
    assert.match(fs.readFileSync(f.state, 'utf-8'), /owner decides at close/);
  });

  test('--defer-human never defers gaps_found or a missing report', () => {
    for (const status of ['gaps_found', null]) {
      const f = writeFixture(tmpDir, status);
      const roadmap = fs.readFileSync(f.roadmap, 'utf-8');
      const state = fs.readFileSync(f.state, 'utf-8');
      const r = runGsdTools(['--json-errors', 'phase', 'complete', '1', '--defer-human', 'later'], tmpDir);
      assert.equal(r.success, false, `${status}: an automatable gap is not the owner's to defer`);
      assert.equal(fs.readFileSync(f.roadmap, 'utf-8'), roadmap);
      assert.equal(fs.readFileSync(f.state, 'utf-8'), state);
    }
  });

  test('an empty or missing reason is a usage error', () => {
    writeFixture(tmpDir, 'human_needed');
    for (const argv of [['--defer-human'], ['--defer-human', ''], ['--defer-human', '   '], ['--defer-human', '--raw']]) {
      const r = runGsdTools(['--json-errors', 'phase', 'complete', '1', ...argv], tmpDir);
      assert.equal(r.success, false, JSON.stringify(argv));
    }
  });

  test('on a passed report the flag is ignored with a warning', () => {
    writeFixture(tmpDir, 'passed', ['human_verification: []']);
    const r = runGsdTools(['phase', 'complete', '1', '--defer-human', 'nothing to defer'], tmpDir);
    assert.equal(r.success, true, r.error);
    const out = JSON.parse(r.output);
    assert.equal(out.deferred_human, undefined);
    assert.ok(out.warnings.some((w) => /--defer-human ignored/.test(w)));
  });

  test('the milestone gate still holds the deferred items: audit-open lists them', () => {
    writeFixture(tmpDir, 'human_needed');
    assert.equal(runGsdTools(['phase', 'complete', '1', '--defer-human', 'device'], tmpDir).success, true);
    const audit = JSON.parse(runGsdTools(['audit-open', '--json'], tmpDir).output);
    assert.equal(audit.counts.verification_gaps, 1);
  });
});

describe('recordDeferredVerification', () => {
  const entry = (phase, reason) => ({ phase, reason });

  test('creates the section at the end of a STATE.md that has none', () => {
    const out = recordDeferredVerification('# State\n\n**Status:** x\n', entry('3', 'device'));
    assert.match(out, /\n## Deferred Verification\n\n\| Phase \| State \| Resume \| Reason \|\n\|-------\|-------\|--------\|--------\|\n\| 3 \| verification_deferred_human \| \/gsd:verify-work 3 \| device \|\n$/);
  });

  test('migrates the three-column table autonomous used to write, keeping its rows', () => {
    const old = '# State\n\n## Deferred Verification\n\n| Phase | State | Resume |\n|-------|-------|--------|\n| 2 | verification_deferred_human | /gsd:verify-work 2 |\n\n## Next\n';
    const out = recordDeferredVerification(old, entry('3', 'device'));
    assert.match(out, /\| 2 \| verification_deferred_human \| \/gsd:verify-work 2 \| — \|/);
    assert.match(out, /\| 3 \| verification_deferred_human \| \/gsd:verify-work 3 \| device \|/);
    assert.match(out, /\n## Next\n$/, 'the section after the table is untouched');
  });

  test('a second deferral of the same phase replaces its row; 02 and 2 are one phase, 2.1 is another', () => {
    let s = recordDeferredVerification('# State\n', entry('02', 'first'));
    s = recordDeferredVerification(s, entry('2', 'second'));
    assert.equal((s.match(/verify-work/g) || []).length, 1);
    assert.match(s, /second/);
    assert.doesNotMatch(s, /first/);
    s = recordDeferredVerification(s, entry('2.1', 'inserted'));
    assert.equal((s.match(/verify-work/g) || []).length, 2);
  });

  test('a pipe or newline in the reason cannot split the row', () => {
    const out = recordDeferredVerification('# State\n', entry('1', 'a | b\nc'));
    const rows = out.split('\n').filter((l) => l.startsWith('| 1 '));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /a \\\| b c/);
  });
});
