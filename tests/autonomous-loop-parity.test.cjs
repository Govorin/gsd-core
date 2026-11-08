'use strict';

/**
 * Autonomous passes the same loop points as the manual path (D5 of the November 2026 usage
 * review: every mechanism fires by itself in its own point, in the manual path and in
 * autonomous alike — a mechanism with no automatic trigger is not done).
 *
 * `/gsd-autonomous` has no loop points of its own for planning and execution: it invokes
 * `gsd-plan-phase` and `gsd-execute-phase` as skills, so their points are the manual path's. The
 * points it renders itself (`execute:post` for the review-and-fix chain) must therefore resolve to
 * the same hooks the manual path gets, under every configuration. The per-wave review broke exactly
 * that: with `code_review_point: execute:wave:post` the `execute:post` step vanished, and with it
 * the phase-end review, `--fix --auto` and the disposition ledger — in autonomous and in the
 * manual path both.
 *
 * The workflow text is what the model executes, so the structural half asserts on it, as
 * `workflow-step-jumps.test.cjs` does (`source-text-is-the-product`).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const { runNode, runGit, runBash } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ROOT = path.join(__dirname, '..');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const read = (...parts) => fs.readFileSync(path.join(WORKFLOWS, ...parts), 'utf8');

/** The `<step name="…">` block of a workflow. */
function stepBody(text, name) {
  const m = new RegExp(`<step name="${name}"[^>]*>([\\s\\S]*?)</step>`).exec(text);
  assert.ok(m, `step ${name} exists`);
  return m[1];
}

const renderedPoints = (text) => new Set([...text.matchAll(/loop render-hooks ([a-z]+:[a-z:]+)/g)].map((m) => m[1]));

describe('autonomous reaches the points of the manual path', () => {
  const autonomous = read('autonomous.md');
  const executePhase = read('execute-phase.md');
  const verifyPhaseGoal = read('execute-phase', 'steps', 'verify-phase-goal.md');

  test('planning and execution run through the manual workflows, so their points are not skipped', () => {
    assert.match(autonomous, /Skill\(skill="gsd-plan-phase"/);
    assert.match(autonomous, /Skill\(skill="gsd-execute-phase"/);
  });

  test('every wave passes execute:wave:pre, where the plan refresh (F4) fires, because autonomous runs execute-phase', () => {
    assert.ok(renderedPoints(executePhase).has('execute:wave:pre'));
    assert.equal(renderedPoints(autonomous).has('execute:wave:pre'), false, 'autonomous must not re-render it: it would run twice');
  });

  test('the review-and-fix chain reads the point the manual phase-end review registers at', () => {
    assert.ok(renderedPoints(stepBody(autonomous, 'execute_phase')).has('execute:post'), 'autonomous step 3c.5 renders execute:post');
    assert.ok(renderedPoints(verifyPhaseGoal).has('execute:post'), 'the manual code_review_gate renders execute:post');
    // The wave point belongs to execute-phase alone; autonomous reaches it through the skill.
    assert.ok(renderedPoints(executePhase).has('execute:wave:post'));
    assert.equal(renderedPoints(autonomous).has('execute:wave:post'), false);
  });

  for (const [label, configure] of [
    ['default', []],
    ['per-wave review on', [['workflow.code_review_point', 'execute:wave:post']]],
  ]) {
    test(`execute:post resolves the phase-end code-review step with ${label}`, (t) => {
      const dir = createTempGitProject();
      t.after(() => cleanup(dir));
      for (const [key, value] of configure) assert.equal(runGsdTools(['config-set', key, value], dir).success, true);
      const r = runNode([path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs'), 'loop', 'render-hooks', 'execute:post', '--cwd', dir], { cwd: ROOT, timeoutMs: PROBE_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.stderr);
      const step = JSON.parse(r.stdout.trim()).activeHooks.find((h) => h.capId === 'code-review' && h.kind === 'step');
      assert.ok(step, 'the phase-end review step is active, so --fix --auto and the disposition ledger run');
    });
  }

  test('a wave review fixes its findings before the next wave and does not replace the phase-end review', () => {
    const step575 = executePhase.slice(executePhase.indexOf('5.75. **Execute:wave:post capability dispatch:**'), executePhase.indexOf('5.8. **Handle test gate failures'));
    assert.match(step575, /execute-phase\/steps\/wave-review-fix\.md/, 'step 5.75 hands over to the wave-fix step');
    const fix = read('execute-phase', 'steps', 'wave-review-fix.md');
    assert.match(fix, /adds to the phase-end review, never replaces it/);
    assert.match(fix, /args="\$\{PHASE_NUMBER\} --fix"/);
    assert.match(fix, /before step 5\.8 and before the next wave starts/);
  });

  describe('the wave fix runs the real before/after snippets, each in its own bash process', () => {
    const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
    const stepFile = path.join(WORKFLOWS, 'execute-phase', 'steps', 'wave-review-fix.md');

    function snippet(name) {
      const out = [];
      let current = null;
      for (const line of splitLines(fs.readFileSync(stepFile, 'utf8'))) {
        const t = line.trim();
        if (t === `# gsd-handoff:begin ${name}`) current = [];
        else if (t === `# gsd-handoff:end ${name}`) { out.push(current.join('\n')); current = null; } else if (current) current.push(line);
      }
      assert.equal(out.length, 1, `exactly one ${name} snippet`);
      return out[0];
    }

    /** One bash process per call, so no shell variable can carry from the before block to the after block. */
    function bash(script, cwd) {
      const r = runBash(script, { cwd, timeoutMs: PROBE_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.stderr);
      return r.stdout.trim();
    }

    const REVIEW = '---\nstatus: issues_found\nfindings:\n  critical: 1\n  warning: 0\n---\n# Review\n';

    function fixture(t, { commitDocs }) {
      const dir = createTempGitProject();
      t.after(() => cleanup(dir));
      const phaseDir = path.join(dir, '.planning', 'phases', '01-a');
      fs.mkdirSync(phaseDir, { recursive: true });
      // commit_docs: false means nothing under .planning/ is ever committed
      if (!commitDocs) fs.writeFileSync(path.join(dir, '.gitignore'), '.planning/\n');
      const run = (extra) => bash(`PHASE_DIR=${phaseDir}\n${extra}`, dir);
      const before = () => run(snippet('wave-review-before'));
      const after = () => run(snippet('wave-review-after')).split('=')[1];
      return { dir, phaseDir, before, after, review: path.join(phaseDir, '01-REVIEW.md') };
    }

    for (const [label, commitDocs] of [['committed REVIEW.md', true], ['uncommitted REVIEW.md (commit_docs: false, ignored .planning/)', false]]) {
      test(`${label}: a review written during the wave is fixed`, (t) => {
        const f = fixture(t, { commitDocs });
        f.before();
        fs.writeFileSync(f.review, REVIEW);
        if (commitDocs) {
          runGit(['add', '-A'], { cwd: f.dir });
          runGit(['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'r'], { cwd: f.dir });
        }
        assert.equal(f.after(), 'fix');
      });

      test(`${label}: an unchanged REVIEW.md (the review wrote nothing) is skipped`, (t) => {
        const f = fixture(t, { commitDocs });
        fs.writeFileSync(f.review, REVIEW);
        f.before();
        assert.equal(f.after(), 'skip-unchanged');
      });

      test(`${label}: a rewritten REVIEW.md is fixed`, (t) => {
        const f = fixture(t, { commitDocs });
        fs.writeFileSync(f.review, REVIEW);
        f.before();
        fs.writeFileSync(f.review, REVIEW.replace('critical: 1', 'critical: 2'));
        assert.equal(f.after(), 'fix');
      });
    }

    test('a sibling review (05-EVAL-REVIEW.md) changing alone is not a fresh phase review', (t) => {
      const f = fixture(t, { commitDocs: false });
      fs.writeFileSync(f.review, REVIEW);
      f.before();
      fs.writeFileSync(path.join(f.phaseDir, '01-EVAL-REVIEW.md'), 'other review\n');
      assert.equal(f.after(), 'skip-unchanged');
    });

    test('without the before block there is no fingerprint: skip-unknown, said out loud, never fix', (t) => {
      const f = fixture(t, { commitDocs: false });
      fs.writeFileSync(f.review, REVIEW);
      const r = runBash(`PHASE_DIR=${f.phaseDir}\n${snippet('wave-review-after')}`, { cwd: f.dir, timeoutMs: PROBE_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.match(r.stdout, /WAVE_FIX=skip-unknown/);
      assert.match(r.stderr, /WARNING: no fingerprint/);
    });

    test('with no cksum, shasum or md5 in PATH both sides say so and nothing is fixed', (t) => {
      const f = fixture(t, { commitDocs: false });
      fs.writeFileSync(f.review, REVIEW);
      const bin = path.join(f.dir, 'bin-only');
      fs.mkdirSync(bin);
      for (const tool of ['bash', 'cat', 'basename', 'sed', 'mkdir', 'git']) {
        const dirs = (process.env.PATH ?? '').split(path.delimiter);
        const found = dirs.map((d) => path.join(d, tool)).find((c) => fs.existsSync(c));
        assert.ok(found, `${tool} is on PATH`);
        fs.symlinkSync(found, path.join(bin, tool));
      }
      const run = (script) => runBash(`PHASE_DIR=${f.phaseDir}\n${script}`, { cwd: f.dir, timeoutMs: PROBE_TIMEOUT_MS, env: { ...process.env, PATH: bin } });
      assert.equal(run(snippet('wave-review-before')).exitCode, 0);
      fs.writeFileSync(f.review, REVIEW.replace('critical: 1', 'critical: 3'));
      const after = run(snippet('wave-review-after'));
      assert.match(after.stdout, /WAVE_FIX=skip-unknown/);
      assert.match(after.stderr, /no cksum\/shasum\/md5 in PATH/);
    });

    test('no REVIEW.md after the review is skipped', (t) => {
      const f = fixture(t, { commitDocs: false });
      f.before();
      assert.equal(f.after(), 'skip-empty');
    });

    test('an empty REVIEW.md is skipped, even though its fingerprint moved', (t) => {
      const f = fixture(t, { commitDocs: false });
      fs.writeFileSync(f.review, REVIEW);
      f.before();
      fs.writeFileSync(f.review, '');
      assert.equal(f.after(), 'skip-empty');
    });

    test('step 5.75 sends the model to the bracket BEFORE the review is dispatched, not after', () => {
      assert.match(executePhase, /\*\*Before dispatching it\*\*, read and follow `execute-phase\/steps\/wave-review-fix\.md`/);
    });
  });

  test('the phase-end review reads the whole phase when waves are reviewed too', () => {
    assert.match(verifyPhaseGoal, /args="\$\{PHASE_NUMBER\} --whole-phase"/);
    const review = read('code-review.md');
    assert.match(review, /WHOLE_PHASE=\$\(_ir "r\.flags\.wholePhase"\)/);
    assert.match(review, /"\$WHOLE_PHASE" = "true" \] && .*config-get workflow\.code_review_point.*= "execute:wave:post" \]; then LAST_REVIEW_COMMIT=""/);
  });

  test('autonomous 3c.5 passes --whole-phase too, so a failed in-phase review never leaves it a narrow delta', () => {
    assert.match(stepBody(autonomous, 'execute_phase'), /Skill\(skill="gsd-\$\{ref\.skill\}", args="\$\{PHASE_NUM\} --whole-phase"\)/);
  });

  test('--whole-phase parses; absent it is false', () => {
    const { parseCodeReviewFlags } = require('../gsd-core/bin/lib/code-review-flags.cjs');
    assert.equal(parseCodeReviewFlags(['3', '--whole-phase']).wholePhase, true);
    assert.equal(parseCodeReviewFlags(['3']).wholePhase, false);
  });

  // Branches that merge into this one add lines to these files; a file at its cap fails the merge.
  for (const [file, cap] of [['execute-phase.md', 93600], ['plan-phase.md', 98304]]) {
    test(`${file} leaves room (500+ bytes) under its ceiling for sibling lines`, () => {
      const bytes = Buffer.byteLength(read(file).replace(/\r\n/g, '\n'), 'utf8');
      assert.ok(cap - bytes >= 500, `${file} is ${bytes} bytes, ${cap - bytes} under ${cap}`);
    });
  }
});

describe('the config advisor applies at every phase start, manual and autonomous', () => {
  const reference = fs.readFileSync(path.join(ROOT, 'gsd-core', 'references', 'config-advise-apply.md'), 'utf8');
  const REF = 'gsd-core/references/config-advise-apply.md';

  test('the shared reference runs the apply and commits it on its own', () => {
    assert.match(reference, /gsd_run config-advise --apply --json/);
    assert.match(reference, /gsd_run commit "<commit\.message>" --files \.planning\/config\.json/);
    assert.match(reference, /never a question/);
  });

  test('execute-phase and plan-phase read it at their start', () => {
    assert.ok(stepBody(read('execute-phase.md'), 'initialize').includes(REF), 'execute-phase initialize');
    const planPhase = read('plan-phase.md');
    const init = planPhase.slice(planPhase.indexOf('## 1. Initialize'), planPhase.indexOf('## 1.5.'));
    assert.ok(init.includes(REF), 'plan-phase Initialize');
  });

  test('autonomous reads it at the start of every phase, before smart discuss', () => {
    const autonomous = read('autonomous.md');
    const execute = stepBody(autonomous, 'execute_phase');
    assert.ok(execute.indexOf('phase-bookends.md') !== -1 && execute.indexOf('phase-bookends.md') < execute.indexOf('**3a. Smart Discuss**'));
    assert.ok(read('autonomous', 'steps', 'phase-bookends.md').includes(REF));
  });
});

describe('autonomous prints the owner debt line at the start and the end of every phase, without asking', () => {
  const bookends = read('autonomous', 'steps', 'phase-bookends.md');

  test('both ends are wired', () => {
    const autonomous = read('autonomous.md');
    assert.ok(stepBody(autonomous, 'execute_phase').includes('phase-bookends.md'), 'start');
    assert.ok(stepBody(autonomous, 'iterate').includes('phase-bookends.md'), 'end');
  });

  test('the line comes from the audit-uat owner_debt summary and never becomes a question', () => {
    assert.match(bookends, /audit-uat --pick summary\.owner_debt\.line/);
    assert.match(bookends, /Neither asks a question or stops the run/);
  });
});
