'use strict';

/**
 * `gsd_run check mn-undeclared-exports` (src/gate-mn-undeclared-exports.cts) — the exports a
 * phase's plans added that their own `## Artifacts this phase produces` section never declared
 * (TC-5, the "invented types" metric). Real-git fixtures: a plan's commits are found by their
 * `<type>(<phase>-<plan>):` subjects, the diff runs from the parent of the first one to HEAD.
 *
 * Regression anchors from the usage review: TM-L20 and AUD-GYL (an agent writes a local copy of a
 * type the project has), LGA-01/03 and ASG-A01..A06 (copies in one phase), PG-L17.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGit } = require('./helpers/process-seam.cjs');
const { createTempGitProject, cleanup } = require('./helpers.cjs');
const { makePhase, runMnCheck, writeWorkflowConfig } = require('./helpers/mn-gate-fixture.cjs');
const {
  evaluateMnUndeclaredExports,
  analyzeUndeclaredExports,
  MAX_CENSUS_FILES,
  MAX_CENSUS_COMMITS,
  DEFAULT_DEADLINE_MS,
  UNDECLARED_EXPORT_LEVEL,
} = require('../gsd-core/bin/lib/gate-mn-undeclared-exports.cjs');
const { isMnCheckVerb } = require('../gsd-core/bin/lib/gate-mn-dispatch.cjs');

const CAPABILITY = require('../capabilities/mn-verify-gate/capability.json');

function planText(section) {
  const body = section === null ? '' : `\n## Artifacts this phase produces\n\n${section}\n`;
  return `---\nphase: 01-example\nplan: 01\nwave: 1\nfiles_modified: []\n---\n\n<objective>\nx\n</objective>\n${body}`;
}

describe('check mn-undeclared-exports (real git)', () => {
  let repo;
  let phaseDir;
  let phaseNumber;

  beforeEach(() => {
    repo = createTempGitProject('gsd-mn-undeclared-');
    ({ phaseDir, phaseNumber } = makePhase(repo, {}, 'example'));
    // The base: one existing type the phase may reuse.
    commit({ 'libs/core/src/money.ts': 'export interface Money { amount: number }\n' }, 'chore: base');
  });

  afterEach(() => {
    cleanup(repo);
  });

  function commit(files, message) {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    runGit(['add', '-A'], { cwd: repo });
    runGit(['commit', '--allow-empty', '-m', message, '--no-verify'], { cwd: repo });
  }

  const writePlan = (section, name = '01-01-PLAN.md') => fs.writeFileSync(path.join(phaseDir, name), planText(section));
  const run = () => evaluateMnUndeclaredExports({ projectDir: repo, args: [phaseNumber] });
  const found = (verdict) => verdict.payload.findings.map((f) => [f.plan, f.file, f.name]);

  // ── the finding ────────────────────────────────────────────────────────────

  test('an export the section never names is a needs-acknowledgement finding, advisory by default', () => {
    writePlan('- `Order` in `libs/book/src/order.ts`');
    commit({ 'libs/book/src/order.ts': 'export interface Order { id: string }\nexport interface MoneyCopy { amount: number }\n' }, 'feat(01-01): order');
    const v = run();
    assert.deepEqual(found(v), [['01-01-PLAN.md', 'libs/book/src/order.ts', 'MoneyCopy']]);
    assert.equal(v.payload.findings[0].level, UNDECLARED_EXPORT_LEVEL);
    assert.equal(v.payload.findings[0].kind, 'type');
    assert.equal(v.payload.findings[0].fileDeclared, true);
    // Visibility first: it speaks, it does not stop the wave.
    assert.deepEqual([v.outcome, v.block, v.payload.block, v.payload.status], ['advisory', false, false, 'finding']);
    assert.deepEqual(
      [v.payload.metrics.added_exports, v.payload.metrics.undeclared_exports, v.payload.metrics.undeclared_values, v.payload.metrics.by_plan],
      [2, 1, 0, { '01-01-PLAN.md': 1 }],
    );
  });

  test('every export declared: a pass with an empty message (a clean phase prints nothing)', () => {
    writePlan('- `Order`, `OrderLine`');
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\nexport interface OrderLine {}\n' }, 'feat(01-01): order');
    const v = run();
    assert.deepEqual([v.outcome, v.block, v.payload.message, v.payload.metrics.undeclared_exports], ['pass', false, '', 0]);
  });

  test('the existing type is untouched: reusing Money adds no export', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/order.ts': "import type { Money } from '@core/money';\nexport interface Order { total: Money }\n" }, 'feat(01-01): order');
    assert.equal(run().payload.metrics.undeclared_exports, 0);
  });

  // ── silence where ADR-22 was not adopted ──────────────────────────────────

  test('a plan with no Artifacts section is skipped, and a phase where none has one says nothing', () => {
    writePlan(null);
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\n' }, 'feat(01-01): order');
    const v = run();
    assert.deepEqual([v.outcome, v.block, v.payload.message], ['pass', false, '']);
    assert.deepEqual([v.payload.metrics.plans, v.payload.metrics.plans_measured, v.payload.metrics.plans_without_section], [1, 0, 1]);
  });

  test('a plan that has not committed yet is not measured', () => {
    writePlan('- `Order`');
    const v = run();
    assert.deepEqual([v.payload.metrics.plans_measured, v.payload.metrics.plans_not_executed, v.payload.message], [0, 1, '']);
  });

  test('WR-01: a foreign plan and a later hotfix in the same file are not this plan\'s exports', () => {
    writePlan('- `Own`');
    commit({ 'libs/book/src/shared.ts': 'export interface Own {}\n' }, 'feat(01-01): own');
    commit({ 'libs/book/src/shared.ts': 'export interface Own {}\nexport interface Foreign {}\n' }, 'feat(02-01): foreign');
    commit({ 'libs/book/src/shared.ts': 'export interface Own {}\nexport interface Foreign {}\nexport interface Later {}\n' }, 'fix: unrelated hotfix');
    const v = run();
    assert.deepEqual(found(v), []);
    assert.equal(v.payload.metrics.added_exports, 1);
    writeWorkflowConfig(repo, { undeclared_exports_block: true });
    assert.equal(run().block, false, 'the wave must not stop over somebody else\'s export');
  });

  test('WR-01: two commits of one plan are united; a name added then kept counts once', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/a.ts': 'export interface Order {}\n' }, 'feat(01-01): a');
    commit({ 'libs/book/src/a.ts': 'export interface Order {}\nexport interface Extra {}\n' }, 'feat(01-01): more');
    assert.deepEqual(found(run()).map((f) => f[2]), ['Extra']);
  });

  test('WR-01: a squash commit and a --no-ff merge of the plan\'s branch are measured like plain commits', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/sq.ts': 'export interface Order {}\nexport interface Squashed {}\n' }, 'feat(01-01): squashed');
    assert.deepEqual(found(run()).map((f) => f[2]), ['Squashed']);

    runGit(['checkout', '-q', '-b', 'plan-branch'], { cwd: repo });
    commit({ 'libs/book/src/br.ts': 'export interface OnBranch {}\n' }, 'feat(01-01): on branch');
    runGit(['checkout', '-q', '-'], { cwd: repo });
    commit({ 'libs/book/src/main.ts': 'export interface MainSide {}\n' }, 'chore: main moves on');
    runGit(['merge', '--no-ff', '-q', '-m', 'Merge branch plan-branch', 'plan-branch'], { cwd: repo });
    assert.deepEqual(found(run()).map((f) => f[2]).sort(), ['OnBranch', 'Squashed']);
  });

  test('WR-01: decimal phases and suffixed ids resolve their plan commits', () => {
    for (const [dir, planId] of [['01.2-dec', '01.2-01'], ['999.9-dec', '999.9-01'], ['04b-suf', '04b-01'], ['W4b-suf', 'W4b-01']]) {
      const phase = path.join(repo, '.planning', 'phases', dir);
      fs.mkdirSync(phase, { recursive: true });
      fs.writeFileSync(path.join(phase, `${planId}-PLAN.md`), planText('- `Declared`'));
      commit({ [`libs/${dir}/x.ts`]: 'export interface Declared {}\nexport interface Extra {}\n' }, `feat(${planId}): work`);
      const v = evaluateMnUndeclaredExports({ projectDir: repo, args: [phase] });
      assert.deepEqual([dir, v.payload.findings.map((f) => f.name)], [dir, ['Extra']]);
    }
  });

  test('WR-05: values never block and are not in the message; types do', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/v.ts': 'export interface Order {}\nexport function helper() {}\nexport const LIMIT = 3;\n' }, 'feat(01-01): values');
    writeWorkflowConfig(repo, { undeclared_exports_block: true });
    const v = run();
    assert.deepEqual([v.outcome, v.block, v.payload.message, v.payload.metrics.undeclared_exports, v.payload.metrics.undeclared_values], ['pass', false, '', 0, 2]);
  });

  test('WR-04: a plan that said to reuse Money and a commit that exports Money anew is a finding', () => {
    writePlan('- Do NOT redefine `Money`; reuse the existing type\n- `Order`');
    commit({ 'libs/book/src/m.ts': 'export interface Order {}\nexport interface Money {}\n' }, 'feat(01-01): money copy');
    const v = run();
    assert.deepEqual(found(v).map((f) => f[2]), ['Money']);
    assert.equal(v.payload.findings[0].plannedReuse, true);
  });

  test('IN-02: skippedFiles names code the census cannot parse, not every md and json', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/o.ts': 'export interface Order {}\n', 'README.md': 'x', 'cfg.json': '{}', 's.css': 'a{}', 'tools/seed.py': 'class S: pass\n' }, 'feat(01-01): mixed');
    assert.deepEqual(run().payload.skippedFiles, ['tools/seed.py']);
  });

  test('IN-01: a file git cannot hand over is unreadable, not new; a missing base path is new', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/o.ts': 'export interface Order {}\nexport interface Big {}\n' }, 'feat(01-01): o');
    const real = require('../gsd-core/bin/lib/shell-command-projection.cjs').execGit;
    const overflow = (args, opts) => (args[0] === 'show' || args[0] === 'cat-file' ? { exitCode: null, stdout: '', stderr: '', signal: null, error: new Error('spawn failed'), timedOut: false } : real(args, opts));
    const a = analyzeUndeclaredExports(repo, phaseDir, overflow);
    assert.deepEqual([a.metrics.undeclared_exports, a.unreadableFiles], [0, ['libs/book/src/o.ts']]);
    const v = run();
    assert.equal(v.payload.metrics.undeclared_exports, 1);
  });

  test('WR-B: a generated file over 1 MiB is oversized data, never could-not-look, even with the block on', () => {
    writePlan('- `Order`');
    const big = `export interface Order {}\n${'// generated\n'.repeat(110000)}`;
    assert.ok(big.length > 1048576);
    commit({ 'src/generated/schema.ts': big, 'libs/book/src/o.ts': 'export interface Order {}\n' }, 'feat(01-01): schema');
    writeWorkflowConfig(repo, { undeclared_exports_block: true });
    const v = run();
    assert.deepEqual([v.outcome, v.block, v.payload.unreadableFiles, v.payload.oversizedFiles], ['pass', false, [], ['src/generated/schema.ts']]);
  });

  test('WR-D: the default caps are 200 commits and a 20 s deadline', () => {
    assert.deepEqual([MAX_CENSUS_COMMITS, DEFAULT_DEADLINE_MS], [200, 20000]);
  });

  /** One plan with `count` commits, each exporting one undeclared type; measured with a cap of 3. */
  function commitsOf(count) {
    writePlan('- `Order`');
    for (let i = 0; i < count; i++) commit({ [`libs/c/src/f${i}.ts`]: `export interface T${i} {}\n` }, `feat(01-01): step ${i}`);
    return analyzeUndeclaredExports(repo, phaseDir, undefined, { maxCommits: 3 });
  }

  test('WR-D boundary: limit - 1 commits are all measured', () => {
    const a = commitsOf(2);
    assert.deepEqual([a.metrics.undeclared_exports, a.truncatedCommits.length], [2, 0]);
  });

  test('WR-D boundary: limit commits are all measured', () => {
    const a = commitsOf(3);
    assert.deepEqual([a.metrics.undeclared_exports, a.truncatedCommits.length], [3, 0]);
  });

  test('WR-D boundary: limit + 1 leaves the oldest commit named, and the verdict still answers', () => {
    const a = commitsOf(4);
    assert.deepEqual([a.metrics.undeclared_exports, a.truncatedCommits.length], [3, 1]);
    // The cut falls on the OLDEST commit: the three newest are measured (steps 3, 2, 1), step 0 is not.
    const subject = (sha) => runGit(['log', '-1', '--format=%s', sha], { cwd: repo }).stdout.trim();
    assert.deepEqual(a.truncatedCommits.map(subject), ['feat(01-01): step 0']);
    const v = run();
    assert.equal(v.payload.truncatedCommitsTotal, 0, 'the real cap is 200');
  });

  test('WR-D: a spent deadline stops the measuring, names what was not reached and says not measured', () => {
    writePlan('- `Order`');
    commit({ 'libs/c/src/a.ts': 'export interface A {}\n' }, 'feat(01-01): a');
    commit({ 'libs/c/src/b.ts': 'export interface B {}\n' }, 'feat(01-01): b');
    let ticks = 0;
    const clock = { now: () => (ticks += 1000) };
    // Each question to the clock costs one second; the deadline allows two.
    const a = analyzeUndeclaredExports(repo, phaseDir, undefined, { clock, deadlineMs: 2000 });
    assert.equal(a.deadlineExceeded, true);
    assert.ok(a.truncatedCommits.length + a.unresolvedPlans.length > 0);
    ticks = 0;
    const calm = analyzeUndeclaredExports(repo, phaseDir, undefined, { clock: { now: () => 0 }, deadlineMs: 2000 });
    assert.deepEqual([calm.deadlineExceeded, calm.metrics.undeclared_exports], [false, 2]);
  });

  /** The default runner, counting every git call it is asked for. */
  function countingRunner() {
    const real = require('../gsd-core/bin/lib/shell-command-projection.cjs').execGit;
    const calls = [];
    const runner = (args, opts) => {
      calls.push(args);
      return real(args, opts);
    };
    return { runner, calls };
  }

  test('WR-2: a commit of three modified files costs at most 4 git calls on average (one batch read each)', () => {
    writePlan('- `Order`');
    commit({ 'libs/s/a.ts': 'export interface A0 {}\n', 'libs/s/b.ts': 'export interface B0 {}\n', 'libs/s/c.ts': 'export interface C0 {}\n' }, 'feat(01-01): seed');
    for (let i = 1; i <= 5; i++) {
      commit({ 'libs/s/a.ts': `export interface A${i} {}\n`, 'libs/s/b.ts': `export interface B${i} {}\n`, 'libs/s/c.ts': `export interface C${i} {}\n` }, `feat(01-01): edit ${i}`);
    }
    const { runner, calls } = countingRunner();
    const a = analyzeUndeclaredExports(repo, phaseDir, runner);
    assert.equal(a.metrics.undeclared_exports, 18);
    // The scope lookup is a fixed cost; the census itself is the cat-file batches.
    const batches = calls.filter((c) => c[0] === 'cat-file').length;
    assert.equal(batches, 6, 'one batch read per commit');
    assert.equal(calls.filter((c) => c[0] === 'show').length, 0, 'no per-file show on the normal path');
    assert.ok(calls.length <= 4 * 6 + 20, `${calls.length} git calls for 6 commits`);
  });

  test('WR-2: a new file asks for the rename list once per commit, not per file', () => {
    writePlan('- `Order`');
    commit({ 'libs/n/a.ts': 'export interface A {}\n', 'libs/n/b.ts': 'export interface B {}\n', 'libs/n/c.ts': 'export interface C {}\n' }, 'feat(01-01): three new files');
    const { runner, calls } = countingRunner();
    analyzeUndeclaredExports(repo, phaseDir, runner);
    assert.equal(calls.filter((c) => c[0] === '-c' && c.includes('--diff-filter=R')).length, 1);
    assert.equal(calls.filter((c) => c[0] === 'cat-file').length, 1);
  });

  test('WR-2: a blob over the limit is oversized through the batch and through the per-file fallback; neither hangs', () => {
    writePlan('- `Order`');
    const big = `export interface Order {}\n${'// generated\n'.repeat(110000)}`;
    commit({ 'src/generated/schema.ts': big }, 'feat(01-01): schema');
    // The batch overflows its buffer (ENOBUFS): each spec is then read with `git show` capped at the file limit.
    const real = require('../gsd-core/bin/lib/shell-command-projection.cjs').execGit;
    const noBatch = (args, opts) => (args[0] === 'cat-file' && args[1] === '--batch' ? { exitCode: null, stdout: '', stderr: '', signal: null, error: Object.assign(new Error('maxBuffer'), { code: 'ENOBUFS' }), timedOut: false } : real(args, opts));
    for (const runner of [undefined, noBatch]) {
      const a = analyzeUndeclaredExports(repo, phaseDir, runner);
      assert.deepEqual([a.oversizedFiles, a.unreadableFiles, a.metrics.undeclared_exports], [['src/generated/schema.ts'], [], 0]);
    }
  });

  test('a phase with no plans passes', () => {
    const v = run();
    assert.deepEqual([v.outcome, v.payload.metrics.plans], ['pass', 0]);
  });

  // ── what is not an invented type ──────────────────────────────────────────

  test('re-exports, tests, declaration files and other languages add no finding', () => {
    writePlan('- `Order`');
    commit({
      'libs/book/src/order.ts': 'export interface Order {}\n',
      'libs/book/src/index.ts': "export { Order } from './order';\nexport * from './order';\nexport type { Money } from '@core/money';\n",
      'libs/book/src/order.spec.ts': 'export const fixture = 1;\n',
      'libs/book/src/globals.d.ts': 'export interface Ambient {}\n',
      'tools/seed.py': 'class Seed: pass\n',
    }, 'feat(01-01): order');
    const v = run();
    assert.deepEqual(found(v), []);
    // The Python file is named, not counted clean.
    assert.deepEqual(v.payload.skippedFiles, ['tools/seed.py']);
  });

  test('a renamed export is a finding; a file renamed with its exports intact is not', () => {
    commit({ 'libs/book/src/legacy.ts': 'export interface Legacy {}\n' }, 'chore: legacy');
    writePlan('- `Trade`');
    runGit(['mv', 'libs/book/src/legacy.ts', 'libs/book/src/trade.ts'], { cwd: repo });
    commit({ 'libs/book/src/trade.ts': 'export interface Legacy {}\nexport interface Trade {}\n' }, 'refactor(01-01): rename file');
    assert.deepEqual(found(run()), []);

    commit({ 'libs/book/src/trade.ts': 'export interface Legacy2 {}\nexport interface Trade {}\n' }, 'refactor(01-01): rename export');
    assert.deepEqual(found(run()), [['01-01-PLAN.md', 'libs/book/src/trade.ts', 'Legacy2']]);
  });

  test('the same name added in two files names both (the copy signature, LGA-01/03 shape)', () => {
    writePlan('- `Order`');
    commit({
      'libs/a/src/money.ts': 'export interface MoneyLocal {}\n',
      'libs/b/src/money.ts': 'export interface MoneyLocal {}\n',
    }, 'feat(01-01): copies');
    const v = run();
    assert.deepEqual(found(v).map((f) => f[1]), ['libs/a/src/money.ts', 'libs/b/src/money.ts']);
    assert.deepEqual(v.payload.findings.map((f) => f.duplicateIn), [['libs/b/src/money.ts'], ['libs/a/src/money.ts']]);
    assert.equal(v.payload.metrics.undeclared_exports, 2);
  });

  test('Rust: pub struct, enum, trait and a top-level pub fn are counted (asgard ASG-A shape)', () => {
    writePlan('- `Fill`');
    commit({
      'crates/core/src/fill.rs': 'pub struct Fill;\npub struct FillCopy;\npub enum Side { Buy }\npub trait Venue {}\npub fn route() {}\nimpl Fill { pub fn new() -> Self { Fill } }\npub(crate) struct Hidden;\n',
    }, 'feat(01-01): fill');
    const v = run();
    assert.deepEqual(found(v).map((f) => f[2]), ['FillCopy', 'Side', 'Venue']);
    // WR-05: the function is data, not a finding, and not in the number.
    assert.deepEqual(v.payload.undeclared_values.map((f) => f.name), ['route']);
    assert.deepEqual([v.payload.metrics.undeclared_exports, v.payload.metrics.undeclared_values], [3, 1]);
  });

  // ── attribution ───────────────────────────────────────────────────────────

  test('a name another plan of the phase declares is declared; each plan keeps its own findings', () => {
    writePlan('- `Order`', '01-01-PLAN.md');
    writePlan('- `Quote`', '01-02-PLAN.md');
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\nexport interface Quote {}\nexport interface Stray {}\n' }, 'feat(01-01): order');
    commit({ 'libs/book/src/quote.ts': 'export interface Quote2 {}\n' }, 'feat(01-02): quote');
    const v = run();
    // Quote is declared by plan 02, so plan 01's line is not a finding; Stray and Quote2 are.
    assert.deepEqual(found(v), [['01-01-PLAN.md', 'libs/book/src/order.ts', 'Stray'], ['01-02-PLAN.md', 'libs/book/src/quote.ts', 'Quote2']]);
    assert.deepEqual(v.payload.metrics.by_plan, { '01-01-PLAN.md': 1, '01-02-PLAN.md': 1 });
  });

  test('a commit of another plan or of no plan is not this plan\'s change', () => {
    writePlan('- `Order`');
    commit({ 'libs/other/src/noise.ts': 'export interface Noise {}\n' }, 'feat(02-01): somebody else');
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\n' }, 'feat(01-01): order');
    assert.deepEqual(found(run()), []);
  });

  // ── blocking is its own switch ────────────────────────────────────────────

  test('workflow.undeclared_exports_block turns the finding into a blocking verdict', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\nexport interface Extra {}\n' }, 'feat(01-01): order');
    writeWorkflowConfig(repo, { undeclared_exports_block: true });
    const blocked = run();
    assert.deepEqual([blocked.outcome, blocked.block, blocked.payload.block], ['block', true, true]);
    writeWorkflowConfig(repo, { undeclared_exports_block: false });
    assert.deepEqual([run().outcome, run().block], ['advisory', false]);
  });

  test('blocking on and nothing undeclared: still a pass', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\n' }, 'feat(01-01): order');
    writeWorkflowConfig(repo, { undeclared_exports_block: true });
    assert.deepEqual([run().outcome, run().block], ['pass', false]);
  });

  // ── limits ────────────────────────────────────────────────────────────────

  const pad = (i) => String(i).padStart(4, '0');
  /** One plan that commits `count` files, each exporting one undeclared type. */
  function manyFiles(count) {
    writePlan('- `Order`');
    const files = {};
    for (let i = 0; i < count; i++) files[`libs/gen/src/f${pad(i)}.ts`] = `export interface T${i} {}\n`;
    commit(files, 'feat(01-01): many');
    return analyzeUndeclaredExports(repo, phaseDir);
  }

  test('boundary: MAX_CENSUS_FILES - 1 files are all read', () => {
    const v = manyFiles(MAX_CENSUS_FILES - 1);
    assert.deepEqual([v.metrics.undeclared_exports, v.truncatedFiles], [MAX_CENSUS_FILES - 1, []]);
  });

  test('boundary: MAX_CENSUS_FILES files are all read', () => {
    const v = manyFiles(MAX_CENSUS_FILES);
    assert.deepEqual([v.metrics.undeclared_exports, v.truncatedFiles], [MAX_CENSUS_FILES, []]);
  });

  test('boundary: MAX_CENSUS_FILES + 1 leaves one file unread, by name, never silently dropped', () => {
    const v = manyFiles(MAX_CENSUS_FILES + 1);
    assert.deepEqual([v.metrics.undeclared_exports, v.truncatedFiles], [MAX_CENSUS_FILES, [`libs/gen/src/f${pad(MAX_CENSUS_FILES)}.ts`]]);
  });

  test('the listed findings are capped with the true count beside them', () => {
    writePlan('- `Order`');
    const files = {};
    for (let i = 0; i < 60; i++) files[`libs/gen/src/f${i}.ts`] = `export interface T${i} {}\n`;
    commit(files, 'feat(01-01): many');
    const v = run();
    assert.deepEqual([v.payload.findingsTotal, v.payload.findings.length], [60, 50]);
  });

  // ── could not look ────────────────────────────────────────────────────────

  test('WR-06: git cannot be asked: not measured is said, never a silent pass; with the block on it is unreadable', () => {
    writePlan('- `Order`');
    commit({ 'libs/book/src/order.ts': 'export interface Order {}\nexport interface Extra {}\n' }, 'feat(01-01): order');
    const failing = () => ({ exitCode: 128, stdout: '', stderr: 'fatal', signal: null, error: null, timedOut: false });
    const a = analyzeUndeclaredExports(repo, phaseDir, failing);
    assert.equal(a.metrics.plans_measured, 0);
    assert.deepEqual(a.unresolvedPlans, ['01-01-PLAN.md']);
  });

  test('WR-06: a directory that is not a git repository: advisory says not measured; block says unreadable', (t) => {
    const { createTempProject } = require('./helpers.cjs');
    const dir = createTempProject('gsd-mn-undeclared-nogit-');
    t.after(() => cleanup(dir));
    const ph = makePhase(dir, { '01-01-PLAN.md': planText('- `Order`') }, 'example');
    const advisory = evaluateMnUndeclaredExports({ projectDir: dir, args: [ph.phaseNumber] });
    assert.deepEqual([advisory.outcome, advisory.block, advisory.payload.unresolvedPlans], ['advisory', false, ['01-01-PLAN.md']]);
    assert.equal(advisory.payload.status, 'finding');
    assert.deepEqual([advisory.payload.deadlineExceeded, advisory.payload.unreadableFiles], [false, []]);
    writeWorkflowConfig(dir, { undeclared_exports_block: true });
    const blocked = evaluateMnUndeclaredExports({ projectDir: dir, args: [ph.phaseNumber] });
    assert.deepEqual([blocked.outcome, blocked.block, blocked.payload.status], ['unreadable', true, 'unresolvable']);
  });

  test('an unreadable PLAN.md (a directory) is could-not-look: unreadable, blocking', () => {
    fs.mkdirSync(path.join(phaseDir, '01-01-PLAN.md'));
    const v = run();
    assert.deepEqual([v.outcome, v.block, v.payload.status], ['unreadable', true, 'unresolvable']);
  });
});

describe('check mn-undeclared-exports (CLI and wiring)', () => {
  test('the verb is registered and the CLI answers with the gate-dispatch payload', (t) => {
    const repo = createTempGitProject('gsd-mn-undeclared-cli-');
    t.after(() => cleanup(repo));
    const { phaseNumber } = makePhase(repo, {}, 'example');
    assert.equal(isMnCheckVerb('mn-undeclared-exports'), true);
    const payload = runMnCheck(repo, 'mn-undeclared-exports', [phaseNumber]);
    assert.deepEqual([payload.block, payload.message], [false, '']);
  });

  test('the capability dispatches it after every wave, advisory by default, blocking only under its own key', () => {
    const entries = CAPABILITY.gates.filter((g) => g.check.query === 'mn-undeclared-exports');
    const by = Object.fromEntries(entries.map((g) => [g.when, g]));
    assert.deepEqual(Object.keys(by).sort(), ['workflow.undeclared_exports', 'workflow.undeclared_exports_block']);
    for (const g of entries) assert.equal(g.point, 'execute:wave:post');
    assert.equal(by['workflow.undeclared_exports'].blocking, false);
    assert.equal(by['workflow.undeclared_exports_block'].blocking, true);
    // Absent = enabled for the report; the halt is opt-in.
    assert.equal(CAPABILITY.config['workflow.undeclared_exports'].default, true);
    assert.equal(CAPABILITY.config['workflow.undeclared_exports_block'].default, false);
  });
});

describe('check mn-undeclared-exports (git reads)', () => {
  let repo;
  let phaseDir;

  beforeEach(() => {
    repo = createTempGitProject('gsd-mn-undeclared-reads-');
    ({ phaseDir } = makePhase(repo, {}, 'example'));
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), planText('- `Order`'));
  });

  afterEach(() => {
    cleanup(repo);
  });

  function commit(files, message) {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    runGit(['add', '-A'], { cwd: repo });
    runGit(['commit', '--allow-empty', '-m', message, '--no-verify'], { cwd: repo });
  }

  const real = () => require('../gsd-core/bin/lib/shell-command-projection.cjs').execGit;
  /** The batch is out of reach (overflow), so every read goes through the per-spec fallback. */
  const noBatch = (args, opts) => (args[0] === 'cat-file' && args[1] === '--batch'
    ? { exitCode: null, stdout: '', stderr: '', signal: null, error: Object.assign(new Error('maxBuffer'), { code: 'ENOBUFS' }), timedOut: false }
    : real()(args, opts));
  const names = (a) => a.findings.map((f) => f.name).sort();

  test('WR-A: file names with non-ASCII letters, a space and a quote are read in the batch and in the fallback', () => {
    const files = {};
    ['src/ünï.ts', 'src/Р.ts', 'src/a b.ts', 'src/q"uote.ts'].forEach((f, i) => { files[f] = `export interface Z${i} {}\n`; });
    commit(files, 'feat(01-01): odd names');
    for (const runner of [undefined, noBatch]) {
      const a = analyzeUndeclaredExports(repo, phaseDir, runner);
      assert.deepEqual([names(a), a.unreadableFiles], [['Z0', 'Z1', 'Z2', 'Z3'], []]);
    }
  });

  test('WR-B: the fallback asks for the parent with rev-parse, so a giant parent patch does not hide a small file', () => {
    commit({ 'src/big.ts': `export interface Big {}\n${'// generated\n'.repeat(130000)}` }, 'feat(01-01): big');
    commit({ 'src/small.ts': 'export interface Small {}\n' }, 'feat(01-01): small');
    for (const runner of [undefined, noBatch]) {
      const a = analyzeUndeclaredExports(repo, phaseDir, runner);
      assert.deepEqual([names(a), a.unreadableFiles, a.oversizedFiles], [['Small'], [], ['src/big.ts']]);
    }
  });

  test('IN-D: the batch answer is not trimmed: a blob ending in byte 0xA0 keeps every byte', () => {
    const body = Buffer.from('export interface Order {}\n// \u0420', 'utf8'); // ends D0 A0, no newline
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/last.ts'), body);
    runGit(['add', '-A'], { cwd: repo });
    runGit(['commit', '-m', 'x', '--no-verify'], { cwd: repo });
    const blob = runGit(['rev-parse', 'HEAD:src/last.ts'], { cwd: repo }).stdout.trim();
    const answer = real()(['cat-file', '--batch'], { cwd: repo, input: `${blob}\n`, encoding: 'latin1', trim: false });
    assert.equal(answer.stdout.length, `${blob} blob ${body.length}\n`.length + body.length + 1);
    assert.equal(Buffer.from(answer.stdout.slice(answer.stdout.indexOf('\n') + 1, -1), 'latin1').equals(body), true);
  });

  test('IN-E: a path with a newline is read singly, and only that path', () => {
    commit({ 'src/ok.ts': 'export interface Ok {}\n', 'src/we\nird.ts': 'export interface Weird {}\n' }, 'feat(01-01): newline name');
    const seen = [];
    const spy = (args, opts) => { seen.push(args); return real()(args, opts); };
    const a = analyzeUndeclaredExports(repo, phaseDir, spy);
    assert.deepEqual([names(a), a.unreadableFiles], [['Ok', 'Weird'], []]);
    assert.ok(seen.some((c) => c[0] === 'cat-file' && c[1] === '--batch'), 'the other paths still go through the batch');
    assert.equal(seen.filter((c) => c[0] === 'cat-file' && c[1] === 'blob').length, 2, 'the two sides of the odd path');
  });
});

describe('check mn-undeclared-exports (the batch read and the per-spec fallback agree)', () => {
  test('property: on one repository with every kind of file, both paths return the same complete analysis', (t) => {
    const repo = createTempGitProject('gsd-mn-undeclared-prop-');
    t.after(() => cleanup(repo));
    const { phaseDir } = makePhase(repo, {}, 'example');
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), planText('- `Nothing`'));
    const git = (...args) => runGit(args, { cwd: repo });
    const put = (rel, body) => {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    };
    const save = (message) => {
      git('add', '-A');
      git('commit', '-m', message, '--no-verify');
    };
    // Commit 1: what will be modified, deleted and renamed.
    put('src/mod.ts', 'export interface ModOld {}\n');
    put('src/del.ts', 'export interface Del {}\n');
    put('src/ren-old.ts', 'export interface Ren {}\nexport interface RenKeep {}\nconst a = 1;\nconst b = 2;\nconst c = 3;\n');
    save('feat(01-01): c0');
    // Commit 2: every kind of file at once, a gitlink and a symlink among them.
    let n = 0;
    const ex = (tail = '') => Buffer.from(`export interface Z${n++} {}\n${tail}`);
    const files = {
      'src/sub/deep/in dir.ts': ex(), 'src/with space.ts': ex(), 'src/ünï.ts': ex(), 'src/q"uote.ts': ex(), "src/a'b.ts": ex(),
      '-lead.ts': ex(), 'src/-dash.ts': ex(), 'src/a:b.ts': ex(), 'src/Р.ts': ex(),
      'src/empty.ts': Buffer.alloc(0),
      'src/crlf.ts': Buffer.from(`export interface Z${n++} {}\r\nexport interface Z${n++} {}\r\n`),
      'src/bom.ts': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), ex()]),
      'src/bin.ts': Buffer.concat([Buffer.from([0, 1, 2, 0xff, 0xfe, 0xc3, 0x0a]), ex(), Buffer.from([0x80, 0x81])]),
      'src/hdr.ts': ex('// 0123456789abcdef0123456789abcdef01234567 blob 5\nxxxxx\nexport interface HdrReal {}\n'),
      'src/nonl.ts': Buffer.from(`export interface Z${n++} {}`),
      'src/big.ts': Buffer.concat([ex(), Buffer.alloc(1.5 * 1024 * 1024, 0x20), Buffer.from('\n')]),
      'src/mod.ts': Buffer.from('export interface ModOld {}\nexport interface ModNew {}\n'),
      'src/ren-new.ts': Buffer.from('export interface Ren {}\nexport interface RenKeep {}\nexport interface RenAdded {}\nconst a = 1;\nconst b = 2;\nconst c = 3;\n'),
      'zz-last.ts': Buffer.concat([ex(), Buffer.from('// \u043a\u043e\u043d\u0435\u0446 \u0420')]),
    };
    for (const [rel, body] of Object.entries(files)) put(rel, body);
    fs.unlinkSync(path.join(repo, 'src/del.ts'));
    fs.unlinkSync(path.join(repo, 'src/ren-old.ts'));
    fs.symlinkSync('mod.ts', path.join(repo, 'src/link.ts'));
    git('add', '-A');
    // A gitlink: an entry for a commit, not a file. Reading it as text would print that commit's patch.
    git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').stdout.trim()},src/sub.ts`);
    git('commit', '-m', 'feat(01-01): c1', '--no-verify');
    // Commit 3: the same file as commit 2 touched, once more (modified over several commits of the plan).
    put('src/mod.ts', 'export interface ModOld {}\nexport interface ModNew {}\nexport interface ModNewer {}\n');
    save('feat(01-01): c2');

    const real = require('../gsd-core/bin/lib/shell-command-projection.cjs').execGit;
    const noBatch = (args, opts) => (args[0] === 'cat-file' && args[1] === '--batch'
      ? { exitCode: null, stdout: '', stderr: '', signal: null, error: Object.assign(new Error('maxBuffer'), { code: 'ENOBUFS' }), timedOut: false }
      : real(args, opts));
    const viaBatch = analyzeUndeclaredExports(repo, phaseDir, real);
    const viaFallback = analyzeUndeclaredExports(repo, phaseDir, noBatch);
    assert.deepEqual(viaBatch, viaFallback);

    // Not trivially equal: the result is full of findings, the gitlink is not one, the big file is oversized data.
    const where = viaBatch.findings.map((f) => `${f.name}@${f.file}`);
    for (const expected of ['Del@src/del.ts', 'ModNewer@src/mod.ts', 'RenAdded@src/ren-new.ts', 'HdrReal@src/hdr.ts']) assert.ok(where.includes(expected), expected);
    assert.equal(where.filter((w) => /@src\/(?:ünï|Р|with space|q"uote|sub\/deep\/in dir)\.ts$/.test(w)).length, 5);
    assert.deepEqual(where.filter((w) => w.endsWith('@src/sub.ts')), [], 'a gitlink is not a file');
    assert.deepEqual(viaBatch.oversizedFiles, ['src/big.ts']);
    assert.deepEqual(viaBatch.unreadableFiles, []);
  });
});
