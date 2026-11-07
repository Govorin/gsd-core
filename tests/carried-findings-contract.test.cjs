/**
 * The planner and plan-checker read deferred findings (CR-6 / S11).
 *
 * Window reviews record their surviving findings in `.planning/WINDOWS.md` and the phase review writes
 * `<NN>-REVIEW-DISPOSITION.md`, but the planner, the checker and plan-phase never read either (0/0/0), so
 * what an earlier review promised into the next batch was lost (asgard F-01, F-02).
 *
 * This suite pins (a) the typed surface the reference reads today — `windows status` — so the reference
 * cannot drift from the CLI it instructs, and (b) the wiring: reference, planner, checker agree on the
 * `## Carried Findings` table and on severity. The line-C read command replaces step 1 of the reference
 * only; the wiring tests below are written against the table, not against the command.
 * It cannot prove a model acts on the text.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, cleanup } = require('./helpers.cjs');
const { createFixture } = require('./fixtures/index.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const REFERENCE = read('gsd-core', 'references', 'carried-findings.md');
const PLANNER = read('agents', 'gsd-planner.md');
const CHECKER = read('agents', 'gsd-plan-checker.md');
const REF_PATH = '@~/.claude/gsd-core/references/carried-findings.md';

function section(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  assert.notEqual(a, -1, `missing section start: ${startMarker}`);
  const b = text.indexOf(endMarker, a + startMarker.length);
  assert.notEqual(b, -1, `missing section end: ${endMarker}`);
  return text.slice(a, b);
}

describe('the register read the reference instructs is the real CLI surface', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.realpathSync(createFixture());
  });
  afterEach(() => cleanup(tmpDir));

  test('`windows status --raw` returns ledger.entries with status and kind, and open entries filter out fixed ones', () => {
    for (const desc of ['stub in scene.rs', 'skipped test in node.rs']) {
      const added = runGsdTools(['windows', 'append', '--kind', 'deviation', '--phase', '03', '--description', desc, '--raw'], tmpDir);
      assert.ok(added.success, `windows append failed: ${added.error}`);
    }
    const fixed = runGsdTools(['windows', 'fixed', '1', '--raw'], tmpDir);
    assert.ok(fixed.success, `windows fixed failed: ${fixed.error}`);

    const status = runGsdTools(['windows', 'status', '--raw'], tmpDir);
    assert.ok(status.success, `windows status failed: ${status.error}`);
    const body = JSON.parse(status.output);
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.ledger.entries), 'ledger.entries is the array the reference filters');
    const open = body.ledger.entries.filter((e) => e.status === 'open');
    assert.deepEqual(open.map((e) => e.description), ['skipped test in node.rs']);
    assert.equal(open[0].kind, 'deviation');
  });

  test('`windows status` prints current_milestone from the writer\'s own resolver, so entry.milestone and it always agree (WR-N3)', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n# State\n');
    const added = runGsdTools(['windows', 'append', '--kind', 'deviation', '--phase', '03', '--description', 'stub', '--raw'], tmpDir);
    assert.ok(added.success, `windows append failed: ${added.error}`);
    const body = JSON.parse(runGsdTools(['windows', 'status', '--raw'], tmpDir).output);
    assert.equal(body.current_milestone, 'v2.0');
    assert.equal(body.ledger.entries[0].milestone, body.current_milestone);
  });

  test('stamp and report share one resolver, also under GSD_WORKSTREAM (WR-R2)', (t) => {
    // The ledger is per workstream, so is its STATE.md: the milestone is read from the workstream's own directory.
    const wsDir = path.join(tmpDir, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'STATE.md'), '---\nmilestone: v3.1\n---\n# State\n');
    const priorWorkstream = process.env.GSD_WORKSTREAM;
    process.env.GSD_WORKSTREAM = 'alpha';
    t.after(() => { if (priorWorkstream === undefined) delete process.env.GSD_WORKSTREAM; else process.env.GSD_WORKSTREAM = priorWorkstream; });
    const env = { GSD_WORKSTREAM: 'alpha' };
    const added = runGsdTools(['windows', 'append', '--kind', 'deviation', '--phase', '03', '--description', 'stub', '--raw'], tmpDir, env);
    assert.ok(added.success, `windows append failed: ${added.error}`);
    const body = JSON.parse(runGsdTools(['windows', 'status', '--raw'], tmpDir, env).output);
    assert.equal(body.ledger.entries.length, 1);
    assert.equal(body.current_milestone, 'v3.1');
    assert.equal(body.current_milestone, body.ledger.entries[0].milestone);
    const { currentMilestone } = require('../gsd-core/bin/lib/broken-windows.cjs');
    assert.equal(currentMilestone(tmpDir), body.current_milestone);
  });

  test('a phase recorded as 03 and the phase 3 are one phase through the shared normaliser (WR-R2b)', () => {
    const { normalizePhaseName } = require('../gsd-core/bin/lib/phase-id.cjs');
    for (const [recorded, asked] of [['03', '3'], ['3', '03'], ['03.1', '3.1'], ['12A', '12A']]) {
      assert.equal(normalizePhaseName(recorded), normalizePhaseName(asked), `${recorded} vs ${asked}`);
    }
    assert.notEqual(normalizePhaseName('03'), normalizePhaseName('13'));
    const added = runGsdTools(['windows', 'append', '--kind', 'deviation', '--phase', '03', '--description', 'stub', '--raw'], tmpDir);
    assert.ok(added.success);
    const entry = JSON.parse(runGsdTools(['windows', 'status', '--raw'], tmpDir).output).ledger.entries[0];
    assert.equal(entry.phase, '03', 'the register stores the phase as recorded, so a string compare against "3" would miss it');
    assert.equal(normalizePhaseName(entry.phase), normalizePhaseName('3'));
  });

  test('when STATE.md has no milestone field the entry is stamped null and current_milestone is null, not a guess (WR-N3)', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State\n\n**Milestone:** v2.0\n');
    const added = runGsdTools(['windows', 'append', '--kind', 'deviation', '--phase', '03', '--description', 'stub', '--raw'], tmpDir);
    assert.ok(added.success, `windows append failed: ${added.error}`);
    const body = JSON.parse(runGsdTools(['windows', 'status', '--raw'], tmpDir).output);
    assert.equal(body.current_milestone, null);
    assert.equal(body.ledger.entries[0].milestone ?? null, null);
  });

  test('an absent ledger reads as no entries, which the reference treats as the normal case', () => {
    const status = runGsdTools(['windows', 'status', '--raw'], tmpDir);
    assert.ok(status.success, `windows status failed: ${status.error}`);
    assert.deepEqual(JSON.parse(status.output).ledger.entries, []);
  });
});

describe('the reference names both sources and the answer shape', () => {
  test('today the register is read through `windows status`; the milestone and lint-warning filters are stated (WR-05)', () => {
    assert.match(REFERENCE, /gsd_run windows status --raw/);
    assert.match(REFERENCE, /belongs to the \*\*current milestone\*\*/);
    assert.match(REFERENCE, /`kind` is not `lint-warning`/);
  });

  test('reads this phase\'s review disposition rows that are open or deferred', () => {
    assert.match(REFERENCE, /\*-REVIEW-DISPOSITION\.md/);
    assert.match(REFERENCE, /disposition is `open` or `deferred`/);
  });

  test('a plan answers with a `## Carried Findings` table: a fixing task or a reasoned deferral', () => {
    assert.match(REFERENCE, /\| Finding \| Source \| How handled \|/);
    assert.match(REFERENCE, /Every row ends in a task that fixes it, or a deferral with a reason/);
  });

  test('the line-C read command is the one replaceable step, marked as not yet on this base', () => {
    const step = section(REFERENCE, '### The read command', '## How a plan answers');
    assert.match(step, /\*\*Today\*\* \(`windows status` exists on every base\)/);
    assert.match(step, /\*\*After the register format of line C is merged\*\* \(not on this base — do not call it before\)/);
    assert.match(step, /gsd_run windows list --status open,deferred --severity critical,warning --raw/);
    assert.match(step, /Info entries stay in the register, including `deferred` ones, and are not dragged into a plan/);
    assert.match(step, /never compare it as a string: compare the two after the same\s+normalisation \(`normalizePhaseName` — zero-pad the integer part, so `3` and `03` are one phase/);
    assert.match(step, /let the command do it with `--phase <N>`/);
    assert.match(step, /severity, fingerprint, file, line, description, status, outcome, reason, milestone/);
    assert.match(step, /Nothing else in this file changes\./);
  });

  test('the milestone filter uses the writer\'s resolver and a null milestone is graded, never silently dropped (WR-N3)', () => {
    assert.match(REFERENCE, /equals the `current_milestone` that `windows status`\s+prints — the writer's own resolution/);
    assert.match(REFERENCE, /never compare against another source\s+such as `init\.milestone-op`/);
    assert.match(REFERENCE, /when `current_milestone` is null nothing can be compared, so the milestone\s+filter is not applied/);
    assert.match(REFERENCE, /\| An entry of this phase whose `milestone` is null \| INFO "milestone unknown" \|/);
  });

  test('with line C, Critical is read from the entry severity as well as from disposition rows', () => {
    assert.match(REFERENCE, /read \*\*Critical from the entry's own `severity`\*\*/);
    assert.match(REFERENCE, /Entries carry no severity, so only REVIEW-DISPOSITION rows can be\s+Critical/);
  });

  test('the table is the shape the Review Dispositions Ledger already uses, not a new format', () => {
    assert.match(REFERENCE, /gsd-core\/references\/planner-reviews\.md/);
  });
});

describe('planner and plan-checker both point at the reference and agree on severity', () => {
  test('the planner reads it and accounts for every finding', () => {
    assert.ok(PLANNER.includes(REF_PATH), 'planner must point at the carried-findings reference');
    assert.match(PLANNER, /every one gets a row in the plan's `## Carried Findings` table/);
  });

  test('the checker reads it, in its Review Incorporation material, and defers grading to the reference', () => {
    assert.ok(CHECKER.includes(REF_PATH), 'checker must point at the carried-findings reference');
    assert.match(CHECKER, /each needs a row in a plan's `## Carried Findings` table/);
    assert.match(CHECKER, /only this phase's findings force a revision/);
  });

  test('only a finding of this phase can force a revision; a foreign or already-reasoned one is INFO (WR-05)', () => {
    const grading = section(REFERENCE, '## How the checker holds it', '\nOnly a finding of *this* phase');
    assert.match(grading, /\*\*Critical\*\* REVIEW-DISPOSITION row of this phase[^\n]*\| BLOCKER/);
    assert.match(grading, /Any other open entry or row of this phase \| WARNING/);
    assert.match(grading, /entry of \*\*another phase\*\* or window[^\n]*\| INFO/);
    assert.match(grading, /`deferred` entry with \*\*no\*\* reason \| INFO/);
    assert.match(REFERENCE, /would loop the revision cycle \(up to 3 iterations\)/);
  });
});
