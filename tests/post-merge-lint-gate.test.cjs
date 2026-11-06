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
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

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

const STEP_FILE = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'post-merge-gate.md');
const step = fs.readFileSync(STEP_FILE, 'utf8');
const stepC = step.slice(step.indexOf('**Step C'));

describe('post-merge gate text: runs the configured lint and guesses none', () => {
  test('Step C resolves the command through the CLI and bounds the run by workflow.lint_gate_timeout', () => {
    assert.ok(step.includes('**Step C'), 'lint gate step exists');
    assert.ok(stepC.includes('gsd_run verify lint-command --raw'), 'asks the resolver');
    assert.ok(stepC.includes('workflow.lint_gate_timeout'), 'budget comes from config');
    assert.ok(/run-with-timeout "\$LINT_GATE_TIMEOUT" -- bash -c "\$LINT_CMD"/.test(stepC), 'runs the resolved command, bounded');
  });

  test('no lint command is guessed anywhere in the step', () => {
    for (const guess of ['npm run lint', 'make lint', 'eslint .', 'cargo clippy', 'ruff check', 'golangci-lint']) {
      assert.ok(!step.includes(guess), `the step must not guess "${guess}"`);
    }
  });

  test('a lint failure is not recorded in the wave-failure handoff (step 5.8 counts test failures)', () => {
    assert.ok(!stepC.slice(0, stepC.indexOf('**If `LINT_EXIT`')).includes('gsd-handoff'), 'the Step C block writes no handoff file');
  });
});

/**
 * Run Step C's real bash block under a fake `gsd_run`, in a fresh bash process (the workflow dispatch
 * model). The fake answers `verify lint-command`, `query config-get` and `run-with-timeout`, and
 * records what the block asked of it; the observed LINT_EXIT and the recorded calls are the typed
 * surface asserted on.
 */
describe('post-merge lint gate: the real Step C block, executed', () => {
  let work;
  beforeEach(() => {
    work = fs.realpathSync(createTempDir('gsd-lint-step-'));
    fs.mkdirSync(path.join(work, '.git'));
  });
  afterEach(() => cleanup(work));

  const block = stepC.slice(stepC.indexOf('```bash') + 7, stepC.indexOf('```', stepC.indexOf('```bash') + 7));

  function runStep({ lint = '', timeout = '', rc = 0 }) {
    const calls = path.join(work, 'calls.log');
    const runner = path.join(work, 'run-bash.cjs');
    fs.writeFileSync(
      runner,
      "const{spawnSync}=require('node:child_process');" +
        "const r=spawnSync('bash',['-c',process.argv[2]],{cwd:process.argv[3],encoding:'utf8',env:{...process.env,FAKE_LINT:process.argv[4],FAKE_TIMEOUT:process.argv[5],FAKE_RC:process.argv[6],CALLS:process.argv[7]}});" +
        'process.stdout.write(JSON.stringify({status:r.status,stdout:r.stdout}));',
    );
    const script = [
      'gsd_run() {',
      '  case "$1 $2" in',
      '    "verify lint-command")',
      '      case "$*" in *--raw*) printf "%s" "$FAKE_LINT";; *) echo \'{"message":"none"}\';; esac',
      '      [ -n "$FAKE_LINT" ] || return 66;;',
      '    "query config-get") printf "%s" "$FAKE_TIMEOUT";;',
      '    "run-with-timeout "*) echo "run $2" >> "$CALLS"; return "$FAKE_RC";;',
      '  esac',
      '}',
      block,
      'echo "LINT_EXIT=${LINT_EXIT}"',
    ].join('\n');
    const r = runNode([runner, script, work, lint, timeout, String(rc), calls], { cwd: work });
    assert.equal(r.outcome, OUTCOME.EXITED);
    const out = JSON.parse(r.stdout);
    const ran = fs.existsSync(calls) ? splitLines(fs.readFileSync(calls, 'utf8').trim()) : [];
    const exit = Number(/LINT_EXIT=(\d+)/.exec(out.stdout)[1]);
    return { status: out.status, stdout: out.stdout, ran, exit };
  }

  test('not configured (66): nothing runs, a warning is printed, LINT_EXIT stays 0 — a skip, not a pass', () => {
    const r = runStep({ lint: '' });
    assert.deepEqual(r.ran, []);
    assert.equal(r.exit, 0);
    assert.ok(r.stdout.replace(/LINT_EXIT=\d+\s*$/, '').trim().length > 0, 'a visible warning was printed');
  });

  test('success (0): runs once with the default 300 s budget', () => {
    const r = runStep({ lint: 'nx run-many -t lint', rc: 0 });
    assert.deepEqual(r.ran, ['run 300']);
    assert.equal(r.exit, 0);
  });

  test('workflow.lint_gate_timeout is honoured', () => {
    assert.deepEqual(runStep({ lint: 'x', timeout: '45', rc: 0 }).ran, ['run 45']);
  });

  test('timeout (124): LINT_EXIT is 124 and the block still completes', () => {
    const r = runStep({ lint: 'x', rc: 124 });
    assert.equal(r.exit, 124);
    assert.equal(r.status, 0);
  });

  test('a non-zero lint exit is reported as LINT_EXIT and writes no wave-failure handoff', () => {
    const r = runStep({ lint: 'x', rc: 3 });
    assert.equal(r.exit, 3);
    assert.equal(fs.existsSync(path.join(work, '.git', 'gsd-handoff', 'wave-failures')), false);
  });
});
