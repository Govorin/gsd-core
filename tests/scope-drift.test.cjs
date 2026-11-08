'use strict';

/**
 * Scope drift (src/scope-drift.cts): after a wave, each finished plan's commits are compared with
 * that plan's own declaration (`files_modified` plus task `<files>`).
 *
 * What is pinned:
 *   - an undeclared file is `needs-acknowledgement` in a stage answer (`decision: suggest`), exit 0, never a block;
 *   - the finding is written into the plan's SUMMARY.md, replaced on a re-run and removed when the plan is clean;
 *   - a file another plan of the phase declared is reported apart (`elsewhere`), not as undeclared;
 *   - exact paths, directory prefixes and globs all count as declared (parity with the prohibition guard);
 *   - commits are found by plan subject, else by the shas the SUMMARY lists; neither = unchecked, not a pass;
 *   - a plan that declares nothing is unchecked: nothing was compared;
 *   - the wave is the highest with a summarized plan, or `--wave`;
 *   - the message lists at most MESSAGE_FILES_PER_PLAN files, at limit-1 / limit / limit+1;
 *   - the trigger is automatic: the `drift` capability registers the step at `execute:wave:post`, on by
 *     default, and `/gsd-autonomous` reaches it because it runs `/gsd-execute-phase`.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const drift = require('../gsd-core/bin/lib/scope-drift.cjs');
const guard = require('../hooks/gsd-prohibition-guard.js');
const registry = require('../gsd-core/bin/lib/capability-registry.cjs');

const plan = (n, { wave = 1, files = '[src/a.ts]', taskFiles = '' } = {}) => [
  '---',
  'phase: 01-x',
  `plan: ${n}`,
  'type: execute',
  `wave: ${wave}`,
  'depends_on: []',
  `files_modified: ${files}`,
  'autonomous: true',
  '---',
  '<objective>Do it.</objective>',
  '<tasks>',
  '<task type="auto">',
  '<name>Work</name>',
  taskFiles ? `<files>${taskFiles}</files>` : '',
  '<action>x</action>',
  '<verify>npm test</verify>',
  '<done>done</done>',
  '</task>',
  '</tasks>',
].join('\n');

const summary = (n, shas = []) =>
  `---\nphase: 01-x\nplan: ${n}\n---\n\n# Summary ${n}\n\n## Task Commits\n\n${shas.map((s, i) => `${i + 1}. **Task ${i + 1}: x** - \`${s}\``).join('\n')}\n\n## Notes\n\nDone.\n`;

describe('verify scope-drift', () => {
  let dir;
  let phaseDir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-scope-drift-');
    phaseDir = path.join(dir, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', '.keep'), '');
    // The base commit holds everything the fixture wrote, so a plan's commit carries only its own files.
    runGit(['add', '-A'], { cwd: dir });
    runGit(['commit', '-q', '-m', 'chore: base'], { cwd: dir });
  });
  afterEach(() => cleanup(dir));

  const git = (args) => {
    const r = runGit(args, { cwd: dir });
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    return r.stdout.trim();
  };
  const write = (rel, body = 'x\n') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  /** Commit `files` under a plan-subject (`feat(01-NN): …`) and return the sha. */
  const commit = (planNo, files, subject = `feat(01-${planNo}): work`) => {
    for (const f of files) write(f, `${f}\n${Math.random()}\n`);
    git(['add', '-A']);
    git(['commit', '-q', '-m', subject]);
    return git(['rev-parse', '--short', 'HEAD']);
  };
  const addPlan = (n, opts, summarized = true, shas = []) => {
    fs.writeFileSync(path.join(phaseDir, `01-${n}-PLAN.md`), plan(n, opts));
    if (summarized) fs.writeFileSync(path.join(phaseDir, `01-${n}-SUMMARY.md`), summary(n, shas));
  };
  const run = (args = ['--phase', '1']) => {
    const r = runGsdTools(['verify', 'scope-drift', ...args], dir);
    assert.equal(r.exitCode, 0, r.error);
    return JSON.parse(r.output);
  };
  const summaryText = (n) => fs.readFileSync(path.join(phaseDir, `01-${n}-SUMMARY.md`), 'utf8');

  test('a plan whose commits stay inside its declaration is clean: nothing printed, nothing written', () => {
    addPlan('01');
    commit('01', ['src/a.ts']);
    const before = summaryText('01');
    const out = run();
    assert.equal(out.decision, 'skip');
    assert.equal(out.message, null);
    assert.equal(out.plans[0].status, 'clean');
    assert.equal(summaryText('01'), before);
  });

  test('an undeclared file is an advisory, exit 0, and is written into the SUMMARY', () => {
    addPlan('01');
    commit('01', ['src/a.ts', 'src/stray.ts']);
    const out = run();
    assert.equal(out.ok, true);
    assert.equal(out.decision, 'suggest');
    assert.equal(out.severity, 'needs-acknowledgement');
    assert.deepEqual(out.plans[0].undeclared, ['src/stray.ts']);
    assert.match(out.message, /01-01-PLAN\.md: 1 file\(s\) outside its declaration: src\/stray\.ts/);
    assert.match(out.message, /the wave still runs/);
    assert.deepEqual(out.summaries_written, ['01-01-SUMMARY.md']);
    const text = summaryText('01');
    assert.ok(text.includes(`${drift.SCOPE_DRIFT_HEADING}\n`));
    assert.ok(text.includes('- `src/stray.ts`'));
    assert.ok(text.includes('## Notes\n\nDone.'), 'the rest of the SUMMARY is untouched');
  });

  test('a re-run replaces the section; a clean plan loses it', () => {
    addPlan('01');
    commit('01', ['src/stray.ts']);
    run();
    run();
    assert.equal(summaryText('01').split(drift.SCOPE_DRIFT_HEADING).length - 1, 1, 'one section, not two');
    // The owner declares the file: the finding goes away with the cause.
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), plan('01', { files: '[src/a.ts, src/stray.ts]' }));
    const out = run();
    assert.equal(out.decision, 'skip');
    assert.ok(!summaryText('01').includes(drift.SCOPE_DRIFT_HEADING));
    assert.ok(summaryText('01').includes('## Notes\n\nDone.'));
  });

  test('a file another plan declared is reported apart, not as undeclared', () => {
    addPlan('01');
    addPlan('02', { files: '[src/b.ts]' });
    commit('01', ['src/a.ts', 'src/b.ts']);
    const out = run();
    const first = out.plans.find((p) => p.plan === '01-01-PLAN.md');
    assert.deepEqual(first.undeclared, []);
    assert.deepEqual(first.elsewhere, [{ path: 'src/b.ts', plans: ['01-02'] }]);
    assert.equal(first.status, 'drift');
    assert.match(out.message, /src\/b\.ts \(declared by 01-02\)/);
  });

  test('declared as a directory, a glob or a task <files> body all count', () => {
    addPlan('01', { files: '[libs/ports/, "src/**/*.spec.ts"]', taskFiles: 'notes/guide.md' });
    commit('01', ['libs/ports/x/y.ts', 'src/deep/er/a.spec.ts', 'notes/guide.md']);
    assert.equal(run().plans[0].status, 'clean');
  });

  test('matchesDeclaration agrees with the prohibition guard it is ported from', () => {
    const entries = ['src/a.ts', './src/a.ts', 'libs/ports/', 'libs/ports', 'src/**', '**', 'src/*.ts', 'src/**/x.ts', 'a?.ts', '', 'src/[a].ts'];
    const targets = ['src/a.ts', 'src/b.ts', 'src/deep/x.ts', 'libs/ports/a.ts', 'libs/portsx/a.ts', 'ab.ts', 'a.ts', 'src/[a].ts', 'src/x.ts'];
    for (const entry of entries) {
      for (const target of targets) {
        assert.equal(drift.matchesDeclaration(target, entry), guard.matchesDeclaration(target, entry), `${JSON.stringify(entry)} vs ${target}`);
      }
    }
  });

  test('.planning artifacts and lockfiles are not drift', () => {
    addPlan('01');
    commit('01', ['src/a.ts', '.planning/notes.md', 'package-lock.json']);
    assert.equal(run().plans[0].status, 'clean');
  });

  test('no commit under the plan subject: the SUMMARY\'s shas stand in', () => {
    addPlan('01', {}, false);
    const sha = commit('01', ['src/a.ts', 'src/stray.ts'], 'chore: unlabeled work');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), summary('01', [sha]));
    const out = run();
    assert.equal(out.plans[0].source, 'summary-commits');
    assert.deepEqual(out.plans[0].undeclared, ['src/stray.ts']);
  });

  test('no commits found anywhere: unchecked, never a pass', () => {
    addPlan('01');
    const out = run();
    assert.equal(out.plans[0].status, 'unchecked');
    assert.equal(out.unchecked, 1);
    assert.equal(out.decision, 'skip');
  });

  test('a plan that declares nothing is unchecked: nothing was compared', () => {
    addPlan('01', { files: '[]' });
    commit('01', ['src/anything.ts']);
    assert.equal(run().plans[0].status, 'unchecked');
  });

  test('the wave is the highest with a summarized plan; --wave picks another', () => {
    addPlan('01', { wave: 1 });
    addPlan('02', { wave: 2, files: '[src/b.ts]' });
    addPlan('03', { wave: 3, files: '[src/c.ts]' }, false);
    commit('01', ['src/stray.ts']);
    commit('02', ['src/b.ts']);
    const latest = run();
    assert.equal(latest.wave, 2);
    assert.deepEqual(latest.plans.map((p) => p.plan), ['01-02-PLAN.md']);
    const first = run(['--phase', '1', '--wave', '1']);
    assert.equal(first.wave, 1);
    assert.equal(first.plans[0].status, 'drift');
  });

  test(`the message lists at most ${drift.MESSAGE_FILES_PER_PLAN} files per plan (limit-1, limit, limit+1); the SUMMARY lists all`, () => {
    const limit = drift.MESSAGE_FILES_PER_PLAN;
    const probe = (count) => {
      const files = Array.from({ length: count }, (_, i) => `src/stray${String(i).padStart(2, '0')}.ts`);
      // A fresh plan and SUMMARY per probe; the earlier probe's commits carry another subject.
      addPlan('01');
      commit('01', files, `feat(01-01): stray ${count}`);
      for (const f of files) fs.unlinkSync(path.join(dir, f));
      git(['add', '-A']);
      git(['commit', '-q', '-m', `chore: drop stray ${count}`]);
      const out = run();
      return { message: out.message, summary: summaryText('01'), count };
    };
    const listed = (probed) => (probed.summary.match(/- `src\/stray/g) ?? []).length;
    const below = probe(limit - 1);
    const at = probe(limit);
    const over = probe(limit + 1);
    assert.deepEqual([below.message.includes('…'), at.message.includes('…'), over.message.includes('…')], [false, false, true]);
    assert.deepEqual([listed(below), listed(at), listed(over)], [limit - 1, limit, limit + 1]);
  });

  test('a bad argument is a usage error, a missing phase is a quiet skip', () => {
    const bad = runGsdTools(['verify', 'scope-drift', '--phase'], dir);
    assert.notEqual(bad.exitCode, 0);
    const missing = run(['--phase', '99']);
    assert.equal(missing.decision, 'skip');
  });
});

describe('the trigger is automatic', () => {
  test('the drift capability registers the step at execute:wave:post, on by default', () => {
    const steps = registry.byLoopPoint['execute:wave:post'].steps.filter((s) => s.capId === 'drift');
    assert.deepEqual(steps.map((s) => s.ref.command), ['verify scope-drift']);
    assert.equal(steps[0].when, 'workflow.scope_drift');
    assert.equal(steps[0].onError, 'skip');
  });

  test('a capability step is advisory by construction, so an autonomous run is never stopped by it', () => {
    const steps = registry.byLoopPoint['execute:wave:post'].steps.filter((s) => s.capId === 'drift');
    for (const s of steps) assert.equal(s.blocking, undefined, 'a step carries no blocking flag; only gates block');
  });
});
