'use strict';

/**
 * The review curator, MVP (F8 of the November 2026 usage review; CU-2, CU-11, CU-3).
 *
 * Module: gsd-core/bin/lib/review-curator.cjs (compiled from src/review-curator.cts)
 * CLI:    gsd-tools review curate | guards | outcomes | quality-map
 * Hooks:  review window-compose, phase complete, the code-review milestone:pre step, retro prepare
 *
 * Regression anchors: GYL window 2026-10-30 (8 findings `Guarded by: review only`, 2 at `warn`,
 * nobody read the line); a lens that waived findings was never visible as noisy.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, createTempGitProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { composeWindowReview, findingFingerprint, parseReviewFindings } = require('../gsd-core/bin/lib/window-review.cjs');
const curator = require('../gsd-core/bin/lib/review-curator.cjs');

const ROOT = path.join(__dirname, '..');
const WINDOW = { since: 'abc', sinceKind: 'ref', until: 'HEAD', tip: 'f'.repeat(40), base: null, boundary: null, phases: {}, unattributed: [] };
const T = { percent: 10, minSample: 20, windows: 3 };

function lensText(items) {
  return items.map((f, i) => `### WR-${String(i + 1).padStart(2, '0')}: ${f.title}\n\n**File:** \`${f.file ?? 'src/a.js'}:1\`\n\n**Guarded by:** ${f.guard ?? 'review only'}\n`).join('\n');
}

/** A composed window review (the form `window-compose` writes) as the curator reads it. */
function windowReview(name, byLens, fixReport = null) {
  const reports = Object.entries(byLens).map(([label, items]) => ({ label, lens: label.replace(/-\d+$/, ''), path: 'p', text: lensText(items) }));
  const text = composeWindowReview({ window: WINDOW, files: ['src/a.js'], reports, refutation: null, reviewedAt: 't' }).text;
  return { path: `.planning/reviews/${name}/REVIEW.md`, kind: 'window', text, findings: parseReviewFindings(text), fixReport, window: name };
}

function waived(lens, f, n) {
  const fingerprint = findingFingerprint(lens, { file: f.file ?? 'src/a.js', title: f.title, id: 'WR-01' });
  return { id: n, kind: 'deviation', phase: 'w', file: f.file ?? 'src/a.js', line: 1, description: `${f.title} [${fingerprint}]`, status: 'waived', reason: 'not a problem', recorded_at: 't', resolved_at: null, fingerprint };
}

function fixedEntry(lens, f, n) {
  return { ...waived(lens, f, n), status: 'fixed', reason: '' };
}

const items = (n, prefix = 'rule') => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i}`, guard: 'eslint no-x (CI, error)' }));

describe('guardClass (CU-2)', () => {
  test('review only, weak, mechanism, unstated', () => {
    assert.equal(curator.guardClass('review only'), 'review-only');
    assert.equal(curator.guardClass('Review-only — nothing runs it'), 'review-only');
    assert.equal(curator.guardClass('eslint boundaries at warn in CI'), 'weak');
    assert.equal(curator.guardClass('rule not enforced in CI'), 'weak');
    assert.equal(curator.guardClass('eslint no-x (CI, error)'), 'mechanism');
    assert.equal(curator.guardClass(null), 'unstated');
    assert.equal(curator.guardClass('  '), 'unstated');
  });
});

describe('guardSummary: the GYL window gives 8 review-only and 2 weak (CU-2)', () => {
  const review = windowReview('2026-10-30-window', {
    standards: [
      ...Array.from({ length: 8 }, (_, i) => ({ title: `Handler ${i} exceeds 300 lines`, file: `src/h${i}.ts`, guard: 'review only' })),
      { title: 'Boundary import', file: 'src/b.ts', guard: 'no-restricted-imports at warn' },
      { title: 'Boundary import', file: 'src/c.ts', guard: 'no-restricted-imports at warn' },
    ],
  });
  const summary = curator.guardSummary([review]);

  test('counts by guard', () => {
    assert.deepEqual([summary.total, summary.reviewOnly, summary.weak, summary.mechanism], [10, 8, 2, 0]);
  });

  test('a rule class is one ref however many files it is on; the kind is part of the ref', () => {
    const weak = summary.groups.find((g) => g.kind === 'weak');
    assert.equal(weak.findings, 2);
    assert.equal(weak.files, 2);
    assert.match(weak.ref, /^review-guard:[0-9a-f]{10}$/);
    assert.notEqual(curator.guardRef('weak', 'Boundary import'), curator.guardRef('review-only', 'Boundary import'));
    assert.equal(summary.groups.length, 9, '8 distinct titles + the weak class');
    assert.equal(summary.groups[0].ref, weak.ref, 'most findings first');
  });

  test('evidence is capped', () => {
    const many = windowReview('w', { standards: Array.from({ length: curator.MAX_GUARD_REFS + 5 }, (_, i) => ({ title: `T ${i}`, guard: 'review only' })) });
    assert.equal(curator.guardEvidence(curator.guardSummary([many])).length, curator.MAX_GUARD_REFS);
  });

  test('a finding with a mechanism is not a candidate', () => {
    const only = curator.guardSummary([windowReview('w', { standards: items(3) })]);
    assert.deepEqual([only.mechanism, only.groups.length], [3, 0]);
  });
});

describe('outcomes: noise by lens with a probation (CU-11)', () => {
  /** `useless` waived and `useful` fixed findings of one lens in one window; returns the outcomes. */
  function noise(useless, useful, thresholds = T) {
    const list = [...items(useless, 'noisy'), ...items(useful, 'good')];
    const review = windowReview('2026-11-01-window', { standards: list });
    const ledger = [
      ...items(useless, 'noisy').map((f, i) => waived('standards', f, i + 1)),
      ...items(useful, 'good').map((f, i) => fixedEntry('standards', f, 1000 + i)),
    ];
    return curator.computeOutcomes([review], ledger, thresholds);
  }

  for (const [useless, useful, noisy] of [[1, 99, false], [9, 91, false], [10, 90, true], [11, 89, true]]) {
    test(`${useless}% useless of 100 decided: ${noisy ? 'probation' : 'ok'} (9/10/11 boundary)`, () => {
      const o = noise(useless, useful);
      assert.equal(o.lenses[0].decided, 100);
      assert.equal(o.lenses[0].noisy, noisy);
      assert.deepEqual(o.probation, noisy ? ['standards'] : []);
    });
  }

  for (const [decided, noisy] of [[19, false], [20, true], [21, true]]) {
    test(`${decided} decided, all useless: ${noisy ? 'probation' : 'too small a sample'} (19/20/21 boundary)`, () => {
      const o = noise(decided, 0);
      assert.equal(o.lenses[0].noisy, noisy);
    });
  }

  test('deferred, unsettled and refuted findings are not decided; only patched, backlog and wontfix are', () => {
    const list = items(4);
    const review = windowReview('w', { standards: list });
    const ledger = [
      waived('standards', list[0], 1),
      { ...waived('standards', list[1], 2), status: 'deferred', reason: 'info' },
      { ...waived('standards', list[2], 3), status: 'open', reason: '' },
    ];
    const o = curator.computeOutcomes([review], ledger, T);
    assert.deepEqual(o.counts, { patched: 0, backlog: 1, wontfix: 1, deferred: 1, unsettled: 1 });
    assert.equal(o.lenses[0].decided, 2);
  });

  test('a fix report counts as patched when the registry has no entry', () => {
    const list = items(2);
    const review = windowReview('w', { standards: list }, '## Fixed Issues\n\n### WR-01: x\n');
    assert.equal(curator.computeOutcomes([review], [], T).counts.patched, 1);
  });

  test('only the newest N window reviews are sampled', () => {
    const f = items(1, 'old');
    const windows = ['2026-10-01-window', '2026-10-02-window', '2026-10-03-window', '2026-10-04-window'].map((n, i) => windowReview(n, { standards: i === 0 ? f : items(1, `n${i}`) }));
    const o = curator.computeOutcomes(windows, [], T);
    assert.deepEqual(o.windowsRead, ['2026-10-02-window', '2026-10-03-window', '2026-10-04-window']);
    assert.equal(o.lenses[0].decided + o.counts.unsettled, 3);
  });

  test('a correctness batch label counts as the correctness lens', () => {
    const o = curator.computeOutcomes([windowReview('w', { 'correctness-2': items(1) })], [], T);
    assert.deepEqual(o.lenses.map((l) => l.name), ['correctness']);
  });

  test('a noisy rule gets its own card, separate from the lens', () => {
    const list = Array.from({ length: 20 }, (_, i) => ({ title: `Ordinary ${i}`, guard: 'review only' }));
    const noisyRule = Array.from({ length: 20 }, (_, i) => ({ title: `Same smell ${i}`, guard: 'eslint max-lines (CI, error)', file: `src/f${i}.js` }));
    const review = windowReview('w', { standards: [...list, ...noisyRule] });
    const ledger = [...noisyRule.map((f, i) => waived('standards', f, i + 1)), ...list.map((f, i) => fixedEntry('standards', f, 100 + i))];
    const o = curator.computeOutcomes([review], ledger, T);
    assert.equal(o.noisyRules.length, 1);
    assert.match(o.rules.find((r) => r.noisy).label, /max-lines/);
  });
});

describe('quality map: dimensions, no single score (CU-3)', () => {
  const base = (previous) => ({
    reviews: [windowReview('w', { standards: items(2) })],
    guards: curator.guardSummary([windowReview('w', { standards: items(2) })]),
    outcomes: curator.computeOutcomes([windowReview('w', { standards: items(2) })], [], T),
    ledger: [],
    prepass: { exports: [1, 2, 3], complexity: { rises: [1] } },
    arch: null,
    previous,
  });

  test('eight dimensions, each from its own source; sourceless ones say so', () => {
    const map = curator.buildQualityMap(base(new Map()));
    assert.deepEqual(map.dimensions.map((d) => d.key), ['fate', 'noise', 'review_only_share', 'repeat', 'accumulation', 'size', 'structure', 'docs_freshness']);
    const byKey = Object.fromEntries(map.dimensions.map((d) => [d.key, d]));
    assert.equal(byKey.fate.value, 2, 'two findings no ledger entry or fix report covers');
    assert.equal(byKey.accumulation.value, 3);
    assert.equal(byKey.size.value, 1);
    assert.deepEqual([byKey.structure.value, byKey.structure.trend], [null, 'no-source']);
    assert.equal(byKey.docs_freshness.trend, 'no-source');
  });

  test('there is no aggregate anywhere in the map', () => {
    const json = JSON.stringify(curator.buildQualityMap(base(new Map())));
    for (const key of ['score', 'overall', 'average', 'total', 'index', 'grade']) assert.equal(json.includes(`"${key}"`), false, key);
  });

  test('trend compares with the previous map: better, worse, same, new', () => {
    const trend = (prev) => curator.buildQualityMap(base(new Map([['accumulation', prev]]))).dimensions.find((d) => d.key === 'accumulation').trend;
    assert.equal(trend(5), 'better');
    assert.equal(trend(1), 'worse');
    assert.equal(trend(3), 'same');
    assert.equal(curator.buildQualityMap(base(new Map())).dimensions.find((d) => d.key === 'accumulation').trend, 'new');
  });
});

/** A project with one composed window review on disk, as `review window-compose` leaves it. */
function projectWithWindow(prefix, { guards = ['review only', 'review only', 'no-x at warn'] } = {}) {
  const project = createTempGitProject(prefix);
  const dir = path.join(project, '.planning', 'reviews', '2026-11-01-window');
  fs.mkdirSync(dir, { recursive: true });
  const text = composeWindowReview({
    window: WINDOW, files: ['src/a.js'],
    reports: [{ label: 'standards', lens: 'standards', path: 'p', text: lensText(guards.map((g, i) => ({ title: `Smell ${i}`, guard: g, file: `src/f${i}.js` }))) }],
    refutation: null, reviewedAt: 't',
  }).text;
  fs.writeFileSync(path.join(dir, 'REVIEW.md'), text);
  return project;
}

describe('CLI: review guards | outcomes | quality-map | curate', () => {
  test('guards lists the rule classes; curate writes the card and answers as a stage', (t) => {
    const project = projectWithWindow('curator-cli-');
    t.after(() => cleanup(project));
    const guards = JSON.parse(runGsdTools(['review', 'guards'], project).output);
    assert.deepEqual([guards.reviewOnly, guards.weak, guards.groups.length], [2, 1, 3]);

    const res = runGsdTools(['review', 'curate', '--milestone', 'v1.0'], project);
    assert.equal(res.success, true, res.error);
    const out = JSON.parse(res.output);
    assert.equal(out.decision, 'suggest');
    assert.match(out.message, /^Review curator: 3 rule class\(es\) only a reviewer catches/);
    const card = JSON.parse(fs.readFileSync(path.join(project, '.planning', 'reviews', 'CURATOR.json'), 'utf-8'));
    assert.equal(card.map.dimensions.length, 8);
    assert.equal(fs.existsSync(path.join(project, '.planning', 'reviews', 'CURATOR.md')), true);

    const map = JSON.parse(runGsdTools(['review', 'quality-map'], project).output);
    assert.equal(map.dimensions[0].key, 'fate');
    assert.equal(JSON.parse(runGsdTools(['review', 'outcomes'], project).output).lenses[0].name, 'standards');
  });

  test('a second curate reports the trend against the first', (t) => {
    const project = projectWithWindow('curator-trend-');
    t.after(() => cleanup(project));
    runGsdTools(['review', 'curate'], project);
    const dim = (d) => d.dimensions.find((x) => x.key === 'fate');
    const first = dim(JSON.parse(fs.readFileSync(path.join(project, '.planning', 'reviews', 'CURATOR.json'), 'utf-8')).map);
    assert.equal(first.trend, 'new');
    runGsdTools(['review', 'curate'], project);
    const second = dim(JSON.parse(fs.readFileSync(path.join(project, '.planning', 'reviews', 'CURATOR.json'), 'utf-8')).map);
    assert.deepEqual([second.trend, second.previous], ['same', first.value]);
  });

  test('a project that was never reviewed: skip, and no files', (t) => {
    const project = createTempProject('curator-none-');
    t.after(() => cleanup(project));
    const out = JSON.parse(runGsdTools(['review', 'curate'], project).output);
    assert.deepEqual([out.decision, out.message, out.files], ['skip', null, []]);
    assert.equal(fs.existsSync(path.join(project, '.planning', 'reviews')), false);
  });

  test('code_review.curator=false switches it off', (t) => {
    const project = projectWithWindow('curator-off-');
    t.after(() => cleanup(project));
    assert.equal(runGsdTools(['config-set', 'code_review.curator', 'false'], project).success, true);
    const out = JSON.parse(runGsdTools(['review', 'curate'], project).output);
    assert.deepEqual([out.decision, out.disabled], ['skip', true]);
    assert.equal(fs.existsSync(path.join(project, '.planning', 'reviews', 'CURATOR.json')), false);
  });

  test('a malformed --milestone or --phase is a usage error', (t) => {
    const project = projectWithWindow('curator-usage-');
    t.after(() => cleanup(project));
    assert.equal(runGsdTools(['review', 'curate', '--milestone', 'v1 2'], project).success, false);
    assert.equal(runGsdTools(['review', 'curate', '--phase', 'abc'], project).success, false);
    assert.equal(runGsdTools(['review', 'curate', '--phase', '03.1'], project).success, true);
  });

  test('the noise thresholds come from code_review.noise_* config', (t) => {
    const project = projectWithWindow('curator-cfg-');
    t.after(() => cleanup(project));
    assert.equal(runGsdTools(['config-set', 'code_review.noise_min_sample', '7'], project).success, true);
    assert.equal(JSON.parse(runGsdTools(['review', 'outcomes'], project).output).thresholds.minSample, 7);
  });
});

describe('triggers: the curator runs by itself (D5)', () => {
  test('window-compose runs it and reports its line', (t) => {
    const project = createTempGitProject('curator-compose-');
    t.after(() => cleanup(project));
    const dir = path.join(project, '.planning', 'reviews', '2026-11-02-window');
    fs.mkdirSync(dir, { recursive: true });
    const lensPath = '.planning/reviews/2026-11-02-window/REVIEW-standards.md';
    fs.writeFileSync(path.join(project, lensPath), lensText([{ title: 'Handler too long', guard: 'review only' }]));
    fs.writeFileSync(path.join(dir, 'prepass.json'), JSON.stringify({
      version: 1, status: 'ok', reason: null, window: WINDOW, files: ['src/a.js'], reports: [{ label: 'standards', lens: 'standards', path: lensPath }],
    }));
    const res = runGsdTools(['review', 'window-compose', '--dir', dir], project);
    assert.equal(res.success, true, res.error);
    assert.match(JSON.parse(res.output).curator, /^Review curator: 1 rule class\(es\) only a reviewer catches/);
    assert.equal(fs.existsSync(path.join(project, '.planning', 'reviews', 'CURATOR.json')), true);
  });

  test('phase complete runs it and reports its line', (t) => {
    const project = createTempProject('curator-phase-');
    t.after(() => cleanup(project));
    const planning = path.join(project, '.planning');
    const dir = path.join(planning, 'phases', '01-foundation');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(planning, 'phases', '02-api'), { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), [
      '# Roadmap', '', '- [ ] Phase 1: Foundation', '- [ ] Phase 2: API', '',
      '### Phase 1: Foundation', '**Goal:** Setup', '**Plans:** 1 plans', '',
      '### Phase 2: API', '**Goal:** Build API', '',
      '## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|-------|----------------|--------|-----------|',
      '| 01. Foundation | 0/1 | Not started | - |', '| 02. API | 0/1 | Not started | - |', '',
    ].join('\n'));
    fs.writeFileSync(path.join(planning, 'STATE.md'), [
      '# State', '', '**Current Phase:** 01', '**Current Phase Name:** Foundation', '**Status:** In progress',
      '**Current Plan:** 01-01', '**Last Activity:** 2025-01-01', '**Last Activity Description:** Working on phase 1', '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(dir, '01-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(dir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
    fs.writeFileSync(path.join(dir, '01-REVIEW.md'), [
      '---', 'status: issues_found', '---', '', '# Review', '',
      '### WR-01: Handler too long', '', '**File:** `src/a.js:3`', '', '**Guarded by:** review only', '',
    ].join('\n'));
    const res = runGsdTools(['phase', 'complete', '1'], project);
    assert.equal(res.success, true, res.error);
    assert.match(JSON.parse(res.output).review_curator, /^Review curator: 1 rule class\(es\) only a reviewer catches/);
  });

  test('the code-review capability renders `review curate` at milestone:pre, after the settle step', (t) => {
    const project = createTempGitProject('curator-hook-');
    t.after(() => cleanup(project));
    const r = runNode([path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs'), 'loop', 'render-hooks', 'milestone:pre', '--cwd', project], { cwd: ROOT, timeoutMs: PROBE_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, r.stderr);
    const commands = JSON.parse(r.stdout.trim()).activeHooks.filter((h) => h.kind === 'step').map((h) => h.ref.command);
    assert.ok(commands.includes('review curate'), commands.join(', '));
    assert.ok(commands.indexOf('review curate') > commands.indexOf('review settle-windows'));
  });
});

describe('retro hand-off: review-guard evidence (CU-2)', () => {
  const { validateCandidates } = require('../gsd-core/bin/lib/retro-artifacts.cjs');

  const candidate = (signals) => ({
    id: 'cand-1', severity: 'medium', category: 'mechanical', layer: 'project', title: 'Enforce the 300-line limit', signals, existing: null,
    target: 'eslint.config.js', change: 'Add max-lines at error', patch: null, verify: 'npx eslint src --max-warnings 0',
  });
  const opts = { projectRoot: ROOT, patchesDir: path.join(ROOT, '.planning', 'retro', 'x.patches'), layer: { gsdRoot: null, hostName: null, hostVersion: null, homeDir: '/h' }, recurring: [] };
  const evidence = (guards) => ({ signals: new Set(), inventory: new Set(), checks: new Set(), guards: new Set(guards) });

  test('a candidate may cite a guard ref the bundle carried', () => {
    const ref = curator.guardRef('review-only', 'Handler too long');
    const res = validateCandidates({ version: 2, candidates: [candidate([ref])] }, evidence([ref]), opts);
    assert.deepEqual(res.valid.map((c) => c.id), ['cand-1'], JSON.stringify(res.dropped));
  });

  test('a guard ref the bundle did not carry is dropped as unknown', () => {
    const res = validateCandidates({ version: 2, candidates: [candidate(['review-guard:ffffffffff'])] }, evidence([curator.guardRef('review-only', 'Other')]), opts);
    assert.equal(res.valid.length, 0);
    assert.match(res.dropped[0].reasons.join(' '), /unknown-signal: review-guard:ffffffffff/);
  });
});

describe('retro prepare hands the guards to the analyst; the candidate validator accepts them (CU-2)', () => {
  const { createTempDir } = require('./helpers.cjs');
  const st = require('../gsd-core/bin/lib/session-transcript.cjs');

  test('prepare carries review-guard refs in the bundle and the journal snapshot; candidates cite them', (t) => {
    const project = projectWithWindow('curator-retro-', { guards: ['review only', 'no-x at warn'] });
    const sessions = createTempDir('curator-retro-sessions-');
    const home = createTempDir('curator-retro-home-');
    t.after(() => { cleanup(project); cleanup(sessions); cleanup(home); });
    const dir = path.join(sessions, st.encodeProjectDirName(fs.realpathSync(project)));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sess-1.jsonl'), `${JSON.stringify({ uuid: 's-1', timestamp: '2026-10-04T00:00:00Z', type: 'user', userType: 'external', message: { content: 'add a test' } })}\n`);
    const env = { GSD_RUNTIME: 'claude', GSD_HOME: home };
    const run = (args) => runGsdTools(['--json-errors', 'retro', ...args], project, env);

    const prep = run(['prepare', '--sessions-dir', sessions]);
    assert.equal(prep.success, true, prep.error);
    const out = JSON.parse(prep.output);
    assert.equal(out.reviewGuards, 2);
    const bundle = JSON.parse(fs.readFileSync(path.join(project, out.bundle), 'utf-8'));
    assert.equal(bundle.evidence.guards.length, 2);
    assert.deepEqual(bundle.guards.groups.map((g) => g.ref).sort(), [...bundle.evidence.guards].sort());
    const runs = JSON.parse(fs.readFileSync(path.join(project, '.planning', 'retro', 'RUNS.json'), 'utf-8'));
    assert.deepEqual([...runs.runs.at(-1).snapshot.guards].sort(), [...bundle.evidence.guards].sort());

    const cited = bundle.evidence.guards[0];
    fs.writeFileSync(path.join(project, out.candidates), JSON.stringify({
      version: 2,
      candidates: [
        { id: 'cand-1', severity: 'medium', category: 'mechanical', layer: 'project', title: 'Enforce the rule', signals: [cited], existing: null, target: 'eslint.config.js', change: 'Add the rule at error', patch: null, verify: 'npx eslint src --max-warnings 0' },
        { id: 'cand-2', severity: 'low', category: 'mechanical', layer: 'project', title: 'Invented', signals: ['review-guard:ffffffffff'], existing: null, target: 'eslint.config.js', change: 'x', patch: null, verify: 'npx eslint src' },
      ],
    }));
    const cand = run(['candidates', '--retro', out.stem]);
    assert.equal(cand.success, true, cand.error);
    const result = JSON.parse(cand.output);
    assert.deepEqual(result.valid.map((c) => c.id), ['cand-1']);
    assert.deepEqual(result.dropped.map((c) => c.id), ['cand-2']);
  });
});
