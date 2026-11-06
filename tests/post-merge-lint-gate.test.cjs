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
const { runNode, runGit, OUTCOME } = require('./helpers/process-seam.cjs');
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
    const stepCBlock = stepC.slice(0, stepC.indexOf('**If `LINT_EXIT`'));
    assert.ok(!stepCBlock.includes('wave-failure-record'), 'the Step C block does not join the wave-failure tally');
    assert.ok(stepCBlock.includes('gsd-handoff:begin wave-lint-record'), 'it records red lint in its own handoff file');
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
    const init = runGit(['init', '-q'], { cwd: work });
    assert.equal(init.exitCode, 0);
  });
  afterEach(() => cleanup(work));

  const block = stepC.slice(stepC.indexOf('```bash') + 7, stepC.indexOf('```', stepC.indexOf('```bash') + 7));
  const handoff = (name) => path.join(work, '.git', 'gsd-handoff', name);

  /** Run a script in a fresh bash process (the workflow dispatch model), bounded by an inner timeout. */
  function bash(script, env = {}) {
    const runner = path.join(work, 'run-bash.cjs');
    fs.writeFileSync(
      runner,
      "const{spawnSync}=require('node:child_process');" +
        "const r=spawnSync('bash',['-c',process.argv[2]],{cwd:process.argv[3],encoding:'utf8',timeout:20000,env:{...process.env,...JSON.parse(process.argv[4])}});" +
        'process.stdout.write(JSON.stringify({status:r.status,stdout:r.stdout}));',
    );
    const r = runNode([runner, script, work, JSON.stringify(env)], { cwd: work });
    assert.equal(r.outcome, OUTCOME.EXITED);
    return JSON.parse(r.stdout);
  }

  function runStep({ lint = '', timeout = '', rc = 0 }) {
    const calls = path.join(work, 'calls.log');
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
    const out = bash(script, { FAKE_LINT: lint, FAKE_TIMEOUT: timeout, FAKE_RC: String(rc), CALLS: calls });
    const ran = fs.existsSync(calls) ? splitLines(fs.readFileSync(calls, 'utf8').trim()) : [];
    const exit = Number(/LINT_EXIT=(\d+)/.exec(out.stdout)[1]);
    return { status: out.status, stdout: out.stdout, ran, exit };
  }

  const redWaves = () =>
    fs.existsSync(handoff('wave-lint-red')) ? splitLines(fs.readFileSync(handoff('wave-lint-red'), 'utf8').trim()).length : 0;

  test('not configured (66): nothing runs, a warning is printed, LINT_EXIT stays 0 — a skip, not a pass', () => {
    const r = runStep({ lint: '' });
    assert.deepEqual(r.ran, []);
    assert.equal(r.exit, 0);
    assert.ok(r.stdout.replace(/LINT_EXIT=\d+\s*$/, '').trim().length > 0, 'a visible warning was printed');
    assert.equal(redWaves(), 0);
  });

  test('success (0): runs once with the default 300 s budget and records nothing', () => {
    const r = runStep({ lint: 'nx run-many -t lint', rc: 0 });
    assert.deepEqual(r.ran, ['run 300']);
    assert.equal(r.exit, 0);
    assert.equal(redWaves(), 0);
  });

  test('workflow.lint_gate_timeout is honoured', () => {
    assert.deepEqual(runStep({ lint: 'x', timeout: '45', rc: 0 }).ran, ['run 45']);
  });

  test('timeout (124): LINT_EXIT is 124, the block completes, nothing is recorded as red', () => {
    const r = runStep({ lint: 'x', rc: 124 });
    assert.equal(r.exit, 124);
    assert.equal(r.status, 0);
    assert.equal(redWaves(), 0);
  });

  test('a non-zero lint exit is LINT_EXIT, lands in wave-lint-red and never in the wave-failure tally', () => {
    const r = runStep({ lint: 'x', rc: 3 });
    assert.equal(r.exit, 3);
    assert.equal(redWaves(), 1);
    assert.equal(fs.existsSync(handoff('wave-failures')), false);
  });

  test('each red wave adds one line (separate shells, one file)', () => {
    runStep({ lint: 'x', rc: 3 });
    runStep({ lint: 'x', rc: 3 });
    assert.equal(redWaves(), 2);
  });

  describe('the phase verification reports red lint (WR-08)', () => {
    const between = (text, name) => {
      const lines = splitLines(text);
      return lines
        .slice(
          lines.findIndex((l) => l.includes(`gsd-handoff:begin ${name}`)) + 1,
          lines.findIndex((l) => l.includes(`gsd-handoff:end ${name}`)),
        )
        .join('\n');
    };
    const stepsDir = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps');
    const reportBlock = between(fs.readFileSync(path.join(stepsDir, 'verify-phase-goal.md'), 'utf8'), 'wave-lint-report');
    const resetBlock = between(
      fs.readFileSync(path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase.md'), 'utf8'),
      'wave-failure-reset',
    );

    test('red lint in two waves → the line "lint: red (2 waves)" and a clean exit status', () => {
      runStep({ lint: 'x', rc: 3 });
      runStep({ lint: 'x', rc: 3 });
      const out = bash(reportBlock);
      assert.equal(out.stdout.trim(), 'lint: red (2 waves)');
      assert.equal(out.status, 0, 'never blocks');
    });

    test('no red wave (or no handoff file at all) → no line, still a clean exit', () => {
      const none = bash(reportBlock);
      assert.equal(none.stdout.trim(), '');
      assert.equal(none.status, 0);
      runStep({ lint: 'x', rc: 0 });
      assert.equal(bash(reportBlock).stdout.trim(), '');
    });

    test('the execute-phase reset clears the red-wave count at the start of a run', () => {
      runStep({ lint: 'x', rc: 3 });
      bash(resetBlock);
      assert.equal(bash(reportBlock).stdout.trim(), '');
    });
  });
});
