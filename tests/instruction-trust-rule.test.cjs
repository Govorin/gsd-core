// allow-test-rule: source-text-is-the-product
// The rule "when an instruction file and the code disagree about the code, believe the code and report
// it" is prompt text. It reaches an agent two ways: inside the `<instruction_files>` block the CLI
// renders (executor, reviewers, fixer, quick), and through the shared preamble
// `references/mandatory-initial-read.md` that planner, verifier, executor, researcher and debugger
// load — agent files at their size ceiling carry it by reference, not by bytes. One wording, two places,
// held equal here. Without the rule 90.1 % of agent choices followed a stale instruction file over
// working code (Xu and Wu, 2026); with one sentence 91.4 % followed the code.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  INSTRUCTION_TRUST_RULE,
  renderInstructionFilesBlock,
  resolveInstructionFiles,
} = require('../gsd-core/bin/lib/instruction-files.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

describe('the instruction-trust rule', () => {
  test('names the field a later step collects, and the four parts of an entry', () => {
    assert.match(INSTRUCTION_TRUST_RULE, /instruction_conflicts/);
    assert.match(INSTRUCTION_TRUST_RULE, /<file>:<line> \| <what it says> \| <what the code shows> \| <command that shows it>/);
    assert.match(INSTRUCTION_TRUST_RULE, /believe the code/);
  });

  test('the rendered instruction block carries it', () => {
    const root = fs.realpathSync(createTempDir('gsd-trust-'));
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# rules\n');
    const block = renderInstructionFilesBlock(resolveInstructionFiles(root, null));
    cleanup(root);
    assert.ok(block.includes(INSTRUCTION_TRUST_RULE), block);
  });

  test('the shared preamble holds the same wording', () => {
    assert.ok(read('gsd-core', 'references', 'mandatory-initial-read.md').includes(INSTRUCTION_TRUST_RULE));
  });

  for (const agent of ['gsd-planner', 'gsd-verifier', 'gsd-executor', 'gsd-phase-researcher']) {
    test(`${agent} loads the shared preamble`, () => {
      assert.match(read('agents', `${agent}.md`), /references\/mandatory-initial-read\.md/);
    });
  }

  test('the verifier spawn lists the instruction block, so nested project files and the rule reach it', () => {
    assert.match(read('gsd-core', 'workflows', 'execute-phase', 'steps', 'verify-phase-goal.md'), /^\{instruction_files_block\}$/m);
    assert.match(read('gsd-core', 'workflows', 'verify-work.md'), /response_language instruction_files_block; do/);
  });
});
