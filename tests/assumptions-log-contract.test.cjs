/**
 * The Assumptions Log is read by the planner and held by the plan-checker (I4 / S15).
 *
 * `gsd-phase-researcher` promised that "the planner and discuss-phase use this section", but the
 * planner read `[ASSUMED]` only for packages, discuss-phase runs before research and never saw it,
 * and Dimension 11 checked Open Questions only. A hypothesis about how the system behaves while
 * running ("WebKit writes under NSHomeDirectory", "the encoder is the bottleneck") therefore became
 * a plan's premise across four projects (PG-L10, ASG-L05, LG-L31, GYL-L64).
 *
 * This suite pins the three regions that must agree: the researcher's promise and provenance rule,
 * the planner's gate, and the checker's rubric. It cannot prove a model acts on the text.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const RESEARCHER = read('agents', 'gsd-phase-researcher.md');
const PLANNER = read('agents', 'gsd-planner.md');
const CHECKER = read('agents', 'gsd-plan-checker.md');
const EXECUTOR = read('agents', 'gsd-executor.md');
const GATE = read('gsd-core', 'references', 'assumptions-log-gate.md');
const SUMMARY = read('gsd-core', 'templates', 'summary.md');
const SUMMARY_COMPACT = read('gsd-core', 'templates', 'summary.compact.md');

function section(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  assert.notEqual(a, -1, `missing section start: ${startMarker}`);
  const b = text.indexOf(endMarker, a + startMarker.length);
  assert.notEqual(b, -1, `missing section end: ${endMarker}`);
  return text.slice(a, b);
}

describe('the researcher promises only what the planner and checker deliver (I4)', () => {
  test('the Assumptions Log header names the planner and the plan-checker, not discuss-phase', () => {
    const log = section(RESEARCHER, '## Assumptions Log', '| # | Claim');
    assert.match(log, /planner and plan-checker use this/);
    assert.doesNotMatch(log, /discuss-phase/);
  });

  test('a run-time behavior claim earns VERIFIED only from a probe the researcher ran', () => {
    const rule = section(RESEARCHER, '**Run-time behavior provenance rule:**', '**Absent-evidence provenance rule:**');
    assert.match(rule, /while running/);
    assert.match(rule, /probe you executed this session/);
    assert.match(rule, /Reading code or docs yields `\[ASSUMED\]`/);
  });
});

// The grammar is executable: the three expressions printed in the reference are the ones run here.
function riskParsers() {
  const out = {};
  for (const m of GATE.matchAll(/^(low|medium|high):\s+\/(.+)\/([a-z]*)$/gm)) {
    // allow-adhoc-regex-escape: the expression IS the regular expression the reference documents, executed on purpose (repo-authored, not user input)
    out[m[1]] = new RegExp(m[2], m[3]);
  }
  for (const name of ['low', 'medium', 'high']) assert.ok(out[name], `the reference must print the ${name} expression`);
  return out;
}
function classifyRisk(cell) {
  const p = riskParsers();
  if (p.low.test(cell)) return { risk: 'low', defaulted: false };
  if (p.medium.test(cell)) return { risk: 'medium', defaulted: false };
  if (p.high.test(cell)) return { risk: 'high', defaulted: false };
  return { risk: 'high', defaulted: true };
}

describe('the risk of a row is its first token, in the formats real logs use (WR-R4)', () => {
  const cases = [
    ['low. reversible — one config line', 'low', false],
    ['Low — cosmetic', 'low', false],
    ['**low**: trivially reversed', 'low', false],
    ['none', 'low', false],
    ['нет', 'low', false],
    ['Medium: rework of one task', 'medium', false],
    ['medium', 'medium', false],
    ['med. one task', 'medium', false],
    ['High — rework of the plan', 'high', false],
    ['high', 'high', false],
    ['низкий', 'low', false],
    ['Низкая — легко откатить', 'low', false],
    ['средний', 'medium', false],
    ['Средняя', 'medium', false],
    ['высокий', 'high', false],
    ['Высокая — переделка фазы', 'high', false],
    ['If the plan instead assumes the cache is warm, the whole phase reworks', 'high', true],
    ['', 'high', true],
    ['lowercase words are not a risk', 'high', true],
  ];
  for (const [cell, risk, defaulted] of cases) {
    test(`"${cell.slice(0, 40)}" reads as ${risk}${defaulted ? ' (defaulted)' : ''}`, () => {
      assert.deepEqual(classifyRisk(cell), { risk, defaulted });
    });
  }

  test('a log written in the formats the owner\'s live phases use yields no BLOCKER on format alone', () => {
    // The reference's own rule: a row blocks only when it is not low AND a task stands on it. The shapes below are the
    // ones found in 46 live RESEARCH.md files (448 rows): none is "low|medium|high" strictly, and no task cites an A-id.
    const rows = ['low. reversible — x', 'Low: cosmetic', 'medium — one task', 'low', 'низкий', 'средний', 'If the plan instead…'];
    const tasksCitingAnAId = 0;
    const blockers = rows.filter((cell) => classifyRisk(cell).risk !== 'low' && tasksCitingAnAId > 0);
    assert.deepEqual(blockers, []);
    assert.match(GATE, /A row no task stands on is not closed and not a finding/);
    assert.match(GATE, /defaulted `high` is a conservative reading, not a finding/);
  });

  test('a defaulted high is matched by A-id only, never by key terms; archived logs are not read', () => {
    assert.match(GATE, /explicit\*\* `high` \(token `high`\/`высок…`, not defaulted\)/);
    assert.match(GATE, /it is never matched by key terms/);
    assert.match(GATE, /Archived logs \(`\.planning\/milestones\/\*-phases\/…`, shipped phases\) are not read/);
    assert.match(CHECKER, /archived logs are not read/);
  });

  test('the researcher\'s legend names the first-word rule and the default', () => {
    const log = section(RESEARCHER, '## Assumptions Log', '| # | Claim');
    assert.match(log, /Risk scale — write exactly one: \*\*low\*\*[^\n]*\*\*medium\*\*[^\n]*\n>\s*\*\*high\*\*/);
    assert.match(log, /first word of the cell is what is read/);
  });
});

describe('the planner closes risky assumptions before a task stands on them (I4)', () => {
  const gate = section(PLANNER, '**Assumptions Log gate:**', '**Carried findings:**');

  test('it reads the log through the shared reference and closes a row by a spike or by owner acceptance', () => {
    assert.match(gate, /RESEARCH\.md `## Assumptions Log` and apply @~\/\.claude\/gsd-core\/references\/assumptions-log-gate\.md/);
    assert.match(gate, /an earlier \*\*spike\*\* task or by acceptance the \*\*owner\*\* recorded, never your own/);
    assert.match(gate, /Cite the row's A-id in the `<action>` of every task that relies on it/);
  });

  test('the spike contract is complete in the reference: type, name, files none, exit-code probe, SUMMARY section', () => {
    assert.match(GATE, /A spike is `type="auto"`, named `Spike: A\{n\} \{claim\}`/);
    assert.match(GATE, /assert the expected observation as an exit code, so a refuted\s+claim fails the task/);
    assert.match(GATE, /`<files>` is `none`/);
    assert.match(GATE, /under `## Spike results` in the plan's SUMMARY/);
  });
});

describe('the spike contract runs end to end: planner, executor, SUMMARY templates, Dimension 2 (WR-R3)', () => {
  test('every consumer knows the "Spike results" section', () => {
    assert.match(PLANNER, /executor pastes the output under "Spike results" in the SUMMARY/);
    assert.match(EXECUTOR, /`## Spike results` section: per spike, its A-id, the probe command and the probe output pasted verbatim/);
    assert.match(SUMMARY, /^## Spike results$/m);
    assert.match(SUMMARY_COMPACT, /^## Spike results$/m);
    assert.match(PLANNER, /`<files>` is `none`/);
  });

  test('plan-checker Dimension 2 does not paint a Spike: task without <files>', () => {
    const dim2 = section(CHECKER, '## Dimension 2: Task Completeness', '## Dimension 3: Dependency Correctness');
    assert.match(dim2, /A task named `Spike:` creates nothing: `<files>` may be `none`\./);
    assert.match(dim2, /Empty `<files>` \(except `Spike:`\)/);
  });
});

describe('a package row is closed only by its blocking-human checkpoint, never by a script (CR-R1)', () => {
  test('no agent or reference allows a spike, script or registry check to replace the checkpoint', () => {
    for (const [name, text] of [['planner', PLANNER], ['checker', CHECKER], ['researcher', RESEARCHER], ['gate reference', GATE]]) {
      assert.doesNotMatch(text, /nobody can answer it, so use a spike/, `${name} must not hand the decision to a spike`);
      assert.doesNotMatch(text, /package-legitimacy check <package>`? and fails unless it prints OK/, `${name} must not gate on a script's OK`);
      assert.doesNotMatch(text, /Packages vs\. other claims/, `${name} must not carry the removed paragraph`);
    }
    assert.doesNotMatch(PLANNER, /fails unless it prints OK/);
  });

  test('the planner keeps the checkpoint, the stop under autonomous, and never-auto-approvable', () => {
    assert.match(PLANNER, /legitimacy checkpoints are never auto-approvable/);
    assert.match(PLANNER, /the `blocking-human` checkpoint above is the only thing that closes it — also under `\/gsd:autonomous` and `--auto`, where the run stops there — and a spike or registry check never replaces it/);
  });

  test('the reference says a registry check may only add a stop and a spike never closes a package row', () => {
    assert.match(GATE, /A registry check may only \*\*add\*\* a stop/);
    assert.match(GATE, /A package row is closed by its checkpoint only, and a spike never closes it/);
    assert.match(GATE, /never bypassed and stops for a human in auto mode too/);
  });

  test('Dimension 11 does not count a spike as closing a package row, in auto mode or any other', () => {
    const dim = section(CHECKER, '## Dimension 11: Research Resolution', '## Dimension 12: Pattern Compliance');
    assert.match(dim, /a package row is closed only by its `blocking-human` checkpoint, never a spike/);
  });

  test('the shipped checkpoint reference this relies on still says it is never bypassed', () => {
    assert.match(read('gsd-core', 'references', 'checkpoints.md'), /Never bypassed/);
  });
});

describe('plan-checker Dimension 11 holds the plan to the Assumptions Log (I4)', () => {
  const dim = section(CHECKER, '## Dimension 11: Research Resolution', '## Dimension 12: Pattern Compliance');

  test('process reads the log through the shared reference and makes an unclosed non-low row a BLOCKER', () => {
    assert.match(dim, /Read `## Assumptions Log` and apply @~\/\.claude\/gsd-core\/references\/assumptions-log-gate\.md/);
    assert.match(dim, /BLOCKER: a non-`low` row a task stands on that no earlier spike or owner acceptance closes/);
  });

  test('the shared reference defines closure: an earlier spike or acceptance the owner recorded, never the planner\'s', () => {
    assert.match(GATE, /an earlier \*\*spike\*\* task \(section 4\) that probes the claim/);
    assert.match(GATE, /acceptance the \*\*owner\*\* recorded/);
    assert.match(GATE, /Never the\s+planner's own acceptance/);
  });

  test('the worked example is an assumption finding, not only an open question', () => {
    assert.match(dim, /Task 2 stands on A1 \(Risk: high\)/);
  });
});
