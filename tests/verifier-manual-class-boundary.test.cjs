'use strict';

// agents/gsd-verifier.md and gsd-core/templates/verification-report.md are shipped .md whose
// text IS what the runtime loads, so asserting on it asserts the deployed contract (the model's
// verdict is never asserted). `uat.classify-coverage`'s reason vocabulary and the byte budget
// are asserted by value.

/**
 * November 2026 review, S2 + S3 (verify):
 *
 *   S2 — every manual item the verifier lists is classified `automatable | device |
 *   owner-decision`; `automatable` is a gap of the phase (`gaps_found`, then
 *   `plan-phase --gaps`), not a manual check. "Always needs human: Visual appearance, …"
 *   sent every layout, flow and metric-name check to the owner (PG-L23: a 12-plan
 *   "auto-acceptance" phase was the owner doing this by hand; TM-L19, LG-L30).
 *
 *   S3 — a literal one side emits and another reads (error code, status, header, metric
 *   name, env var, route) is checked at the producer; a mismatch is FAILED (GYL-L27/30/35/44,
 *   TM-L07/L19, LG-L01).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { lfByteCount } = require('../scripts/workflow-size.cjs');
const { PRESENT_REASON } = require('../gsd-core/bin/lib/coverage.cjs');

const ROOT = path.join(__dirname, '..');
const VERIFIER = path.join(ROOT, 'agents', 'gsd-verifier.md');
const verifier = fs.readFileSync(VERIFIER, 'utf-8');
const template = fs.readFileSync(path.join(ROOT, 'gsd-core', 'templates', 'verification-report.md'), 'utf-8');

const section = (text, heading, nextHeading) => {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `${heading} is missing`);
  const end = text.indexOf(nextHeading, start + heading.length);
  assert.notEqual(end, -1, `${nextHeading} is missing after ${heading}`);
  return text.slice(start, end);
};

describe('S2: Step 8 classifies every manual candidate', () => {
  const step8 = section(verifier, '## Step 8:', '## Step 9:');

  test('the three classes are defined, and only device / owner-decision are human items', () => {
    for (const cls of ['automatable', 'device', 'owner-decision']) {
      assert.match(step8, new RegExp(`\`${cls}\``), cls);
    }
    assert.match(step8, /Only `device` and `owner-decision` are human items/);
    assert.match(step8, /Never manual: run it, or record a gap \(`gaps_found`/);
  });

  test('the blanket "always needs human" list is gone: layout, flow and error text are automatable', () => {
    assert.doesNotMatch(verifier, /Always needs human/);
    assert.doesNotMatch(verifier, /performance feel, error message clarity/);
    assert.match(step8, /layout, a metric name on `\/metrics`, a user flow, error text/);
  });

  test('it reuses uat.classify-coverage: every reason it can answer is mapped, and the verb exists', () => {
    assert.match(step8, /gsd_run query uat\.classify-coverage --summary/);
    assert.match(step8, /`auto_passed\[\]` is covered/);
    assert.match(step8, /`present\[\]` with `reason: human_judgment` is human, any other `reason` is `automatable`/);
    assert.deepEqual(
      Object.values(PRESENT_REASON).sort(),
      ['human_judgment', 'no_verification', 'validation_failed', 'verification_not_passing'],
      'the verifier text names human_judgment; the other reasons it folds into automatable must still be exactly these',
    );
  });

  test('a classified item is spelled in the report: `class` on the frontmatter entry and in the body format', () => {
    assert.match(verifier, /human_verification: # Only if status: human_needed\n {2}- class: device \| owner-decision/);
    assert.match(step8, /\*\*Class:\*\* device \| owner-decision/);
    assert.match(template, /\*\*Class:\*\* device \| owner-decision/);
  });

  test('Step 9 rule 1: an automatable check is a gap, so it can never leave a phase passed or human_needed', () => {
    const step9 = section(verifier, '## Step 9:', '## Step 9b:');
    assert.match(step9, /1\. IF any truth FAILED[^\n]*`automatable` check \(Step 8\) found:\n\s+→ \*\*status: gaps_found\*\*/);
  });

  test('the server rule no longer parks every unrunnable check as manual', () => {
    assert.doesNotMatch(verifier, /Do not start servers or services/);
    assert.match(verifier, /a check that cannot run here is classified in Step 8, never skipped silently/);
    assert.match(verifier, /\? SKIP: Can't run here — classify it in Step 8/);
  });
});

describe('S3: Step 5b checks boundary literals at the producer', () => {
  const step5b = section(verifier, '## Step 5b:', '## Step 6:');

  test('it sits between wiring (Step 5) and requirements coverage (Step 6)', () => {
    assert.ok(verifier.indexOf('## Step 5:') < verifier.indexOf('## Step 5b:'));
    assert.ok(verifier.indexOf('## Step 5b:') < verifier.indexOf('## Step 6:'));
  });

  test('it names the literal kinds the leaks were made of', () => {
    for (const kind of ['error code', 'HTTP status', 'header', 'metric name', 'env var', 'route', 'enum value', 'OpenAPI field']) {
      assert.ok(step5b.includes(kind), kind);
    }
    assert.match(step5b, /contract docs included/);
  });

  test('the producer is the source of truth, with prefixes and config applied; a mismatch is FAILED', () => {
    assert.match(step5b, /check the PRODUCER: grep the emitter with prefixes and config applied/);
    assert.match(step5b, /`ALREADY_EXISTS` vs `APPLICATION_ALREADY_EXISTS`\) is FAILED \(`gaps_found`\)/);
  });

  test('it is on the success checklist', () => {
    assert.match(verifier, /boundary literals checked at the producer \(Step 5b\)/);
  });
});

describe('the agent stays inside its byte budget by cutting text, not by raising the cap', () => {
  const LARGE_CAP = 49152;

  test('gsd-verifier.md is below the LARGE hard cap with headroom (it had 43 bytes before this change)', () => {
    const bytes = lfByteCount(VERIFIER);
    assert.ok(bytes <= LARGE_CAP, `${bytes} bytes exceeds the ${LARGE_CAP} cap`);
    assert.ok(LARGE_CAP - bytes >= 43, `headroom ${LARGE_CAP - bytes} is below the 43 bytes it had before; cut text, do not spend the margin`);
  });
});

describe('WR-03: the defaults that keep the classification from looping or dropping items', () => {
  const step8 = section(verifier, '## Step 8:', '## Step 9:');

  test('a visual check with no startable server is device; behavior-unverified without a test stays human_needed; a bad class is owner-decision', () => {
    assert.match(step8, /a visual check with no startable server is `device`/);
    assert.match(step8, /a behavior-unverified truth with no test stays `human_needed`/);
    assert.match(step8, /a missing or invalid `class` reads `owner-decision`/);
    // consistent with the Step 9 rule it must not contradict
    assert.match(verifier, /On its own it routes to human_needed/);
  });

  test('the verifier stamps its report, and the owner judges stamped reports', () => {
    assert.match(verifier, /^verifier_schema: 2 {3}# verifier stamp$/m);
    const { VERIFIER_SCHEMA_KEY, CURRENT_VERIFIER_SCHEMA } = require('../gsd-core/bin/lib/verification.cjs');
    assert.equal(`${VERIFIER_SCHEMA_KEY}: ${CURRENT_VERIFIER_SCHEMA}`, 'verifier_schema: 2');
  });

  test('Step 5b says when to skip', () => {
    assert.match(section(verifier, '## Step 5b:', '## Step 6:'), /Skip when the phase emits or consumes no such literal/);
  });

  test('an item with a missing or invalid class is still listed for the owner (audit-uat), never dropped', () => {
    const { parseVerificationItems } = require('../gsd-core/bin/lib/uat.cjs');
    const report = (entries) => ['---', 'status: human_needed', 'human_verification:', ...entries, '---', ''].join('\n');
    const items = parseVerificationItems(report([
      '  - class: device', '    test: "has a class"',
      '  - test: "has none"',
      '  - class: bogus', '    test: "has an invalid one"',
    ]), 'human_needed', 'x.md');
    assert.equal(items.length, 3);
    assert.deepEqual(items.map((i) => i.test), [1, 2, 3]);
  });

  test('the reference no longer points at the deleted always/uncertain lists', () => {
    const gates = fs.readFileSync(path.join(ROOT, 'gsd-core', 'references', 'verifier-phase-gates.md'), 'utf-8');
    assert.doesNotMatch(gates, /always\/uncertain lists/);
    assert.match(gates, /`device` and `owner-decision` go to the owner, an `automatable` check is a gap/);
  });
});
