/**
 * Import, do not copy (TC-3 / S7).
 *
 * PATTERNS.md used to speak only of "copy": the mapper answered "what should new files copy
 * patterns from?", so a planner handed a guard that already lived in five services copied it a
 * sixth time (LGA-01) and a node-is-a-container shape was repeated again (ASG-A03, ASG-A04).
 * The mapper now sorts every pattern into Import / Shape / Extract, and Dimension 12 of the
 * plan-checker holds the plan to that sort.
 *
 * What it cannot prove: that a model acts on the text. It pins the deployed contract, and the
 * wiring between the mapper's vocabulary and the checker's rubric, so neither can drift alone.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const MAPPER = read('agents', 'gsd-pattern-mapper.md');
const CHECKER = read('agents', 'gsd-plan-checker.md');

function section(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  assert.notEqual(a, -1, `missing section start: ${startMarker}`);
  const b = text.indexOf(endMarker, a + startMarker.length);
  assert.notEqual(b, -1, `missing section end: ${endMarker}`);
  return text.slice(a, b);
}

describe('pattern-mapper speaks import-first, not copy-first (TC-3)', () => {
  test('the role question no longer asks what to copy', () => {
    assert.doesNotMatch(MAPPER, /should\s+copy\s+patterns\s+from/);
    assert.doesNotMatch(MAPPER, /code to copy from/);
    assert.doesNotMatch(MAPPER, /"Copy auth pattern from/);
  });

  test('every extracted pattern is sorted Import / Shape / Extract', () => {
    const step = section(MAPPER, '**Reuse first', '## Step 5');
    for (const word of ['**Import**', '**Shape**', '**Extract**']) {
      assert.ok(step.includes(word), `Step 4 must define ${word}`);
    }
  });

  test('a shape already in 2 or more places becomes an extract card, not a third copy', () => {
    const step = section(MAPPER, '**Reuse first', '## Step 5');
    assert.match(step, /2 or more places/);
    assert.match(step, /third copy/);
  });

  test('the PATTERNS.md template carries the sort per file, and the planner is told to schedule Extract', () => {
    const template = section(MAPPER, '## PATTERNS.md Structure', '</output_format>');
    assert.match(template, /\*\*Reuse \(import\):\*\*/);
    assert.match(template, /\*\*Extract:\*\*/);
    assert.match(MAPPER, /schedules each \*\*Extract\*\* card/);
  });
});

describe('plan-checker Dimension 12 holds the plan to the import/extract sort (TC-3)', () => {
  const dim = section(CHECKER, '## Dimension 12: Pattern Compliance', '## Dimension: Verify Command Format Sanity');

  test('process step requires importing Import symbols and scheduling Extract cards', () => {
    assert.match(dim, /marks a symbol \*\*Import\*\*, the plan must import it, not re-declare it/);
    assert.match(dim, /\*\*Extract\*\* card[^\n]*schedule the extraction, not add a copy/);
  });

  test('red flags name the copy of an Import symbol and the third copy of an Extract shape', () => {
    assert.match(dim, /copies a symbol PATTERNS\.md marks \*\*Import\*\*/);
    assert.match(dim, /BLOCKER when the plan itself adds the third copy/);
  });

  test('a worked example shows the copy-instead-of-import finding', () => {
    assert.match(dim, /Example — copy instead of import/);
  });
});

describe('the worked examples trimmed from the checker for budget live in its lazy examples reference (IN-01)', () => {
  const examples = read('gsd-core', 'references', 'plan-checker-examples.md');

  test('the checker still inlines the examples reference', () => {
    assert.match(CHECKER, /<examples>\s*@~\/\.claude\/gsd-core\/references\/plan-checker-examples\.md\s*<\/examples>/);
  });

  test('the deferred-idea BLOCKER, the non-security tier WARNING and the skipped-step WARNING are present with their binding property', () => {
    assert.match(examples, /dimension: context_compliance\s+severity: blocker\s+required_property: "No task implements an idea CONTEXT\.md deferred"/);
    assert.match(examples, /dimension: architectural_tier_compliance\s+severity: warning\s+required_property: "Each capability sits in its Responsibility Map tier"/);
    assert.match(examples, /dimension: claude_md_compliance\s+severity: warning\s+required_property: "Plans run the steps CLAUDE\.md requires"/);
  });
});
