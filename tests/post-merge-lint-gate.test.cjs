// The post-merge gate is a shipped workflow step: its text IS what the orchestrator runs. The
// resolver behind it (`verify lint-command`) is asserted on its typed JSON/raw output; only the
// last describe reads the step's text, to pin that it calls that resolver and guesses no command.
//
// CR-5 (gsd-usage-review 2026-11): the post-merge gate ran build and tests but not lint. gyl
// `apps/admin` sat outside the linter, polyglot's oxlint ceiling went 18 -> 43 unseen, legion hit
// the same class. The lint command must come from the project, not from a guess: a guessed
// `npm run lint` lints what the project does not.

process.env.GSD_TEST_MODE = '1';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runNode, OUTCOME } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const TOOLS = path.join(REPO_ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const { resolveLintCommand, LINT_COMMAND_REASON } = require('../gsd-core/bin/lib/verify-gates.cjs');
const { exitCodeFor } = require('../gsd-core/bin/lib/exit-code-registry.cjs');

function project(dir, workflow) {
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  if (workflow !== undefined) {
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow }));
  }
}

function cli(dir, ...args) {
  const r = runNode([TOOLS, 'verify', 'lint-command', ...args, '--cwd', dir], { cwd: dir });
  assert.equal(r.outcome, OUTCOME.EXITED, `lint-command did not exit cleanly: ${r.outcome}`);
  return r;
}

describe('resolveLintCommand', () => {
  let dir;
  beforeEach(() => {
    dir = createTempDir('gsd-lint-cmd-');
  });
  afterEach(() => cleanup(dir));

  test('the roster check named lint is the command, exactly as configured', () => {
    project(dir, { verify_gates: { tests: 'npm test', lint: 'nx affected -t lint --base=HEAD~1', typecheck: 'npx tsc' } });
    assert.deepEqual(resolveLintCommand(dir), {
      configured: true,
      command: 'nx affected -t lint --base=HEAD~1',
      reason: LINT_COMMAND_REASON.CONFIGURED,
      message: null,
    });
  });

  test('the roster may be stored as a JSON string, the way config-set writes it', () => {
    project(dir, { verify_gates: JSON.stringify({ lint: 'oxlint .' }) });
    assert.equal(resolveLintCommand(dir).command, 'oxlint .');
  });

  test('a roster without a lint check yields no command and says how to add one', () => {
    project(dir, { verify_gates: { tests: 'npm test' } });
    const r = resolveLintCommand(dir);
    assert.equal(r.configured, false);
    assert.equal(r.command, null);
    assert.equal(r.reason, LINT_COMMAND_REASON.NO_LINT_CHECK);
    assert.ok(typeof r.message === 'string' && r.message.length > 0, 'a skip carries its reason');
  });

  test('only the exact check name counts: eslint, Lint and lint:ci are other checks, not guesses', () => {
    for (const name of ['eslint', 'Lint', 'lint:ci', 'linter']) {
      project(dir, { verify_gates: { [name]: 'x' } });
      assert.equal(resolveLintCommand(dir).reason, LINT_COMMAND_REASON.NO_LINT_CHECK, name);
    }
  });

  test('nothing configured: absent workflow, absent verify_gates, empty roster, no config file', () => {
    project(dir, {});
    assert.equal(resolveLintCommand(dir).reason, LINT_COMMAND_REASON.NO_LINT_CHECK);
    project(dir, { verify_gates: {} });
    assert.equal(resolveLintCommand(dir).reason, LINT_COMMAND_REASON.NO_LINT_CHECK);
    cleanup(dir);
    dir = createTempDir('gsd-lint-cmd-empty-');
    assert.equal(resolveLintCommand(dir).reason, LINT_COMMAND_REASON.NO_LINT_CHECK);
  });

  test('a malformed roster is reported as such, not as "no lint check"', () => {
    for (const bad of [['lint'], 'not json', { lint: '' }, { lint: 7 }]) {
      project(dir, { verify_gates: bad });
      const r = resolveLintCommand(dir);
      assert.equal(r.reason, LINT_COMMAND_REASON.INVALID_CHECKS_CONFIG, JSON.stringify(bad));
      assert.equal(r.command, null);
    }
  });

  test('an unparseable config.json is reported as an invalid roster, never as a pass', () => {
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{ nope');
    assert.equal(resolveLintCommand(dir).reason, LINT_COMMAND_REASON.INVALID_CHECKS_CONFIG);
  });
});

describe('gsd_run verify lint-command', () => {
  let dir;
  beforeEach(() => {
    dir = createTempDir('gsd-lint-cli-');
  });
  afterEach(() => cleanup(dir));

  test('--raw prints the command alone', () => {
    project(dir, { verify_gates: { lint: 'cargo clippy -- -D warnings' } });
    const r = cli(dir, '--raw');
    assert.equal(r.stdout.trim(), 'cargo clippy -- -D warnings');
    assert.equal(r.exitCode, 0);
  });

  test('--raw prints nothing when there is no lint check — the empty answer the gate turns into a skip', () => {
    project(dir, { verify_gates: { tests: 'npm test' } });
    const r = cli(dir, '--raw');
    assert.equal(r.stdout.trim(), '');
    assert.equal(r.exitCode, exitCodeFor('NO_INPUT'), 'ran, nothing in scope — never a pass');
  });

  test('a malformed roster exits UNAVAILABLE with an empty raw answer', () => {
    project(dir, { verify_gates: ['lint'] });
    const r = cli(dir, '--raw');
    assert.equal(r.stdout.trim(), '');
    assert.equal(r.exitCode, exitCodeFor('UNAVAILABLE'));
  });

  test('without --raw the answer is typed JSON', () => {
    project(dir, { verify_gates: { tests: 'npm test' } });
    const json = JSON.parse(cli(dir).stdout);
    assert.equal(json.configured, false);
    assert.equal(json.reason, LINT_COMMAND_REASON.NO_LINT_CHECK);
    assert.ok(json.message);
  });
});

describe('post-merge gate runs the configured lint and guesses none', () => {
  const step = fs.readFileSync(
    path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'post-merge-gate.md'),
    'utf8',
  );
  const stepC = step.slice(step.indexOf('**Step C'));

  test('Step C resolves the command through the CLI and runs it on the merged tip', () => {
    assert.ok(step.includes('**Step C'), 'lint gate step exists');
    assert.ok(stepC.includes('gsd_run verify lint-command --raw'), 'asks the resolver');
    assert.ok(/run-with-timeout \d+ -- bash -c "\$LINT_CMD"/.test(stepC), 'runs the resolved command, bounded');
  });

  test('an empty command is a visible skip: a warning is printed and nothing runs', () => {
    assert.ok(/if \[ -z "\$LINT_CMD" \]; then\s+echo "⚠ No lint command configured/.test(stepC));
  });

  test('a lint failure is recorded as a wave failure, like a build or test failure', () => {
    assert.ok(stepC.includes('gsd-handoff:begin wave-failure-record'));
  });

  test('no lint command is guessed anywhere in the step', () => {
    for (const guess of ['npm run lint', 'make lint', 'eslint .', 'cargo clippy', 'ruff check', 'golangci-lint']) {
      assert.ok(!step.includes(guess), `the step must not guess "${guess}"`);
    }
  });
});
