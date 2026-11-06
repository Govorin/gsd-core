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

  test('reads the Assumptions Log and schedules a probe task or records owner acceptance', () => {
    assert.match(gate, /RESEARCH\.md `## Assumptions Log`/);
    assert.match(gate, /put a \*\*spike\*\* task before the first of them/);
    assert.match(gate, /acceptance already recorded in CONTEXT\.md or the row/);
  });

  test('risk is a defined scale and a task stands on a row by citing its A-id (WR-06)', () => {
    assert.match(gate, /whose Risk is `medium` or `high`/);
    assert.match(gate, /cite its A-id in the `<action>` of every task that relies on the claim/);
    const log = section(RESEARCHER, '## Assumptions Log', '| # | Claim');
    assert.match(log, /Risk scale — write exactly one: \*\*low\*\*[^\n]*\*\*medium\*\*[^\n]*\n>\s*\*\*high\*\*/);
    assert.match(RESEARCHER, /\| # \| Claim \| Section \| Risk if Wrong \(low\/medium\/high\) \|/);
  });

  test('an unattended run is never asked for a human checkpoint to close a row (WR-06 / D5)', () => {
    assert.match(gate, /Never a `checkpoint:human-verify` for it \(an unattended run cannot answer one\)/);
    assert.doesNotMatch(gate, /probe task \(spike or `checkpoint:human-verify`\)/);
  });
});

describe('plan-checker Dimension 11 holds the plan to the Assumptions Log (I4)', () => {
  const dim = section(CHECKER, '## Dimension 11: Research Resolution', '## Dimension 12: Pattern Compliance');

  test('process reads the Assumptions Log and makes an unclosed risky row a BLOCKER', () => {
    assert.match(dim, /Read `## Assumptions Log`/);
    assert.match(dim, /BLOCKER if one does and the row is closed by neither/);
  });

  test('a closing probe must come before the task that stands on the row', () => {
    assert.match(dim, /earlier spike task that probes it/);
    assert.match(dim, /acceptance already recorded in CONTEXT\.md or the row/);
  });

  test('medium/high only, matched by A-id, and no human checkpoint closes a row (WR-06)', () => {
    assert.match(dim, /A row whose Risk is `medium` or `high`/);
    assert.match(dim, /cites the row's A-id \(A-id only\)/);
    assert.match(dim, /never a `checkpoint:human-verify` \(an unattended run cannot answer it\)/);
    assert.doesNotMatch(dim, /match A-id or subject/);
  });

  test('the worked example is an assumption finding, not only an open question', () => {
    assert.match(dim, /Task 2 stands on A1 \(Risk: high\)/);
  });
});
