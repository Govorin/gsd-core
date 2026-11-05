// allow-test-rule: source-text-is-the-product (see #1955)
// agents/gsd-verifier.md and gsd-core/templates/verification-report.md are shipped .md
// whose text IS what the runtime loads, so asserting on the text asserts the deployed
// contract (the same category tests/verifier-coincidental-reliance.test.cjs uses). The
// model's verdict is never asserted; the typed surface (`uat.classify-coverage`, the
// byte budget) is asserted by value.

'use strict';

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
    assert.match(verifier, /human_verification: # Only if status: human_needed\n  - class: device \| owner-decision/);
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
