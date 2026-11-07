/**
 * The ADR-22 source-grounding pass runs in the ordinary plan-checker (TC-6 / S9).
 *
 * ADR-22 is Accepted and `plan_review.source_grounding` defaults to true, but the pass lived only in the
 * optional cross-AI loop (`plan-review-convergence.md`). The ordinary path — `plan-phase` step 10 spawning
 * `gsd-plan-checker` — never ran it, and the checker was told "DO NOT check code existence", so a plan
 * citing a symbol that does not exist passed (PG-L01, PG-L02, PG-L04).
 *
 * This suite pins the wiring: one shared definition, the checker's Dimension 13 pointing at it, the
 * severity mapping agreeing with the real `drift-guard` seam, and the honest limit of the grep rung.
 * It cannot prove a model acts on the text.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { classifyDriftSeverity } = require('../gsd-core/bin/lib/plan-drift-guard.cjs');
const { planGroundingPass, runGroundingQueue } = require('../gsd-core/bin/lib/grounding-queue.cjs');
const os = require('os');
const processSeam = require('./helpers/process-seam.cjs');
const { TOOLS_PATH, TEST_ENV_BASE, cleanup } = require('./helpers.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const CHECKER = read('agents', 'gsd-plan-checker.md');
const REFERENCE = read('gsd-core', 'references', 'plan-source-grounding.md');
const PLAN_PHASE = read('gsd-core', 'workflows', 'plan-phase.md');

function section(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  assert.notEqual(a, -1, `missing section start: ${startMarker}`);
  const b = text.indexOf(endMarker, a + startMarker.length);
  assert.notEqual(b, -1, `missing section end: ${endMarker}`);
  return text.slice(a, b);
}

describe('plan-checker Dimension 13 runs the shared ADR-22 pass', () => {
  const dim = section(CHECKER, '## Dimension 13: Source Grounding', '## Dimension: Verify Command Format Sanity');

  test('the dimension follows the shared reference and honours the config gate', () => {
    assert.match(dim, /@~\/\.claude\/gsd-core\/references\/plan-source-grounding\.md/);
    assert.match(dim, /config-get plan_review\.source_grounding --raw/);
  });

  test('an absent key reads as ON: the command carries the fallback a bare config-get lacks (WR-02)', () => {
    assert.match(dim, /config-get plan_review\.source_grounding --raw 2>\/dev\/null \|\| echo true` prints `false` \(absent = on\)/);
    assert.match(REFERENCE, /config-get plan_review\.source_grounding --raw 2>\/dev\/null \|\| echo true/);
    assert.match(REFERENCE, /absent = on/);
  });

  test('the seam is called only for MISSING and AMBIGUOUS, over a bounded, revision-scoped list (WR-04)', () => {
    assert.match(dim, /`drift-guard severity` only for MISSING\/AMBIGUOUS/);
    assert.match(REFERENCE, /\*\*only for MISSING and\s+AMBIGUOUS\*\*/);
    const scope = section(REFERENCE, '## Scope of one pass', '## What the grep rung');
    assert.match(scope, /only those on tasks the revision touched/);
    assert.match(scope, /At most 60 symbols per pass/);
  });

  test('it grounds what the plan relies on and excludes what it creates', () => {
    assert.match(dim, /what the plan \*relies on\*/);
    assert.match(dim, /not what it creates/);
  });

  test('the grep rung is never claimed to prove a signature or shape (PG-L02 stays open)', () => {
    assert.match(dim, /proves a name, not a signature or shape: report those UNCHECKABLE/);
  });

  test('the old blanket prohibition on checking code existence is gone', () => {
    assert.doesNotMatch(CHECKER, /\*\*DO NOT\*\* check code existence/);
    assert.match(CHECKER, /\*\*DO NOT\*\* check that code the plan \*creates\* exists/);
    assert.match(CHECKER, /Symbols and paths it \*cites\* are Dimension 13's/);
  });

  test('the completion checklist includes the check', () => {
    assert.match(section(CHECKER, '<success_criteria>', '</success_criteria>'), /Source grounding checked/);
  });
});

describe('the severity mapping in the reference agrees with the drift-guard seam', () => {
  test('at the grep rung MISSING is needs-acknowledgement, never a hard block', () => {
    assert.deepEqual(classifyDriftSeverity({ status: 'MISSING', authority: 'grep' }), { severity: 'needs-acknowledgement', hardBlock: false });
    assert.deepEqual(classifyDriftSeverity({ status: 'MISSING', authority: 'intel' }), { severity: 'needs-acknowledgement', hardBlock: false });
  });

  test('only a rung that can prove absence blocks', () => {
    assert.equal(classifyDriftSeverity({ status: 'MISSING', authority: 'lsp' }).hardBlock, true);
    assert.equal(classifyDriftSeverity({ status: 'MISSING', authority: 'scip' }).hardBlock, true);
    assert.equal(classifyDriftSeverity({ status: 'AMBIGUOUS', authority: 'grep' }).severity, 'MEDIUM');
    assert.equal(classifyDriftSeverity({ status: 'UNCHECKABLE', authority: 'grep' }).severity, 'INFO');
  });

  test('the checker mapping table covers every severity class the seam can return', () => {
    const table = section(REFERENCE, '| `drift-guard severity` | Checker severity | Consequence |', '\nEmit one issue');
    assert.match(table, /`HIGH` \(`hardBlock: true`\) \| BLOCKER/);
    assert.match(table, /`MEDIUM` \(AMBIGUOUS\) \| WARNING/);
    assert.match(table, /`needs-acknowledgement`, `INFO` \| INFO/);
  });

  test('MISSING at grep or intel is an acknowledgement, not a mandatory revision', () => {
    assert.match(REFERENCE, /MISSING symbol is `needs-acknowledgement`, which ADR-22 fixes as an acknowledgement and\s+not a block/);
    assert.match(REFERENCE, /at the default\s+authority nothing in this pass blocks a plan or forces a revision/);
  });

  test('an excluded dynamic symbol still appears in the coverage block with its reason (WR-N6a)', () => {
    const pass = section(REFERENCE, '## The pass', '## Scope of one pass');
    assert.match(pass, /every `- dynamic:` symbol with the reason the plan gave/);
    assert.match(pass, /a bare exclusion would be a bypass with none/);
  });

  test('the remainder is carried by a file through one command, not by the agent\'s memory (WR-R5)', () => {
    const scope = section(REFERENCE, '## Scope of one pass', '## What the grep rung');
    assert.match(scope, /remembers\s+nothing, so the remainder is carried by a \*\*file\*\*, `\$\{PHASE_DIR\}\/\.grounding-unchecked`/);
    assert.match(scope, /gsd_run drift-guard queue --file "\$\{PHASE_DIR\}\/\.grounding-unchecked" --raw/);
    assert.match(scope, /puts what earlier passes left over \*\*first\*\*/);
    assert.match(scope, /delayed to a later pass, not exempt/);
    assert.match(scope, /state\s+`unchecked` in the verdict/);
    assert.match(CHECKER, /carry-over file \(`drift-guard queue`\)/);
    assert.match(CHECKER, /coverage list and the count still unchecked/);
  });

  test('where the acknowledgement is recorded is stated once, in the plan, and the two statements agree (WR-03)', () => {
    const pass = section(REFERENCE, '## The pass', '## Scope of one pass');
    assert.match(pass, /recorded \*\*in the plan\*\*: under "Artifacts this phase produces"/);
    assert.match(pass, /`- dynamic: <symbol> — <how it resolves>`/);
    assert.doesNotMatch(pass, /plan proceeds only if the author confirms/);
    assert.match(REFERENCE, /A symbol recorded there is excluded on the next pass/);
  });


  test('the reference states what the grep rung cannot close', () => {
    const limit = section(REFERENCE, '## What the grep rung can and cannot close', '## Reporting from');
    assert.match(limit, /proves that a \*\*name\*\* appears as a declaration/);
    assert.match(limit, /does not prove a signature/);
  });
});

describe('plan-phase hands the declared artifacts to the pass', () => {
  test('the "Artifacts this phase produces" bullet names the source-grounding pass as its reader', () => {
    // The bullet is protected compact content (partition guard, check 4): its wording stays as shipped.
    assert.match(PLAN_PHASE, /source-grounding pass reads this section to exclude newly-created symbols/);
  });

  test('plan-phase step 10 still spawns the checker that runs the pass', () => {
    assert.match(PLAN_PHASE, /## 10\. Spawn gsd-plan-checker Agent/);
    assert.match(PLAN_PHASE, /subagent_type="gsd-plan-checker"/);
  });
});

describe('the carry-over queue: symbol 61 and beyond are checked by a later pass (WR-R5)', () => {
  const symbols = (n, prefix = 's') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

  test('pure: 130 wanted, cap 60 -> 60 now, 70 carried; the carried come first next time and the count falls', () => {
    const pass1 = planGroundingPass({ carried: [], wanted: symbols(130), cap: 60 });
    assert.equal(pass1.check.length, 60);
    assert.equal(pass1.unchecked, 70);
    assert.deepEqual(pass1.check.slice(0, 2), ['s1', 's2']);
    // A fresh checker, nothing new to look at: it still drains the carry-over, starting at s61.
    const pass2 = planGroundingPass({ carried: pass1.remaining, wanted: [], cap: 60 });
    assert.deepEqual(pass2.check.slice(0, 2), ['s61', 's62']);
    assert.equal(pass2.unchecked, 10);
    const pass3 = planGroundingPass({ carried: pass2.remaining, wanted: [], cap: 60 });
    assert.equal(pass3.check.length, 10);
    assert.equal(pass3.unchecked, 0);
  });

  test('boundary: cap-1, cap and cap+1 symbols leave 0, 0 and 1 unchecked; carried symbols outrank new ones', () => {
    for (const [n, left] of [[59, 0], [60, 0], [61, 1]]) {
      assert.equal(planGroundingPass({ carried: [], wanted: symbols(n), cap: 60 }).unchecked, left, `n=${n}`);
    }
    const mixed = planGroundingPass({ carried: ['old1'], wanted: ['new1', 'old1'], cap: 2 });
    assert.deepEqual(mixed.check, ['old1', 'new1']);
    assert.equal(mixed.unchecked, 0);
  });

  test('file wrapper: two separate calls (two fresh checkers) share only the file; it is removed when drained', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-'));
    const file = path.join(dir, '.grounding-unchecked');
    const first = runGroundingQueue({ file, wanted: symbols(75), cap: 60 });
    assert.equal(first.unchecked, 15);
    assert.ok(fs.existsSync(file), 'the remainder is persisted');
    const second = runGroundingQueue({ file, wanted: [], cap: 60 });
    assert.deepEqual(second.check, symbols(75).slice(60));
    assert.equal(second.unchecked, 0);
    assert.equal(fs.existsSync(file), false, 'a drained queue leaves no file behind');
    cleanup(dir);
  });

  test('CLI: gsd_run drift-guard queue persists the remainder between invocations and reports the count', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grounding-cli-'));
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    const file = path.join(dir, '.planning', '.grounding-unchecked');
    const invoke = (input) => {
      const result = processSeam.runNode([TOOLS_PATH, 'drift-guard', 'queue', '--file', file, '--cap', '60', '--raw'], {
        cwd: dir,
        env: { ...process.env, ...TEST_ENV_BASE },
        timeoutMs: PROBE_TIMEOUT_MS,
        input,
      });
      assert.equal(result.outcome, 'exited', `drift-guard queue did not exit: ${result.outcome}`);
      assert.equal(result.exitCode, 0, `drift-guard queue failed: ${result.stderr}`);
      return JSON.parse(result.stdout);
    };
    const one = invoke(symbols(65).join('\n'));
    assert.equal(one.check.length, 60);
    assert.equal(one.unchecked, 5);
    const two = invoke('');
    assert.deepEqual(two.check, symbols(65).slice(60));
    assert.equal(two.unchecked, 0);
    cleanup(dir);
  });
});
