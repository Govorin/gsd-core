'use strict';

/**
 * Instruction-file health (src/instruction-health.cts, `validate instructions`): which statements of
 * CLAUDE.md / AGENTS.md / `.planning` docs name something the code no longer has, were never helpful,
 * or were reported as conflicts by agents. Advisory — a list of candidates, each with a proof command.
 *
 * Pinned here:
 *   - the pure scan, with its oracles injected: paths (root and file-relative, generated output and
 *     artifact names skipped), `<pm> run` scripts, `make` targets, identifier-shaped symbols;
 *   - the limits, each at limit-1 / limit / limit+1: lines, tree-glyph run, commits since the last edit;
 *   - the proof command of a dangling path really shows it missing;
 *   - the CLI surfaces, on real git fixtures: `validate instructions`, the phase-start line carried by
 *     `config-advise --apply`, the phase-complete line, and health's I012;
 *   - agent-reported `instruction_conflicts` are read back from SUMMARY / VERIFICATION / REVIEW frontmatter.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const { runGit, runBash } = require('./helpers/process-seam.cjs');
const {
  scanInstructionText,
  parseConflictEntry,
  inspectInstructionHealth,
  MAX_INSTRUCTION_LINES,
  TREE_RUN_LINES,
  STALE_AFTER_COMMITS,
  CANDIDATE_KIND,
} = require('../gsd-core/bin/lib/instruction-health.cjs');

const oracles = (over = {}) => ({
  pathExists: (rel) => rel === 'src/real.ts',
  scriptsFor: () => ({ scripts: new Set(['test', 'build']), manifest: 'package.json' }),
  makeTargets: () => null,
  symbol: (token) => (token === 'realFunction' ? 'found' : 'absent'),
  ...over,
});
const scan = (text, over, file = 'CLAUDE.md') => scanInstructionText(text, file, oracles(over));
const kinds = (list) => list.map((c) => c.kind);

describe('references to something that is not there', () => {
  test('a path that exists nowhere is a candidate with a command that shows it', () => {
    const [c] = scan('Rules live in `src/gone.ts`.\n');
    assert.equal(c.kind, CANDIDATE_KIND.DANGLING_PATH);
    assert.equal(c.subject, 'src/gone.ts');
    assert.equal(c.line, 1);
    assert.equal(c.confidence, 'structural');
    assert.match(c.proof_cmd, /test -e 'src\/gone\.ts'/);
  });

  test('a path that exists, or is checked from the file directory, is not', () => {
    assert.deepEqual(scan('`src/real.ts` and `./src/real.ts:12`\n'), []);
    const seen = [];
    scan('`helper.ts`\n', { pathExists: (rel, dir) => { seen.push([rel, dir]); return true; } }, 'apps/web/CLAUDE.md');
    assert.deepEqual(seen, [['helper.ts', 'apps/web']]);
  });

  test('build output, artifacts a run creates, URLs, placeholders and prose are not paths', () => {
    const text = [
      '`dist/index.js` `node_modules/x/y.js` `REVIEW.md` `SUMMARY.md` `https://x.dev/a/b.ts`',
      '`.planning/phases/NN-name/NN-PLAN.md` `{phase}/x.ts` `src/*.ts` `and/or` `client/server`',
      '`~/.claude/CLAUDE.md` `/etc/hosts` `../up/there.ts`',
    ].join('\n');
    assert.deepEqual(scan(text, { pathExists: () => false }), []);
  });

  test('a bare code file name is judged, a conventional directory with a trailing slash too', () => {
    const found = scan('`config.yaml` and `libs/`, `packages/api`\n', { pathExists: () => false });
    assert.deepEqual(found.map((c) => c.subject), ['config.yaml', 'libs', 'packages/api']);
  });

  test('a script no package.json on the way defines, and a make target, are candidates; workspace flags are not judged', () => {
    const text = '`npm run build` `npm run lint:all` `pnpm run -w web dev` `yarn run ghost --filter x` `make ship` `make all`\n';
    const found = scan(text, { makeTargets: () => new Set(['all']) });
    assert.deepEqual(found.map((c) => c.subject), ['npm run lint:all', 'make ship']);
    assert.match(found[0].evidence, /no script "lint:all" in package\.json/);
    assert.match(found[1].proof_cmd, /grep -n '\^ship:' Makefile/);
    assert.deepEqual(scan('`npm run nothing`\n', { scriptsFor: () => null }), []);
  });

  test('an identifier-shaped token the project never mentions is a candidate; words and known names are not', () => {
    const text = '`realFunction()` `ghostHelper()` `OldService.start()` `TypeScript` `error` `lowercase` `ALL_CAPS` `snake_case_key`\n';
    const found = scan(text);
    assert.deepEqual(found.map((c) => c.subject), ['ghostHelper', 'OldService.start', 'snake_case_key']);
    assert.match(found[0].proof_cmd, /git grep -n -w -F 'ghostHelper'/);
    assert.match(found[1].proof_cmd, /-F 'start'/);
  });

  test('a fenced block is read for shell commands only', () => {
    const text = ['```bash', 'npm run ghost', '`ghostHelper()`', '```', '```ts', 'npm run ghost2', '```', ''].join('\n');
    assert.deepEqual(scan(text).map((c) => c.subject), ['npm run ghost']);
  });

  test('a symbol budget that runs out is said, not guessed', () => {
    const lines = Array.from({ length: 125 }, (_, i) => `\`ghostThing${String.fromCharCode(97 + (i % 26))}${i}()\``).join('\n');
    const notMeasured = new Set();
    const found = scanInstructionText(lines, 'CLAUDE.md', oracles(), notMeasured);
    assert.equal(found.length, 120);
    assert.ok([...notMeasured].some((m) => /5 identifier\(s\) in CLAUDE\.md past the per-file limit of 120/.test(m)), [...notMeasured].join('|'));
  });
});

describe('limits: limit-1, limit, limit+1', () => {
  const lineBlock = (n) => `${Array.from({ length: n }, (_, i) => `rule ${i}`).join('\n')}\n`;

  test(`more than ${MAX_INSTRUCTION_LINES} lines is oversized`, () => {
    const flagged = [MAX_INSTRUCTION_LINES - 1, MAX_INSTRUCTION_LINES, MAX_INSTRUCTION_LINES + 1].map((n) => kinds(scan(lineBlock(n))).includes(CANDIDATE_KIND.OVERSIZED));
    assert.deepEqual(flagged, [false, false, true]);
  });

  test(`${TREE_RUN_LINES} directory-tree lines in a row retell the layout`, () => {
    const tree = (n) => ['```', ...Array.from({ length: n }, (_, i) => `├── dir${i}`), '```', ''].join('\n');
    const flagged = [TREE_RUN_LINES - 1, TREE_RUN_LINES, TREE_RUN_LINES + 1].map((n) => kinds(scan(tree(n))).includes(CANDIDATE_KIND.RESTATES_STRUCTURE));
    assert.deepEqual(flagged, [false, true, true]);
  });

  test('a "project structure" heading retells the layout too', () => {
    const [c] = scan('# Rules\n\n## Project Structure\n\ntext\n');
    assert.equal(c.kind, CANDIDATE_KIND.RESTATES_STRUCTURE);
    assert.equal(c.line, 3);
  });
});

describe('what agents reported', () => {
  test('four parts: the file and line, what it says, what the code shows, the command', () => {
    const c = parseConflictEntry('CLAUDE.md:12 | says tests live in spec/ | they live in tests/ | ls tests', '.planning/phases/01-a/01-01-SUMMARY.md');
    assert.deepEqual(
      { kind: c.kind, file: c.file, line: c.line, subject: c.subject, proof_cmd: c.proof_cmd, confidence: c.confidence },
      { kind: 'reported-conflict', file: 'CLAUDE.md', line: 12, subject: 'says tests live in spec/', proof_cmd: 'ls tests', confidence: 'agent' },
    );
    assert.match(c.evidence, /they live in tests\/ \(reported in \.planning\/phases\/01-a\/01-01-SUMMARY\.md\)/);
  });

  test('three parts is malformed: kept, with no proof command, so the owner sees it', () => {
    const c = parseConflictEntry('CLAUDE.md:12 | says x | code shows y', 'r.md');
    assert.equal(c.kind, 'reported-conflict');
    assert.equal(c.proof_cmd, null);
    assert.match(c.evidence, /malformed entry in r\.md/);
  });
});

describe('on a project', () => {
  let repo;
  beforeEach(() => {
    repo = createTempGitProject('gsd-instr-health-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export function realFunction() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }));
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), [
      '# Rules',
      'Code lives in `src/real.ts` (`realFunction()`), not in `src/gone.ts`.',
      'Run `npm run test` and `npm run lint`; call `ghostHelper()` sparingly.',
      '',
    ].join('\n'));
  });
  afterEach(() => cleanup(repo));

  const health = () => JSON.parse(runGsdTools(['validate', 'instructions', '--json'], repo).output);

  test('validate instructions lists the dangling path, script and symbol with their lines, and says what it did not measure', () => {
    const h = health();
    const found = h.candidates.map((c) => `${c.kind}:${c.line}:${c.subject}`).sort();
    assert.deepEqual(found, [
      'dangling-command:3:npm run lint',
      'dangling-path:2:src/gone.ts',
      'dangling-symbol:3:ghostHelper',
    ]);
    assert.ok(h.files.includes('CLAUDE.md'));
    assert.match(h.line, /3 candidate\(s\) over \d+ file\(s\) \(3 reference\(s\) to something that is not there\)/);
    assert.ok(h.not_measured.some((m) => /gsd-tools/.test(m)));
  });

  test('every proof command runs and shows the problem', () => {
    const proofs = Object.fromEntries(health().candidates.map((c) => [c.kind, c.proof_cmd]));
    const run = (cmd) => runBash(cmd, { cwd: repo });
    assert.match(run(proofs['dangling-path']).stdout, /missing: src\/gone\.ts/);
    assert.equal(run(proofs['dangling-command']).stdout.trim(), 'undefined');
    assert.equal(run(proofs['dangling-symbol']).stdout.trim(), '', 'git grep finds nothing');
  });

  test('the text form prints the proof beside each candidate', () => {
    const out = runGsdTools(['validate', 'instructions'], repo).output;
    assert.match(out, /\[dangling-path\] CLAUDE\.md:2 — src\/gone\.ts/);
    assert.match(out, /proof: test -e 'src\/gone\.ts'/);
  });

  test('a clean project says so', () => {
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\nRun `npm run test`; code is in `src/real.ts`.\n');
    const out = runGsdTools(['validate', 'instructions'], repo).output;
    assert.match(out, /nothing to flag across 2 file\(s\)/, 'CLAUDE.md and the seeded .planning/PROJECT.md');
    assert.equal(health().line, null);
  });

  test('a nested AGENTS.md and the project document are read; .planning/PROJECT.md too', () => {
    fs.mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'apps', 'web', 'AGENTS.md'), 'Entry is `apps/web/main.ts`.\n');
    const h = health();
    assert.ok(h.files.includes('apps/web/AGENTS.md'));
    assert.ok(h.candidates.some((c) => c.file === 'apps/web/AGENTS.md' && c.subject === 'apps/web/main.ts'));
  });

  test('an agent-reported conflict in an active phase SUMMARY comes back with its proof', () => {
    const dir = path.join(repo, '.planning', 'phases', '01-a');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '01-01-SUMMARY.md'), [
      '---',
      'phase: 01-a',
      'instruction_conflicts:',
      '  - "CLAUDE.md:2 | says the entry is src/old.ts | the entry is src/real.ts | git grep -n realFunction src"',
      '---',
      '# Summary',
      '',
    ].join('\n'));
    const reported = health().candidates.filter((c) => c.kind === 'reported-conflict');
    assert.equal(reported.length, 1);
    assert.equal(reported[0].file, 'CLAUDE.md');
    assert.equal(reported[0].line, 2);
    assert.equal(reported[0].proof_cmd, 'git grep -n realFunction src');
  });

  test('config-advise --apply carries the instruction line for a phase start, and nothing when clean', () => {
    const applied = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], repo).output);
    assert.match(applied.instructions, /^Instruction files: 3 candidate\(s\)/);
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\n');
    const clean = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], repo).output);
    assert.equal(clean.instructions, null);
  });

  test('validate health reports it as the info code I012, never as an error', () => {
    const report = JSON.parse(runGsdTools(['validate', 'health'], repo).output);
    const i012 = (report.info ?? []).find((d) => d.code === 'I012');
    assert.ok(i012, JSON.stringify(report.info));
    assert.match(i012.message, /Instruction files: 3 candidate\(s\)/);
    assert.ok(!(report.errors ?? []).some((d) => d.code === 'I012'));
  });
});

describe('stale: commits of code since the last edit', () => {
  let repo;
  beforeEach(() => {
    repo = createTempGitProject('gsd-instr-stale-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 0;\n');
    for (const args of [['add', '-A'], ['commit', '-q', '-m', 'docs: rules']]) runGit(args, { cwd: repo });
  });
  afterEach(() => cleanup(repo));

  const codeCommit = (n) => {
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), `export const a = ${n};\n`);
    for (const args of [['add', '-A'], ['commit', '-q', '-m', `feat: change ${n}`]]) runGit(args, { cwd: repo });
  };
  const stale = (limit) => inspectInstructionHealth(repo, { staleAfterCommits: limit }).candidates.filter((c) => c.kind === 'stale');

  test(`the limit is ${STALE_AFTER_COMMITS} commits by default`, () => {
    assert.equal(STALE_AFTER_COMMITS, 100);
  });

  test('limit-1, limit and limit+1 commits since the file last changed', () => {
    const seen = [];
    for (let n = 1; n <= 4; n++) {
      codeCommit(n);
      seen.push([n, stale(3).length]);
    }
    assert.deepEqual(seen, [[1, 0], [2, 0], [3, 1], [4, 1]]);
  });

  test('the candidate names the commit and a command that counts the same number', () => {
    for (let n = 1; n <= 3; n++) codeCommit(n);
    const [c] = stale(3);
    assert.match(c.evidence, /3 commits touched code under \.\//);
    assert.equal(runBash(c.proof_cmd, { cwd: repo }).stdout.trim(), '3');
  });

  test('a change to the file itself resets the count', () => {
    for (let n = 1; n <= 3; n++) codeCommit(n);
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\nedited\n');
    for (const args of [['add', '-A'], ['commit', '-q', '-m', 'docs: edit']]) runGit(args, { cwd: repo });
    assert.equal(stale(3).length, 0);
  });
});

describe('phase complete prints the same line', () => {
  let repo;
  beforeEach(() => {
    repo = createTempGitProject('gsd-instr-complete-');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'See `src/gone.ts`.\n');
    fs.writeFileSync(path.join(repo, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## Milestone v1.0\n\n- [ ] **Phase 1: Book**\n');
    const dir = path.join(repo, '.planning', 'phases', '01-book');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '---\nphase: 01-book\nplan: 01\n---\n# Plan\n');
    fs.writeFileSync(path.join(dir, '01-01-SUMMARY.md'), '---\nstatus: complete\n---\n# Summary\n');
    fs.writeFileSync(path.join(dir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');
  });
  afterEach(() => cleanup(repo));

  test('instruction_health is in the phase.complete result when a candidate exists, and absent when clean', () => {
    const first = runGsdTools(['phase', 'complete', '1'], repo);
    assert.equal(first.success, true, first.output + first.error);
    assert.match(JSON.parse(first.output).instruction_health, /^Instruction files: 1 candidate\(s\)/);

    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\n');
    const again = runGsdTools(['phase', 'complete', '1'], repo);
    assert.equal('instruction_health' in JSON.parse(again.output), false);
  });
});
