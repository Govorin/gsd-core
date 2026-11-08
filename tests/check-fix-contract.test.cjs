'use strict';

/**
 * Contract: every gate that can block says what to DO (src/gate-fix-hints.cts).
 *
 * A gate's `message` says what is wrong. Without a stated remedy the blocked agent picks the
 * cheapest one: delete the check, narrow its scope, accept the risk. So each `check` verb has a
 * `fix`, one sentence naming the action, and the router adds it to a blocking payload that names
 * none of its own. What is pinned:
 *
 *   - the registry covers every verb that can reach a blocked step: the mn gates, the router's own
 *     verbs (the list its "Unknown check subcommand" error enumerates) and every `check.query` a
 *     capability registers. A new gate without a fix FAILS here;
 *   - the registry holds no stale entry for a verb that no longer exists;
 *   - `attachGateFix` touches a blocking verdict only (pass, advisory and non-blocking verdicts are
 *     returned as the same object), appends `fix` last, and never overrides a gate's own `fix`;
 *   - end to end, a real blocking gate prints `fix` and a passing one does not.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const hints = require('../gsd-core/bin/lib/gate-fix-hints.cjs');
const verdict = require('../gsd-core/bin/lib/gate-verdict.cjs');
const mnDispatch = require('../gsd-core/bin/lib/gate-mn-dispatch.cjs');
const registry = require('../gsd-core/bin/lib/capability-registry.cjs');

/** The verbs the router's own switch dispatches, from the list its unknown-verb error enumerates. */
function routerVerbs() {
  const r = runGsdTools(['check', 'no-such-verb'], process.cwd());
  const text = `${r.error ?? ''}\n${r.output ?? ''}`;
  const m = /Available: ([a-z0-9, -]+)/.exec(text);
  assert.ok(m, `the router's unknown-verb error must enumerate its verbs; got: ${text.slice(0, 200)}`);
  return m[1].split(',').map((v) => v.trim()).filter(Boolean);
}

/** Every `check.query` a capability registers at any loop point, dotted form normalised to the verb. */
function registeredQueries() {
  const out = new Set();
  for (const point of Object.values(registry.byLoopPoint)) {
    for (const gate of point.gates ?? []) {
      const query = gate.check?.query;
      if (typeof query === 'string') out.add(query.replace(/\./g, '-'));
    }
  }
  return [...out];
}

describe('every gate verb has a fix', () => {
  const mn = mnDispatch.listMnCheckVerbs();
  const router = routerVerbs();
  const queries = registeredQueries();

  test('the three verb sources are not empty (a vacuous walk proves nothing)', () => {
    assert.ok(mn.length >= 18, `mn verbs: ${mn.length}`);
    assert.ok(router.length >= 19, `router verbs: ${router.length}`);
    assert.ok(queries.length >= 5, `registered queries: ${queries.length}`);
  });

  test('each verb of the mn table, the router and the capability registry has a one-sentence fix', () => {
    const missing = [];
    for (const verb of new Set([...mn, ...router, ...queries])) {
      const fix = hints.gateFixFor(verb);
      if (fix === null || fix.trim() === '' || !/\.$/.test(fix) || fix.trim().split(/\s+/).length < 5) missing.push(verb);
    }
    assert.deepEqual(missing, [], `gate verbs with no usable fix in src/gate-fix-hints.cts: ${missing.join(', ')}`);
  });

  test('the registry has no entry for a verb that does not exist', () => {
    const real = new Set([...mn, ...router, ...queries]);
    const stale = Object.keys(hints.GATE_FIX).filter((verb) => !real.has(verb));
    assert.deepEqual(stale, []);
  });
});

describe('attachGateFix', () => {
  const block = verdict.gateVerdict('block', true, { status: 'finding', message: 'x' });

  test('a blocking verdict gains the verb fix, appended after its own keys', () => {
    const out = hints.attachGateFix('mn-blast-radius', block);
    assert.deepEqual(Object.keys(out.payload), ['status', 'message', 'fix']);
    assert.equal(out.payload.fix, hints.GATE_FIX['mn-blast-radius']);
    assert.equal(out.block, true);
  });

  test('a gate that names its own fix keeps it', () => {
    const own = verdict.gateVerdict('block', true, { message: 'x', fix: 'Do this exact thing.' });
    assert.equal(hints.attachGateFix('mn-blast-radius', own).payload.fix, 'Do this exact thing.');
  });

  test('pass, advisory and non-blocking verdicts are returned as the same object', () => {
    for (const v of [verdict.gateVerdict('pass', false, { a: 1 }), verdict.gateVerdict('advisory', false, { a: 1 }), verdict.gateVerdict('block', false, { a: 1 })]) {
      assert.equal(hints.attachGateFix('mn-blast-radius', v), v);
    }
  });

  test('an unreadable verdict that blocks is judged blocked; a usage failure and an unknown verb are untouched', () => {
    const unreadable = verdict.gateUnreadable(true, { message: 'could not read' });
    const out = hints.attachGateFix('mn-clean-state', unreadable);
    assert.equal(out.outcome, 'unreadable');
    assert.equal(out.payload.fix, hints.GATE_FIX['mn-clean-state']);
    const usage = verdict.gateUsageFailure('usage', 'bad');
    assert.equal(hints.attachGateFix('mn-blast-radius', usage), usage);
    assert.equal(hints.attachGateFix('no-such-gate', block), block);
  });
});

describe('end to end', () => {
  let dir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-fix-contract-');
    fs.mkdirSync(path.join(dir, '.planning', 'phases', '01-x'), { recursive: true });
  });
  afterEach(() => cleanup(dir));

  test('a blocked gate prints its fix; the same gate passing prints none', () => {
    // No PLAN.md in the phase: mn-blast-radius has nothing to compare against and blocks.
    const blocked = runGsdTools(['check', 'mn-blast-radius', '1'], dir);
    assert.equal(blocked.exitCode, 0, blocked.error);
    const payload = JSON.parse(blocked.output);
    assert.equal(payload.block ?? true, true);
    assert.equal(payload.fix, hints.GATE_FIX['mn-blast-radius']);

    const passed = runGsdTools(['check', 'auto-mode'], dir);
    assert.equal(passed.exitCode, 0, passed.error);
    assert.equal('fix' in JSON.parse(passed.output), false);
  });
});
