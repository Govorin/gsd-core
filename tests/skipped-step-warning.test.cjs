'use strict';

/**
 * F10 (November 2026 review, V8): `phase complete` already names a verify:post
 * audit that declared `onError: "halt"` and never ran (#4972). A step declared
 * `onError: "skip"` — ui-review on verify:post — stayed silent, so a phase with
 * a UI-SPEC.md closed with no UI review and `warnings: []` (LG-L21/L22/L30:
 * ui-review was active, the orchestrator ran only code-review and the verifier).
 * The warning is advisory and never blocks the close.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');

function writeFixture(tmpDir, { config } = {}) {
  const planningDir = path.join(tmpDir, '.planning');
  const phase1Dir = path.join(planningDir, 'phases', '01-foundation');
  fs.mkdirSync(phase1Dir, { recursive: true });
  fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), [
    '# Roadmap', '', '- [ ] Phase 1: Foundation', '', '### Phase 1: Foundation', '**Goal:** Setup',
    '**Plans:** 1 plans', '', '## Progress', '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |', '',
  ].join('\n'));
  fs.writeFileSync(path.join(planningDir, 'STATE.md'), [
    '# State', '', '**Current Phase:** 01', '**Current Phase Name:** Foundation',
    '**Status:** In progress', '**Current Plan:** 01-01', '**Last Activity:** 2025-01-01',
    '**Last Activity Description:** Working on phase 1', '',
  ].join('\n'));
  fs.writeFileSync(path.join(phase1Dir, '01-01-PLAN.md'), '# Plan\n');
  fs.writeFileSync(path.join(phase1Dir, '01-01-SUMMARY.md'), '# Summary\n');
  fs.writeFileSync(path.join(phase1Dir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
  if (config) fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify(config));
  return phase1Dir;
}

const uiWarnings = (parsed) => (parsed.warnings || []).filter((w) => /UI-REVIEW\.md/.test(w));

describe('phase complete names an optional verify:post step that did not run (F10)', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function complete() {
    const r = runGsdTools(['phase', 'complete', '1'], tmpDir);
    assert.equal(r.success, true, r.error);
    return JSON.parse(r.output);
  }

  test('a phase with a UI-SPEC.md and no UI-REVIEW.md gets one advisory line; the close is not refused', () => {
    const dir = writeFixture(tmpDir);
    fs.writeFileSync(path.join(dir, '01-UI-SPEC.md'), '# UI contract\n');
    const parsed = complete();
    const w = uiWarnings(parsed);
    assert.equal(w.length, 1, JSON.stringify(parsed.warnings));
    assert.match(w[0], /optional \(onError: skip\) and did not run/);
    assert.equal(parsed.completed_phase, '1');
    assert.equal(parsed.has_warnings, true);
  });

  test('a UI-REVIEW.md on disk (any status) silences it', () => {
    const dir = writeFixture(tmpDir);
    fs.writeFileSync(path.join(dir, '01-UI-SPEC.md'), '# UI contract\n');
    fs.writeFileSync(path.join(dir, '01-UI-REVIEW.md'), '---\nstatus: draft\n---\n# Review\n');
    assert.deepEqual(uiWarnings(complete()), [], 'a skip step has no draft check: that belongs to the halt audits');
  });

  test('a backend phase with no UI-SPEC.md is not a skipped UI review (the step consumes UI-SPEC.md)', () => {
    writeFixture(tmpDir);
    assert.deepEqual(uiWarnings(complete()), []);
  });

  test('switching the capability off silences it', () => {
    const dir = writeFixture(tmpDir, { config: { workflow: { ui_review: false } } });
    fs.writeFileSync(path.join(dir, '01-UI-SPEC.md'), '# UI contract\n');
    assert.deepEqual(uiWarnings(complete()), []);
  });
});
