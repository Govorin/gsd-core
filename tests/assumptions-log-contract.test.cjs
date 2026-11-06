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

describe('the planner closes risky assumptions before a task stands on them (I4)', () => {
  const gate = section(PLANNER, '**Assumptions Log gate:**', '**Step 1: State the Goal**');

  test('reads the Assumptions Log and closes a risky row by a spike or by acceptance the owner recorded', () => {
    assert.match(gate, /RESEARCH\.md `## Assumptions Log`/);
    assert.match(gate, /by an earlier \*\*spike\*\* task, or by acceptance the \*\*owner\*\* recorded in CONTEXT\.md or the row \(never your own\)/);
  });

  test('risk is a defined scale; a task stands on a row by A-id, or for high rows by its symbol or key terms; unparsable is high (WR-06, WR-N4)', () => {
    assert.match(gate, /whose Risk is `medium` or `high` \(a missing or unparsable Risk counts as `high`\)/);
    assert.match(gate, /Cite the row's A-id in the `<action>` of every task that relies on the claim, and for a `high` row also name its symbol or key terms/);
    const log = section(RESEARCHER, '## Assumptions Log', '| # | Claim');
    assert.match(log, /Risk scale — write exactly one: \*\*low\*\*[^\n]*\*\*medium\*\*[^\n]*\n>\s*\*\*high\*\*/);
    assert.match(log, /a missing or unparsable value counts as `high`/);
    assert.match(RESEARCHER, /\| # \| Claim \| Section \| Risk if Wrong \(low\/medium\/high\) \|/);
  });

  test('a spike task is defined: type auto, named Spike:, runs a real probe asserted by exit code, result recorded in SUMMARY (WR-N4)', () => {
    assert.match(gate, /A \*\*spike\*\* task is `type="auto"` and named `Spike: A\{n\} \{claim\}`/);
    assert.match(gate, /runs the cheapest real probe of the claim/);
    assert.match(gate, /assert the expected observation as an exit code, so a refuted claim fails the task/);
    assert.match(gate, /output verbatim under "Spike results" in the plan's SUMMARY/);
  });

  test('packages keep the owner checkpoint outside autonomous and get a spike inside it; no other claim is closed by a checkpoint (WR-N4)', () => {
    assert.match(gate, /For an `\[ASSUMED\]`\/`\[SUS\]` package the `checkpoint:human-verify` above stays the owner's acceptance outside autonomous/);
    assert.match(gate, /Under `\/gsd:autonomous` or `--auto` nobody can answer it, so use a spike that runs `gsd_run query package-legitimacy check <package>`/);
    assert.match(gate, /For every other claim a `checkpoint:human-verify` never closes a row/);
    assert.match(PLANNER, /legitimacy checkpoints are never auto-approvable/);
  });
});

describe('plan-checker Dimension 11 holds the plan to the Assumptions Log (I4)', () => {
  const dim = section(CHECKER, '## Dimension 11: Research Resolution', '## Dimension 12: Pattern Compliance');

  test('process reads the Assumptions Log and makes an unclosed risky row a BLOCKER', () => {
    assert.match(dim, /Read `## Assumptions Log`/);
    assert.match(dim, /BLOCKER if one does and the row is closed by neither/);
  });

  test('a closing probe must come before the task that stands on the row, and acceptance is the owner\'s', () => {
    assert.match(dim, /earlier spike task that probes it/);
    assert.match(dim, /acceptance the owner recorded in CONTEXT\.md or the row, never the planner's own/);
  });

  test('medium/high only, unparsable is high, matched by A-id or by name for high rows (WR-06, WR-N4)', () => {
    assert.match(dim, /A row whose Risk is `medium`\/`high` \(unparsable counts as `high`\)/);
    assert.match(dim, /cites the A-id or, for `high` rows, names its symbol or key terms/);
    assert.doesNotMatch(dim, /\(A-id only\)/);
  });

  test('a human checkpoint closes only a package-legitimacy row, matching the planner (WR-N4)', () => {
    assert.match(dim, /a `checkpoint:human-verify` closes only a package-legitimacy row/);
    assert.doesNotMatch(dim, /never a `checkpoint:human-verify` \(an unattended run cannot answer it\)/);
  });

  test('the worked example is an assumption finding, not only an open question', () => {
    assert.match(dim, /Task 2 stands on A1 \(Risk: high\)/);
  });
});
