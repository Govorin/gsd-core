// Cap, AGENTS.md handling and root confinement of the instruction-file list
// (review findings WR-01, WR-04, WR-05 on the TC-1 / CR-3 delivery).

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempDir, createTempProject, cleanup } = require('./helpers.cjs');
const { seedPhase } = require('./fixtures/index.cjs');
const {
  collectInstructionFiles,
  resolveInstructionFiles,
  renderInstructionFilesBlock,
  INSTRUCTION_FILES_MAX,
  INSTRUCTION_FILE_LARGE_BYTES,
} = require('../gsd-core/bin/lib/instruction-files.cjs');

function put(root, rel, body = '# rules\n') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return abs.split(path.sep).join('/');
}

function projectWithPhase() {
  const dir = fs.realpathSync(createTempProject());
  seedPhase(dir, '03-api', { '03-01-PLAN.md': '# Plan' });
  fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 3: API\n**Goal:** x\n');
  return dir;
}

const appName = (i) => `apps/a${String(i).padStart(2, '0')}/CLAUDE.md`;

describe('the cap never cuts the owner-chosen or nearest files silently (WR-01)', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(createTempDir('gsd-instr-cap-'));
  });
  afterEach(() => cleanup(root));

  test('reviewer repro: 30 apps + claude_md_path + a deep package — claude_md_path and the nearest app survive, the cut is counted', () => {
    const top = put(root, 'CLAUDE.md');
    for (let i = 0; i < 30; i += 1) put(root, appName(i));
    const rules = put(root, 'rules-dir/RULES.md');
    const zeta = put(root, 'packages/zeta/CLAUDE.md');
    const r = resolveInstructionFiles(root, './rules-dir/RULES.md');
    assert.equal(r.files.length, INSTRUCTION_FILES_MAX);
    assert.deepEqual(r.files.slice(0, 2), [top, rules], 'ancestors, then claude_md_path, before any nested file');
    assert.ok(r.files.includes(path.join(root, appName(0)).split(path.sep).join('/')), 'nearest nested file kept');
    assert.ok(!r.files.includes(zeta), 'the cut falls on the far end');
    assert.equal(r.truncated, 1 + 1 + 30 + 1 - INSTRUCTION_FILES_MAX);
  });

  test('shallow files are kept ahead of deep ones when the cap bites', () => {
    for (let i = 0; i < INSTRUCTION_FILES_MAX + 2; i += 1) put(root, `a${String(i).padStart(2, '0')}/b/c/CLAUDE.md`);
    const shallow = put(root, 'zzz/CLAUDE.md');
    const r = resolveInstructionFiles(root);
    assert.ok(r.files.includes(shallow), 'a depth-1 file outranks depth-3 files that sort earlier');
    assert.equal(r.truncated, 3);
  });

  test('boundary limit-1 / limit / limit+1: composition, not just length', () => {
    for (const extra of [-1, 0, 1]) {
      cleanup(root);
      root = fs.realpathSync(createTempDir('gsd-instr-cap-'));
      put(root, 'CLAUDE.md');
      const rulesPath = put(root, 'rules-dir/RULES.md');
      const nested = INSTRUCTION_FILES_MAX - 2 + extra; // root CLAUDE.md + claude_md_path + nested
      for (let i = 0; i < nested; i += 1) put(root, appName(i));
      const r = resolveInstructionFiles(root, './rules-dir/RULES.md');
      assert.equal(r.files.length, Math.min(INSTRUCTION_FILES_MAX, nested + 2), `extra ${extra}`);
      assert.equal(r.truncated, Math.max(0, nested + 2 - INSTRUCTION_FILES_MAX), `extra ${extra}`);
      assert.ok(r.files.includes(rulesPath), `claude_md_path kept at extra ${extra}`);
      assert.ok(r.files.includes(path.join(root, appName(0)).split(path.sep).join('/')), `nearest app kept at extra ${extra}`);
    }
  });

  test('init carries the truncation count and the block says files were cut', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    for (let i = 0; i < INSTRUCTION_FILES_MAX + 3; i += 1) put(project, appName(i));
    const out = JSON.parse(runGsdTools('init execute-phase 03', project).output);
    assert.equal(out.instruction_files.length, INSTRUCTION_FILES_MAX);
    assert.equal(out.instruction_files_truncated, 3);
    assert.ok(out.instruction_files_block.includes('<instruction_files>'));
    assert.ok(out.instruction_files_block.includes('3 more instruction file(s)'));
  });
});

const toClean = [];
function t_cleanup(dir) {
  toClean.push(dir);
}
afterEach(() => {
  while (toClean.length) cleanup(toClean.pop());
});

describe('AGENTS.md: one place per file, headings only when large (WR-04)', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(createTempDir('gsd-instr-agents-'));
  });
  afterEach(() => cleanup(root));

  test('AGENTS.md symlinked to CLAUDE.md is one entry, not two', () => {
    const claude = put(root, 'CLAUDE.md');
    fs.symlinkSync(claude, path.join(root, 'AGENTS.md'));
    assert.deepEqual(collectInstructionFiles(root), [claude]);
  });

  test('size boundary: LARGE_BYTES is read in full, LARGE_BYTES+1 is headings only', () => {
    const at = put(root, 'CLAUDE.md', 'x'.repeat(INSTRUCTION_FILE_LARGE_BYTES));
    const over = put(root, 'AGENTS.md', 'x'.repeat(INSTRUCTION_FILE_LARGE_BYTES + 1));
    const r = resolveInstructionFiles(root);
    assert.deepEqual(r.files, [at, over]);
    assert.deepEqual(r.large, [over]);
    const block = renderInstructionFilesBlock(r);
    assert.ok(block.includes(`- ${over} (large: read headings only)`));
    assert.ok(block.includes(`- ${at}\n`));
  });
});

describe('every candidate is confined to the repository root (WR-05)', () => {
  let root;
  let outside;
  let warnings;
  beforeEach(() => {
    root = fs.realpathSync(createTempDir('gsd-instr-root-'));
    outside = fs.realpathSync(createTempDir('gsd-instr-outside-'));
    warnings = [];
  });
  afterEach(() => {
    cleanup(root);
    cleanup(outside);
  });
  const run = (claudeMd, options = {}) =>
    resolveInstructionFiles(root, claudeMd, { warn: (m) => warnings.push(m), ...options });

  test('an absolute claude_md_path outside the root is dropped, reported and warned about', () => {
    const secret = put(outside, 'passwd');
    const r = run(secret);
    assert.deepEqual(r.files, []);
    assert.deepEqual(r.dropped, [{ path: secret, reason: 'outside-root' }]);
    assert.equal(warnings.length, 1);
  });

  test('a ../ claude_md_path escaping the root is dropped', () => {
    put(outside, 'rules.md');
    const r = run(path.relative(root, path.join(outside, 'rules.md')));
    assert.deepEqual(r.files, []);
    assert.equal(r.dropped.length, 1);
  });

  test('a CLAUDE.md symlinked to a file outside the tree is dropped', () => {
    const target = put(outside, 'hosts');
    fs.symlinkSync(target, path.join(root, 'CLAUDE.md'));
    const r = run(null);
    assert.deepEqual(r.files, []);
    assert.equal(r.dropped[0].reason, 'outside-root');
  });

  test('a nested CLAUDE.md symlinked outside is dropped while its in-tree neighbours stay', () => {
    const kept = put(root, 'apps/ok/CLAUDE.md');
    fs.mkdirSync(path.join(root, 'apps', 'bad'), { recursive: true });
    fs.symlinkSync(put(outside, 'x.md'), path.join(root, 'apps', 'bad', 'CLAUDE.md'));
    assert.deepEqual(run(null).files, [kept]);
  });

  test('an absolute path outside the root is accepted only under a trusted global root', () => {
    const global = put(outside, 'CLAUDE.md');
    assert.deepEqual(run(global, { trustedRoots: [outside] }).files, [global]);
    assert.deepEqual(run(global, { trustedRoots: [] }).files, []);
  });

  test('init refuses claude_md_path outside the root and lists it as dropped', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    const secret = put(outside, 'secret.md');
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ claude_md_path: secret }));
    const out = JSON.parse(runGsdTools('init execute-phase 03', project).output);
    assert.ok(!out.instruction_files.includes(secret));
    assert.equal(out.instruction_files_dropped[0].path, secret);
  });
});
