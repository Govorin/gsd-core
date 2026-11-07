'use strict';

/**
 * The fixer fixes a class, not a point (S12, CR-7; GYL-12, gyl L13/L18/L63/L71): after a fix it
 * searches for the same defect elsewhere and reports the search and the count; sites it leaves
 * are recorded in WINDOWS.md; a Critical still standing after the iteration cap is a blocker.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { parseFixClasses, classSweepEntries, NOT_SELECTED_REASON } = require('../gsd-core/bin/lib/window-review.cjs');
const { settlePhaseReview } = require('../gsd-core/bin/lib/review-settle.cjs');

const FIX = [
  '---', 'status: all_fixed', '---', '', '# Fix', '', '## Fixed Issues', '',
  '### WR-01: Unchecked parse', '', '**Files modified:** `src/a.js`', '**Commit:** abc1234', '**Applied fix:** guard',
  '**Class:** `rg -n "JSON.parse\\(" src` — 3 found, 1 fixed, 2 deferred',
  '**Deferred sites:** `src/b.js:12`, `src/c.js:40`', '',
  '### WR-02: Magic number', '', '**Commit:** def5678', '**Class:** none — a one-off constant with no repeated form', '',
  '### IN-01: Naming', '', '**Commit:** 0a1b2c3', '',
  '## Skipped Issues', '',
  '### WR-03: Not fixed', '', '**Class:** `ignored` — 9 found, 0 fixed, 9 deferred', '',
].join('\n');

describe('parseFixClasses', () => {
  test('reads the search, the counts and the deferred sites of a fixed finding', () => {
    const { classes, missing } = parseFixClasses(FIX);
    assert.deepEqual(classes.map((c) => c.id), ['WR-01', 'WR-02']);
    const [one, two] = classes;
    assert.deepEqual([one.query, one.found, one.fixed, one.deferred], ['rg -n "JSON.parse\\(" src', 3, 1, 2]);
    assert.deepEqual(one.deferredSites, [{ file: 'src/b.js', line: 12 }, { file: 'src/c.js', line: 40 }]);
    assert.deepEqual([two.query, two.none], [null, 'a one-off constant with no repeated form']);
    assert.deepEqual(missing, ['IN-01'], 'a fixed finding without a Class line is reported missing; a skipped one is not read');
  });

  test('0 / 1 / N deferred sites', () => {
    const report = (sites) => `## Fixed Issues\n\n### WR-01: t\n\n**Class:** \`q\` — ${sites.length + 1} found, 1 fixed, ${sites.length} deferred\n${sites.length > 0 ? `**Deferred sites:** ${sites.map((s) => `\`${s}\``).join(', ')}\n` : ''}`;
    for (const sites of [[], ['src/b.js:1'], ['src/b.js:1', 'src/c.js', 'src/d.js:9']]) {
      assert.equal(parseFixClasses(report(sites)).classes[0].deferredSites.length, sites.length);
    }
    assert.equal(parseFixClasses(report(['src/c.js'])).classes[0].deferredSites[0].line, null, 'a site without a line keeps none');
  });

  test('a report with no fixed findings has no classes and nothing missing', () => {
    assert.deepEqual(parseFixClasses('## Fixed Issues\n\nNone — all findings were skipped.\n'), { classes: [], missing: [] });
  });
});

describe('classSweepEntries: the sites the fixer left become registry entries', () => {
  const findings = [{ id: 'WR-01', severity: 'warning', title: 'Unchecked parse' }, { id: 'IN-01', severity: 'info', title: 'Naming' }];

  test('one entry per site, with the finding severity and the class reason; known fingerprints are skipped', () => {
    const entries = classSweepEntries(FIX, findings, new Set(), '3');
    assert.deepEqual(entries.map((e) => [e.file, e.line, e.severity, e.status, e.reason]), [
      ['src/b.js', 12, 'warning', 'open', NOT_SELECTED_REASON.classSite],
      ['src/c.js', 40, 'warning', 'open', NOT_SELECTED_REASON.classSite],
    ]);
    assert.match(entries[0].description, /^same class as WR-01 \(Unchecked parse\), found by the fix pass's sweep 'rg -n "JSON\.parse\\\(" src' \[wr:[0-9a-f]{10}\]$/);
    assert.deepEqual(classSweepEntries(FIX, findings, new Set([entries[0].fingerprint]), '3').map((e) => e.file), ['src/c.js']);
  });

  test('a finding the review does not list contributes nothing', () => {
    assert.deepEqual(classSweepEntries(FIX, [], new Set(), '3'), []);
  });
});

describe('the phase settle records deferred class sites (the fixer swept three copies, fixed one)', () => {
  test('GYL-L13/L18: the two copies the fixer left stand in WINDOWS.md', (t) => {
    const project = createTempProject('fc-settle-');
    t.after(() => cleanup(project));
    const dir = path.join(project, '.planning', 'phases', '03-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '03-REVIEW.md'), '# Review\n\n### WR-01: Unchecked parse\n\n**File:** `src/a.js:3`\n');
    fs.writeFileSync(path.join(dir, '03-REVIEW-FIX.md'), FIX);
    const settled = settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3');
    assert.equal(settled.patched, 1);
    const entries = JSON.parse(runGsdTools(['windows', 'list'], project).output).entries;
    assert.deepEqual(entries.map((e) => [e.file, e.line, e.outcome]), [['src/b.js', 12, 'backlog'], ['src/c.js', 40, 'backlog']]);
    const again = settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3');
    assert.equal(again.recorded.length, 0, 'settling again records nothing twice');
  });
});

describe('the Class line tolerates a bare or quoted query and names a line it cannot read (IN-3)', () => {
  const one = (line) => parseFixClasses(`## Fixed Issues\n\n### WR-01: t\n\n${line}\n`);
  test('backticks around the query, none at all, and quotes inside it', () => {
    assert.equal(one('**Class:** `rg -n "a" src` — 2 found, 1 fixed, 1 deferred').classes[0].query, 'rg -n "a" src');
    assert.equal(one('**Class:** rg -n \'a\' src — 2 found, 1 fixed, 1 deferred').classes[0].query, "rg -n 'a' src");
  });
  test('a Class line it cannot read leaves the finding in missing', () => {
    assert.deepEqual(one('**Class:** searched a bit, found some').missing, ['WR-01']);
  });
});

describe('review critical-left and fix-classes', () => {
  function phase(t, review, fix) {
    const project = createTempProject('fc-cli-');
    t.after(() => cleanup(project));
    const dir = path.join(project, '.planning', 'phases', '03-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '03-REVIEW.md'), review);
    if (fix !== null) fs.writeFileSync(path.join(dir, '03-REVIEW-FIX.md'), fix);
    return project;
  }
  const REVIEW = '# Review\n\n### CR-01: Null deref\n\n**File:** `src/a.js:3`\n\n### BL-02: Injection\n\n**File:** `src/b.js:4`\n\n### WR-01: Off by one\n';
  const critical = (project) => JSON.parse(runGsdTools(['review', 'critical-left', '--review', '.planning/phases/03-x/03-REVIEW.md'], project).output);

  test('Criticals the fix report does not list as fixed are left (the iteration cap is a blocker, not a note)', (t) => {
    const none = phase(t, REVIEW, null);
    assert.deepEqual(critical(none).findings.map((f) => f.id), ['CR-01', 'BL-02']);
    const one = phase(t, REVIEW, '## Fixed Issues\n\n### CR-01: Null deref\n');
    assert.deepEqual(critical(one).findings.map((f) => f.id), ['BL-02']);
    const all = phase(t, REVIEW, '## Fixed Issues\n\n### CR-01: x\n\n### BL-02: y\n');
    assert.equal(critical(all).critical, 0);
    const raw = runGsdTools(['review', 'critical-left', '--review', '.planning/phases/03-x/03-REVIEW.md', '--raw'], one);
    assert.equal(raw.output.trim(), '1');
  });

  test('--phase-dir reads only <NN>-REVIEW.md, never 05-EVAL-REVIEW.md (IN-1)', (t) => {
    const project = phase(t, REVIEW, null);
    const dir = path.join(project, '.planning', 'phases', '03-x');
    fs.writeFileSync(path.join(dir, '03-EVAL-REVIEW.md'), '# Eval\n\nno findings here\n');
    fs.writeFileSync(path.join(dir, '03-UI-REVIEW.md'), '# UI\n');
    const out = JSON.parse(runGsdTools(['review', 'critical-left', '--phase-dir', '.planning/phases/03-x'], project).output);
    assert.deepEqual([out.reviews, out.critical], [['.planning/phases/03-x/03-REVIEW.md'], 2]);
    assert.equal(runGsdTools(['review', 'critical-left', '--phase-dir', '.planning/phases/03-x', '--raw'], project).output.trim(), '2');
    assert.equal(runGsdTools(['review', 'critical-left', '--phase-dir', '../x'], project).success, false);
  });

  test('a REVIEW.md outside .planning is a usage error; a missing one is unresolvable', (t) => {
    const project = phase(t, REVIEW, null);
    assert.equal(runGsdTools(['review', 'critical-left', '--review', '../REVIEW.md'], project).success, false);
    assert.equal(runGsdTools(['review', 'critical-left', '--review', '.planning/phases/03-x/04-REVIEW.md'], project).success, false);
  });

  test('fix-classes lists the sweeps and the fixed findings that never reported one', (t) => {
    const project = phase(t, REVIEW, FIX);
    const out = JSON.parse(runGsdTools(['review', 'fix-classes', '--review', '.planning/phases/03-x/03-REVIEW.md'], project).output);
    assert.deepEqual([out.classes.length, out.missing], [2, ['IN-01']]);
    assert.equal(runGsdTools(['review', 'fix-classes', '--review', '.planning/phases/03-x/03-REVIEW.md'], phase(t, REVIEW, null)).success, false, 'no fix pass: nothing to read');
  });
});
