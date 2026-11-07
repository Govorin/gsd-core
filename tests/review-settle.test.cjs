'use strict';

/**
 * Review findings → final status (S10, CR-4 = CU-1). Every finding a review reports — phase or
 * window, Info included — ends as patched, backlog, deferred, wontfix or refuted; nothing is
 * dropped, and nobody has to type a status for autonomous to go on.
 *
 * Module: gsd-core/bin/lib/review-settle.cjs (compiled from src/review-settle.cts)
 * CLI:    gsd-tools review window-settle | settle-windows | settle
 *
 * Regression anchors: AUD-GYL-01 (A-IN-07), AUD-MNTS-14/15, LGA-02/08/09 — Info findings with a
 * recipe that no run took and no file recorded.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { composeWindowReview, NOT_SELECTED_REASON, findingFingerprint } = require('../gsd-core/bin/lib/window-review.cjs');
const {
  applyDispositionUpdates,
  phaseReviewFiles,
  phaseReviewLens,
  readDispositionRows,
  settlePhaseReview,
  settleWindowReview,
  settleWindowReviews,
} = require('../gsd-core/bin/lib/review-settle.cjs');

const WINDOW = { since: 'abc', sinceKind: 'ref', until: 'HEAD', tip: 'f'.repeat(40), base: null, boundary: null, phases: {}, unattributed: [] };

function finding(id, title, file, line) {
  return `### ${id}: ${title}\n\n**File:** \`${file}:${line}\`\n`;
}

/** A composed window REVIEW.md in `<project>/.planning/reviews/<name>/`. */
function writeWindow(project, name, findings, fixReport = null) {
  const dir = path.join(project, '.planning', 'reviews', name);
  fs.mkdirSync(dir, { recursive: true });
  const text = composeWindowReview({
    window: WINDOW, files: ['src/b.js'], reports: [{ label: 'correctness', lens: 'correctness', path: 'p', text: findings.join('\n') }], refutation: null, reviewedAt: 't',
  }).text;
  fs.writeFileSync(path.join(dir, 'REVIEW.md'), text);
  if (fixReport !== null) fs.writeFileSync(path.join(dir, 'REVIEW-FIX.md'), fixReport);
  return dir;
}

function writePhase(project, { review, fix = null, ledger = null }) {
  const dir = path.join(project, '.planning', 'phases', '03-checkout');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '03-REVIEW.md'), review);
  if (fix !== null) fs.writeFileSync(path.join(dir, '03-REVIEW-FIX.md'), fix);
  if (ledger !== null) fs.writeFileSync(path.join(dir, '03-REVIEW-DISPOSITION.md'), ledger);
  return dir;
}

function list(project, status = 'all') {
  const res = runGsdTools(['windows', 'list', '--status', status], project);
  assert.equal(res.success, true, res.error);
  return JSON.parse(res.output).entries;
}

const PHASE_REVIEW = [
  '# Phase 3 review',
  '',
  '## Critical Issues',
  '',
  finding('CR-01', 'Null deref', 'src/a.js', 5),
  '## Warnings',
  '',
  finding('WR-01', 'Off by one', 'src/a.js', 8),
  '## Info',
  '',
  finding('IN-01', 'Naming', 'src/a.js', 1),
  finding('IN-02', 'Fourth copy of the formatter', 'src/b.js', 2),
].join('\n');

describe('window findings: Info is recorded, not dropped (AUD-GYL-01, AUD-MNTS-14/15)', () => {
  test('0 / 1 / N Info findings: each lands in WINDOWS.md as deferred with the pipeline reason', (t) => {
    for (const n of [0, 1, 3]) {
      const project = createTempProject('rs-info-');
      t.after(() => cleanup(project));
      const dir = writeWindow(project, '2026-11-06-window', Array.from({ length: n }, (_, i) => finding(`IN-0${i + 1}`, `Naming ${i}`, 'src/b.js', i + 1)));
      const settled = settleWindowReview(project, dir);
      assert.equal(settled.recorded.length, n);
      const entries = list(project);
      assert.equal(entries.length, n);
      assert.ok(entries.every((e) => e.outcome === 'deferred' && e.kind === 'polish' && e.severity === 'info' && e.reason === NOT_SELECTED_REASON.info && /^wr:[0-9a-f]{10}$/.test(e.fingerprint)));
    }
  });

  test('Critical and Warning stay open (backlog) with a reason; a second settle records nothing twice', (t) => {
    const project = createTempProject('rs-open-');
    t.after(() => cleanup(project));
    const dir = writeWindow(project, '2026-11-06-window', [finding('CR-01', 'Null deref', 'src/b.js', 5), finding('WR-01', 'Off by one', 'src/b.js', 8), finding('IN-01', 'Naming', 'src/b.js', 1)]);
    const first = settleWindowReview(project, dir);
    assert.deepEqual(first.recorded.map((r) => [r.severity, r.outcome]), [['critical', 'backlog'], ['warning', 'backlog'], ['info', 'deferred']]);
    const again = settleWindowReview(project, dir);
    assert.deepEqual([again.recorded.length, again.alreadyRecorded], [0, 3]);
    assert.equal(list(project).length, 3);
    // The ship gate counts only what blocks: two open, the Info deferred.
    const status = JSON.parse(runGsdTools(['windows', 'status'], project).output).ledger;
    assert.deepEqual([status.open_count, status.deferred_count], [2, 1]);
  });

  test('a finding the fix pass fixed is not recorded; one fixed after it was recorded is closed', (t) => {
    const project = createTempProject('rs-fixed-');
    t.after(() => cleanup(project));
    const findings = [finding('CR-01', 'Null deref', 'src/b.js', 5), finding('IN-01', 'Naming', 'src/b.js', 1)];
    const dir = writeWindow(project, '2026-11-06-window', findings);
    settleWindowReview(project, dir);
    fs.writeFileSync(path.join(dir, 'REVIEW-FIX.md'), '---\nstatus: all_fixed\n---\n\n## Fixed Issues\n\n### CR-01: Null deref\n\n**Commit:** abc1234\n\n### IN-01: Naming\n');
    const after = settleWindowReview(project, dir);
    assert.deepEqual([after.recorded.length, after.fixed.length], [0, 2]);
    assert.deepEqual(list(project).map((e) => e.outcome), ['patched', 'patched']);
  });

  test('settle-windows settles every window review on disk, oldest first', (t) => {
    const project = createTempProject('rs-all-');
    t.after(() => cleanup(project));
    writeWindow(project, '2026-11-01-window', [finding('IN-01', 'Naming', 'src/b.js', 1)]);
    writeWindow(project, '2026-11-05-window', [finding('WR-01', 'Off by one', 'src/b.js', 8)]);
    const settled = settleWindowReviews(project);
    assert.equal(settled.windows, 2);
    assert.deepEqual(list(project).map((e) => [e.phase, e.outcome]), [['2026-11-01-window', 'deferred'], ['2026-11-05-window', 'backlog']]);
  });

  test('the CLI: window-settle reports what it recorded; a directory outside reviews/ is a usage error', (t) => {
    const project = createTempProject('rs-cli-');
    t.after(() => cleanup(project));
    writeWindow(project, '2026-11-06-window', [finding('IN-01', 'Naming', 'src/b.js', 1)]);
    const ok = runGsdTools(['review', 'window-settle', '--dir', '.planning/reviews/2026-11-06-window'], project);
    assert.equal(ok.success, true, ok.error);
    assert.equal(JSON.parse(ok.output).recorded.length, 1);
    assert.equal(runGsdTools(['review', 'window-settle', '--dir', '.planning/phases'], project).success, false);
    assert.equal(runGsdTools(['review', 'settle-windows'], project).success, true);
    assert.equal(list(project).length, 1, 'settle-windows after window-settle records nothing new');
  });
});

describe('phase findings: no finding leaves the phase without a status (LGA-02/08/09)', () => {
  const ledgerOf = (rows) => [
    '---', 'phase: 03', 'review: 03-REVIEW.md', 'titles: json', 'findings:',
    ...rows.flatMap(([id, sev, d]) => [`  - id: ${id}`, `    severity: ${sev}`, `    disposition: ${d}`]),
    `open: ${rows.filter(([, , d]) => d === 'open').length}`, `total: ${rows.length}`, 'recorded: 2026-11-06T00:00:00.000Z', '---', '',
    '# Phase 03: Code Review Disposition', '',
    '| Finding | Severity | Disposition | Source |', '|---------|----------|-------------|--------|',
    ...rows.map(([id, sev, d, src]) => `| ${id} | ${sev} | ${d} | ${src} |`), '',
  ].join('\n');

  test('without a fix pass every finding is recorded once: Info deferred, the rest backlog', (t) => {
    const project = createTempProject('rs-phase-');
    t.after(() => cleanup(project));
    const dir = writePhase(project, { review: PHASE_REVIEW });
    const [settled] = require('../gsd-core/bin/lib/review-settle.cjs').settlePhaseReviews(project, dir, '3');
    assert.deepEqual([settled.findings, settled.patched, settled.recorded.length], [4, 0, 4]);
    assert.deepEqual(list(project).map((e) => [e.severity, e.outcome, e.phase]), [
      ['critical', 'backlog', '3'], ['warning', 'backlog', '3'], ['info', 'deferred', '3'], ['info', 'deferred', '3'],
    ]);
    assert.equal(list(project).every((e) => e.reason !== ''), true);
  });

  test('the fixer took Critical and Warning: only the Info are recorded, as deferred (the default fix scope)', (t) => {
    const project = createTempProject('rs-scope-');
    t.after(() => cleanup(project));
    const fix = '---\nstatus: all_fixed\n---\n\n## Fixed Issues\n\n### CR-01: Null deref\n\n### WR-01: Off by one\n';
    const dir = writePhase(project, { review: PHASE_REVIEW, fix });
    const [settled] = require('../gsd-core/bin/lib/review-settle.cjs').settlePhaseReviews(project, dir, '3');
    assert.deepEqual([settled.patched, settled.recorded.map((r) => r.severity)], [2, ['info', 'info']]);
    assert.deepEqual(list(project).map((e) => e.outcome), ['deferred', 'deferred']);
  });

  test('the disposition ledger: open rows become deferred with the registry id; frontmatter and count follow', (t) => {
    const project = createTempProject('rs-ledger-');
    t.after(() => cleanup(project));
    const ledger = ledgerOf([['CR-01', 'critical', 'fixed', 'REVIEW-FIX.md'], ['WR-01', 'warning', 'open', '-'], ['IN-01', 'info', 'open', '-'], ['IN-02', 'info', 'deferred', 'owner: revisit in v2']]);
    const dir = writePhase(project, {
      review: PHASE_REVIEW,
      fix: '---\nstatus: partial\n---\n\n## Fixed Issues\n\n### CR-01: Null deref\n',
      ledger,
    });
    const reviewFile = path.join(dir, '03-REVIEW.md');
    const settled = settlePhaseReview(project, reviewFile, '3');
    assert.equal(settled.ledgerRows, 2, 'the two open rows are rewritten; the fixed and the hand-deferred rows are left alone');
    const rows = readDispositionRows(fs.readFileSync(path.join(dir, '03-REVIEW-DISPOSITION.md'), 'utf8'));
    assert.deepEqual([...rows].map(([id, r]) => [id, r.disposition]), [['CR-01', 'fixed'], ['WR-01', 'deferred'], ['IN-01', 'deferred'], ['IN-02', 'deferred']]);
    assert.match(rows.get('WR-01').source, /^backlog: WINDOWS\.md #\d+ — not selected by fix scope/);
    assert.match(rows.get('IN-01').source, /^deferred: WINDOWS\.md #\d+ — not selected by fix scope \(info\)/);
    assert.equal(rows.get('IN-02').source, 'owner: revisit in v2');
    const text = fs.readFileSync(path.join(dir, '03-REVIEW-DISPOSITION.md'), 'utf8');
    assert.match(text, /^open: 0$/m);
    assert.equal((text.match(/^ {4}disposition: deferred$/gm) ?? []).length, 3);
    // The owner's own `deferred` reason is what the registry records for that finding.
    const owner = list(project).find((e) => e.description.includes('IN-02'));
    assert.deepEqual([owner.outcome, owner.reason], ['deferred', 'owner: revisit in v2']);
  });

  test('a fixer-skipped finding keeps the fixer reason in the registry', (t) => {
    const project = createTempProject('rs-skip-');
    t.after(() => cleanup(project));
    const dir = writePhase(project, {
      review: PHASE_REVIEW,
      ledger: ledgerOf([['CR-01', 'critical', 'skipped', 'needs a schema migration'], ['WR-01', 'warning', 'open', '-'], ['IN-01', 'info', 'open', '-'], ['IN-02', 'info', 'open', '-']]),
    });
    settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3');
    const cr = list(project).find((e) => e.description.includes('CR-01'));
    assert.deepEqual([cr.outcome, cr.reason], ['backlog', 'fix pass skipped it: needs a schema migration']);
  });

  test('settling twice records once; a fix that lands later closes the entry', (t) => {
    const project = createTempProject('rs-twice-');
    t.after(() => cleanup(project));
    const dir = writePhase(project, { review: PHASE_REVIEW });
    const reviewFile = path.join(dir, '03-REVIEW.md');
    settlePhaseReview(project, reviewFile, '3');
    const again = settlePhaseReview(project, reviewFile, '3');
    assert.deepEqual([again.recorded.length, again.alreadyRecorded], [0, 4]);
    fs.writeFileSync(path.join(dir, '03-REVIEW-FIX.md'), '---\nstatus: partial\n---\n\n## Fixed Issues\n\n### CR-01: Null deref\n');
    const closed = settlePhaseReview(project, reviewFile, '3');
    assert.equal(closed.fixed.length, 1);
    assert.deepEqual(list(project, 'fixed').map((e) => [e.severity, e.outcome]), [['critical', 'patched']]);
  });

  test('a phase with no review settles nothing and touches no registry', (t) => {
    const project = createTempProject('rs-none-');
    t.after(() => cleanup(project));
    const dir = path.join(project, '.planning', 'phases', '04-empty');
    fs.mkdirSync(dir, { recursive: true });
    assert.deepEqual(phaseReviewFiles(dir), []);
    assert.equal(fs.existsSync(path.join(project, '.planning', 'WINDOWS.md')), false);
  });

  test('the CLI: settle --phase-dir; a directory outside .planning is a usage error', (t) => {
    const project = createTempProject('rs-phase-cli-');
    t.after(() => cleanup(project));
    writePhase(project, { review: PHASE_REVIEW });
    const ok = runGsdTools(['review', 'settle', '--phase-dir', '.planning/phases/03-checkout', '--phase', '3'], project);
    assert.equal(ok.success, true, ok.error);
    assert.equal(JSON.parse(ok.output).reviews[0].recorded.length, 4);
    assert.equal(runGsdTools(['review', 'settle', '--phase-dir', '../elsewhere'], project).success, false);
  });

  test('the fingerprint of a phase finding is lens, file and title — never its id or line', () => {
    const a = findingFingerprint(phaseReviewLens('3'), { id: 'WR-01', file: 'src/a.js', title: 'Off  by one!' });
    assert.equal(a, findingFingerprint(phaseReviewLens('3'), { id: 'WR-09', file: 'src/a.js', title: 'off by one' }));
  });
});

describe('applyDispositionUpdates', () => {
  test('rows not named stay byte-identical; a pipe in the source is escaped; no update returns the text', () => {
    const text = '---\nfindings:\n  - id: IN-01\n    severity: info\n    disposition: open\nopen: 1\ntotal: 1\n---\n\n| IN-01 | info | open | - |\n';
    assert.equal(applyDispositionUpdates(text, new Map()), text);
    const out = applyDispositionUpdates(text, new Map([['IN-01', { disposition: 'deferred', source: 'a | b' }]]));
    assert.match(out, /^\| IN-01 \| info \| deferred \| a \\\| b \|$/m);
    assert.match(out, /^ {4}disposition: deferred$/m);
    assert.match(out, /^open: 0$/m);
    assert.equal(applyDispositionUpdates(text, new Map([['IN-09', { disposition: 'deferred', source: 'x' }]])), text);
  });
});

// ─── Independent review fixes: fingerprints per phase, lazy registry, workstream, files, filters ──────

describe('phase fingerprints (CR-1): per phase, per occurrence — never per line', () => {
  const { phaseFingerprints } = require('../gsd-core/bin/lib/review-settle.cjs');
  const { parseReviewFindings } = require('../gsd-core/bin/lib/window-review.cjs');
  const two = (l1, l2) => `# R\n\n### WR-01: Same title\n\n**File:** \`src/a.js:${l1}\`\n\n### WR-02: Same title\n\n**File:** \`src/a.js:${l2}\`\n`;

  test('two findings with one file and one title in ONE review are two registry entries', (t) => {
    const project = createTempProject('rs-dup-');
    t.after(() => cleanup(project));
    const dir = writePhase(project, { review: two(5, 9) });
    const settled = settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3');
    assert.equal(settled.recorded.length, 2);
    assert.equal(new Set(settled.recorded.map((r) => r.fingerprint)).size, 2);
  });

  test('the fingerprint survives lines moving and findings keeping their order', () => {
    const fp = (review) => [...phaseFingerprints(parseReviewFindings(review), '3').values()];
    assert.deepEqual(fp(two(5, 9)), fp(two(50, 90)));
  });

  test('the same file and title in two phases are two findings; a fix in one closes only its own entry', (t) => {
    const project = createTempProject('rs-phases-');
    t.after(() => cleanup(project));
    const review = '# R\n\n### WR-01: Same title\n\n**File:** `src/a.js:5`\n';
    const d3 = writePhase(project, { review });
    const d5 = path.join(project, '.planning', 'phases', '05-other');
    fs.mkdirSync(d5, { recursive: true });
    fs.writeFileSync(path.join(d5, '05-REVIEW.md'), review);
    assert.equal(settlePhaseReview(project, path.join(d3, '03-REVIEW.md'), '3').recorded.length, 1);
    assert.equal(settlePhaseReview(project, path.join(d5, '05-REVIEW.md'), '5').recorded.length, 1, 'phase 5 is not swallowed by phase 3');
    fs.writeFileSync(path.join(d5, '05-REVIEW-FIX.md'), '---\nstatus: all_fixed\n---\n\n## Fixed Issues\n\n### WR-01: Same title\n');
    settlePhaseReview(project, path.join(d5, '05-REVIEW.md'), '5');
    assert.deepEqual(list(project).map((e) => [e.phase, e.outcome]), [['3', 'backlog'], ['5', 'patched']]);
  });

  test('03 and 3 are one phase: one spelling in the entry, and windows list --phase matches either', (t) => {
    const project = createTempProject('rs-norm-');
    t.after(() => cleanup(project));
    const dir = writePhase(project, { review: '# R\n\n### WR-01: A\n\n**File:** `src/a.js:1`\n' });
    settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '03');
    assert.equal(list(project)[0].phase, '3');
    for (const phase of ['3', '03']) {
      const out = JSON.parse(runGsdTools(['windows', 'list', '--phase', phase], project).output);
      assert.equal(out.count, 1);
    }
  });
});

describe('the registry is read lazily and through its own path (WR-1, WR-2)', () => {
  test('a clean review leaves a damaged WINDOWS.md alone', (t) => {
    const project = createTempProject('rs-lazy-');
    t.after(() => cleanup(project));
    fs.writeFileSync(path.join(project, '.planning', 'WINDOWS.md'), '<<<<<<< HEAD\nnot a ledger\n>>>>>>> other\n');
    const dir = writePhase(project, { review: '---\nstatus: clean\n---\n\n# R\n' });
    const [settled] = require('../gsd-core/bin/lib/review-settle.cjs').settlePhaseReviews(project, dir, '3');
    assert.deepEqual([settled.findings, settled.recorded.length], [0, 0]);
    const win = writeWindow(project, '2026-11-06-window', []);
    assert.equal(settleWindowReview(project, win).recorded.length, 0);
  });

  test('a finding to record with a damaged registry refuses, and names the repair', (t) => {
    const project = createTempProject('rs-damaged-');
    t.after(() => cleanup(project));
    fs.writeFileSync(path.join(project, '.planning', 'WINDOWS.md'), 'not a ledger\n');
    const dir = writePhase(project, { review: PHASE_REVIEW });
    assert.throws(() => settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3'), (e) => e.reason === 'windows_ledger_malformed');
  });

  test('under a workstream the finding is recorded and closed in the workstream registry', (t) => {
    const project = createTempProject('rs-ws-');
    t.after(() => cleanup(project));
    const wsDir = path.join(project, '.planning', 'workstreams', 'ws1');
    const dir = path.join(wsDir, 'phases', '05-b');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '05-REVIEW.md'), '# R\n\n### WR-01: Bad thing\n\n**File:** `src/a.ts:10`\n');
    const env = { GSD_WORKSTREAM: 'ws1' };
    const run = (args) => runGsdTools(args, project, env);
    assert.equal(run(['review', 'settle', '--phase-dir', '.planning/workstreams/ws1/phases/05-b', '--phase', '5']).success, true);
    assert.equal(fs.existsSync(path.join(wsDir, 'WINDOWS.md')), true, 'the registry is the workstream one');
    assert.equal(fs.existsSync(path.join(project, '.planning', 'WINDOWS.md')), false);
    fs.writeFileSync(path.join(dir, '05-REVIEW-FIX.md'), '---\nstatus: all_fixed\n---\n\n## Fixed Issues\n\n### WR-01: Bad thing\n');
    assert.equal(run(['review', 'settle', '--phase-dir', '.planning/workstreams/ws1/phases/05-b', '--phase', '5']).success, true);
    const out = JSON.parse(run(['windows', 'list', '--status', 'all']).output);
    assert.deepEqual(out.entries.map((e) => e.outcome), ['patched'], 'the fix closed the entry where it was recorded');
    assert.equal(JSON.parse(run(['windows', 'status']).output).ledger.open_count, 0);
  });
});

describe('what a settle changed is reported for the docs commit (WR-3)', () => {
  test('--raw prints the registry and the rewritten ledger, one per line; nothing changed prints nothing', (t) => {
    const project = createTempProject('rs-files-');
    t.after(() => cleanup(project));
    const ledger = '---\nfindings:\n  - id: WR-01\n    severity: warning\n    disposition: open\nopen: 1\n---\n\n| Finding | Severity | Disposition | Source |\n|---|---|---|---|\n| WR-01 | warning | open | - |\n';
    writePhase(project, { review: '# R\n\n### WR-01: A\n\n**File:** `src/a.js:1`\n', ledger });
    const args = ['review', 'settle', '--phase-dir', '.planning/phases/03-checkout', '--phase', '3', '--raw'];
    assert.deepEqual(runGsdTools(args, project).output.trim().split('\n'), ['.planning/WINDOWS.md', '.planning/phases/03-checkout/03-REVIEW-DISPOSITION.md']);
    assert.equal(runGsdTools(args, project).output.trim(), '', 'the second settle changes nothing');
  });
});

describe('windows list filters (WR-5)', () => {
  test('--severity keeps review findings of those severities (entries that are not findings stay) and --limit caps the rows', (t) => {
    const project = createTempProject('rs-filter-');
    t.after(() => cleanup(project));
    const dir = writePhase(project, { review: PHASE_REVIEW });
    settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3');
    runGsdTools(['windows', 'append', '--kind', 'stub', '--phase', '3', '--description', 'a stub'], project);
    const ask = (...a) => JSON.parse(runGsdTools(['windows', 'list', ...a], project).output);
    assert.equal(ask().count, 5);
    assert.deepEqual(ask('--severity', 'critical,warning').entries.map((e) => e.severity), ['critical', 'warning', null]);
    assert.deepEqual([ask('--limit', '2').count, ask('--limit', '2').total], [2, 5]);
    assert.equal(runGsdTools(['windows', 'list', '--severity', 'blocker'], project).success, false);
    assert.equal(runGsdTools(['windows', 'list', '--limit', '0'], project).success, false);
  });
});

describe('settle files and the workstream registry (IN-C, IN-D)', () => {
  test('under a workstream --raw prints the workstream registry; every path is a regular file inside .planning/', (t) => {
    const project = createTempProject('rs-ws-raw-');
    t.after(() => cleanup(project));
    const dir = path.join(project, '.planning', 'workstreams', 'ws1', 'phases', '05-b');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '05-REVIEW.md'), '# R\n\n### WR-01: Bad thing\n\n**File:** `src/a.ts:10`\n');
    const out = runGsdTools(['review', 'settle', '--phase-dir', '.planning/workstreams/ws1/phases/05-b', '--phase', '5', '--raw'], project, { GSD_WORKSTREAM: 'ws1' });
    assert.equal(out.success, true, out.error);
    const files = out.output.trim().split('\n');
    assert.deepEqual(files, ['.planning/workstreams/ws1/WINDOWS.md']);
    for (const f of files) {
      assert.ok(f.startsWith('.planning/') && !f.includes('..'));
      assert.ok(fs.statSync(path.join(project, f)).isFile() && !fs.lstatSync(path.join(project, f)).isSymbolicLink());
    }
  });

  test('a fixed finding with an unreadable registry reports a warning in the settlement (IN-A)', (t) => {
    const project = createTempProject('rs-warn-');
    t.after(() => cleanup(project));
    fs.writeFileSync(path.join(project, '.planning', 'WINDOWS.md'), 'not a ledger\n');
    const dir = writePhase(project, { review: PHASE_REVIEW, fix: '---\nstatus: all_fixed\n---\n\n## Fixed Issues\n\n### CR-01: Null deref\n\n### WR-01: Off by one\n\n### IN-01: Naming\n\n### IN-02: Fourth copy of the formatter\n' });
    const settled = settlePhaseReview(project, path.join(dir, '03-REVIEW.md'), '3');
    assert.equal(settled.warnings.length, 1);
    assert.match(settled.warnings[0], /^4 fixed finding\(s\) not closed in the registry/);
  });
});
