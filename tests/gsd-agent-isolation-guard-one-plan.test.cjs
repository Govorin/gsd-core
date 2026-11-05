/**
 * TC-2 (gsd-usage-review 2026-11): one gsd-executor executes ONE plan.
 *
 * asgard ran plans 23-29 on a single executor and 31/33/35 on another; the executor skimmed the
 * shared inputs (PATTERNS, conventions) for every plan after the first. Nothing at the tool level
 * caught it, because the orchestrator bypassed execute-phase and its `[gsd:dispatch]` marker.
 *
 * Assertions are on typed surfaces only: the hook's decision object (`action`, `reasonCode`) and the
 * `countDispatchPlans` / `collectDispatchPlans` return values — never on the reason prose.
 *
 * The no-false-positive half replays the dispatch prompt SHAPES of every other gsd-executor spawner
 * (execute-phase, execute-plan, quick, quick-batch, audit-fix) and asserts none is refused.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const { toLegacyResult } = require('./helpers/git-fixture.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { evaluateDispatch } = require('../hooks/gsd-agent-isolation-guard.js');
const { REASON_CODE } = require('../hooks/lib/isolation-deny-reason.js');
const { countDispatchPlans, collectDispatchPlans } = require('../hooks/lib/dispatch-identity.js');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-agent-isolation-guard.js');

const marker = (plan, phase = '03') => `[gsd:dispatch phase="${phase}" plan="${plan}"]`;

describe('countDispatchPlans', () => {
  test('boundary: no plan, one plan, two plans, three plans', () => {
    assert.equal(countDispatchPlans('Fix the bug in src/a.ts'), 0);
    assert.equal(countDispatchPlans('Read .planning/phases/03-api/03-01-PLAN.md'), 1);
    assert.equal(countDispatchPlans('03-01-PLAN.md and 03-02-PLAN.md'), 2);
    assert.equal(countDispatchPlans('03-01-PLAN.md, 03-02-PLAN.md, 03-03-PLAN.md'), 3);
  });

  test('the same plan named by absolute path, relative path and bare name is one plan', () => {
    const text = [
      '- /repo/.planning/phases/03-api/03-01-PLAN.md (Plan)',
      'then ./.planning/phases/03-api/03-01-PLAN.md and 03-01-PLAN.md again.',
    ].join('\n');
    assert.equal(countDispatchPlans(text), 1);
  });

  test('a marker and its plan file are one plan, not two namespaces added together', () => {
    assert.equal(countDispatchPlans(`${marker('03-01-auth')}\n- phases/03-api/03-01-PLAN.md`), 1);
  });

  test('two different markers are two plans', () => {
    assert.equal(countDispatchPlans(`${marker('03-01-auth')} ${marker('03-02-hardening')}`), 2);
  });

  test('a repeated identical marker is still one plan', () => {
    assert.equal(countDispatchPlans(`${marker('03-01-auth')} ... ${marker('03-01-auth')}`), 1);
  });

  test('the prompt and the description are both read', () => {
    assert.equal(countDispatchPlans('Execute 03-01-PLAN.md', 'also 03-02-PLAN.md'), 2);
  });

  test('names that are not a plan are not counted: bare PLAN.md, the glob, a placeholder, SUMMARY/CONTEXT files', () => {
    const text = [
      'Do NOT commit docs artifacts (SUMMARY.md, STATE.md, PLAN.md).',
      'Plans match `*-PLAN.md`.',
      '- ${PROJECT_ROOT}/{phase_dir}/{plan_file} (Plan)',
      '- phases/03-api/03-01-SUMMARY.md and 03-CONTEXT.md and 03-RESEARCH.md',
    ].join('\n');
    assert.equal(countDispatchPlans(text), 0);
  });

  test('a plan file name with a project-code prefix and phase letter is read whole', () => {
    const { planFiles } = collectDispatchPlans('ASG-03A-01-PLAN.md');
    assert.deepEqual(planFiles, ['ASG-03A-01-PLAN.md']);
  });

  test('non-string input never throws', () => {
    assert.equal(countDispatchPlans(undefined, null, 42, {}), 0);
  });
});

describe('gsd-agent-isolation-guard: one executor, one plan (TC-2)', () => {
  let project;
  let noGsd;

  before(() => {
    project = createFixture({ prefix: 'gsd-aig-oneplan-', planning: true, git: true, projectDoc: false });
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ runtime: 'claude' }));
    noGsd = createTempDir('gsd-aig-oneplan-nogsd-');
  });

  after(() => {
    cleanup(project);
    cleanup(noGsd);
  });

  // isolation="worktree" is the claude harness flag: with it the only thing that can refuse is the plan count.
  const dispatch = (prompt, { cwd = project, subagent_type = 'gsd-executor', description } = {}) =>
    evaluateDispatch({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type, isolation: 'worktree', prompt, ...(description ? { description } : {}) },
    });

  describe('refused', () => {
    test('asgard shape: plans 23..29 handed to one executor', () => {
      const plans = [23, 24, 25, 26, 27, 28, 29].map((n) => `.planning/phases/01.2-core/${n}-01-PLAN.md`);
      const d = dispatch(`Execute these plans in order:\n${plans.map((p) => `- ${p}`).join('\n')}`);
      assert.equal(d.action, 'block');
      assert.equal(d.reasonCode, REASON_CODE.MULTIPLE_PLANS);
    });

    test('asgard shape: plans 31, 33, 35 on one executor', () => {
      const d = dispatch('Execute 31-01-PLAN.md, 33-01-PLAN.md and 35-01-PLAN.md.');
      assert.equal(d.action, 'block');
      assert.equal(d.reasonCode, REASON_CODE.MULTIPLE_PLANS);
    });

    test('boundary: exactly two plans is refused', () => {
      const d = dispatch('Execute 03-01-PLAN.md then 03-02-PLAN.md.');
      assert.equal(d.action, 'block');
      assert.equal(d.reasonCode, REASON_CODE.MULTIPLE_PLANS);
    });

    test('two dispatch markers with different plans', () => {
      const d = dispatch(`${marker('03-01-auth')}\n${marker('03-02-hardening')}`);
      assert.equal(d.action, 'block');
      assert.equal(d.reasonCode, REASON_CODE.MULTIPLE_PLANS);
    });

    test('a second plan named only in the description', () => {
      const d = dispatch('Execute 03-01-PLAN.md', { description: 'Execute 03-01 and 03-02-PLAN.md' });
      assert.equal(d.action, 'block');
      assert.equal(d.reasonCode, REASON_CODE.MULTIPLE_PLANS);
    });

    test('over the wire: the PreToolUse hook exits 2 with the stable reason code', () => {
      const r = toLegacyResult(
        runHookSeam(HOOK_PATH, [], {
          input: JSON.stringify({
            hook_event_name: 'PreToolUse',
            tool_name: 'Agent',
            cwd: project,
            tool_input: { subagent_type: 'gsd-executor', isolation: 'worktree', prompt: '03-01-PLAN.md 03-02-PLAN.md' },
          }),
          cwd: project,
          env: { ...process.env, GSD_RUNTIME: '' },
          timeoutMs: PROBE_TIMEOUT_MS,
        }),
      );
      assert.equal(r.status, 2);
      assert.equal(JSON.parse(r.stdout).reason_code, REASON_CODE.MULTIPLE_PLANS);
    });
  });

  describe('allowed (no false positives)', () => {
    test('boundary: exactly one plan', () => {
      assert.equal(dispatch('Execute 03-01-PLAN.md').action, 'allow');
    });

    test('execute-phase shape: marker, one plan file, context, research and earlier-wave summaries', () => {
      const prompt = [
        marker('03-02-hardening'),
        '<required_reading>',
        '- /repo/.planning/phases/03-api/03-02-PLAN.md (Plan)',
        '- /repo/.planning/PROJECT.md',
        '- /repo/.planning/phases/03-api/03-CONTEXT.md',
        '- /repo/.planning/phases/03-api/03-RESEARCH.md',
        '- /repo/.planning/phases/03-api/03-01-SUMMARY.md',
        '</required_reading>',
      ].join('\n');
      assert.equal(dispatch(prompt).action, 'allow');
    });

    test('execute-plan shape: "Execute plan at [path]"', () => {
      assert.equal(
        dispatch('Execute plan at .planning/phases/03-api/03-02-PLAN.md, autonomous: all tasks + SUMMARY + commit.').action,
        'allow',
      );
    });

    test('quick shape: no marker, one plan file, bare PLAN.md in the constraints', () => {
      const prompt = [
        'Execute quick task 260611-abc.',
        '- .planning/quick/260611-abc-fix/260611-abc-PLAN.md',
        'Do NOT commit docs artifacts (SUMMARY.md, STATE.md, PLAN.md) — the orchestrator commits them.',
      ].join('\n');
      assert.equal(dispatch(prompt, { description: 'Execute 260611-abc: fix' }).action, 'allow');
    });

    test('quick-batch shape: one item per executor', () => {
      const prompt = 'Execute item .planning/quick-batches/b1/260611-x/260611-x-PLAN.md\n- Do NOT write BATCH.json';
      assert.equal(dispatch(prompt).action, 'allow');
    });

    test('audit-fix shape: a finding, no plan at all', () => {
      assert.equal(
        dispatch('Fix finding AUD-01: missing null check. Files: src/a.ts. Make the minimal change.').action,
        'allow',
      );
    });

    test('segment execution (Pattern B): one plan, a task range', () => {
      assert.equal(dispatch('Tasks 1-3 of 03-02-PLAN.md only. NO SUMMARY/commit.').action, 'allow');
    });

    test('other subagent types may name several plans', () => {
      const d = dispatch('Check 03-01-PLAN.md and 03-02-PLAN.md', { subagent_type: 'gsd-plan-checker' });
      assert.equal(d.action, 'allow');
    });

    test('a project that is not a GSD project is untouched', () => {
      assert.equal(dispatch('03-01-PLAN.md 03-02-PLAN.md', { cwd: noGsd }).action, 'allow');
    });
  });
});
