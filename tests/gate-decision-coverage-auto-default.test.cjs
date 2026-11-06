'use strict';

/**
 * `check decision-coverage-plan` does not block on an unconfirmed `discuss --auto` default (WR-07 / I3).
 *
 * The plan-checker (Dimension 7) treats a decision labelled `[auto] … (recommended default)` as Claude's
 * Discretion, but the blocking gate counted every D-NN as mandatory and knew nothing of the label, so a plan
 * that departed from such a default was blocked by the gate the checker had just excused. The gate now reports
 * those decisions as `advisory`, never in `uncovered`.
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

const PLAN = '---\nphase: 01\nplan: 01\n---\n<objective>\nBuild the thing.\n</objective>\n';

function context(extra) {
  return [
    '# Phase 1: X - Context',
    '',
    '<decisions>',
    '## Implementation Decisions',
    '',
    '- **D-01:** Owner chose the card layout',
    '- **D-02:** Use the staging stand instead of prod',
    '',
    '</decisions>',
    ...extra,
    '',
  ].join('\n');
}

describe('decision-coverage-plan and the [auto] default label', () => {
  let dir;
  beforeEach(() => { dir = createTempProject(); });
  afterEach(() => cleanup(dir));

  function run() {
    return evaluateDecisionCoveragePlan({ projectDir: dir, args: [PHASE, '--context', CTX] });
  }

  test('a labelled decision no plan cites is advisory, not a block', () => {
    write(dir, CTX, context(['', '[auto] Env — Q: "where to deploy?" → Selected: "D-02 staging stand" (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN.replace('Build the thing.', 'Build the thing. D-01: card layout.'));
    const r = run();
    assert.equal(r.block, false);
    assert.equal(r.payload.passed, true);
    assert.deepEqual(r.payload.uncovered, []);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-02']);
    assert.match(r.payload.message, /Not blocking: D-02 is an unconfirmed \[auto\] default/);
  });

  test('the label may sit on the decision bullet itself', () => {
    write(dir, CTX, context([]).replace('Use the staging stand instead of prod', 'Use the staging stand [auto] pick (recommended default)'));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN.replace('Build the thing.', 'D-01 card layout.'));
    const r = run();
    assert.equal(r.payload.passed, true);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-02']);
  });

  test('an unlabelled decision no plan cites still blocks, whatever its neighbour carries', () => {
    write(dir, CTX, context(['', '[auto] Env — Q: "where?" → Selected: "D-02 staging" (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN);
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-01']);
    assert.deepEqual(r.payload.advisory.map((d) => d.id), ['D-02']);
  });

  test('a labelled line naming D-021 does not excuse D-02 (id boundary)', () => {
    write(dir, CTX, context(['', '[auto] Env — Q: "x" → Selected: "D-021 other" (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN.replace('Build the thing.', 'D-01 card layout.'));
    const r = run();
    assert.equal(r.block, true);
    assert.deepEqual(r.payload.uncovered.map((d) => d.id), ['D-02']);
  });

  test('a labelled decision the plan does cite counts as covered, with no advisory key', () => {
    write(dir, CTX, context(['', '[auto] Env — Q: "x" → Selected: "D-02 staging" (recommended default)']));
    write(dir, `${PHASE}/01-01-PLAN.md`, PLAN.replace('Build the thing.', 'D-01 card layout. D-02 staging stand.'));
    const r = run();
    assert.equal(r.payload.passed, true);
    assert.equal(r.payload.covered, 2);
    assert.equal('advisory' in r.payload, false);
  });
});
