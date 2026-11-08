'use strict';

/**
 * `verify reachability-from-prod` (src/verify-reachability.cts): does the code a phase created have a
 * consumer that is not a test or a demo? ("Building to the Test", REVIEW P2.) The verifier agent has no
 * room for the question, so a pass answers it from the import graph and records a `reachability:` block in
 * the phase's VERIFICATION.md frontmatter; the verifier reads it from its shipped reference.
 *
 * Pinned here:
 *   - the analysis on hand-built graphs: product consumer, test-only, unconsumed, type-only edges, barrels
 *     and entry points, namespace imports, and liveness as a fixpoint over the files the phase added;
 *   - which paths are tests/demos and which files are entry points;
 *   - the verb on a real git project: what it records, that it keeps the verifier's own keys, the listing
 *     cap at limit-1 / limit / limit+1, and what it says it could not measure;
 *   - D5: a capability step runs it before the verifier, on by default, and the verifier's reference names
 *     the block.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempDir, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const { makePhase } = require('./helpers/mn-gate-fixture.cjs');
const { extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
const {
  analyzeReachability,
  isNonProdPath,
  entryFilesOf,
  parseReachabilityArgs,
  MAX_RECORDED,
  REACH,
} = require('../gsd-core/bin/lib/verify-reachability.cjs');
const { VERIFY_SUBCOMMANDS } = require('../gsd-core/bin/lib/command-aliases.cjs');
const CAPABILITY = require('../capabilities/mn-verify-gate/capability.json');

const edge = (from, to, names, over = {}) => ({ from, to, specifier: to, line: 1, kind: 'import', typeOnly: false, names, via: 'relative', ...over });
const graphOf = (...edges) => ({ root: '/r', scope: null, nodes: [], edges, unresolved: [], skipped: [], aliases: {} });
const sym = (file, name, kind = 'value') => ({ file, name, kind });
const verdictOf = (list, name) => list.symbols.find((s) => s.name === name).verdict;
const analyze = ({ added, edges, isNew = () => false, entries = [] }) =>
  analyzeReachability({ added, graph: graphOf(...edges), isNew, entryFiles: new Set(entries) });

describe('the analysis', () => {
  test('product, test-only and unconsumed, per symbol', () => {
    const r = analyze({
      added: [sym('src/lib.ts', 'used'), sym('src/lib.ts', 'forTest'), sym('src/lib.ts', 'dead')],
      edges: [edge('src/app.ts', 'src/lib.ts', ['used']), edge('src/lib.spec.ts', 'src/lib.ts', ['used', 'forTest'])],
    });
    assert.deepEqual(['used', 'forTest', 'dead'].map((n) => verdictOf(r, n)), [REACH.PROD, REACH.TEST_ONLY, REACH.UNCONSUMED]);
    assert.deepEqual(r.symbols.find((s) => s.name === 'forTest').consumers, ['src/lib.spec.ts']);
    assert.deepEqual(r.symbols.find((s) => s.name === 'used').consumers, ['src/app.ts'], 'a product consumer is what is named, not the spec');
  });

  test('an import that binds another name is not a consumer; a namespace import is one', () => {
    const r = analyze({
      added: [sym('src/lib.ts', 'a'), sym('src/lib.ts', 'b')],
      edges: [edge('src/app.ts', 'src/lib.ts', ['b']), edge('src/other.ts', 'src/lib.ts', null)],
    });
    assert.equal(verdictOf(r, 'a'), REACH.PROD, 'a namespace import may use any name');
    assert.deepEqual(r.symbols.find((s) => s.name === 'a').consumers, ['src/other.ts']);
  });

  test('a type-only import is no runtime consumer of a value, and is one for a type', () => {
    const r = analyze({
      added: [sym('src/lib.ts', 'fn'), sym('src/lib.ts', 'Shape', 'type')],
      edges: [edge('src/app.ts', 'src/lib.ts', ['fn', 'Shape'], { typeOnly: true })],
    });
    assert.equal(verdictOf(r, 'fn'), REACH.UNCONSUMED);
    assert.equal(verdictOf(r, 'Shape'), REACH.PROD);
  });

  test('a re-export hands the symbol to whoever imports the barrel; a barrel nobody imports leaves it unconsumed', () => {
    const viaBarrel = analyze({
      added: [sym('src/lib.ts', 'fn')],
      edges: [edge('src/index.ts', 'src/lib.ts', ['fn'], { kind: 'export-from' }), edge('src/app.ts', 'src/index.ts', ['fn'])],
    });
    assert.deepEqual([verdictOf(viaBarrel, 'fn'), viaBarrel.symbols[0].consumers], [REACH.PROD, ['src/app.ts']]);
    const orphan = analyze({
      added: [sym('src/lib.ts', 'fn')],
      edges: [edge('src/index.ts', 'src/lib.ts', null, { kind: 'export-from' })],
    });
    assert.equal(verdictOf(orphan, 'fn'), REACH.UNCONSUMED);
  });

  test('an entry point, or a re-export chain that ends at one, is not judged', () => {
    const r = analyze({
      added: [sym('src/main.ts', 'run'), sym('src/lib.ts', 'api')],
      edges: [edge('src/index.ts', 'src/lib.ts', ['api'], { kind: 'export-from' })],
      entries: ['src/main.ts', 'src/index.ts'],
    });
    assert.deepEqual([verdictOf(r, 'run'), verdictOf(r, 'api')], [REACH.ENTRY, REACH.ENTRY]);
  });

  test('liveness is a fixpoint over the files the phase added: a chain headed by a spec is test-only all the way down', () => {
    const isNew = (f) => f.startsWith('src/new/');
    const testHeaded = analyze({
      added: [sym('src/new/a.ts', 'a'), sym('src/new/b.ts', 'b')],
      edges: [edge('src/new/b.ts', 'src/new/a.ts', ['a']), edge('src/new/b.spec.ts', 'src/new/b.ts', ['b'])],
      isNew,
    });
    assert.deepEqual([verdictOf(testHeaded, 'a'), verdictOf(testHeaded, 'b')], [REACH.TEST_ONLY, REACH.TEST_ONLY]);
    const prodHeaded = analyze({
      added: [sym('src/new/a.ts', 'a'), sym('src/new/b.ts', 'b')],
      edges: [edge('src/new/b.ts', 'src/new/a.ts', ['a']), edge('src/app.ts', 'src/new/b.ts', ['b'])],
      isNew,
    });
    assert.deepEqual([verdictOf(prodHeaded, 'a'), verdictOf(prodHeaded, 'b')], [REACH.PROD, REACH.PROD]);
  });

  test('a new file reached from a new entry point is live', () => {
    const r = analyze({
      added: [sym('src/new/a.ts', 'a')],
      edges: [edge('src/new/main.ts', 'src/new/a.ts', ['a'])],
      isNew: (f) => f.startsWith('src/new/'),
      entries: ['src/new/main.ts'],
    });
    assert.equal(verdictOf(r, 'a'), REACH.PROD);
  });

  test('a cycle of new files with no head and no test is unconsumed, and names the importer that is not live', () => {
    const r = analyze({
      added: [sym('src/new/a.ts', 'a')],
      edges: [edge('src/new/b.ts', 'src/new/a.ts', ['a']), edge('src/new/a.ts', 'src/new/b.ts', ['b'])],
      isNew: (f) => f.startsWith('src/new/'),
    });
    assert.equal(verdictOf(r, 'a'), REACH.UNCONSUMED);
    assert.deepEqual(r.symbols[0].consumers, ['src/new/b.ts']);
  });
});

describe('which files are product code and which are entry points', () => {
  test('tests, specs, stories, fixtures, examples, demos and sandboxes are not product code', () => {
    const nonProd = [
      'src/a.spec.ts', 'src/a.test.tsx', 'src/a.stories.tsx', 'tests/a.ts', 'src/__tests__/a.ts', 'e2e/flow.ts', 'src/fixtures/a.ts',
      'examples/basic/a.ts', 'apps/demo/main.ts', 'src/playground/a.ts', 'src/mocks/a.ts', 'vitest.config.ts', 'src/a.mock.ts',
    ];
    const prod = ['src/a.ts', 'src/contest/a.ts', 'libs/testing-library-adapter/src/a.ts', 'src/specification.ts', 'scripts/release.ts', 'src/exemplar.ts'];
    assert.deepEqual(nonProd.filter((f) => !isNonProdPath(f)), []);
    assert.deepEqual(prod.filter(isNonProdPath), []);
  });

  test('package.json entries map from built output to source; conventions add main, bin, scripts, config and the package index', () => {
    const root = createTempDir('gsd-entries-');
    fs.mkdirSync(path.join(root, 'packages', 'lib', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages', 'lib', 'package.json'), JSON.stringify({ main: './dist/index.js', bin: { x: './dist/cli.js' }, exports: { '.': { import: './dist/esm/entry.js' } } }));
    const tracked = [
      'packages/lib/package.json', 'packages/lib/src/index.ts', 'packages/lib/src/cli.ts', 'packages/lib/src/esm/entry.ts', 'packages/lib/src/util.ts',
      'src/main.ts', 'bin/tool.ts', 'scripts/release.ts', 'vite.config.ts', 'src/feature/index.ts', 'src/feature/impl.ts',
    ];
    const entries = [...entryFilesOf(root, tracked)].sort();
    cleanup(root);
    assert.deepEqual(entries, [
      'bin/tool.ts', 'packages/lib/src/cli.ts', 'packages/lib/src/esm/entry.ts', 'packages/lib/src/index.ts',
      'scripts/release.ts', 'src/main.ts', 'vite.config.ts',
    ]);
  });

  test('arguments: a phase directory, --phase N, --phase=N; a dangling --phase is a problem', () => {
    assert.deepEqual(parseReachabilityArgs(['.planning/phases/01-a']), { phaseDir: '.planning/phases/01-a' });
    assert.deepEqual(parseReachabilityArgs(['--phase', '3']), { phase: '3' });
    assert.deepEqual(parseReachabilityArgs(['--phase=3']), { phase: '3' });
    assert.equal(parseReachabilityArgs(['--phase']).problem, '--phase needs a value');
  });
});

describe('the verb on a real project', () => {
  let repo;
  let phaseDir;

  beforeEach(() => {
    repo = createTempGitProject('gsd-reach-');
    ({ phaseDir } = makePhase(repo, { '01-01-PLAN.md': '---\nphase: 01-example\nplan: 01\nwave: 1\nfiles_modified: []\n---\n\n<objective>\nx\n</objective>\n' }, 'example'));
    commit({ 'src/app.ts': 'export const app = 1;\n', 'package.json': '{"name":"p"}\n' }, 'chore: base');
  });
  afterEach(() => cleanup(repo));

  function commit(files, message) {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    runGit(['add', '-A'], { cwd: repo });
    runGit(['commit', '--allow-empty', '-m', message, '--no-verify'], { cwd: repo });
  }

  const verificationPath = () => path.join(phaseDir, '01-VERIFICATION.md');
  const run = () => {
    const r = runGsdTools(['verify', 'reachability-from-prod', '--phase', '1', '--raw'], repo);
    assert.equal(r.exitCode, 0, r.output + r.error);
    return JSON.parse(r.output);
  };
  const recorded = () => extractFrontmatter(fs.readFileSync(verificationPath(), 'utf8')).reachability;

  test('records, per added symbol, who reaches it, with a command that shows the importers', () => {
    commit({
      'src/lib/work.ts': 'export function doWork() { return 1; }\nexport function testHelper() { return 2; }\nexport function neverUsed() { return 3; }\nexport interface Shape { a: number }\n',
      'src/lib/work.spec.ts': "import { doWork, testHelper } from './work';\nvoid [doWork, testHelper];\n",
      'src/app.ts': "import { doWork } from './lib/work';\nexport const app = doWork();\n",
    }, 'feat(01-01): work');
    const payload = run();
    assert.equal(payload.ok, true);
    const r = recorded();
    assert.equal(r.status, 'findings');
    assert.deepEqual([r.symbols, r.prod_consumed, r.test_only_total, r.unconsumed_total].map(Number), [4, 1, 1, 2]);
    assert.deepEqual(r.test_only, ["src/lib/work.ts::testHelper | imported only by src/lib/work.spec.ts | git grep -n -w -F 'testHelper' -- . ':(exclude)*.md' ':(exclude).planning'"]);
    assert.deepEqual(r.unconsumed.map((e) => e.split(' | ')[0]), ['src/lib/work.ts::neverUsed', 'src/lib/work.ts::Shape'], 'values before types');
    assert.match(r.unconsumed[0], /imported by nothing/);
  });

  test('a chain of new files headed only by a spec is test-only, headed by existing product code it is not', () => {
    commit({
      'src/lib/a.ts': 'export const aVal = 1;\n',
      'src/lib/b.ts': "import { aVal } from './a';\nexport const bVal = aVal + 1;\n",
      'src/lib/b.spec.ts': "import { bVal } from './b';\nvoid bVal;\n",
      'src/lib/c.ts': 'export const cVal = 1;\n',
      'src/lib/d.ts': "import { cVal } from './c';\nexport const dVal = cVal + 1;\n",
      'src/app.ts': "import { dVal } from './lib/d';\nexport const app = dVal;\n",
    }, 'feat(01-01): chains');
    run();
    const r = recorded();
    assert.deepEqual(r.test_only.map((e) => e.split(' | ')[0]).sort(), ['src/lib/a.ts::aVal', 'src/lib/b.ts::bVal']);
    assert.equal(Number(r.prod_consumed), 2);
  });

  test('an entry point is not judged; a Rust export is said to be unmeasured, never clean', () => {
    commit({ 'src/main.ts': 'export function run() {}\n', 'crates/x/src/lib.rs': 'pub fn f() {}\n' }, 'feat(01-01): entry and rust');
    run();
    const r = recorded();
    assert.equal(Number(r.entry_or_public), 1);
    assert.ok(r.not_measured.some((m) => /languages whose imports the graph does not read/.test(m)), JSON.stringify(r.not_measured));
  });

  test('a phase with no commit of its own says so: not_measured, not clean', () => {
    run();
    const r = recorded();
    assert.equal(r.status, 'not_measured');
    assert.deepEqual(r.not_measured, ['no commit of this phase was found']);
  });

  test('a dynamic import is named as something the graph cannot follow', () => {
    commit({ 'src/lib/w.ts': 'export const w = 1;\n', 'src/app.ts': "const name = 'x';\nexport const lazy = () => import(name);\n" }, 'feat(01-01): dynamic');
    run();
    assert.ok(recorded().not_measured.some((m) => /1 dynamic import\(s\) with a computed path/.test(m)), JSON.stringify(recorded().not_measured));
  });

  test('the verifier\'s own keys survive; the block is replaced on a second run, not duplicated', () => {
    fs.writeFileSync(verificationPath(), '---\nphase: 01\nstatus: gaps_found\ngates:\n  all_passed: true\n---\n\n# Verification\n');
    commit({ 'src/lib/w.ts': 'export const w = 1;\n' }, 'feat(01-01): w');
    run();
    run();
    const text = fs.readFileSync(verificationPath(), 'utf8');
    const fm = extractFrontmatter(text);
    assert.equal(fm.status, 'gaps_found');
    assert.equal(String(fm.gates.all_passed), 'true');
    assert.equal(text.match(/^reachability:/gm).length, 1);
    assert.match(text, /# Verification/);
  });

  test(`the recorded list is capped at ${MAX_RECORDED} with the true total beside it: limit-1, limit, limit+1`, () => {
    const names = (from, to) => Array.from({ length: to - from }, (_, i) => `t${from + i}`);
    const lib = (all) => `${all.map((n) => `export const ${n} = 0;`).join('\n')}\n`;
    const spec = (all) => `import { ${all.join(', ')} } from './many';\nvoid [${all.join(', ')}];\n`;
    const seen = [];
    let have = [];
    for (const target of [MAX_RECORDED - 1, MAX_RECORDED, MAX_RECORDED + 1]) {
      have = have.concat(names(have.length, target));
      commit({ 'src/lib/many.ts': lib(have), 'src/lib/many.spec.ts': spec(have) }, `feat(01-01): ${target} exports`);
      run();
      const r = recorded();
      seen.push([Number(r.test_only_total), r.test_only.length]);
    }
    assert.deepEqual(seen, [[MAX_RECORDED - 1, MAX_RECORDED - 1], [MAX_RECORDED, MAX_RECORDED], [MAX_RECORDED + 1, MAX_RECORDED]]);
  });

  test('a bad argument is a usage error and writes nothing', () => {
    const r = runGsdTools(['verify', 'reachability-from-prod', '--phase'], repo);
    assert.notEqual(r.exitCode, 0);
    assert.match(r.error, /--phase needs a value/);
    assert.equal(fs.existsSync(verificationPath()), false);
  });
});

describe('D5: it runs by itself, before the verifier', () => {
  test('the verb is a verify subcommand and the capability runs it at verify:pre, on by default', () => {
    assert.ok(VERIFY_SUBCOMMANDS.includes('reachability-from-prod'));
    const step = CAPABILITY.steps.find((s) => s.ref && s.ref.command === 'verify reachability-from-prod');
    assert.ok(step, 'a step runs the verb');
    assert.equal(step.point, 'verify:pre');
    assert.equal(step.onError, 'skip', 'advisory: a failed record never stops verification');
    assert.equal(CAPABILITY.config[step.when].default, true);
  });

  test('the verifier\'s reference names the block, what its entries mean, and that it never blocks by itself', () => {
    const ref = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'references', 'verifier-phase-gates.md'), 'utf8');
    assert.match(ref, /`reachability:` block/);
    assert.match(ref, /`test_only`/);
    assert.match(ref, /Never a BLOCKER by itself/);
  });
});
