'use strict';

/**
 * D1 (November 2026 review): a milestone closes over an open manual item only
 * when the owner deferred THAT item with a reason — not with "Acknowledge all".
 * `audit-open acknowledge` therefore refuses a `uat_gaps` / `verification_gaps`
 * acknowledgement that carries no `--reason`, and records the reason in the
 * artifact's `audit_acknowledged` marker. The suppression stays self-invalidating:
 * an item that changes after it was deferred resurfaces.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');

const REPORT = (status) => [
  '---', `status: ${status}`, 'verifier_schema: 2', 'human_verification:', '  - "open the map on a phone"', '---', '', '# Verification', '',
].join('\n');

describe('audit-open acknowledge --reason', () => {
  let tmpDir;
  let reportPath;
  beforeEach(() => {
    tmpDir = createTempProject('gsd-ack-reason-');
    const dir = path.join(tmpDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(dir, { recursive: true });
    reportPath = path.join(dir, '01-VERIFICATION.md');
  });
  afterEach(() => { cleanup(tmpDir); });

  const ack = (extra) => runGsdTools([
    'audit-open', 'acknowledge', '--category', 'verification_gaps', '--milestone', 'v1.0',
    '--phase', '01', '--file', '01-VERIFICATION.md', ...extra,
  ], tmpDir);
  const counts = () => JSON.parse(runGsdTools(['audit-open', '--json'], tmpDir).output);

  test('without --reason, or with a blank one, the acknowledgement is refused and nothing is written', () => {
    fs.writeFileSync(reportPath, REPORT('human_needed'));
    const before = fs.readFileSync(reportPath, 'utf-8');
    for (const extra of [[], ['--reason', ''], ['--reason', '   ']]) {
      const r = ack(extra);
      assert.equal(r.success, false, JSON.stringify(extra));
      assert.match(r.error, /--reason is required/);
    }
    assert.equal(fs.readFileSync(reportPath, 'utf-8'), before);
    assert.equal(counts().counts.verification_gaps, 1);
  });

  test('uat_gaps needs a reason too', () => {
    fs.writeFileSync(path.join(path.dirname(reportPath), '01-UAT.md'),
      '---\nstatus: gaps_found\n---\n# UAT\n\n## Gaps\n\n- truth: "x"\n  status: open\n');
    const r = runGsdTools(['audit-open', 'acknowledge', '--category', 'uat_gaps', '--milestone', 'v1.0', '--phase', '01', '--file', '01-UAT.md'], tmpDir);
    assert.equal(r.success, false);
    assert.match(r.error, /--reason is required/);
  });

  test('with a reason the item is suppressed and the marker records it; the verdict stays untouched', () => {
    fs.writeFileSync(reportPath, REPORT('human_needed'));
    const r = ack(['--reason', 'needs a physical device']);
    assert.ok(r.success, r.error);
    const after = fs.readFileSync(reportPath, 'utf-8');
    assert.match(after, /^status: human_needed$/m);
    assert.match(after, /audit_acknowledged:/);
    assert.match(after, /reason: needs a physical device/);
    const audit = counts();
    assert.equal(audit.counts.verification_gaps, 0);
    assert.equal(audit.acknowledged.verification_gaps, 1);
  });

  test('a passed_unattested report is acknowledged and suppressed the same way (the snapshot matches the scanner)', () => {
    fs.writeFileSync(reportPath, REPORT('passed'));
    assert.equal(counts().counts.verification_gaps, 1);
    const r = ack(['--reason', 'owner decides at close']);
    assert.ok(r.success, r.error);
    const audit = counts();
    assert.equal(audit.counts.verification_gaps, 0);
    assert.equal(audit.acknowledged.verification_gaps, 1);
  });

  test('self-invalidation: a deferred item that changes resurfaces', () => {
    fs.writeFileSync(reportPath, REPORT('human_needed'));
    assert.ok(ack(['--reason', 'device']).success);
    assert.equal(counts().counts.verification_gaps, 0);
    fs.writeFileSync(reportPath, fs.readFileSync(reportPath, 'utf-8').replace('status: human_needed', 'status: gaps_found'));
    assert.equal(counts().counts.verification_gaps, 1);
  });

  test('categories without manual items keep --reason optional', () => {
    const dir = path.join(tmpDir, '.planning', 'debug');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'investigate.md'), '---\nstatus: open\n---\nx\n');
    const r = runGsdTools(['audit-open', 'acknowledge', '--category', 'debug_sessions', '--slug', 'investigate', '--milestone', 'v1.0'], tmpDir);
    assert.ok(r.success, r.error);
  });
});

describe('the audit tells a deferral with a reason from an old one without (IN-03)', () => {
  test('acknowledged_without_reason counts the markers written before a reason was required', (t) => {
    const tmpDir = createTempProject('gsd-ack-legacy-');
    t.after(() => cleanup(tmpDir));
      const dir = path.join(tmpDir, '.planning', 'phases', '01-foo');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '01-VERIFICATION.md'),
        '---\nstatus: human_needed\nhuman_verification:\n  - "x"\naudit_acknowledged:\n  milestone: v0.9\n  at: 2026-01-01\n  status: human_needed\n---\n# V\n');
      const audit = JSON.parse(runGsdTools(['audit-open', '--json'], tmpDir).output);
      assert.equal(audit.acknowledged.verification_gaps, 1);
      assert.equal(audit.acknowledged_without_reason.verification_gaps, 1);
      const withReason = fs.readFileSync(path.join(dir, '01-VERIFICATION.md'), 'utf-8').replace('  at: 2026-01-01', '  at: 2026-01-01\n  reason: device');
      fs.writeFileSync(path.join(dir, '01-VERIFICATION.md'), withReason);
      assert.equal(JSON.parse(runGsdTools(['audit-open', '--json'], tmpDir).output).acknowledged_without_reason.verification_gaps, 0);
  });
});
