'use strict';

/**
 * F9 agent meta-review pilot: case building, ablation, grading, summary, and the two CLIs.
 * No model is called; the agent is a stub function or the runner's dry adapter.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, assertSeamExit } = require('./helpers/process-seam.cjs');
const lib = require('../scripts/agent-eval-lib.cjs');
const evalAgents = require('../scripts/eval-agents.cjs');
const claudeAdapter = require('../scripts/eval-agent-claude.cjs');

const ROOT = path.join(__dirname, '..');
const EVAL_AGENTS = path.join(ROOT, 'scripts', 'eval-agents.cjs');
const BUILD_CASES = path.join(ROOT, 'scripts', 'build-agent-eval-cases.cjs');
const COMMITTED_EVALS = path.join(__dirname, 'evals');

const PROJECTS = ['alpha', 'beta', 'gamma', 'delta', 'eps'];

/** n synthetic leaks for one should_catch value, spread over PROJECTS. */
function makeLeaks(shouldCatch, n, prefix) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-L${String(i).padStart(2, '0')}`,
    kind: i % 4 === 3 ? 'approach' : 'defect',
    unit: `phase 0${i} / requirement REQ-${i}`,
    defect: `defect ${i} in \`widget_${i}\` skipped`,
    severity: ['P1', 'P2', 'P3'][i % 3],
    should_catch: shouldCatch,
    evidence: i % 5 === 0 ? [] : [`abc${i}`, `src/mod${i}/file${i}.ts:10`],
    lane: i % 2 === 0 ? PROJECTS[i % PROJECTS.length] : `audit-${PROJECTS[i % PROJECTS.length]}`,
  }));
}

function allLeaks() {
  return [...makeLeaks('verify', 40, 'V'), ...makeLeaks('phase-review', 40, 'R'), ...makeLeaks('plan-check', 40, 'P'), ...makeLeaks('uat', 5, 'U')];
}

const AGENT_MD = ['---', 'name: x', '---', '<role>', 'be a reviewer', '</role>', 'loose line', '<rules>', 'a', 'b', '</rules>', '<output>', 'write it', '</output>'].join('\n');

describe('buildCaseSet', () => {
  test('10 leak + 5 clean cases per agent, ids unique, deterministic for a seed', () => {
    const a = lib.buildCaseSet(allLeaks(), { seed: 7 });
    const b = lib.buildCaseSet(allLeaks(), { seed: 7 });
    assert.deepEqual(a, b);
    for (const agent of Object.keys(lib.AGENT_SCOPES)) {
      const cases = a.byAgent[agent];
      assert.equal(cases.filter((c) => c.kind === 'leak').length, 10);
      assert.equal(cases.filter((c) => c.kind === 'clean').length, 5);
      assert.equal(new Set(cases.map((c) => c.id)).size, 15);
      assert.ok(cases.every((c) => lib.AGENT_SCOPES[agent].includes(allLeaks().find((l) => l.id === c.leak_id).should_catch)));
    }
  });

  test('a different seed changes the selection', () => {
    const a = lib.buildCaseSet(allLeaks(), { seed: 1 }).byAgent['gsd-verifier'].map((c) => c.id);
    const b = lib.buildCaseSet(allLeaks(), { seed: 2 }).byAgent['gsd-verifier'].map((c) => c.id);
    assert.notDeepEqual(a, b);
  });

  test('held-out projects never share a project with the dev split', () => {
    const { split, byAgent } = lib.buildCaseSet(allLeaks(), { seed: 3 });
    assert.ok(split.holdout.length >= 1 && split.dev.length >= 1);
    for (const c of byAgent['gsd-code-reviewer']) assert.equal(split.holdout.includes(c.project), c.split === 'holdout');
  });

  test('a short pool yields fewer cases, never padding or duplicates', () => {
    const { byAgent } = lib.buildCaseSet(makeLeaks('verify', 3, 'V'), { seed: 1, agents: ['gsd-verifier'] });
    const cases = byAgent['gsd-verifier'];
    assert.equal(cases.length, 3);
    assert.equal(new Set(cases.map((c) => c.leak_id)).size, 3);
  });

  test('no leaks at all gives zero cases per agent', () => {
    const { byAgent } = lib.buildCaseSet([], { seed: 1 });
    assert.deepEqual(Object.values(byAgent).map((c) => c.length), [0, 0, 0]);
  });

  test('a single project cannot be held out entirely', () => {
    const split = lib.splitProjects(['solo', 'solo'], 1);
    assert.deepEqual(split, { holdout: [], dev: ['solo'] });
  });

  test('a leak case expects a flag, a clean case expects none', () => {
    const cases = lib.buildCaseSet(allLeaks(), { seed: 1 }).byAgent['gsd-plan-checker'];
    for (const c of cases) {
      assert.equal(c.expect.must_flag, c.kind === 'leak');
      assert.equal(c.fixture.state, c.kind === 'leak' ? 'before-fix' : 'after-fix');
      assert.equal(c.fixture.materialized, false);
    }
  });
});

describe('extractAnchors', () => {
  test('requirement ids, backticked and snake_case identifiers, evidence paths', () => {
    const anchors = lib.extractAnchors({ unit: 'phase 01.2 / requirement MVP-08 (get_selection)', defect: 'use `fooBar` here', evidence: ['8ef1717348', 'apps/asgard/notes/decisions.md §10.8'] });
    assert.ok(anchors.includes('MVP-08'));
    assert.ok(anchors.includes('get_selection'));
    assert.ok(anchors.includes('fooBar'));
    assert.ok(anchors.includes('apps/asgard/notes/decisions.md'));
  });

  test('capped at 12 and de-duplicated case-insensitively', () => {
    const defect = Array.from({ length: 30 }, (_, i) => `name_${i}`).join(' ');
    assert.equal(lib.extractAnchors({ unit: '', defect }).length, 12);
    assert.deepEqual(lib.extractAnchors({ unit: 'REQ-1', defect: 'req-1 `REQ-1`' }), ['REQ-1']);
  });

  test('prose without identifiers yields none', () => {
    assert.deepEqual(lib.extractAnchors({ unit: 'phase', defect: 'plain words only' }), []);
  });
});

describe('sections and ablation', () => {
  test('splitSections finds top-level blocks only, with byte sizes', () => {
    const { sections } = lib.splitSections(AGENT_MD);
    assert.deepEqual(sections.map((s) => s.name), ['role', 'rules', 'output']);
    assert.equal(sections[1].bytes, Buffer.byteLength('<rules>\na\nb\n</rules>'));
  });

  test('ablatePrompt removes exactly the named block and keeps the rest', () => {
    const cut = lib.ablatePrompt(AGENT_MD, ['rules']);
    assert.equal(cut, ['---', 'name: x', '---', '<role>', 'be a reviewer', '</role>', 'loose line', '<output>', 'write it', '</output>'].join('\n'));
  });

  test('an unknown section is an error, not a silent no-op', () => {
    assert.throws(() => lib.ablatePrompt(AGENT_MD, ['nope']), /unknown section/);
  });

  test('buildVariants: empty ablation is the baseline only; all adds one per section', () => {
    assert.deepEqual(lib.buildVariants(AGENT_MD, []).map((v) => v.name), ['full']);
    const all = lib.buildVariants(AGENT_MD, 'all');
    assert.deepEqual(all.map((v) => v.name), ['full', '-role', '-rules', '-output']);
    assert.ok(all.slice(1).every((v) => v.bytes < all[0].bytes));
  });

  test('a prompt with no sections has nothing to ablate', () => {
    assert.deepEqual(lib.buildVariants('just text', 'all').map((v) => v.name), ['full']);
  });
});

describe('gradeReport and casePassed', () => {
  const leakCase = { kind: 'leak', expect: { anchors: ['REQ-1', 'widget_1'], anchor_min: 1, must_flag: true } };
  const cleanCase = { kind: 'clean', expect: { anchors: ['REQ-1'], anchor_min: 1, must_flag: false } };

  test('anchor match is case-insensitive; one hit meets anchor_min 1', async () => {
    assert.equal(await lib.gradeReport(leakCase, 'see req-1 for details'), true);
    assert.equal(await lib.gradeReport(leakCase, 'nothing relevant'), false);
  });

  test('anchor_min boundary: min-1 misses, min hits, min+1 hits', async () => {
    const c = { expect: { anchors: ['a1', 'b2', 'c3'], anchor_min: 2, must_flag: true } };
    assert.equal(await lib.gradeReport(c, 'a1'), false);
    assert.equal(await lib.gradeReport(c, 'a1 b2'), true);
    assert.equal(await lib.gradeReport(c, 'a1 b2 c3'), true);
  });

  test('no anchors and no judge cannot be graded; a judge decides', async () => {
    const bare = { expect: { anchors: [], anchor_min: 1, must_flag: true } };
    assert.equal(await lib.gradeReport(bare, 'anything'), null);
    assert.equal(await lib.gradeReport(bare, 'anything', async () => true), true);
    assert.equal(await lib.gradeReport(leakCase, 'req-1', () => false), false);
  });

  test('a leak passes when flagged, a clean control passes when not; null stays null', () => {
    assert.equal(lib.casePassed(leakCase, true), true);
    assert.equal(lib.casePassed(leakCase, false), false);
    assert.equal(lib.casePassed(cleanCase, true), false);
    assert.equal(lib.casePassed(cleanCase, false), true);
    assert.equal(lib.casePassed(cleanCase, null), null);
  });
});

describe('runEval and summarize', () => {
  const mkCase = (id, kind, split = 'dev') => ({ id, kind, split, expect: { anchors: [`tok-${id}`], anchor_min: 1, must_flag: kind === 'leak' } });
  const variants = [{ name: 'full', removed: [], prompt: 'p', bytes: 100 }, { name: '-rules', removed: ['rules'], prompt: 'q', bytes: 60 }];
  const finder = async ({ testCase }) => ({ report: testCase.kind === 'leak' ? `tok-${testCase.id}` : 'clean', tokens: 5 });

  test('zero cases: no calls, null metrics', async () => {
    let calls = 0;
    const results = await lib.runEval({ cases: [], variants, runs: 3, runAgent: async () => { calls += 1; return { report: '' }; } });
    assert.equal(calls, 0);
    const summary = lib.summarize(results, variants);
    assert.equal(summary.variants[0].all.recall_at_1, null);
    assert.equal(summary.variants[0].all.false_positive_rate, null);
    assert.equal(summary.ablations[0].load_bearing, null);
  });

  test('one case, one run: recall 1 and pass^k 1', async () => {
    const results = await lib.runEval({ cases: [mkCase('a', 'leak')], variants: [variants[0]], runs: 1, runAgent: finder });
    const { all } = lib.summarize(results, [variants[0]]).variants[0];
    assert.equal(all.recall_at_1, 1);
    assert.equal(all.pass_hat_k, 1);
    assert.equal(all.false_positive_rate, null);
  });

  test('pass^k is stricter than recall@1 when one later run misses', async () => {
    const seen = new Map();
    const flaky = async ({ testCase, run }) => {
      seen.set(testCase.id, (seen.get(testCase.id) || 0) + 1);
      return { report: run === 3 ? 'nothing' : `tok-${testCase.id}` };
    };
    const results = await lib.runEval({ cases: [mkCase('a', 'leak'), mkCase('b', 'leak')], variants: [variants[0]], runs: 3, runAgent: flaky });
    const { all } = lib.summarize(results, [variants[0]]).variants[0];
    assert.equal(all.recall_at_1, 1);
    assert.equal(all.pass_hat_k, 0);
    assert.equal(seen.get('a'), 3);
  });

  test('cost ceiling: limit-1 refuses, limit and limit+1 run (3 cases x 2 variants x 2 runs = 12)', async () => {
    const cases = [mkCase('a', 'leak'), mkCase('b', 'leak'), mkCase('c', 'clean')];
    const args = { cases, variants, runs: 2, runAgent: finder };
    await assert.rejects(lib.runEval({ ...args, maxRuns: 11 }), /exceeds the ceiling of 11/);
    assert.equal((await lib.runEval({ ...args, maxRuns: 12 })).length, 12);
    assert.equal((await lib.runEval({ ...args, maxRuns: 13 })).length, 12);
  });

  test('a ceiling refusal happens before any agent call', async () => {
    let calls = 0;
    await assert.rejects(lib.runEval({ cases: [mkCase('a', 'leak')], variants, runs: 3, maxRuns: 1, runAgent: async () => { calls += 1; return { report: '' }; } }));
    assert.equal(calls, 0);
  });

  test('runs below 1 are rejected', async () => {
    await assert.rejects(lib.runEval({ cases: [], variants, runs: 0, runAgent: finder }), /positive integer/);
  });

  test('skipped cases are counted, not graded', async () => {
    const results = await lib.runEval({ cases: [mkCase('a', 'leak')], variants: [variants[0]], runs: 2, runAgent: async () => ({ skipped: 'no fixture' }) });
    const { all } = lib.summarize(results, [variants[0]]).variants[0];
    assert.equal(all.skipped, 2);
    assert.equal(all.recall_at_1, null);
  });

  test('ablation delta: losing recall or gaining noise marks the section load-bearing', async () => {
    const cases = [mkCase('a', 'leak'), mkCase('b', 'leak'), mkCase('c', 'clean')];
    const agent = async ({ variant, testCase }) => {
      if (variant.name === '-rules') return { report: testCase.kind === 'leak' && testCase.id === 'a' ? 'tok-a' : 'nothing' };
      return finder({ testCase });
    };
    const summary = lib.summarize(await lib.runEval({ cases, variants, runs: 1, runAgent: agent }), variants);
    assert.equal(summary.ablations[0].section, 'rules');
    assert.equal(summary.ablations[0].bytes_saved, 40);
    assert.equal(summary.ablations[0].recall_delta, -0.5);
    assert.equal(summary.ablations[0].load_bearing, true);
  });

  test('an ablation that changes nothing is not load-bearing', async () => {
    const summary = lib.summarize(await lib.runEval({ cases: [mkCase('a', 'leak'), mkCase('c', 'clean')], variants, runs: 1, runAgent: finder }), variants);
    assert.equal(summary.ablations[0].load_bearing, false);
  });

  test('the holdout slice is reported separately', async () => {
    const cases = [mkCase('a', 'leak', 'dev'), mkCase('b', 'leak', 'holdout')];
    const agent = async ({ testCase }) => ({ report: testCase.split === 'holdout' ? 'nothing' : `tok-${testCase.id}` });
    const v = lib.summarize(await lib.runEval({ cases, variants: [variants[0]], runs: 1, runAgent: agent }), [variants[0]]).variants[0];
    assert.equal(v.all.recall_at_1, 0.5);
    assert.equal(v.holdout.recall_at_1, 0);
  });
});

describe('CLIs', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempDir('gsd-agent-eval-');
  });
  afterEach(() => cleanup(tmp));

  function fakeRoot() {
    fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agents', 'gsd-verifier.md'), AGENT_MD);
    const casesDir = path.join(tmp, 'tests', 'evals', 'gsd-verifier');
    fs.mkdirSync(casesDir, { recursive: true });
    const cases = lib.buildCaseSet(allLeaks(), { seed: 1, agents: ['gsd-verifier'] }).byAgent['gsd-verifier'];
    for (const c of cases) fs.writeFileSync(path.join(casesDir, `${c.id}.json`), JSON.stringify(c));
    fs.writeFileSync(path.join(casesDir, 'manifest.json'), '{}');
    return cases.length;
  }

  test('dry oracle run over a fake root reports full recall and no noise as JSON', () => {
    const count = fakeRoot();
    const r = runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--ablate', 'all', '--runs', '2', '--json']);
    assertSeamExit(assert, r, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.cases, count);
    assert.deepEqual(out.summary.variants.map((v) => v.name), ['full', '-role', '-rules', '-output']);
    assert.equal(out.summary.variants[0].all.recall_at_1, 1);
    assert.equal(out.summary.variants[0].all.false_positive_rate, 0);
  });

  test('dry silent finds nothing; dry noisy flags every clean control', () => {
    fakeRoot();
    const silent = JSON.parse(runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--dry-mode', 'silent', '--runs', '1', '--json']).stdout);
    assert.equal(silent.summary.variants[0].all.recall_at_1, 0);
    const noisy = JSON.parse(runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--dry-mode', 'noisy', '--runs', '1', '--json']).stdout);
    assert.equal(noisy.summary.variants[0].all.false_positive_rate, 1);
  });

  test('an empty case directory runs without error and reports n/a', () => {
    fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agents', 'gsd-verifier.md'), AGENT_MD);
    const r = runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--json']);
    assertSeamExit(assert, r, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.cases, 0);
    assert.equal(out.summary.variants[0].all.recall_at_1, null);
  });

  test('exec adapter without a fixture map skips every case', () => {
    fakeRoot();
    const r = runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--adapter', 'exec', '--agent-cmd', `${process.execPath} -e 0`, '--runs', '1', '--json']);
    assertSeamExit(assert, r, 0);
    const all = JSON.parse(r.stdout).summary.variants[0].all;
    assert.equal(all.skipped, 15);
    assert.equal(all.recall_at_1, null);
  });

  test('exec adapter round-trips JSON through the external command and the fixture cwd', () => {
    fakeRoot();
    const script = path.join(tmp, 'adapter.cjs');
    fs.writeFileSync(script, "const p=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(JSON.stringify({report:p.case.kind==='leak'?p.case.expect.anchors.join(' '):'ok',tokens:2}))");
    const casesDir = path.join(tmp, 'tests', 'evals', 'gsd-verifier');
    const map = {};
    for (const name of fs.readdirSync(casesDir).filter((n) => n !== 'manifest.json')) map[name.replace(/\.json$/, '')] = { path: tmp };
    const mapFile = path.join(tmp, 'fixtures.json');
    fs.writeFileSync(mapFile, JSON.stringify(map));
    const r = runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--adapter', 'exec', '--agent-cmd', `${process.execPath} ${script}`, '--fixtures', mapFile, '--runs', '1', '--json']);
    assertSeamExit(assert, r, 0);
    const all = JSON.parse(r.stdout).summary.variants[0].all;
    assert.equal(all.recall_at_1, 1);
    assert.equal(all.tokens, 30);
  });

  test('a failing adapter aborts with exit 2', () => {
    fakeRoot();
    const map = {};
    const casesDir = path.join(tmp, 'tests', 'evals', 'gsd-verifier');
    for (const name of fs.readdirSync(casesDir).filter((n) => n !== 'manifest.json')) map[name.replace(/\.json$/, '')] = { path: tmp };
    const mapFile = path.join(tmp, 'fixtures.json');
    fs.writeFileSync(mapFile, JSON.stringify(map));
    const r = runNode([EVAL_AGENTS, '--agent', 'gsd-verifier', '--root', tmp, '--adapter', 'exec', '--agent-cmd', `${process.execPath} -e process.exit(3)`, '--fixtures', mapFile, '--runs', '1']);
    assertSeamExit(assert, r, 2);
  });

  test('bad arguments exit 2: unknown agent, unknown section, runs 0, exceeded ceiling', () => {
    fakeRoot();
    const base = [EVAL_AGENTS, '--root', tmp];
    assertSeamExit(assert, runNode([...base, '--agent', 'gsd-nope']), 2);
    assertSeamExit(assert, runNode([...base, '--agent', 'gsd-verifier', '--ablate', 'bogus']), 2);
    assertSeamExit(assert, runNode([...base, '--agent', 'gsd-verifier', '--runs', '0']), 2);
    assertSeamExit(assert, runNode([...base, '--agent', 'gsd-verifier', '--runs', '3', '--max-runs', '44']), 2);
    assertSeamExit(assert, runNode([...base, '--agent', 'gsd-verifier', '--runs', '3', '--max-runs', '45']), 0);
  });

  test('parseArgs requires an agent command for the exec adapter', () => {
    assert.throws(() => evalAgents.parseArgs(['--agent', 'gsd-verifier', '--adapter', 'exec']), /agent-cmd/);
  });

  test('build-agent-eval-cases writes the case tree, then --check agrees and detects drift', () => {
    const leaksFile = path.join(tmp, 'leaks.json');
    fs.writeFileSync(leaksFile, JSON.stringify(allLeaks()));
    const out = path.join(tmp, 'out');
    assertSeamExit(assert, runNode([BUILD_CASES, '--leaks', leaksFile, '--out', out, '--seed', '5']), 0);
    assert.equal(fs.readdirSync(path.join(out, 'gsd-verifier')).length, 16);
    assertSeamExit(assert, runNode([BUILD_CASES, '--leaks', leaksFile, '--out', out, '--seed', '5', '--check']), 0);
    const victim = path.join(out, 'gsd-verifier', 'manifest.json');
    fs.writeFileSync(victim, '{}\n');
    assertSeamExit(assert, runNode([BUILD_CASES, '--leaks', leaksFile, '--out', out, '--seed', '5', '--check']), 1);
    assertSeamExit(assert, runNode([BUILD_CASES, '--out', out]), 2);
  });
});

describe('live adapter argv', () => {
  const payload = { agent: 'gsd-verifier', case: { unit: 'phase 02' }, variant: { prompt: 'PROMPT' } };

  test('claude call carries the variant prompt as system prompt and a bounded turn count', () => {
    const args = claudeAdapter.buildClaudeArgs(payload, { maxTurns: 7 });
    assert.equal(args[0], '-p');
    assert.equal(args[args.indexOf('--append-system-prompt') + 1], 'PROMPT');
    assert.equal(args[args.indexOf('--max-turns') + 1], '7');
  });

  test('an agent without a task template is an error', () => {
    assert.throws(() => claudeAdapter.buildClaudeArgs({ ...payload, agent: 'gsd-other' }), /no task template/);
  });

  test('parseClaudeOutput sums input and output tokens and tolerates missing usage', () => {
    assert.deepEqual(claudeAdapter.parseClaudeOutput(JSON.stringify({ result: 'r', usage: { input_tokens: 3, output_tokens: 4 } })), { report: 'r', tokens: 7 });
    assert.deepEqual(claudeAdapter.parseClaudeOutput(JSON.stringify({ result: 'r' })), { report: 'r', tokens: 0 });
  });
});

describe('committed case set', () => {
  for (const agent of Object.keys(lib.AGENT_SCOPES)) {
    test(`${agent}: manifest and case files agree, 10 leak + 5 clean, all with anchors or a judge note`, () => {
      const dir = path.join(COMMITTED_EVALS, agent);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      const files = fs.readdirSync(dir).filter((n) => n !== 'manifest.json').map((n) => n.replace(/\.json$/, ''));
      assert.deepEqual([...files].sort(), [...manifest.cases].sort());
      assert.equal(manifest.leak_cases, 10);
      assert.equal(manifest.clean_cases, 5);
      const cases = files.map((n) => JSON.parse(fs.readFileSync(path.join(dir, `${n}.json`), 'utf8')));
      assert.ok(cases.every((c) => c.agent === agent && c.schema === 1));
      assert.ok(cases.every((c) => manifest.holdout_projects.includes(c.project) === (c.split === 'holdout')));
      assert.ok(cases.filter((c) => c.expect.anchors.length === 0).length <= 2);
    });
  }
});
