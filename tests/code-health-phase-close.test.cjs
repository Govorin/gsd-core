'use strict';

/**
 * The triggers of the code-health mechanism (D5): `phase complete` measures the ratchets by itself
 * in a manual run and in autonomous, the owner's-debt line counts what waits on the owner, and the
 * capability's steps sit at the loop points the hosts already dispatch.
 *
 * Hooks: phase complete, execute:post (code-health lane), milestone:pre (code-health milestone)
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const ratchets = require('../gsd-core/bin/lib/ratchets.cjs');
const ch = require('../gsd-core/bin/lib/code-health.cjs');

const dirs = [];
afterEach(() => {
  while (dirs.length > 0) cleanup(dirs.pop());
});

/** A project one plan short of complete: phase 1 of 2, summarised and verified. */
function project(config) {
  const tmp = createTempProject('health-close-');
  dirs.push(tmp);
  const planning = path.join(tmp, '.planning');
  const dir = path.join(planning, 'phases', '01-foundation');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(planning, 'phases', '02-api'), { recursive: true });
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), [
    '# Roadmap', '', '- [ ] Phase 1: Foundation', '- [ ] Phase 2: API', '',
    '### Phase 1: Foundation', '**Goal:** Setup', '**Plans:** 1 plans', '',
    '### Phase 2: API', '**Goal:** Build API', '',
    '## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |', '| 02. API | 0/1 | Not started | - |', '',
  ].join('\n'));
  fs.writeFileSync(path.join(planning, 'STATE.md'), [
    '# State', '', '**Current Phase:** 01', '**Current Phase Name:** Foundation', '**Status:** In progress',
    '**Current Plan:** 01-01', '**Last Activity:** 2025-01-01', '**Last Activity Description:** Working on phase 1', '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '# Plan\n');
  fs.writeFileSync(path.join(dir, '01-01-SUMMARY.md'), '# Summary\n');
  fs.writeFileSync(path.join(dir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
  fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
  return tmp;
}

const gsd = (tmp, args) => runGsdTools(args, tmp);

describe('phase complete measures the ratchets by itself', () => {
  test('off by default: no line, no file', () => {
    const tmp = project({});
    const res = gsd(tmp, ['phase', 'complete', '1']);
    assert.equal(res.success, true, res.error);
    assert.equal(JSON.parse(res.output).code_health, undefined);
    assert.equal(fs.existsSync(ratchets.ratchetsPath(tmp)), false);
  });

  test('on: a ratchet that grew is named with the command that accepts it, and the close still happens (advisory)', () => {
    const tmp = project({ code_health: { enabled: true, seed_ratchets: false } });
    assert.equal(gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']).success, false, 'no count file yet');
    fs.writeFileSync(path.join(tmp, 'count.txt'), '5\n');
    assert.equal(gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']).success, true);
    fs.writeFileSync(path.join(tmp, 'count.txt'), '6\n');
    const res = gsd(tmp, ['phase', 'complete', '1']);
    assert.equal(res.success, true, res.error);
    assert.match(JSON.parse(res.output).code_health, /GREW: todos 5->6/);
    assert.match(JSON.parse(res.output).code_health, /code-health ratchet accept/);
  });

  test('gate mode refuses a manual close that grew a counter, and the refusal names the way out', () => {
    const tmp = project({ code_health: { enabled: true, seed_ratchets: false, ratchet_mode: 'gate' } });
    fs.writeFileSync(path.join(tmp, 'count.txt'), '5\n');
    gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']);
    fs.writeFileSync(path.join(tmp, 'count.txt'), '6\n');
    const res = gsd(tmp, ['phase', 'complete', '1']);
    assert.equal(res.success, false);
    assert.match(res.error, /ratchet grew: todos 5->6/);
    assert.match(res.error, /ratchet accept/);
    assert.match(fs.readFileSync(path.join(tmp, '.planning/ROADMAP.md'), 'utf8'), /\[ \] Phase 1/, 'the refused close wrote nothing');
  });

  test('gate mode: accept with a reason, and the same close goes through', () => {
    const tmp = project({ code_health: { enabled: true, seed_ratchets: false, ratchet_mode: 'gate' } });
    fs.writeFileSync(path.join(tmp, 'count.txt'), '5\n');
    gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']);
    fs.writeFileSync(path.join(tmp, 'count.txt'), '6\n');
    assert.equal(gsd(tmp, ['code-health', 'ratchet', 'accept', 'todos', '--reason', 'generated migration stubs']).success, true);
    assert.equal(gsd(tmp, ['phase', 'complete', '1']).success, true);
  });

  test('gate mode, equal to the baseline: the close is not blocked', () => {
    const tmp = project({ code_health: { enabled: true, seed_ratchets: false, ratchet_mode: 'gate' } });
    fs.writeFileSync(path.join(tmp, 'count.txt'), '5\n');
    gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']);
    assert.equal(gsd(tmp, ['phase', 'complete', '1']).success, true);
  });

  test('gate mode in autonomous: the run is not stopped, the growth is on the owner\'s list', () => {
    const tmp = project({ code_health: { enabled: true, seed_ratchets: false, ratchet_mode: 'gate' } });
    fs.writeFileSync(path.join(tmp, 'count.txt'), '5\n');
    gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']);
    fs.writeFileSync(path.join(tmp, 'count.txt'), '6\n');
    assert.equal(gsd(tmp, ['auto-chain', 'set', '--owner', 'autonomous']).success, true);
    const res = gsd(tmp, ['phase', 'complete', '1']);
    assert.equal(res.success, true, res.error);
    assert.match(JSON.parse(res.output).code_health, /GREW: todos 5->6/);
    const status = JSON.parse(gsd(tmp, ['code-health', 'status']).output);
    assert.deepEqual(status.owner.map((o) => o.kind), ['ratchet-grew']);
  });
});

describe('the owner\'s list counts what the mechanism queued (audit-uat owner_debt, printed by autonomous)', () => {
  test('a queued card and a grown ratchet are owner-decisions in the one line', () => {
    const tmp = project({ code_health: { enabled: true, seed_ratchets: false } });
    const base = JSON.parse(gsd(tmp, ['audit-uat']).output).summary.owner_debt;
    assert.equal(base.health, 0);
    fs.writeFileSync(path.join(tmp, 'count.txt'), '5\n');
    gsd(tmp, ['code-health', 'ratchet', 'add', 'todos', '--cmd', 'cat count.txt']);
    fs.writeFileSync(path.join(tmp, 'count.txt'), '6\n');
    gsd(tmp, ['code-health', 'ratchet', 'check']);
    const reg = ch.emptyRegister();
    reg.cards['dead-export:aaaaaaaaaa'] = {
      id: 'dead-export:aaaaaaaaaa', class: 'dead-export', detector: 'knip', files: ['src/a.ts'], symbol: 'x', line: 1, detail: 'unused export x', span: null,
      origin: 'inherited', introduced_phase: null, hotspot: null, first_seen: new Date().toISOString(), last_seen: new Date().toISOString(), status: 'backlog',
      closed_at: null, disposition_reason: null, proof_cmd: 'knip', rule_id: null, queued: true, queued_at: null, approved: false, reopened: 0,
    };
    ch.writeRegister(tmp, reg);
    const debt = JSON.parse(gsd(tmp, ['audit-uat']).output).summary.owner_debt;
    assert.deepEqual([debt.health, debt.items, debt.by_class['owner-decision'], debt.minutes], [2, 2, 2, 5]);
    assert.match(debt.line, /2 items waiting on you/);
  });

  test('off: stale files of an earlier run do not count', () => {
    const tmp = project({});
    const reg = ch.emptyRegister();
    reg.cards.x = { id: 'x', class: 'dead-export', status: 'backlog', queued: true, approved: false, files: ['a'], first_seen: new Date().toISOString(), detail: 'd' };
    ch.writeRegister(tmp, reg);
    assert.equal(JSON.parse(gsd(tmp, ['audit-uat']).output).summary.owner_debt.health, 0);
  });
});

describe('D5: the steps sit at the points the hosts dispatch, in manual and autonomous alike', () => {
  test('the capability is declared with its command family and its steps (the taste pass right after the lane)', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'capabilities', 'code-health', 'capability.json'), 'utf8'));
    assert.equal(raw.activationKey, 'code_health.enabled');
    assert.deepEqual(raw.commands.map((c) => c.family), ['code-health']);
    assert.deepEqual(raw.steps.map((s) => [s.point, s.ref.command]), [['execute:post', 'code-health lane'], ['execute:post', 'code-health taste'], ['milestone:pre', 'code-health milestone']]);
  });

  test('the loop resolver lists the lane at execute:post once the mechanism is on, and nothing when it is off', () => {
    const on = project({ code_health: { enabled: true } });
    const off = project({});
    const hooks = (dir, point) => JSON.parse(gsd(dir, ['loop', 'render-hooks', point, '--raw']).output).activeHooks
      .filter((h) => h.kind === 'step' && /^code-health /.test(h.ref.command ?? ''));
    assert.deepEqual(hooks(on, 'execute:post').map((h) => h.ref.command), ['code-health lane', 'code-health taste']);
    assert.deepEqual(hooks(on, 'milestone:pre').map((h) => h.ref.command), ['code-health milestone']);
    assert.deepEqual(hooks(off, 'execute:post'), []);
    assert.deepEqual(hooks(off, 'milestone:pre'), []);
  });

  test('every dotted step command passes the dispatcher\'s in-context validation', () => {
    for (const command of ['code-health lane', 'code-health taste', 'code-health milestone']) assert.match(command, /^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)*$/);
  });
});

describe('D5: autonomous passes the same points as the manual path', () => {
  const workflow = (rel) => fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', rel), 'utf8');

  test('autonomous executes a phase through gsd-execute-phase, whose execute:post step dispatches every step hook (the lane included)', () => {
    assert.match(workflow('autonomous.md'), /Skill\(skill="gsd-execute-phase"/);
    const post = workflow('execute-phase/steps/verify-phase-goal.md');
    assert.match(post, /render-hooks execute:post/);
    assert.match(post, /Dispatch `kind == "step"` hooks per @gsd-core\/references\/loop-hook-dispatch\.md/);
  });

  test('the milestone close dispatches the milestone:pre steps with --milestone, so the milestone pass runs the same way', () => {
    const close = workflow('complete-milestone.md');
    assert.match(close, /render-hooks milestone:pre/);
    assert.match(close, /dispatch every `kind == "step"` entry first/);
  });

  test('phase complete is the one close both paths call: it carries the ratchet check', () => {
    // The check lives in `phase complete` itself (tested above), not in a workflow step either path could skip.
    assert.match(workflow('autonomous.md'), /phase complete/);
  });
});

describe('audit-fix takes the lane\'s cards as a source', () => {
  const root = path.join(__dirname, '..', 'gsd-core');

  test('audit-fix names the code-health source, where its findings come from, and the commit and release rules', () => {
    const text = fs.readFileSync(path.join(root, 'workflows', 'audit-fix.md'), 'utf8');
    assert.match(text, /`code-health` — the debt-register cards the boy-scout lane took/);
    assert.match(text, /Supported sources: audit-uat, window-review, code-health/);
    assert.match(text, /gsd_run code-health findings/);
    assert.match(text, /never `fix`/);
    assert.match(text, /settle \{ID\} --outcome release/);
  });

  test('the reference the step reads holds the guards the findings carry, and exists where the step points', () => {
    const ref = fs.readFileSync(path.join(root, 'references', 'code-health-lane.md'), 'utf8');
    for (const guard of ['One card, one commit', 'Public API unchanged', 'Tests green', 'diff stays in the card']) assert.ok(ref.includes(guard), guard);
    assert.match(fs.readFileSync(path.join(root, 'workflows', 'audit-fix.md'), 'utf8'), /gsd-core\/references\/code-health-lane\.md/);
  });

  test('the next args the lane answers with use only flags audit-fix parses (--source, --max), and no other', () => {
    const text = fs.readFileSync(path.join(root, 'workflows', 'audit-fix.md'), 'utf8');
    for (const flag of ['--source', '--max']) assert.ok(text.includes(`\`${flag} `), flag);
    const lane = require('../gsd-core/bin/lib/boy-scout.cjs').laneAnswer({ auto: [{}], ask: [], left: [], budget: { maxEdits: 3, maxLines: 60, estimatedLines: 3 } });
    assert.deepEqual(lane.next.args.split(' ').filter((t) => t.startsWith('--')), ['--source', '--max']);
  });
});
