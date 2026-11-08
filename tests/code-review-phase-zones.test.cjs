'use strict';

/**
 * F2 (November 2026 review): a phase review is assembled from the window review's parts —
 * correctness per zone of at most 40 files, the standards lens always, the refuter's verdicts —
 * by `review phase-zones` / `review phase-compose`. Run end to end on a project directory; the
 * composed `<NN>-REVIEW.md` must be readable by every phase-review consumer (`critical-left`,
 * `settle`) and must never count as a window for the milestone gate (ADR-5208 §10).
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { windowReviewProblem } = require('../gsd-core/bin/lib/milestone-review.cjs');
const { phaseZoneReports, composePhaseReview, composeWindowReview } = require('../gsd-core/bin/lib/window-review.cjs');
const { rawFrontmatterMapping } = require('../gsd-core/bin/lib/frontmatter.cjs');

const PHASE_DIR = '.planning/phases/01-foo';
const PARTS = `${PHASE_DIR}/01-REVIEW-parts`;

const dirs = [];
afterEach(() => {
  while (dirs.length > 0) cleanup(dirs.pop());
});

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function project(fileCount) {
  const dir = createTempProject('gsd-phase-zones-');
  dirs.push(dir);
  const files = Array.from({ length: fileCount }, (_, i) => `src/f${String(i + 1).padStart(3, '0')}.js`);
  write(dir, 'files.txt', `${files.join('\n')}\n`);
  fs.mkdirSync(path.join(dir, PHASE_DIR), { recursive: true });
  return { dir, files };
}

const run = (p, args) => runGsdTools(['review', ...args, '--json-errors'], p.dir);
const json = (r) => JSON.parse(r.output);
const reason = (r) => JSON.parse(r.error.trim().split('\n').pop()).reason;
const zones = (p, extra = []) => run(p, ['phase-zones', '--phase-dir', PHASE_DIR, '--files-from', 'files.txt', ...extra]);

describe('review phase-zones', () => {
  for (const [count, expected] of [[39, 1], [40, 1], [41, 2]]) {
    test(`[boundary] ${count} files → ${expected} correctness zone(s), the standards lens always`, () => {
      const p = project(count);
      const r = zones(p);
      assert.equal(r.success, true, r.error);
      const out = json(r);
      const correctness = out.reports.filter((x) => x.lens === 'correctness');
      assert.equal(correctness.length, expected);
      assert.ok(correctness.every((x) => x.files.length <= 40));
      assert.equal(correctness.flatMap((x) => x.files).length, count, 'every file lands in exactly one zone');
      assert.deepEqual(out.reports.filter((x) => x.lens !== 'correctness').map((x) => x.lens), ['standards']);
      assert.equal(out.review, `${PHASE_DIR}/01-REVIEW.md`);
      assert.ok(out.reports.every((x) => x.path.startsWith(`${PARTS}/`)), 'parts live beside the phase review, never under reviews/');
      assert.equal(JSON.parse(fs.readFileSync(path.join(p.dir, PARTS, 'zones.json'), 'utf-8')).files.length, count);
    });
  }

  test('[happy] --batch-size N-1 / N / N+1 over 3 files', () => {
    const p = project(3);
    assert.equal(json(zones(p, ['--batch-size', '2'])).reports.filter((x) => x.lens === 'correctness').length, 2);
    assert.equal(json(zones(p, ['--batch-size', '3'])).reports.filter((x) => x.lens === 'correctness').length, 1);
    assert.equal(json(zones(p, ['--batch-size', '4'])).reports.filter((x) => x.lens === 'correctness').length, 1);
  });

  test('[unhappy] usage and unresolvable inputs carry their reasons', () => {
    const p = project(2);
    assert.equal(reason(run(p, ['phase-zones'])), 'usage');
    assert.equal(reason(run(p, ['phase-zones', '--phase-dir', PHASE_DIR])), 'usage');
    assert.equal(reason(run(p, ['phase-zones', '--phase-dir', 'src', '--files-from', 'files.txt'])), 'usage');
    assert.equal(reason(zones(p, ['--depth', 'extreme'])), 'usage');
    assert.equal(reason(run(p, ['phase-zones', '--phase-dir', PHASE_DIR, '--files-from', 'missing.txt'])), 'window_review_unresolvable');
    write(p.dir, 'empty.txt', '\n');
    assert.equal(reason(run(p, ['phase-zones', '--phase-dir', PHASE_DIR, '--files-from', 'empty.txt'])), 'window_review_unresolvable');
  });
});

describe('review phase-compose', () => {
  function reviewed() {
    const p = project(41);
    assert.equal(zones(p).success, true);
    write(p.dir, `${PARTS}/REVIEW-correctness-1.md`, '### CR-01: Null deref\n\n**File:** `src/f001.js:2`\n\n### WR-01: Unused import\n\n**File:** `src/f002.js:1`\n');
    write(p.dir, `${PARTS}/REVIEW-correctness-2.md`, 'No issues.\n');
    write(p.dir, `${PARTS}/REVIEW-standards.md`, '### WR-01: Magic number\n\n**File:** `src/f041.js:2`\n');
    write(p.dir, `${PARTS}/REFUTATION.md`, '### correctness-1 WR-01: Unused import\nverdict: REFUTED\nevidence: src/f002.js:2 uses it.\n');
    return p;
  }

  test('[happy] writes <NN>-REVIEW.md in the phase-review frontmatter; refuted findings drop out', () => {
    const p = reviewed();
    const r = run(p, ['phase-compose', '--phase-dir', PHASE_DIR]);
    assert.equal(r.success, true, r.error);
    const out = json(r);
    assert.equal(out.review, `${PHASE_DIR}/01-REVIEW.md`);
    assert.equal(out.status, 'issues_found');
    assert.deepEqual(out.counts, { critical: 1, warning: 1, info: 0, total: 2, refuted: 1, unverified: 2 });
    const text = fs.readFileSync(path.join(p.dir, out.review), 'utf-8');
    const fm = rawFrontmatterMapping(text);
    assert.equal(fm.phase, '01-foo');
    assert.equal(fm.unit, 'phase');
    assert.equal(fm.files_reviewed, '41');
    assert.equal(fm.status, 'issues_found');
    assert.equal(fm.tip, undefined, 'a phase review carries no tip: it is not a window');
  });

  test('[unhappy] a zone that wrote no report makes the review incomplete, never clean', () => {
    const p = project(41);
    zones(p);
    write(p.dir, `${PARTS}/REVIEW-correctness-1.md`, 'No issues.\n');
    write(p.dir, `${PARTS}/REVIEW-standards.md`, 'No issues.\n');
    const out = json(run(p, ['phase-compose', '--phase-dir', PHASE_DIR]));
    assert.equal(out.status, 'incomplete');
    assert.deepEqual(out.missingReports, ['correctness-2']);
  });

  test('[unhappy] compose before phase-zones is unresolvable', () => {
    const p = project(1);
    assert.equal(reason(run(p, ['phase-compose', '--phase-dir', PHASE_DIR])), 'window_review_unresolvable');
  });

  test('[integration] the composed review is read by critical-left and settle like any phase review', () => {
    const p = reviewed();
    run(p, ['phase-compose', '--phase-dir', PHASE_DIR]);
    const left = run(p, ['critical-left', '--phase-dir', PHASE_DIR]);
    assert.equal(left.success, true, left.error);
    assert.equal(json(left).critical, 1, 'the Critical finding is visible to the gate');
    const settled = run(p, ['settle', '--phase-dir', PHASE_DIR]);
    assert.equal(settled.success, true, settled.error);
    assert.equal(json(settled).reviews.length, 1);
  });
});

describe('ADR-5208: a phase review is not window coverage (CR-1)', () => {
  const SHA = 'a'.repeat(40);
  const report = (label, lens, text) => ({ label, lens, path: `${label}.md`, text });
  const reports = [report('correctness', 'correctness', '### CR-01: x\n\n**File:** `a.js:1`\n'), report('standards', 'standards', 'ok\n')];

  test('the same parts compose into a window the gate counts and a phase review it refuses', () => {
    const window = composeWindowReview({
      window: { since: 'v1', sinceKind: 'ref', until: 'HEAD', tip: SHA, base: SHA.replace(/a/g, 'b'), boundary: null, phases: {}, unattributed: [] },
      files: ['a.js'], reports, refutation: null, reviewedAt: '2026-11-08T00:00:00.000Z',
    });
    const phase = composePhaseReview({ phase: '1', depth: 'standard', files: ['a.js'], reports, refutation: null, reviewedAt: '2026-11-08T00:00:00.000Z' });
    assert.equal(windowReviewProblem(window.text), null, 'control: a composed window covers');
    assert.notEqual(windowReviewProblem(phase.text), null, 'a phase review must not');
    // Even with a tip and base forged into its frontmatter, `unit: phase` keeps it out.
    const forged = phase.text.replace('unit: phase', `unit: phase\ntip: "${SHA}"\nbase: null`);
    assert.notEqual(windowReviewProblem(forged), null);
  });

  test('phaseZoneReports: 40 files fit one zone, 41 split, standards is never dropped', () => {
    const f = (n) => Array.from({ length: n }, (_, i) => `f${i}.js`);
    assert.deepEqual(phaseZoneReports('p', f(40)).map((r) => r.label), ['correctness', 'standards']);
    assert.deepEqual(phaseZoneReports('p', f(41)).map((r) => r.label), ['correctness-1', 'correctness-2', 'standards']);
  });
});

describe('shipped text: the phase review calls the zones step (source-text-is-the-product)', () => {
  const { REVIEW_SUBCOMMANDS } = require('../gsd-core/bin/lib/review-command-router.cjs');
  const root = path.resolve(__dirname, '..');
  const workflow = fs.readFileSync(path.join(root, 'gsd-core/workflows/code-review.md'), 'utf-8');
  const step = fs.readFileSync(path.join(root, 'gsd-core/workflows/code-review/steps/phase-zones.md'), 'utf-8');

  test('every `review <sub>` the step runs is a registered subcommand', () => {
    const used = [...step.matchAll(/gsd_run review ([a-z-]+)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(used)].sort(), ['phase-compose', 'phase-zones']);
    for (const sub of used) assert.ok(REVIEW_SUBCOMMANDS.includes(sub), sub);
  });

  test('spawn_reviewer reads the step; the step names the standards lens and the refuter', () => {
    assert.ok(workflow.includes('gsd-core/workflows/code-review/steps/phase-zones.md'));
    assert.ok(step.includes('gsd-standards-reviewer') && step.includes('gsd-finding-refuter'));
  });
});
