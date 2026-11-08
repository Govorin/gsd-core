'use strict';

/**
 * F6 of the November 2026 usage review: acceptance is asked where it costs one reply. The advisor
 * (`config-advise`) switches `workflow.spec_phase` on when PROJECT.md declares an `Environments`
 * or `External access` constraint — acceptance that stands on something outside the repo — and
 * `config-advise --apply` does it by itself at a phase or milestone start (D5, D6).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, createTempProject, runGsdTools } = require('./helpers.cjs');
const advise = require('../gsd-core/bin/lib/config-advise.cjs');

const project = (constraints) => `# Project\n\n## Constraints\n\n${constraints}\n`;

const specRule = (dir) => advise.adviseConfig(dir).rules.find((r) => r.rule === 'spec_phase');

describe('declaredAcceptanceConstraints', () => {
  test('reads a filled Environments and External access line, case-insensitively on the type', () => {
    const md = project('- **Environments**: stand + prod — no local\n- **external access**: Figma file, test account');
    assert.deepEqual(advise.declaredAcceptanceConstraints(md), ['Environments', 'External access']);
  });

  test('the template placeholder and other constraint types are not a declaration', () => {
    assert.deepEqual(advise.declaredAcceptanceConstraints(project('- **Environments**: [What] — [Why]')), []);
    assert.deepEqual(advise.declaredAcceptanceConstraints(project('- **Tech stack**: Node')), []);
    assert.deepEqual(advise.declaredAcceptanceConstraints(null), []);
  });
});

describe('spec_phase advice from PROJECT.md', () => {
  let dir;
  beforeEach(() => {
    dir = createTempProject('gsd-advise-acceptance-');
  });
  afterEach(() => cleanup(dir));

  test('no PROJECT.md constraint and no gaps_found phase: silent', () => {
    assert.equal(specRule(dir).fired, false);
  });

  test('a declared External access fires the rule and recommends the knob with a reason naming PROJECT.md', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'PROJECT.md'), project('- **External access**: Figma file for the design check'));
    const a = advise.adviseConfig(dir);
    const rec = a.recommendations.find((r) => r.rule === 'spec_phase');
    assert.deepEqual(rec.settings, { 'workflow.spec_phase': true });
    assert.match(rec.reason, /PROJECT\.md declares External access/);
    assert.deepEqual(specRule(dir).evidence.project_declares, ['External access']);
  });

  test('a placeholder line stays silent', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'PROJECT.md'), project('- **Environments**: [What] — [Why]'));
    assert.equal(specRule(dir).fired, false);
  });

  test('already enabled: fired but not recommended again', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'PROJECT.md'), project('- **Environments**: stand'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { spec_phase: true } }));
    const rule = specRule(dir);
    assert.equal(rule.fired, true);
    assert.equal(rule.already_enabled, true);
    assert.equal(advise.adviseConfig(dir).recommendations.some((r) => r.rule === 'spec_phase'), false);
  });
});

describe('config-advise --apply for the acceptance signal', () => {
  let dir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-advise-acceptance-apply-');
    fs.writeFileSync(path.join(dir, '.planning', 'PROJECT.md'), project('- **Environments**: stand only'));
  });
  afterEach(() => cleanup(dir));

  test('switches spec_phase on by itself, with the way back; an explicit false is remembered', () => {
    const r = runGsdTools(['config-advise', '--apply', '--json'], dir);
    assert.equal(r.success, true, r.error);
    const result = JSON.parse(r.output);
    assert.deepEqual(result.applied.map((a) => a.rule), ['spec_phase']);
    const config = () => JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'config.json'), 'utf-8'));
    assert.equal(config().workflow.spec_phase, true);

    const off = config();
    off.workflow.spec_phase = false;
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(off));
    const again = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], dir).output);
    assert.deepEqual(again.applied, []);
    assert.equal(config().workflow.spec_phase, false);
  });
});
