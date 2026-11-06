'use strict';

/**
 * Lifecycle of a deferred manual check (D1, November 2026 review), end to end:
 *   - the Deferred Verification table never loses a row: a ragged row (the three-cell shape
 *     autonomous's gap arm used to hand-write) survives a defer, in order (CR-02);
 *   - `milestone complete` refuses over a manual check deferred without a reason, succeeds with
 *     one, and archives + clears the table so the next milestone's phase numbers are free (WR-02);
 *   - `roadmap update-plan-progress` keeps a deferred phase Complete, and a repeated
 *     `--defer-human` does not advance STATE twice (IN-04).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { recordDeferredVerification, deferredPhases, takeDeferredVerification } = require('../gsd-core/bin/lib/deferred-verification.cjs');

const RAGGED = [
  '# State', '', '## Deferred Verification', '',
  '| Phase | State | Resume |',
  '|-------|-------|--------|',
  '| 7 | verification_deferred_gaps | /gsd:plan-phase 7 --gaps |',
  '| 8 | verification_deferred_human | /gsd:verify-work 8 |',
  '',
].join('\n');

describe('the Deferred Verification table never loses a row (CR-02)', () => {
  test('a ragged three-cell row survives an upsert, in order, with the new row last', () => {
    // the shape gaps-found.md wrote: three cells under a four-column header
    const mixed = RAGGED.replace('| Phase | State | Resume |', '| Phase | State | Resume | Reason |').replace('|-------|-------|--------|', '|-------|-------|--------|--------|');
    const out = recordDeferredVerification(mixed, { phase: '9', reason: 'device' });
    assert.deepEqual(deferredPhases(out), ['7', '8', '9']);
    assert.match(out, /\| 7 \| verification_deferred_gaps \| \/gsd:plan-phase 7 --gaps \| — \|/);
    assert.match(out, /\| 8 \| verification_deferred_human \| \/gsd:verify-work 8 \| — \|/);
  });

  test('every row of a three-column table is migrated, none dropped (boundary 1 / 2 / 3 rows)', () => {
    for (const n of [1, 2, 3]) {
      const rows = Array.from({ length: n }, (_, i) => `| ${i + 1} | verification_deferred_human | /gsd:verify-work ${i + 1} |`);
      const table = ['# State', '', '## Deferred Verification', '', '| Phase | State | Resume |', '|---|---|---|', ...rows, ''].join('\n');
      const out = recordDeferredVerification(table, { phase: '99', reason: 'r' });
      assert.equal(deferredPhases(out).length, n + 1, `${n} rows`);
    }
  });

  test('re-deferring a phase replaces only its own row', () => {
    const out = recordDeferredVerification(RAGGED, { phase: '8', reason: 'again' });
    assert.deepEqual(deferredPhases(out), ['7', '8']);
    assert.match(out, /again/);
  });

  test('`verification defer` is the one writer of the gap arm and keeps the other rows', (t) => {
    const dir = createTempProject('gsd-defer-writer-');
    t.after(() => cleanup(dir));
      fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), RAGGED);
      const r = runGsdTools(['verification', 'defer', '10', '--state', 'verification_deferred_gaps', '--resume', '/gsd:plan-phase 10 --gaps', '--reason', 'gaps persist'], dir);
      assert.equal(r.success, true, r.error);
      const state = fs.readFileSync(path.join(dir, '.planning', 'STATE.md'), 'utf-8');
      assert.deepEqual(deferredPhases(state), ['7', '8', '10']);
      assert.match(state, /\| 10 \| verification_deferred_gaps \| \/gsd:plan-phase 10 --gaps \| gaps persist \|/);
      for (const bad of [['--state', 'nope', '--reason', 'x'], ['--state', 'verification_deferred_gaps']]) {
        assert.equal(runGsdTools(['verification', 'defer', '11', ...bad], dir).success, false, JSON.stringify(bad));
      }
  });

  test('takeDeferredVerification removes the section and returns it', () => {
    const { content, section } = takeDeferredVerification(`${RAGGED}## Next\n\ntext\n`);
    assert.match(section, /^## Deferred Verification/);
    assert.deepEqual(deferredPhases(content), []);
    assert.match(content, /## Next\n\ntext\n$/);
  });
});

describe('milestone complete holds manual checks that were deferred without a reason (WR-02)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempProject('gsd-milestone-defer-');
    const phase = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(phase, { recursive: true });
    fs.writeFileSync(path.join(phase, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phase, '01-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phase, '01-VERIFICATION.md'),
      '---\nstatus: human_needed\nverifier_schema: 2\nhuman_verification:\n  - class: device\n    test: "open the map"\n---\n\n# V\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'),
      '# State\n\n**Status:** In progress\n**Last Activity:** 2025-01-01\n**Last Activity Description:** x\n\n## Deferred Verification\n\n| Phase | State | Resume | Reason |\n|-------|-------|--------|--------|\n| 1 | verification_deferred_human | /gsd:verify-work 1 | device |\n');
  });
  afterEach(() => { cleanup(tmpDir); });

  const complete = () => runGsdTools(['milestone', 'complete', 'v1.0', '--name', 'M', '--confirm'], tmpDir);

  test('refuses with the exact item and the command, and writes nothing', () => {
    const before = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const r = complete();
    assert.equal(r.success, false);
    assert.match(r.error, /manual-check item\(s\) are open and not deferred with a reason/);
    assert.match(r.error, /audit-open acknowledge --category verification_gaps --milestone v1\.0 --phase 01 --file 01-VERIFICATION\.md --reason/);
    assert.equal(fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8'), before);
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', 'milestones')), false);
  });

  test('with a reason it closes, archives the table with the milestone and clears it from STATE', () => {
    const ack = runGsdTools(['audit-open', 'acknowledge', '--category', 'verification_gaps', '--milestone', 'v1.0', '--phase', '01', '--file', '01-VERIFICATION.md', '--reason', 'needs a physical device'], tmpDir);
    assert.equal(ack.success, true, ack.error);
    const r = complete();
    assert.equal(r.success, true, r.error);
    const archive = fs.readFileSync(path.join(tmpDir, '.planning', 'milestones', 'v1.0-DEFERRED-VERIFICATION.md'), 'utf-8');
    assert.match(archive, /\| 1 \| verification_deferred_human \| \/gsd:verify-work 1 \| device \|/);
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.doesNotMatch(state, /Deferred Verification/);
  });

  test('--force skips the check', () => {
    const r = runGsdTools(['milestone', 'complete', 'v1.0', '--name', 'M', '--confirm', '--force'], tmpDir);
    assert.equal(r.success, true, r.error);
  });
});

describe('a deferred phase stays closed (IN-04)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempProject('gsd-defer-progress-');
    const planning = path.join(tmpDir, '.planning');
    const p1 = path.join(planning, 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.mkdirSync(path.join(planning, 'phases', '02-api'), { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), [
      '# Roadmap', '', '- [ ] Phase 1: Foundation', '- [ ] Phase 2: API', '',
      '### Phase 1: Foundation', '**Goal:** Setup', '**Plans:** 1 plans', '', '### Phase 2: API', '**Goal:** API', '',
      '## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|-------|----------------|--------|-----------|',
      '| 01. Foundation | 0/1 | Not started | - |', '| 02. API | 0/1 | Not started | - |', '',
    ].join('\n'));
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\n**Current Phase:** 01\n**Current Phase Name:** Foundation\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** x\n');
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: human_needed\nverifier_schema: 2\nhuman_verification:\n  - "open the map"\n---\n# V\n');
  });
  afterEach(() => { cleanup(tmpDir); });

  test('roadmap update-plan-progress keeps Complete and its date', () => {
    assert.equal(runGsdTools(['phase', 'complete', '1', '--defer-human', 'device'], tmpDir).success, true);
    const roadmap = () => fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const row = roadmap().split('\n').find((l) => l.startsWith('| 01.'));
    assert.match(row, /Complete/);
    assert.equal(runGsdTools(['roadmap', 'update-plan-progress', '1'], tmpDir).success, true);
    assert.equal(roadmap().split('\n').find((l) => l.startsWith('| 01.')), row, 'the row is byte-identical');
  });

  test('a repeated --defer-human neither re-advances STATE nor duplicates the row', () => {
    assert.equal(runGsdTools(['phase', 'complete', '1', '--defer-human', 'first'], tmpDir).success, true);
    runGsdTools(['state', 'patch', '--Status', 'Planning phase 2'], tmpDir);
    const mid = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.equal(runGsdTools(['phase', 'complete', '1', '--defer-human', 'second'], tmpDir).success, true);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.equal(deferredPhases(after).length, 1);
    assert.match(after, /second/);
    assert.match(after, /\*\*Current Phase:\*\* 02/);
    assert.equal((mid.match(/\*\*Current Phase:\*\*/g) || []).length, (after.match(/\*\*Current Phase:\*\*/g) || []).length);
  });
});
