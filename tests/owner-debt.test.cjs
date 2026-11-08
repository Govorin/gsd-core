'use strict';

/**
 * `audit-uat` summary.owner_debt (S4 / V5 of the November 2026 usage review): the one line
 * autonomous prints at the start and end of every phase — what waits on the owner — without
 * asking and without stopping the run (D1: phases are not blocked; the milestone close is).
 *
 * Items come from VERIFICATION `human_verification:` entries and open UAT rows of the current
 * milestone. An entry's `class:` says who closes it: `automatable` is its phase's own gap, `device`
 * and `owner-decision` are the owner's; an entry with no class is the owner's (the conservative
 * reading, and the shape every report written before the classes existed has).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { cleanup, createTempProject, runGsdTools } = require('./helpers.cjs');
const { writeFiles } = require('./helpers/mn-gate-fixture.cjs');

function entries(classes) {
  return classes.map((cls, i) => `  - test: "check ${i + 1}"\n    expected: "works"${cls === null ? '' : `\n    class: ${cls}`}`).join('\n');
}

function verification(classes, status = 'human_needed') {
  return `---\nphase: 01\nstatus: ${status}\nhuman_verification:\n${entries(classes)}\n---\n\n# Verification\n`;
}

describe('audit-uat owner_debt', () => {
  let dir;
  beforeEach(() => { dir = createTempProject('gsd-owner-debt-'); });
  afterEach(() => cleanup(dir));

  const phase = (name, files) => writeFiles(path.join(dir, '.planning', 'phases', name), files);
  const debt = () => {
    const r = runGsdTools(['audit-uat'], dir);
    assert.equal(r.success, true, r.error);
    return JSON.parse(r.output).summary.owner_debt;
  };

  test('no human items: nothing waits and there is no line (boundary 0)', () => {
    phase('01-a', { '01-VERIFICATION.md': '---\nphase: 01\nstatus: passed\n---\n\n# V\n' });
    assert.deepEqual(debt(), { items: 0, minutes: 0, by_class: { device: 0, 'owner-decision': 0, unclassified: 0 }, automatable: 0, contracts: 0, health: 0, line: null });
  });

  test('one unclassified item (a report written before the classes existed): 1 item, 3 min (boundary 1)', () => {
    phase('01-a', { '01-VERIFICATION.md': verification([null]) });
    const d = debt();
    assert.equal(d.items, 1);
    assert.equal(d.minutes, 3);
    assert.equal(d.line, '1 item waiting on you (~3 min)');
  });

  test('two items (boundary 2): the line pluralises', () => {
    phase('01-a', { '01-VERIFICATION.md': verification([null, null]) });
    assert.equal(debt().line, '2 items waiting on you (~6 min)');
  });

  test('device costs 5 min, owner-decision 2, unclassified 3', () => {
    phase('01-a', { '01-VERIFICATION.md': verification(['device', 'owner-decision', null]) });
    const d = debt();
    assert.deepEqual(d.by_class, { device: 1, 'owner-decision': 1, unclassified: 1 });
    assert.equal(d.items, 3);
    assert.equal(d.minutes, 10);
  });

  test('an automatable item is its phase\'s gap, not the owner\'s: counted apart, never in the minutes', () => {
    phase('01-a', { '01-VERIFICATION.md': verification(['automatable', 'device']) });
    const d = debt();
    assert.equal(d.items, 1);
    assert.equal(d.automatable, 1);
    assert.equal(d.minutes, 5);
    assert.equal(d.line, '1 item waiting on you (~5 min); 1 more are phase gaps, not yours');
  });

  test('only automatable items: nothing waits on the owner', () => {
    phase('01-a', { '01-VERIFICATION.md': verification(['automatable', 'automatable']) });
    const d = debt();
    assert.equal(d.items, 0);
    assert.equal(d.line, null);
    assert.equal(d.automatable, 2);
  });

  test('an unknown class is read as the owner\'s, not dropped', () => {
    phase('01-a', { '01-VERIFICATION.md': verification(['whenever']) });
    assert.equal(debt().by_class.unclassified, 1);
  });

  test('items add up across phases', () => {
    phase('01-a', { '01-VERIFICATION.md': verification(['device']) });
    phase('02-b', { '02-VERIFICATION.md': verification(['owner-decision', 'owner-decision']) });
    const d = debt();
    assert.equal(d.items, 3);
    assert.equal(d.minutes, 9);
  });

  test('a phase whose UAT session is complete does not count its human_needed report again', () => {
    phase('01-a', {
      '01-VERIFICATION.md': verification(['device']),
      '01-UAT.md': '---\nphase: 01\nstatus: complete\n---\n\n# UAT\n',
    });
    assert.equal(debt().items, 0);
  });

  test('a started UAT session and the human_needed report of the same phase are one set of items, not two', () => {
    phase('01-a', {
      '01-VERIFICATION.md': verification(['device', 'device']),
      '01-UAT.md': '---\nphase: 01\nstatus: testing\n---\n\n## Tests\n\n### 1. One\nexpected: works\nresult: pending\n\n### 2. Two\nexpected: works\nresult: pending\n',
    });
    const d = debt();
    assert.equal(d.items, 2);
    assert.equal(d.minutes, 6);
  });

  test('an open UAT row is the owner\'s', () => {
    phase('01-a', {
      '01-UAT.md': '---\nphase: 01\nstatus: testing\n---\n\n## Tests\n\n### 1. Login\nexpected: works\nresult: pending\n',
    });
    const d = debt();
    assert.equal(d.items, 1);
    assert.equal(d.by_class.unclassified, 1);
  });

  test('an archived milestone\'s items are not this milestone\'s debt', () => {
    const archived = path.join(dir, '.planning', 'milestones', 'v1.0-phases', '01-old');
    writeFiles(archived, { '01-VERIFICATION.md': verification(['device']) });
    phase('01-a', { '01-VERIFICATION.md': '---\nphase: 01\nstatus: passed\n---\n\n# V\n' });
    assert.equal(debt().items, 0);
  });

  test('the query form hands autonomous the line alone', () => {
    phase('01-a', { '01-VERIFICATION.md': verification(['device', null]) });
    const r = runGsdTools(['query', 'audit-uat', '--pick', 'summary.owner_debt.line'], dir);
    assert.equal(r.success, true, r.error);
    assert.equal(r.output.trim(), '2 items waiting on you (~8 min)');
  });

  test('the query form with nothing waiting prints nothing, which autonomous reads as no debt', () => {
    phase('01-a', { '01-VERIFICATION.md': '---\nphase: 01\nstatus: passed\n---\n\n# V\n' });
    const r = runGsdTools(['query', 'audit-uat', '--pick', 'summary.owner_debt.line'], dir);
    assert.equal(r.success, true, r.error);
    assert.equal(r.output.trim(), '');
  });
});
