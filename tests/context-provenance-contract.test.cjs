// allow-test-rule: source-text-is-the-product — discuss auto mode and plan-checker are prompts; their .md text IS what the runtime loads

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
    assert.match(dim, /`\[auto\] … \(recommended default\)`/);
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
    assert.match(table, /`## Decisions` \| LOCKED[^\n]*Exception: an entry labelled `\[auto\] … \(recommended default\)` is a default nobody confirmed/);
  });
});
