'use strict';

/**
 * Project rules by ID (F5, src/rules-registry.cts).
 *
 * A plan names rule IDs; the executor receives the registry's own text, with the rule's reason and
 * exceptions, and answers by ID in the SUMMARY. Pinned here:
 *
 *   - the registry reads the new `rules` shape and the existing mn `clusters` shape (`cluster` = id,
 *     `enforced_by` = enforcement); `exceptions: []` (none) is not the same as absent (never written);
 *   - `rules validate` counts the judgement rules that lack a reason or exceptions (the D4 lesson);
 *   - `rules list --files` narrows to the rules whose scope covers those files;
 *   - delivery: `query agent-skills gsd-executor --plan` appends the `<project_rules>` block — only for the
 *     executor, only for IDs the registry knows, nothing without a registry;
 *   - the size limit at 7 / 8 / 9 rules per task;
 *   - the report back: `verify-summary` requires an answer per known ID, and a deviation needs its reason.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const registryLib = require('../gsd-core/bin/lib/rules-registry.cjs');

const RULES = [
  {
    id: 'ERR-1',
    text: 'Return left(...) from a service; never throw.',
    why: 'Callers fold on the HTTP boundary only; a throw skips the mapping.',
    exceptions: ['Controllers throw BadRequestError.'],
    scope: ['libs/'],
    enforcement: [],
    ratchet: 'tools/baselines/err.json',
    strength: 'must',
    checkable: 'semantic',
  },
  {
    id: 'NAME-2',
    text: 'Name a port after the capability, not the vendor.',
    why: 'Vendors change; the capability does not.',
    exceptions: [],
    strength: 'should',
    checkable: 'semantic',
  },
  { id: 'BARE-3', text: 'Keep it boring.', strength: 'should', checkable: 'semantic' },
  { id: 'LINT-4', text: 'No default exports.', strength: 'must', checkable: 'ast', enforcement: ['oxc/no-default-export'] },
  { id: 'APP-5', text: 'Apps never import apps.', why: 'Layering.', exceptions: [], scope: ['apps/web/**'], strength: 'must', checkable: 'semantic' },
];

function planText({ rules = '', planWide = '', taskCount = 1 } = {}) {
  const task = (i) => [
    '<task type="auto">',
    `<name>Task ${i}</name>`,
    '<files>src/a.ts</files>',
    '<action>do</action>',
    rules ? `<rules>${rules}</rules>` : '',
    '<verify>npm test</verify>',
    '<done>done</done>',
    '</task>',
  ].join('\n');
  return [
    '---',
    'phase: 01-x',
    'plan: 01',
    'type: execute',
    'wave: 1',
    'depends_on: []',
    'files_modified: [src/a.ts]',
    'autonomous: true',
    planWide ? `rules: [${planWide}]` : '',
    'must_haves:',
    '  truths: []',
    '---',
    '<objective>Do it.</objective>',
    '<tasks>',
    ...Array.from({ length: taskCount }, (_, i) => task(i + 1)),
    '</tasks>',
    '',
  ].join('\n');
}

describe('rules registry', () => {
  let dir;
  let phaseDir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-rules-');
    phaseDir = path.join(dir, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
  });
  afterEach(() => cleanup(dir));

  const writeRegistry = (body, rel = '.plans/rules-registry/merged.json') => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body));
    return file;
  };
  const writePlan = (text, name = '01-01-PLAN.md') => {
    const file = path.join(phaseDir, name);
    fs.writeFileSync(file, text);
    return file;
  };
  const cli = (args) => runGsdTools(args, dir);

  describe('reading', () => {
    test('the rules shape and the mn clusters shape both load; exceptions [] differs from absent', () => {
      writeRegistry({
        clusters: [
          { cluster: 'C007', text: 'Take the container from the first argument.', enforced_by: ['lint/x'], checkable: 'ast', strength: 'must', sources: ['a.md:1'] },
        ],
      });
      const mn = registryLib.loadRegistry(dir, {});
      assert.equal(mn.rules.get('C007').enforcement[0], 'lint/x');
      assert.equal(mn.rules.get('C007').exceptions, null);

      writeRegistry({ rules: RULES });
      const reg = registryLib.loadRegistry(dir, {});
      assert.deepEqual(reg.rules.get('NAME-2').exceptions, []);
      assert.equal(reg.rules.get('BARE-3').exceptions, null);
      assert.equal(reg.rules.get('ERR-1').ratchet, 'tools/baselines/err.json');
    });

    test('no registry is no registry; a configured path outside the project is a problem, not a read', () => {
      assert.equal(registryLib.loadRegistry(dir, {}), null);
      const out = registryLib.loadRegistry(dir, { rules_registry: '../../etc/passwd' });
      assert.equal(out.rules.size, 0);
      assert.match(out.problems[0], /outside the project|does not exist/);
    });

    test('rules validate counts judgement rules without a reason or exceptions', () => {
      writeRegistry({ rules: RULES });
      const r = cli(['rules', 'validate', '--json']);
      assert.equal(r.exitCode, 0, r.error);
      const out = JSON.parse(r.output);
      assert.equal(out.total, 5);
      assert.equal(out.semantic, 4);
      assert.deepEqual(out.findings, [
        { id: 'BARE-3', kind: 'no-why' },
        { id: 'BARE-3', kind: 'no-exceptions' },
      ]);
    });

    test('rules list takes only judgement rules and narrows by scope', () => {
      writeRegistry({ rules: RULES });
      const all = JSON.parse(cli(['rules', 'list', '--json']).output).map((r) => r.id);
      assert.deepEqual(all, ['ERR-1', 'NAME-2', 'BARE-3', 'APP-5']);
      const web = JSON.parse(cli(['rules', 'list', '--files', 'apps/web/src/x.ts', '--json']).output).map((r) => r.id);
      assert.deepEqual(web, ['NAME-2', 'BARE-3', 'APP-5']);
      const lib = JSON.parse(cli(['rules', 'list', '--files', 'libs/a/b.ts', '--json']).output).map((r) => r.id);
      assert.deepEqual(lib, ['ERR-1', 'NAME-2', 'BARE-3']);
    });

    test('the rules_registry config key points the reader at another file', () => {
      writeRegistry({ rules: [RULES[0]] }, 'norms/rules.json');
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ rules_registry: 'norms/rules.json' }));
      const out = JSON.parse(cli(['rules', 'list', '--json']).output);
      assert.deepEqual(out.map((r) => r.id), ['ERR-1']);
    });
  });

  describe('delivery to the executor', () => {
    const block = (agent, plan) => {
      const r = cli(['query', 'agent-skills', agent, '--plan', plan]);
      assert.equal(r.exitCode, 0, r.error);
      return r.output;
    };

    test('the executor gets the rule text, reason and exceptions word for word', () => {
      writeRegistry({ rules: RULES });
      const out = block('gsd-executor', writePlan(planText({ rules: 'ERR-1, BARE-3' })));
      assert.match(out, /<project_rules>/);
      assert.ok(out.includes('ERR-1 (must): Return left(...) from a service; never throw.'));
      assert.ok(out.includes('why: Callers fold on the HTTP boundary only; a throw skips the mapping.'));
      assert.ok(out.includes('exceptions: Controllers throw BadRequestError.'));
      assert.ok(out.includes('ratchet: tools/baselines/err.json'));
      // a rule nobody gave a reason or exceptions says so, instead of inviting a guess
      assert.ok(out.includes('why: not recorded'));
      assert.ok(out.includes('exceptions: not recorded'));
      assert.ok(out.includes('rules: {ID: followed}'));
    });

    test('a plan-wide rules: list is delivered too, once', () => {
      writeRegistry({ rules: RULES });
      const out = block('gsd-executor', writePlan(planText({ rules: 'NAME-2', planWide: 'NAME-2, APP-5' })));
      assert.equal(out.split('- NAME-2 ').length, 2);
      assert.ok(out.includes('APP-5'));
    });

    test('nothing for other agents, for an unknown ID, for a plan without rules, or without a registry', () => {
      const plan = writePlan(planText({ rules: 'ERR-1' }));
      assert.equal(block('gsd-executor', plan).includes('<project_rules>'), false, 'no registry');
      writeRegistry({ rules: RULES });
      assert.equal(block('gsd-planner', plan).includes('<project_rules>'), false, 'planner');
      assert.equal(block('gsd-executor', writePlan(planText({ rules: 'NOPE-9' }), '01-02-PLAN.md')).includes('<project_rules>'), false, 'unknown id');
      assert.equal(block('gsd-executor', writePlan(planText(), '01-03-PLAN.md')).includes('<project_rules>'), false, 'no rules');
    });
  });

  describe('verify plan-structure', () => {
    const structure = (text) => {
      const r = cli(['verify', 'plan-structure', writePlan(text)]);
      return JSON.parse(r.output);
    };
    const ids = (n) => Array.from({ length: n }, (_, i) => `R-${i + 1}`).join(', ');

    test('boundary 7 / 8 / 9 rules in one task: 9 is an error', () => {
      writeRegistry({ rules: Array.from({ length: 9 }, (_, i) => ({ id: `R-${i + 1}`, text: `Rule ${i + 1}`, checkable: 'semantic' })) });
      for (const [n, ok] of [[7, true], [8, true], [9, false]]) {
        const out = structure(planText({ rules: ids(n) }));
        const defect = out.errors.find((e) => /rules in <rules>/.test(e));
        assert.equal(defect === undefined, ok, `${n} rules: ${JSON.stringify(out.errors)}`);
      }
    });

    test('the limit is per task, not per plan', () => {
      writeRegistry({ rules: Array.from({ length: 8 }, (_, i) => ({ id: `R-${i + 1}`, text: `Rule ${i + 1}`, checkable: 'semantic' })) });
      const out = structure(planText({ rules: ids(8), taskCount: 3 }));
      assert.equal(out.errors.some((e) => /rules in <rules>/.test(e)), false);
    });

    test('an ID the registry does not know is a warning; no registry at all is a warning too', () => {
      const text = planText({ rules: 'NOPE-9' });
      assert.match(structure(text).warnings.join('\n'), /no rules registry/);
      writeRegistry({ rules: RULES });
      assert.match(structure(text).warnings.join('\n'), /Rule IDs not in .*NOPE-9/);
    });
  });

  describe('verify-summary: the report back', () => {
    const summaryFor = (body) => {
      const file = path.join(phaseDir, '01-01-SUMMARY.md');
      fs.writeFileSync(file, body);
      return path.relative(dir, file);
    };
    const verify = (rel) => {
      const r = cli(['verify-summary', rel]);
      assert.equal(r.exitCode, 0, r.error);
      return JSON.parse(r.output);
    };

    beforeEach(() => {
      writeRegistry({ rules: RULES });
      writePlan(planText({ rules: 'ERR-1, NAME-2, NOPE-9' }));
    });

    test('an unanswered ID fails; the unknown ID is not asked for', () => {
      const out = verify(summaryFor('---\nphase: 01-x\nrules:\n  ERR-1: followed\n---\n# Summary\n'));
      assert.equal(out.passed, false);
      assert.deepEqual(out.checks.rules.required, ['ERR-1', 'NAME-2']);
      assert.deepEqual(out.checks.rules.missing, ['NAME-2']);
    });

    test('followed, n/a and a reasoned deviation pass', () => {
      const out = verify(summaryFor('---\nphase: 01-x\nrules:\n  ERR-1: followed\n  NAME-2: "deviated: the vendor port is the contract"\n---\n# Summary\n'));
      assert.equal(out.passed, true, JSON.stringify(out));
      const na = verify(summaryFor('---\nphase: 01-x\nrules: {ERR-1: n/a, NAME-2: followed}\n---\n# Summary\n'));
      assert.equal(na.passed, true, JSON.stringify(na));
    });

    test('a deviation without its reason, or any other word, is invalid', () => {
      const out = verify(summaryFor('---\nphase: 01-x\nrules:\n  ERR-1: deviated\n  NAME-2: maybe\n---\n# Summary\n'));
      assert.equal(out.passed, false);
      assert.deepEqual(out.checks.rules.invalid, ['ERR-1', 'NAME-2']);
    });

    test('without a registry the SUMMARY owes nothing (the executor was given no rules)', () => {
      cleanup(path.join(dir, '.plans'));
      const out = verify(summaryFor('---\nphase: 01-x\n---\n# Summary\n'));
      assert.equal(out.passed, true);
      assert.equal('rules' in out.checks, false);
    });
  });
});
