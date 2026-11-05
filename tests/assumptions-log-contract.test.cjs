// allow-test-rule: source-text-is-the-product — researcher, planner and plan-checker are prompts; their .md text IS what the runtime loads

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
    assert.match(gate, /probe task \(spike or `checkpoint:human-verify`\) before the first task that stands on the claim/);
    assert.match(gate, /owner's acceptance/);
  });
});

describe('plan-checker Dimension 11 holds the plan to the Assumptions Log (I4)', () => {
  const dim = section(CHECKER, '## Dimension 11: Research Resolution', '## Dimension 12: Pattern Compliance');

  test('process reads the Assumptions Log and makes an unclosed risky row a BLOCKER', () => {
    assert.match(dim, /Read `## Assumptions Log`/);
    assert.match(dim, /BLOCKER if one does and the row is closed by neither/);
  });

  test('a closing probe must come before the task that stands on the row', () => {
    assert.match(dim, /earlier task that probes it \(spike or `checkpoint:human-verify`\)/);
    assert.match(dim, /owner acceptance recorded in CONTEXT\.md or the row/);
  });

  test('the worked example is an assumption finding, not only an open question', () => {
    assert.match(dim, /Task 2 stands on A1 \(Risk: high\)/);
  });
});
