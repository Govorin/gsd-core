// allow-test-rule: source-text-is-the-product
// The executor and reviewer agent prompts, and the workflow prompts that hand them the instruction
// list, are shipped markdown: their text is what the model loads. The CLI side (the list itself,
// skills inheritance) is asserted on typed surfaces — module exports and CLI JSON.
//
// TC-1 / CR-3 (gsd-usage-review 2026-11): an agent told "read ./CLAUDE.md" read one file relative to
// its own cwd. In a worktree outside the orchestrator's tree, `apps/<app>/CLAUDE.md` never loaded
// (asgard); the reviewer never saw project rules at all (LGA-06, LGA-10).

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempDir, createTempProject, cleanup } = require('./helpers.cjs');
const { seedPhase } = require('./fixtures/index.cjs');
const {
  collectInstructionFiles,
  NESTED_SCAN_MAX_DEPTH,
  INSTRUCTION_FILES_MAX,
} = require('../gsd-core/bin/lib/instruction-files.cjs');

const ROOT = path.join(__dirname, '..');

function put(root, rel, body = '# rules\n') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return abs.split(path.sep).join('/');
}

describe('collectInstructionFiles', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(createTempDir('gsd-instr-'));
  });
  afterEach(() => cleanup(root));

  test('no instruction files yields an empty list', () => {
    assert.deepEqual(collectInstructionFiles(root), []);
  });

  test('root CLAUDE.md, .claude/CLAUDE.md and AGENTS.md come back as absolute paths', () => {
    const a = put(root, 'CLAUDE.md');
    const b = put(root, '.claude/CLAUDE.md');
    const c = put(root, 'AGENTS.md');
    assert.deepEqual(collectInstructionFiles(root), [a, b, c]);
  });

  test('nested apps/*/CLAUDE.md is found — the asgard worktree case', () => {
    const rootFile = put(root, 'CLAUDE.md');
    const nested = put(root, 'apps/asgard/CLAUDE.md');
    assert.deepEqual(collectInstructionFiles(root), [rootFile, nested]);
  });

  test('ancestors up to the git root are included, outermost first; nothing above the git root', () => {
    fs.mkdirSync(path.join(root, '.git'));
    const gitRootFile = put(root, 'CLAUDE.md');
    const mid = put(root, 'pkg/CLAUDE.md');
    const planningRoot = path.join(root, 'pkg', 'inner');
    fs.mkdirSync(planningRoot, { recursive: true });
    const own = put(planningRoot, 'CLAUDE.md');
    assert.deepEqual(collectInstructionFiles(planningRoot), [gitRootFile, mid, own]);
  });

  test('without a git root only the planning root itself is an ancestor', () => {
    put(root, 'CLAUDE.md');
    const planningRoot = path.join(root, 'sub');
    fs.mkdirSync(planningRoot);
    const own = put(planningRoot, 'AGENTS.md');
    assert.deepEqual(collectInstructionFiles(planningRoot), [own]);
  });

  test('nested scan depth boundary: depth limit is included, limit+1 is not', () => {
    const within = Array.from({ length: NESTED_SCAN_MAX_DEPTH }, (_, i) => `d${i}`).join('/');
    const beyond = `${within}/deeper`;
    const inFile = put(root, `${within}/CLAUDE.md`);
    put(root, `${beyond}/CLAUDE.md`);
    assert.deepEqual(collectInstructionFiles(root), [inFile]);
  });

  test('vendored and build directories are not scanned', () => {
    for (const dir of ['node_modules/x', 'dist/x', '.planning/x', 'target/x', '.git/x']) put(root, `${dir}/CLAUDE.md`);
    const kept = put(root, 'apps/web/CLAUDE.md');
    assert.deepEqual(collectInstructionFiles(root), [kept]);
  });

  test('list size boundary: limit-1, limit are kept whole; limit+1 is capped at limit', () => {
    const make = (n) => {
      for (let i = 0; i < n; i += 1) put(root, `m${String(i).padStart(3, '0')}/CLAUDE.md`);
    };
    make(INSTRUCTION_FILES_MAX - 1);
    assert.equal(collectInstructionFiles(root).length, INSTRUCTION_FILES_MAX - 1);
    make(INSTRUCTION_FILES_MAX);
    assert.equal(collectInstructionFiles(root).length, INSTRUCTION_FILES_MAX);
    make(INSTRUCTION_FILES_MAX + 1);
    assert.equal(collectInstructionFiles(root).length, INSTRUCTION_FILES_MAX);
  });

  test('claude_md_path outside the default names is appended once, relative paths resolved from the root', () => {
    const custom = put(root, 'docs/rules/PROJECT.md');
    assert.deepEqual(collectInstructionFiles(root, './docs/rules/PROJECT.md'), [custom]);
    const std = put(root, '.claude/CLAUDE.md');
    assert.deepEqual(collectInstructionFiles(root, './.claude/CLAUDE.md'), [std]);
  });

  test('a claude_md_path that does not exist is ignored', () => {
    assert.deepEqual(collectInstructionFiles(root, './missing.md'), []);
  });

  test('a missing planning root yields an empty list, not a throw', () => {
    assert.deepEqual(collectInstructionFiles(path.join(root, 'nope')), []);
  });
});

describe('init exposes instruction_files', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.realpathSync(createTempProject());
    seedPhase(tmpDir, '03-api', { '03-01-PLAN.md': '# Plan' });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 3: API\n**Goal:** x\n');
  });
  afterEach(() => cleanup(tmpDir));

  for (const verb of ['init execute-phase 03', 'init code-review 03']) {
    test(`${verb}: nested, .claude and configured instruction files, absolute`, () => {
      const nested = put(tmpDir, 'apps/asgard/CLAUDE.md');
      const dotClaude = put(tmpDir, '.claude/CLAUDE.md');
      const agents = put(tmpDir, 'AGENTS.md');
      const result = runGsdTools(verb, tmpDir);
      assert.ok(result.success, result.error);
      const out = JSON.parse(result.output);
      assert.ok(Array.isArray(out.instruction_files), 'instruction_files is a list');
      for (const f of [nested, dotClaude, agents]) assert.ok(out.instruction_files.includes(f), `${f} listed`);
      assert.ok(out.instruction_files.every((f) => path.isAbsolute(f)), 'all absolute');
    });
  }

  test('with no instruction files the list is empty', () => {
    const out = JSON.parse(runGsdTools('init execute-phase 03', tmpDir).output);
    assert.deepEqual(out.instruction_files, []);
  });
});

describe('agent_skills inheritance (CR-3)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempProject();
    put(tmpDir, 'skills/ts-rules/SKILL.md', '# ts\n');
  });
  afterEach(() => cleanup(tmpDir));

  const skillsFor = (agent) => {
    const r = runGsdTools(['agent-skills', '--json', agent], tmpDir, { HOME: tmpDir, USERPROFILE: tmpDir });
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };
  const writeCfg = (agent_skills) =>
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ agent_skills }));

  for (const agent of ['gsd-code-reviewer', 'gsd-code-fixer', 'gsd-standards-reviewer']) {
    test(`${agent} without its own key carries the executor's skills`, () => {
      writeCfg({ 'gsd-executor': ['skills/ts-rules'] });
      const ir = skillsFor(agent);
      assert.equal(ir.skills_count, 1);
      assert.ok(ir.block.includes('skills/ts-rules/SKILL.md'));
      assert.equal(ir.reason, 'resolved');
    });
  }

  test('its own key wins over the executor key', () => {
    put(tmpDir, 'skills/reviewer-only/SKILL.md', '# r\n');
    writeCfg({ 'gsd-executor': ['skills/ts-rules'], 'gsd-code-reviewer': ['skills/reviewer-only'] });
    const ir = skillsFor('gsd-code-reviewer');
    assert.ok(ir.block.includes('skills/reviewer-only/SKILL.md'));
    assert.ok(!ir.block.includes('skills/ts-rules/SKILL.md'));
  });

  test('an explicit empty key is the owner choice and is not inherited over', () => {
    writeCfg({ 'gsd-executor': ['skills/ts-rules'], 'gsd-code-reviewer': [] });
    const ir = skillsFor('gsd-code-reviewer');
    assert.equal(ir.block, '');
    assert.equal(ir.reason, 'configured_empty');
  });

  test('the executor does not inherit from the reviewer, nor do other agents inherit', () => {
    writeCfg({ 'gsd-code-reviewer': ['skills/ts-rules'] });
    assert.equal(skillsFor('gsd-executor').block, '');
    writeCfg({ 'gsd-executor': ['skills/ts-rules'] });
    assert.equal(skillsFor('gsd-planner').block, '');
  });
});

describe('shipped prompts deliver the whole instruction list', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  test('execute-phase hands the executor init instruction_files, not one CLAUDE.md', () => {
    for (const rel of [
      'gsd-core/workflows/execute-phase.md',
      'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md',
    ]) {
      const text = read(rel);
      assert.ok(text.includes('instruction_files'), `${rel} names the list`);
      assert.ok(!text.includes('${PROJECT_ROOT}/CLAUDE.md'), `${rel} no longer pins a single CLAUDE.md`);
    }
  });

  test('executor and reviewer read the list; the reviewer reports what it used', () => {
    assert.ok(read('agents/gsd-executor.md').includes('instruction_files'));
    for (const rel of ['agents/gsd-code-reviewer.md', 'agents/gsd-code-reviewer.compact.md']) {
      const text = read(rel);
      assert.ok(text.includes('instruction_files'), `${rel} reads the list`);
      assert.ok(text.includes('standards_sources'), `${rel} reports its sources`);
    }
  });

  test('a violated explicit project rule is a Warning, not Info', () => {
    const text = read('agents/gsd-code-reviewer.md');
    const warning = text.slice(text.indexOf('**Warning**'), text.indexOf('**Info**'));
    assert.ok(/explicit rule or limit in an instruction file/.test(warning), 'rule violation sits under Warning');
    const info = text.slice(text.indexOf('**Info**'), text.indexOf('**Each finding MUST include:**'));
    assert.ok(!/explicit rule/.test(info));
  });

  test('code-review hands the reviewer the instruction block', () => {
    const text = read('gsd-core/workflows/code-review.md');
    assert.ok(text.includes('INSTRUCTION_FILES_BLOCK'));
    assert.ok(text.indexOf('${INSTRUCTION_FILES_BLOCK}') > text.indexOf('Spawn the gsd-code-reviewer agent'));
  });
});
