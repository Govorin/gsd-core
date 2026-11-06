// Cap, AGENTS.md handling and root confinement of the instruction-file list
// (review findings WR-01, WR-04, WR-05 on the TC-1 / CR-3 delivery).

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempDir, createTempProject, cleanup } = require('./helpers.cjs');
const { seedPhase } = require('./fixtures/index.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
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

describe('known plan paths: the list is the instruction files ON those paths (WR-01, second round)', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(createTempDir('gsd-instr-focus-'));
  });
  afterEach(() => cleanup(root));
  const abs = (rel) => path.join(root, rel).split(path.sep).join('/');

  test('reviewer repro: 24 services + apps/web — the plan in apps/web keeps apps/web, drops every svc*', () => {
    const top = put(root, 'CLAUDE.md');
    for (let i = 0; i < INSTRUCTION_FILES_MAX; i += 1) put(root, `svc${String(i).padStart(2, '0')}/CLAUDE.md`);
    const web = put(root, 'apps/web/CLAUDE.md');
    // without paths the depth-ordered sample loses apps/web — the defect
    assert.ok(!resolveInstructionFiles(root).files.includes(web));
    const r = resolveInstructionFiles(root, null, { focusPaths: ['apps/web/src/page.ts'] });
    assert.deepEqual(r.files, [top, web]);
    assert.equal(r.omitted, INSTRUCTION_FILES_MAX);
    assert.equal(r.truncated, 0);
  });

  test('30-app monorepo, plan in apps/zeta: apps/zeta/CLAUDE.md is listed, the other 30 are only counted', () => {
    const top = put(root, 'CLAUDE.md');
    for (let i = 0; i < 30; i += 1) put(root, `apps/a${String(i).padStart(2, '0')}/CLAUDE.md`);
    const zeta = put(root, 'apps/zeta/CLAUDE.md');
    const r = resolveInstructionFiles(root, null, { focusPaths: ['apps/zeta/src/main.rs'] });
    assert.deepEqual(r.files, [top, zeta]);
    assert.equal(r.omitted, 30);
  });

  test('the cost of the block does not grow with the number of apps', () => {
    put(root, 'CLAUDE.md');
    put(root, 'apps/web/CLAUDE.md');
    const sizes = [];
    for (const n of [5, 50, 200]) {
      for (let i = 0; i < n; i += 1) put(root, `svc/s${String(i).padStart(3, '0')}/CLAUDE.md`);
      const r = resolveInstructionFiles(root, null, { focusPaths: ['apps/web/x.ts'] });
      sizes.push(r.files.length);
      assert.equal(r.omitted, n);
    }
    assert.deepEqual(sizes, [2, 2, 2]);
  });

  test('instruction files on the way down are all listed, shallowest first; claude_md_path stays in', () => {
    const top = put(root, 'CLAUDE.md');
    const rules = put(root, 'rules-dir/RULES.md');
    const pkg = put(root, 'packages/CLAUDE.md');
    const ui = put(root, 'packages/ui/CLAUDE.md');
    put(root, 'packages/other/CLAUDE.md');
    const r = resolveInstructionFiles(root, './rules-dir/RULES.md', { focusPaths: ['packages/ui/lib/a.ts'] });
    assert.deepEqual(r.files, [top, rules, pkg, ui]);
    assert.equal(r.omitted, 1);
  });

  test('globs name their static prefix, a directory is itself, an out-of-root path is ignored', () => {
    put(root, 'apps/web/CLAUDE.md');
    put(root, 'apps/web/src/CLAUDE.md');
    put(root, 'apps/api/CLAUDE.md');
    const glob = resolveInstructionFiles(root, null, { focusPaths: ['apps/web/src/**/*.ts'] });
    assert.deepEqual(glob.files, [abs('apps/web/CLAUDE.md'), abs('apps/web/src/CLAUDE.md')]);
    const dir = resolveInstructionFiles(root, null, { focusPaths: ['apps/api'] });
    assert.deepEqual(dir.files, [abs('apps/api/CLAUDE.md')]);
    const outside = resolveInstructionFiles(root, null, { focusPaths: ['../elsewhere/x.ts'] });
    assert.equal(outside.omitted, 0, 'no usable path: the sampled list, nothing omitted');
    assert.equal(outside.files.length, 3);
  });

  test('a path at the repository root narrows to the ancestors only', () => {
    const top = put(root, 'CLAUDE.md');
    put(root, 'apps/web/CLAUDE.md');
    const r = resolveInstructionFiles(root, null, { focusPaths: ['package.json'] });
    assert.deepEqual(r.files, [top]);
    assert.equal(r.omitted, 1);
  });

  test('the block names the omitted count', () => {
    put(root, 'CLAUDE.md');
    put(root, 'apps/web/CLAUDE.md');
    put(root, 'apps/api/CLAUDE.md');
    const block = renderInstructionFilesBlock(resolveInstructionFiles(root, null, { focusPaths: ['apps/web/a.ts'] }));
    assert.ok(block.includes('1 more instruction file(s) elsewhere in the repo'));
  });

  test('init: a phase whose plan declares files_modified lists the instruction files of those paths only', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    seedPhase(project, '03-api', {
      '03-01-PLAN.md': '---\nfiles_modified:\n  - apps/web/src/page.ts\n---\n# Plan\n',
    });
    put(project, 'apps/web/CLAUDE.md');
    put(project, 'apps/other/CLAUDE.md');
    put(project, 'svc1/CLAUDE.md');
    const out = JSON.parse(runGsdTools('init execute-phase 03', project).output);
    assert.deepEqual(out.instruction_files.map((f) => path.basename(path.dirname(f))), ['web']);
    assert.equal(out.instruction_files_omitted, 2);
    const review = JSON.parse(runGsdTools('init code-review 03', project).output);
    assert.equal(review.instruction_files_omitted, 2);
  });

  test('init without declared paths keeps the sampled list (nothing omitted)', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    put(project, 'apps/web/CLAUDE.md');
    put(project, 'svc1/CLAUDE.md');
    const out = JSON.parse(runGsdTools('init execute-phase 03', project).output);
    assert.equal(out.instruction_files.length, 2);
    assert.equal(out.instruction_files_omitted, 0);
  });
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

describe('the block reaches every executor and reviewer spawn point (WR-06)', () => {
  const WF = path.join(__dirname, '..', 'gsd-core', 'workflows');
  const read = (rel) => fs.readFileSync(path.join(WF, rel), 'utf8');

  test('every init that feeds an executor or reviewer serves instruction_files_block', () => {
    for (const verb of ['execute-phase 03', 'code-review 03', 'quick "x"', 'quick-batch']) {
      const project = projectWithPhase();
      t_cleanup(project);
      put(project, 'apps/web/CLAUDE.md');
      const r = runGsdTools(`init ${verb}`, project);
      assert.ok(r.success, `${verb}: ${r.error}`);
      const out = JSON.parse(r.output);
      assert.ok(out.instruction_files_block.includes('apps/web/CLAUDE.md'), `${verb} serves the block`);
    }
  });

  test('init code-review needs no phase (window review, fixer and audit-fix call it bare)', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    put(project, 'CLAUDE.md');
    const r = runGsdTools('query init.code-review', project);
    assert.ok(r.success, r.error);
    assert.ok(JSON.parse(r.output).instruction_files_block.includes('CLAUDE.md'));
  });

  // [file, text that must carry the block into the spawned prompt]
  // [file, substitution, workflow whose init-extraction list must name the variable (null: the
  // variable is a bash assignment in the same fence, not an extracted init field)]
  const SPAWN_POINTS = [
    ['execute-phase.md', '${instruction_files_block}', 'execute-phase.md'],
    ['execute-phase/steps/executor-isolation-dispatch.md', '{instruction_files_block}', 'execute-phase.md'],
    ['execute-plan.md', '${instruction_files_block}', 'execute-plan.md'],
    ['code-review.md', '${INSTRUCTION_FILES_BLOCK}', null],
    ['code-review/steps/window-scope.md', '${INSTRUCTION_FILES_BLOCK}', null],
    ['code-review-fix.md', '${INSTRUCTION_FILES_BLOCK}', null],
    ['quick.md', '${instruction_files_block}', 'quick.md'],
    ['quick-batch/steps/worktree-dispatch.md', '${instruction_files_block}', 'quick-batch.md'],
    ['audit-fix.md', '${INSTRUCTION_FILES_BLOCK}', null],
  ];
  for (const [file, needle, listFile] of SPAWN_POINTS) {
    test(`${file} hands the block to the agent it spawns`, () => {
      assert.ok(read(file).includes(needle), `${file} must carry ${needle}`);
      if (listFile) {
        assert.ok(
          /(?:Parse|Extract)[^\n]*`instruction_files_block`/.test(read(listFile)),
          `${listFile} must name instruction_files_block in its init extraction list`,
        );
      }
    });
  }

  test('agents that read the instruction block never forbid AGENTS.md unconditionally (WR-10)', () => {
    const agents = path.join(__dirname, '..', 'agents');
    for (const f of ['gsd-code-reviewer.md', 'gsd-code-reviewer.compact.md', 'gsd-code-fixer.md', 'gsd-code-fixer.compact.md']) {
      const rules = [];
      for (const line of splitLines(fs.readFileSync(path.join(agents, f), 'utf8'))) {
        const at = line.indexOf('Do NOT load full `AGENTS.md`');
        if (at >= 0) rules.push(line.slice(at, at + 80));
      }
      assert.ok(rules.length > 0, `${f} states the skills rule`);
      for (const rule of rules) assert.ok(/from skills/.test(rule), `${f}: "${rule}" must be limited to AGENTS.md from skills`);
    }
  });

  test('no spawn point still pins a single ./CLAUDE.md as the instructions', () => {
    for (const file of ['quick.md', 'quick-batch/steps/worktree-dispatch.md', 'execute-phase.md']) {
      assert.ok(!/\.\/CLAUDE\.md or \.\/\.claude\/CLAUDE\.md/.test(read(file)), `${file} pins ./CLAUDE.md`);
    }
  });

  test('code-review-fix gives the fixer AND the re-review reviewer the block (3 spawns)', () => {
    const text = read('code-review-fix.md');
    assert.equal(text.split('${INSTRUCTION_FILES_BLOCK}').length - 1, 3, 'fixer x2, re-review reviewer x1');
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

  // IN-01: trust comes from the USER's ~/.gsd/defaults.json, never from the repo's own config.json.
  test('a repo that names both claude_md_path and trusted_global_roots in its own config cannot widen the boundary', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    const gsdHome = fs.realpathSync(createTempDir('gsd-instr-home-'));
    t_cleanup(gsdHome);
    const hosts = put(outside, 'hosts');
    fs.writeFileSync(
      path.join(project, '.planning', 'config.json'),
      JSON.stringify({ claude_md_path: hosts, agent_skills_security: { trusted_global_roots: [outside] } }),
    );
    const r = runGsdTools('init execute-phase 03', project, { GSD_HOME: gsdHome, HOME: gsdHome, USERPROFILE: gsdHome });
    assert.ok(r.success, r.error);
    const out = JSON.parse(r.output);
    assert.ok(!out.instruction_files.includes(hosts), 'the repo-supplied trust does not admit the path');
    assert.equal(out.instruction_files_dropped[0].path, hosts);
  });

  test('the same root named in the USER defaults does admit it', () => {
    const project = projectWithPhase();
    t_cleanup(project);
    const gsdHome = fs.realpathSync(createTempDir('gsd-instr-home-'));
    t_cleanup(gsdHome);
    fs.mkdirSync(path.join(gsdHome, '.gsd'), { recursive: true });
    fs.writeFileSync(
      path.join(gsdHome, '.gsd', 'defaults.json'),
      JSON.stringify({ agent_skills_security: { trusted_global_roots: [outside] } }),
    );
    const rules = put(outside, 'my-rules.md');
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ claude_md_path: rules }));
    const r = runGsdTools('init execute-phase 03', project, { GSD_HOME: gsdHome, HOME: gsdHome, USERPROFILE: gsdHome });
    assert.ok(r.success, r.error);
    assert.ok(JSON.parse(r.output).instruction_files.includes(rules));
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
