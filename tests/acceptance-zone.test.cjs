'use strict';

// allow-test-rule: source-text-is-the-product
// Reads shipped .md prompt surfaces whose exact text is what a model loads.

/**
 * F6 (November 2026 usage review): the acceptance zone. The questions "what is needed first",
 * "which external accesses the checks stand on" and "method / environment / access of each
 * criterion" are asked at new-project, new-milestone, spec-phase and discuss — and each surface
 * points at the one reference that says what the three answers are.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', 'gsd-core');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf-8');

const REFERENCE = 'references/acceptance-zone.md';

describe('acceptance zone surfaces', () => {
  test('the reference defines method, environment and access', () => {
    const text = read(REFERENCE);
    for (const word of ['Method', 'Environment', 'Access']) assert.match(text, new RegExp(`\\*\\*${word}\\*\\*`));
    assert.match(text, /`--auto`/);
  });

  test('the new-project checklist asks what is needed first and the external accesses', () => {
    const text = read('references/questioning.md');
    assert.match(text, /What is needed first/);
    assert.match(text, /external sources and accesses/);
    assert.match(text, /Six things/);
  });

  test('PROJECT.md template has Environments and External access constraint types', () => {
    const text = read('templates/project.md');
    assert.match(text, /Environments \(prod/);
    assert.match(text, /External access \(/);
  });

  for (const rel of ['workflows/spec-phase.md', 'workflows/discuss-phase.md', 'workflows/new-milestone.md', 'references/questioning.md']) {
    test(`${rel} points at the reference`, () => {
      assert.ok(read(rel).includes('references/acceptance-zone.md'));
    });
  }

  test('discuss makes Acceptance an area when no SPEC.md locks it, and --auto never defaults it', () => {
    const text = read('workflows/discuss-phase.md');
    assert.match(text, /If `spec_loaded` is false, add an "Acceptance" area in every mode/);
    assert.match(text, /`--auto` never defaults it/);
  });

  test('spec-phase scores method, environment and access in the Acceptance dimension', () => {
    assert.match(read('workflows/spec-phase.md'), /method, environment, access/);
  });
});
