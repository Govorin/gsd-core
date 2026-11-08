// allow-test-rule: source-text-is-the-product [F4 — the wave:pre wiring is workflow text a model follows]
'use strict';

/**
 * Plan refresh (F4, src/plan-refresh.cts): before a wave is sent, the plans about to run are
 * resolved against HEAD, through the same ADR-22 severity seam `drift-guard severity` prints.
 *
 * What is pinned:
 *   - a `<read_first>` path or an `<interfaces>` name that no longer resolves is MISSING, reported as
 *     `needs-acknowledgement` in a stage answer (`decision: suggest`) and never blocks (exit 0);
 *   - what the plan itself creates, another unsummarized plan creates, or the plan's "Artifacts this
 *     phase produces" declares is not a reference;
 *   - the wave is the lowest one with an unsummarized plan (or `--wave`), so a later wave waits;
 *   - the cap (60 names per plan) at 59 / 60 / 61: the name past it is UNCHECKABLE, never dropped;
 *   - the trigger is automatic: the `drift` capability registers the step at `execute:wave:pre`, on by
 *     default, and `/gsd-autonomous` reaches it because it runs `/gsd-execute-phase`.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const refresh = require('../gsd-core/bin/lib/plan-refresh.cjs');

const REPO = path.join(__dirname, '..');

function plan({ wave = 1, readFirst = [], interfaces = '', files = '[src/new.ts]', artifacts = '' } = {}) {
  return [
    '---',
    'phase: 01-x',
    'plan: 01',
    'type: execute',
    `wave: ${wave}`,
    'depends_on: []',
    `files_modified: ${files}`,
    'autonomous: true',
    'must_haves:',
    '  truths: []',
    '---',
    '<objective>Do it.</objective>',
    interfaces ? `<interfaces>\n${interfaces}\n</interfaces>` : '',
    '<tasks>',
    '<task type="auto">',
    '<name>Work</name>',
    `<read_first>\n${readFirst.map((p) => `- ${p}`).join('\n')}\n</read_first>`,
    '<files>src/new.ts</files>',
    '<action>x</action>',
    '<verify>npm test</verify>',
    '<done>done</done>',
    '</task>',
    '</tasks>',
    artifacts ? `\n## Artifacts this phase produces\n${artifacts}\n` : '',
  ].join('\n');
}

function setup() {
  const dir = createTempGitProject('gsd-plan-refresh-');
  const phaseDir = path.join(dir, '.planning', 'phases', '01-x');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'kept.ts'), 'export function keptThing() {}\n');
  return { dir, phaseDir };
}

function run(dir, args = ['--phase', '1']) {
  const r = runGsdTools(['verify', 'plan-refresh', ...args], dir);
  assert.equal(r.exitCode, 0, r.error);
  return JSON.parse(r.output);
}

describe('verify plan-refresh', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
  });
  afterEach(() => cleanup(ctx.dir));

  const write = (name, text) => fs.writeFileSync(path.join(ctx.phaseDir, name), text);

  test('a read_first path and an interface name that are gone are MISSING, needs-acknowledgement, exit 0', () => {
    write(
      '01-01-PLAN.md',
      plan({
        readFirst: ['src/kept.ts', 'src/renamed-away.ts:12-40'],
        interfaces: 'export function keptThing(): void\nexport interface GoneShape { a: string }',
      }),
    );
    const out = run(ctx.dir);
    assert.equal(out.decision, 'suggest');
    assert.equal(out.missing, 2);
    const found = out.plans[0].findings.filter((f) => f.status === 'MISSING').map((f) => [f.kind, f.ref, f.severity]);
    assert.deepEqual(found, [
      ['path', 'src/renamed-away.ts', 'needs-acknowledgement'],
      ['symbol', 'GoneShape', 'needs-acknowledgement'],
    ]);
    assert.match(out.message, /01-01-PLAN\.md: path src\/renamed-away\.ts/);
    assert.match(out.message, /Artifacts this phase produces/);
  });

  test('a plan whose references all resolve answers skip with no message', () => {
    write('01-01-PLAN.md', plan({ readFirst: ['src/kept.ts'], interfaces: 'export function keptThing(): void' }));
    const out = run(ctx.dir);
    assert.equal(out.decision, 'skip');
    assert.equal(out.message, null);
    assert.equal(out.missing, 0);
  });

  test('what the plan creates is not a reference: files_modified, Artifacts bullet, another unsummarized plan', () => {
    write(
      '01-01-PLAN.md',
      plan({
        files: '[src/own.ts]',
        readFirst: ['src/own.ts', 'src/from-other.ts'],
        interfaces: 'export class NewByThisPlan {}\nexport class DynamicOne {}',
        artifacts: '- NewByThisPlan — new\n- dynamic: DynamicOne — re-exported',
      }),
    );
    write('01-02-PLAN.md', plan({ wave: 2, files: '[src/from-other.ts]' }));
    const out = run(ctx.dir, ['--phase', '1', '--wave', '1']);
    assert.equal(out.missing, 0);
    assert.equal(out.plans[0].excluded, 4);
  });

  test('the next wave is checked, not the ones behind it; a summarized wave is done', () => {
    write('01-01-PLAN.md', plan({ wave: 1, readFirst: ['src/gone-1.ts'] }));
    write('01-01-SUMMARY.md', '# done\n');
    write('01-02-PLAN.md', plan({ wave: 2, readFirst: ['src/gone-2.ts'] }));
    write('01-03-PLAN.md', plan({ wave: 3, readFirst: ['src/gone-3.ts'] }));
    const out = run(ctx.dir);
    assert.equal(out.wave, 2);
    assert.deepEqual(out.plans.map((p) => p.plan), ['01-02-PLAN.md']);
    assert.equal(out.plans[0].findings[0].ref, 'src/gone-2.ts');
  });

  test('cap boundary: 59 and 60 names are all resolved, the 61st is UNCHECKABLE (listed, not dropped)', () => {
    const names = (n) => Array.from({ length: n }, (_, i) => `export function absentName${String(i).padStart(3, '0')}(): void`).join('\n');
    for (const [count, uncheckable] of [[59, 0], [60, 0], [61, 1]]) {
      write('01-01-PLAN.md', plan({ interfaces: names(count) }));
      const out = run(ctx.dir);
      const findings = out.plans[0].findings;
      assert.equal(findings.length, count, `count ${count}`);
      assert.equal(findings.filter((f) => f.status === 'UNCHECKABLE').length, uncheckable, `count ${count}`);
      assert.equal(out.missing, count - uncheckable, `count ${count}`);
    }
  });

  test('a tree git cannot search leaves names UNCHECKABLE, never VERIFIED or MISSING', () => {
    const out = refresh.refreshPlan(
      ctx.dir,
      { plan: 'p', text: plan({ interfaces: 'export function someName(): void' }), fm: {} },
      [],
      'grep',
      () => 'unsearchable',
    );
    assert.deepEqual(out.findings.map((f) => f.status), ['UNCHECKABLE']);
  });

  test('--phase without a phase answers skip with the reason, never throws', () => {
    const r = runGsdTools(['verify', 'plan-refresh', '--phase', '99'], ctx.dir);
    assert.equal(r.exitCode, 0, r.error);
    assert.equal(JSON.parse(r.output).decision, 'skip');
  });
});

describe('plan-refresh trigger (D5: automatic, manual and autonomous alike)', () => {
  let dir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-plan-refresh-hook-');
  });
  afterEach(() => cleanup(dir));

  const hooks = () => {
    const r = runGsdTools(['loop', 'render-hooks', 'execute:wave:pre', '--raw'], dir);
    assert.equal(r.exitCode, 0, r.error);
    return JSON.parse(r.output).activeHooks;
  };

  test('the drift capability registers the step at execute:wave:pre, on by default', () => {
    const steps = hooks().filter((h) => h.kind === 'step' && h.ref && h.ref.command === 'verify plan-refresh');
    assert.equal(steps.length, 1);
  });

  test('workflow.plan_refresh=false switches it off', () => {
    const cfgPath = path.join(dir, '.planning', 'config.json');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ workflow: { plan_refresh: false } }));
    assert.equal(hooks().filter((h) => h.ref && h.ref.command === 'verify plan-refresh').length, 0);
  });

  test('/gsd-autonomous runs /gsd-execute-phase, which dispatches the wave:pre hooks', () => {
    const autonomous = fs.readFileSync(path.join(REPO, 'gsd-core', 'workflows', 'autonomous.md'), 'utf8');
    const execute = fs.readFileSync(path.join(REPO, 'gsd-core', 'workflows', 'execute-phase.md'), 'utf8');
    assert.ok(autonomous.includes('Skill(skill="gsd-execute-phase"'));
    assert.ok(execute.includes('render-hooks execute:wave:pre'));
  });
});
