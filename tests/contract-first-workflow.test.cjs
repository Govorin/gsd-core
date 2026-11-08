'use strict';

// The workflow and reference markdown IS the product a model loads (source-text-is-the-product): these tests
// assert the steps are there, in order, and that every state and verb the text names is one the CLI really has.

/**
 * Contract-first in the workflows (F1, D5): the manual path and autonomous pass the same points.
 *
 *   plan-phase 7.85      follows `verify contract-need` until none/done, between the pattern mapper and the planner
 *   execute-phase        runs the contract plan as wave 0 and stops after it (partial-wave), never verifying a phase
 *                        whose other plans are not written
 *   autonomous           reaches both through the Skill calls; its own step only reads where plan-phase stopped,
 *                        defers an external contract to the owner list and never asks
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { CONTRACT_STATE } = require('../gsd-core/bin/lib/contract-first.cjs');
const { VERIFY_COMMAND_ALIASES } = require('../gsd-core/bin/lib/command-aliases.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const planPhase = read('gsd-core', 'workflows', 'plan-phase.md');
const autonomous = read('gsd-core', 'workflows', 'autonomous.md');
const partialWave = read('gsd-core', 'workflows', 'execute-phase', 'steps', 'partial-wave.md');
const contractWait = read('gsd-core', 'workflows', 'autonomous', 'steps', 'contract-wait.md');
const reference = read('gsd-core', 'references', 'contract-first.md');
const manifest = JSON.parse(read('gsd-core', 'workflows', 'section-manifest.json'));

const sectionAt = (text, heading) => {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `${heading} exists`);
  const next = text.indexOf('\n## ', start + heading.length);
  return text.slice(start, next === -1 ? undefined : next);
};

describe('plan-phase runs the contract wave by itself', () => {
  test('7.85 sits between the pattern mapper (7.8) and the planner (8) and hands over to the reference', () => {
    const order = ['## 7.8. Spawn gsd-pattern-mapper', '## 7.85. Contract Wave', '## 7.9. Regenerate API-SURFACE', '## 8. Spawn gsd-planner'].map((h) => planPhase.indexOf(h));
    assert.ok(order.every((i) => i !== -1), 'all four sections exist');
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'in this order');
    const body = sectionAt(planPhase, '## 7.85. Contract Wave');
    assert.match(body, /active `contract-first` step hook/);
    assert.match(body, /references\/contract-first\.md/);
    assert.ok(Buffer.byteLength(body, 'utf8') < 300, 'plan-phase is near its size ceiling: the loop lives in the reference');
  });

  test('the loop that section runs reads the CLI state, skips replanning, and ends an external contract under autonomous', () => {
    assert.match(reference, /verify contract-need --phase "\$\{PHASE_NUMBER\}" --raw/);
    assert.match(reference, /Skip the loop on `--gaps` and `--reviews`/);
    assert.match(reference, /CONTRACT AWAITING OWNER/);
  });
});

describe('execute-phase stops after the contract wave', () => {
  test('partial-wave does not verify or complete a phase whose contract is not done', () => {
    assert.match(partialWave, /type: contract/);
    assert.match(partialWave, /verify contract-need --phase "\$\{PHASE_NUMBER\}" --raw/);
    assert.match(partialWave, /Do not verify or complete the phase/);
    // The guard comes before the branch that continues into verification.
    assert.ok(partialWave.indexOf('Contract wave (contract-first)') < partialWave.indexOf('**If no incomplete plans remain after the selected wave finishes:**'));
  });
});

describe('autonomous reaches the same points and only adds the wait', () => {
  test('it runs the manual workflows as skills, so plan:pre and execute:wave:post are not re-rendered by it', () => {
    assert.match(autonomous, /Skill\(skill="gsd-plan-phase"/);
    assert.match(autonomous, /Skill\(skill="gsd-execute-phase"/);
    assert.doesNotMatch(autonomous, /loop render-hooks plan:pre/);
    assert.doesNotMatch(autonomous, /loop render-hooks execute:wave:post/);
  });

  test('the contract-wait section is read after plan and before execute, and is in the section manifest', () => {
    const at = autonomous.indexOf('id="contract-wait"');
    assert.ok(autonomous.indexOf('**3b. Plan**') < at && at < autonomous.indexOf('**3c. Execute**'));
    const entry = manifest.workflows.autonomous.find((s) => s.id === 'contract-wait');
    assert.deepEqual(entry && [entry.when, entry.read], ['always', 'gsd-core/workflows/autonomous/steps/contract-wait.md']);
  });

  test('the step never asks: it defers an external contract to the owner list and goes on', () => {
    assert.match(contractWait, /never asks a question/);
    assert.match(contractWait, /waiting_for_owner/);
    assert.match(contractWait, /## Deferred Items/);
    assert.match(contractWait, /proceed to iterate/);
    assert.doesNotMatch(contractWait, /AskUserQuestion/);
  });
});

describe('the reference names only states and verbs the CLI has', () => {
  test('every state of the machine has a row, and no row names a state the CLI lacks', () => {
    const rows = [...reference.matchAll(/^\| `([a-z]+)` \|/gm)].map((m) => m[1]);
    const states = Object.values(CONTRACT_STATE);
    assert.deepEqual(rows.sort(), states.sort());
  });

  test('every `verify contract-*` verb it names is a registered verify command', () => {
    const named = new Set([...reference.matchAll(/verify (contract-[a-z]+)/g)].map((m) => m[1]));
    const registered = new Set(VERIFY_COMMAND_ALIASES.map((a) => a.subcommand));
    assert.ok(named.size >= 3);
    for (const verb of named) assert.ok(registered.has(verb), `${verb} is registered`);
  });

  test('the autonomous decision rules match the CLI: an external contract is never decided by the pipeline', () => {
    assert.match(reference, /`class: external`: do not decide \(`--by agent` is refused\)/);
    assert.match(reference, /label, not the owner's decision/);
  });
});
