/**
 * A default is not an owner decision (I3 / S16).
 *
 * `discuss --auto` takes the recommended option without asking and logs
 * `[auto] … (recommended default)`. The plan-checker used to read every `## Decisions` entry as
 * LOCKED, so a default — a stand-in for a staging environment, "Home gets no heart" — was defended
 * as the owner's will (TM-L14, TM-L16, TM-L17, PG-L24).
 *
 * The label already exists; the fix is that the checker reads it. This suite pins both ends: the
 * label auto.md writes, and the checker rule that depends on that exact label. It deliberately
 * pins that no new tag vocabulary appeared. It cannot prove a model follows the text.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const AUTO = read('gsd-core', 'workflows', 'discuss-phase', 'modes', 'auto.md');
const CHECKER = read('agents', 'gsd-plan-checker.md');

function section(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  assert.notEqual(a, -1, `missing section start: ${startMarker}`);
  const b = text.indexOf(endMarker, a + startMarker.length);
  assert.notEqual(b, -1, `missing section end: ${endMarker}`);
  return text.slice(a, b);
}

describe('the label the checker reads is the label auto mode writes', () => {
  test('auto.md logs each auto-selected choice as `[auto] … (recommended default)`', () => {
    assert.match(AUTO, /\[auto\] \[Area\] — Q: "\[question text\]" → Selected: "\[chosen option\]" \(recommended default\)/);
  });

  test('the checker names both halves of that label', () => {
    const dim = section(CHECKER, '## Dimension 7: Context Compliance', '## Dimension 7b');
    assert.match(dim, /own bullet ends `\[auto\] \(recommended default\)`/);
    assert.doesNotMatch(dim, /in CONTEXT\.md or DISCUSSION-LOG\.md/);
  });

  test('auto.md writes the label on the decision bullet itself, which is where the checker and the gate read it (WR-N2)', () => {
    const wc = section(AUTO, '- **`write_context`**:', '- After all areas are auto-resolved');
    assert.match(wc, /`- \*\*D-NN:\*\* <decision> \[auto\] \(recommended default\)`/);
    assert.match(wc, /The inline log line above has no D-id and is not\s+a source/);
    assert.match(wc, /`check decision-coverage-plan` gate read the label off the decision's\s+bullet only/);
  });
});

describe('plan-checker Dimension 7 keeps defaults out of LOCKED (I3)', () => {
  const dim = section(CHECKER, '## Dimension 7: Context Compliance', '## Dimension 7b');

  test('a labelled decision is Claude\'s Discretion and a departing plan is not flagged', () => {
    assert.match(dim, /is Claude's Discretion, not LOCKED — do not flag a plan that departs from it/);
  });

  test('a task resting on one in a product-risk category surfaces as an owner_question advisory', () => {
    assert.match(dim, /numeric product limit, money or data integrity, environment\/deploy\/acceptance, or cross-screen behavior/);
    assert.match(dim, /`severity: info`, `dimension: owner_question`/);
  });

  test('no new origin-tag vocabulary is introduced', () => {
    assert.match(dim, /no other tag/);
    for (const tag of ['[owner]', '[owner-delegated]', '[default]', '[inferred]']) {
      assert.ok(!CHECKER.includes(tag), `the checker must not introduce the tag ${tag}`);
    }
  });

  test('the upstream_input table carries the same exception next to LOCKED', () => {
    const table = section(CHECKER, '<upstream_input>', '**REVIEWS.md**');
    assert.match(table, /`## Decisions` \| LOCKED[^\n]*Exception: an entry whose own bullet ends `\[auto\] \(recommended default\)` is a default nobody confirmed\b/);
    assert.doesNotMatch(table, /labelled `\[auto\]/);
  });
});

describe('an owner_question advisory is recorded, not left to scroll past (WR-07)', () => {
  const planPhase = read('gsd-core', 'workflows', 'plan-phase.md');
  const step = read('gsd-core', 'workflows', 'plan-phase', 'steps', 'owner-questions.md');

  test('plan-phase 13b hands owner_question advisories to the step', () => {
    const s13b = section(planPhase, '## 13b. Record Planning Completion in STATE.md', '## 13c.');
    assert.match(s13b, /If any checker return had `owner_question` advisories, read and execute `gsd-core\/workflows\/plan-phase\/steps\/owner-questions\.md`/);
  });

  test('the step writes each question to CONTEXT.md ## Owner Questions, once per decision, in manual and autonomous alike', () => {
    assert.match(step, /under a `## Owner Questions` heading/);
    assert.match(step, /skipping a decision id already listed/);
    assert.match(step, /under `\/gsd:autonomous` nobody reads the §12 advisory\s+lines/);
    assert.match(step, /same\s+way in the manual and the autonomous path/);
  });

  test('the step reports the count in the final status and never blocks or answers', () => {
    assert.match(step, /Owner questions: \{N\}/);
    assert.match(step, /never answered here and never block/);
  });

  test('questions are gathered from every iteration, deduplicated by id, not only the last return (IN-N2)', () => {
    assert.match(step, /\*\*any\*\* checker return of this run — iteration 1, 2 or 3, not only the last/);
    assert.match(step, /Gather them from \*\*every\*\* checker return of this run that is still in your context, deduplicated by decision\s+id/);
    assert.match(step, /a question raised in iteration 1 that the final return no longer repeats/);
  });

  test('discuss-phase keeps the Owner Questions section when it updates CONTEXT.md (IN-N2)', () => {
    const discuss = read('gsd-core', 'workflows', 'discuss-phase.md');
    assert.match(discuss, /\*\*Updating keeps what the file already holds:\*\* a `## Owner Questions` section \(written by plan-phase, not by discuss\)/);
    assert.match(step, /discuss-phase keeps this section when it updates CONTEXT\.md/);
  });

  test('the checker emits the same dimension the step reads', () => {
    assert.match(CHECKER, /`dimension: owner_question`/);
    assert.match(step, /`dimension: owner_question`/);
  });
});
