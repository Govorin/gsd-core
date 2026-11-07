'use strict';

/**
 * `check decision-coverage-plan` does not block on an unconfirmed `discuss --auto` default (WR-07, WR-N1, WR-N2).
 *
 * The plan-checker (Dimension 7) treats a decision labelled `[auto] (recommended default)` as Claude's Discretion,
 * but the blocking gate counted every D-NN as mandatory, so a plan that departed from such a default was blocked by
 * the gate the checker had just excused. The gate now reports those decisions as `advisory`, never in `uncovered`.
 *
 * The label lives on the decision's OWN bullet (`modes/auto.md`, write_context). A journal line that merely
 * mentions an id has no authority over it: the first version of this gate keyed on a mention and let one
 * `[auto] … "consistent with D-01" …` line demote the owner's D-01. And the inline log line `discuss --auto`
 * writes carries no D-id at all, so it can never be a source.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempProject, cleanup } = require('./helpers.cjs');
const { evaluateDecisionCoveragePlan } = require('../gsd-core/bin/lib/gate-decision-coverage-plan.cjs');

const PHASE = '.planning/phases/01-x';
const CTX = `${PHASE}/01-CONTEXT.md`;

function write(dir, rel, content) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const PLAN = (body) => `---\nphase: 01\nplan: 01\n---\n<objective>\n${body}\n</objective>\n`;

function context(bullets, after = []) {
  return [
    '# Phase 1: X - Context',
    '',
    '<decisions>',
    '## Implementation Decisions',
    '',
    ...bullets,
    '',
    '</decisions>',
    ...after,
    '',
  ].join('\n');
}

// The log line exactly as modes/auto.md writes it: no D-id.
const AUTO_LOG = '[auto] Layout — Q: "Which layout?" → Selected: "List" (recommended default)';

describe('decision-coverage-plan and the [auto] default label', () => {
  let dir;
  beforeEach(() => { dir = createTempProject(); });
  afterEach(() => cleanup(dir));

  function run() {
    return evaluateDecisionCoveragePlan({ projectDir: dir, args: [PHASE, '--context', CTX] });
  }

  test('a decision whose own bullet carries the label, cited by no plan, is advisory and does not block', () => {
    write(dir, CTX, context([
      '- **D-01:** Owner chose the card layout',
      '- **D-02:** Use the staging stand [auto] (recommended default)',
    ]));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it. D-01: card layout.'));
    const r = run();
    assert.equal(r.block, false);
    assert.equal(r.payload.passed, true);
    assert.deepEqual(r.payload.uncovered, []);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-02']);
    assert.match(r.payload.message, /Not blocking: D-02 is an unconfirmed \[auto\] default/);
  });

  test('a line that only MENTIONS an id does not demote the owner decision it names (WR-N1)', () => {
    write(dir, CTX, context(
      ['- **D-01:** Owner chose the card layout'],
      ['', '[auto] Layout — Q: "Which?" → Selected: "list, consistent with D-01" (recommended default)'],
    ));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01']);
    assert.equal('advisory' in r.payload, false);
  });

  test('one journal line naming D-01 D-02 D-03 weakens none of them (WR-N1)', () => {
    write(dir, CTX, context(
      ['- **D-01:** Card layout', '- **D-02:** Dark theme', '- **D-03:** Weekly digest'],
      ['', '[auto] Misc — Q: "x" → Selected: "see D-01 D-02 D-03" (recommended default)'],
    ));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01', 'D-02', 'D-03']);
  });

  test('the inline log line auto mode writes (no D-id) is not a source, so an unlabelled decision still blocks (WR-N2)', () => {
    write(dir, CTX, context(['- **D-01:** List layout'], ['', AUTO_LOG]));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01']);
  });

  test('end to end on the real auto-mode output with the write_context rule: bullet labelled, log line present', () => {
    write(dir, CTX, context(
      ['- **D-01:** Owner chose the card layout', '- **D-02:** List layout [auto] (recommended default)'],
      ['', AUTO_LOG],
    ));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it. D-01 card layout.'));
    const r = run();
    assert.equal(r.block, false);
    assert.equal(r.payload.passed, true);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-02']);
    assert.deepEqual(r.payload.uncovered, []);
  });

  test('a label in the middle of the decision text is prose, not the marker, and weakens nothing (IN-R1)', () => {
    write(dir, CTX, context(['- **D-01:** Owner chose X [auto] (recommended default) because the card layout reads well']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01']);
    assert.equal('advisory' in r.payload, false);
  });

  test('a label on a continuation line is not the decision bullet and weakens nothing (IN-R1)', () => {
    write(dir, CTX, context(['- **D-01:** Owner chose the card layout', '  and the dark theme [auto] (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01']);
  });

  test('trailing whitespace after the label still counts, and an em-dash titled bullet is read too (IN-R1)', () => {
    write(dir, CTX, context(['- **D-01:** Staging stand [auto] (recommended default)   ', '- **D-02 — Theme** Dark [auto] (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, false);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-01', 'D-02']);
  });

  test('an unlabelled decision nobody cites still blocks next to a labelled one', () => {
    write(dir, CTX, context(['- **D-01:** Card layout', '- **D-02:** Staging [auto] (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('Build it.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01']);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-02']);
  });

  test('a labelled decision the plan does cite counts as covered, with no advisory key', () => {
    write(dir, CTX, context(['- **D-01:** Card layout', '- **D-02:** Staging [auto] (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN('D-01 card layout. D-02 staging stand.'));
    const r = run();
    assert.equal(r.payload.passed, true);
    assert.equal(r.payload.covered, 2);
    assert.equal('advisory' in r.payload, false);
  });
});
