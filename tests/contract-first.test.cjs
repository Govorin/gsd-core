'use strict';

/**
 * Contract-first (F1 of the November 2026 usage review, src/contract-first.cts): the shapes a phase's
 * plans share are written as compiled code, gated, approved and frozen before the rest of the phase is
 * planned. Real-git fixtures; every verb is reached through the CLI the workflows call.
 *
 * What is pinned:
 *   - the state machine `verify contract-need` answers (none, plan, execute, gate, revise, approve, done);
 *   - the gate records what the commands returned, and a contract whose tests are green is refused;
 *   - who may approve: an external contract never by the pipeline, an internal one with a label the owner
 *     confirms; an unmeasured gate only by the owner;
 *   - the freeze: a frozen file changed after the approval is a finding, `contract_open` stubs are not,
 *     and the list is capped at 50 with the true total beside it (49 / 50 / 51);
 *   - `phase complete` refuses an unapproved or rejected contract; `milestone complete` refuses while a
 *     contract awaits the owner; the owner's list (`audit-uat` owner_debt) counts it;
 *   - D5: the manual path and autonomous walk the same states in the same order, and differ only in who
 *     approved and in what the owner's list holds.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject, runGsdTools, parseFrontmatter } = require('./helpers.cjs');
const { runGit } = require('./helpers/process-seam.cjs');
const { makePhase, runMnCheck } = require('./helpers/mn-gate-fixture.cjs');
const { CONTRACT_STATE, MAX_LISTED_FILES } = require('../gsd-core/bin/lib/contract-first.cjs');

const DESIGN = [
  '# Design',
  '',
  '## Contracts',
  '',
  '```typescript',
  'findById(id: string): Book',
  '```',
  '',
  '## Rejected Alternatives',
  '',
  'none',
  '',
].join('\n');

const NO_CONTRACT_DESIGN = '# Design\n\n## Contracts\n\nno new cross-plan contracts\n\n## Rejected Alternatives\n\nnone\n';

function contractPlan({ klass = 'internal', files = '[libs/book/ports/book.port.ts, libs/book/tests/book.contract.spec.ts]', extra = '' } = {}) {
  return [
    '---',
    'phase: 01-book',
    'plan: 00',
    'type: contract',
    'wave: 0',
    'depends_on: []',
    `files_modified: ${files}`,
    ...(klass === null ? [] : [`contract_class: ${klass}`]),
    ...(extra === '' ? [] : [extra]),
    'autonomous: true',
    '---',
    '<objective>Forms only.</objective>',
    '',
  ].join('\n');
}

const OK_CMD = 'node -e "process.exit(0)"';
const RED_CMD = 'node -e "process.exit(1)"';

function setup() {
  const repo = createTempGitProject('gsd-contract-first-');
  const { phaseDir } = makePhase(repo, { '01-DESIGN.md': DESIGN }, 'book');
  const api = {
    repo,
    phaseDir,
    write(name, text) {
      fs.writeFileSync(path.join(phaseDir, name), text);
    },
    commit(files, message = 'feat(01-00): contract') {
      for (const [rel, body] of Object.entries(files)) {
        const full = path.join(repo, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
      }
      runGit(['add', '-A'], { cwd: repo });
      runGit(['commit', '--allow-empty', '-m', message, '--no-verify'], { cwd: repo });
    },
    config(patch) {
      const file = path.join(repo, '.planning', 'config.json');
      const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const contract = { ...(current.contract || {}), ...(patch.contract || {}) };
      fs.writeFileSync(file, JSON.stringify({ ...current, ...patch, ...(patch.contract ? { contract } : {}) }, null, 2));
    },
    gateCommands(typecheck = OK_CMD, tests = RED_CMD) {
      api.config({ contract: { gate: { typecheck, tests } } });
    },
    verify(verb, args = ['--phase', '1']) {
      const r = runGsdTools(['verify', verb, ...args], repo);
      assert.equal(r.exitCode, 0, `${verb}: ${r.error}`);
      return JSON.parse(r.output);
    },
    need: () => api.verify('contract-need'),
    decide(decision, by, extra = []) {
      return api.verify('contract-decide', ['--phase', '1', '--decision', decision, '--by', by, ...extra]);
    },
    frontmatter(name = '01-00-PLAN.md') {
      return parseFrontmatter(fs.readFileSync(path.join(phaseDir, name), 'utf8'));
    },
    /** The plan, its commit, its SUMMARY and a good gate: ready for a decision. */
    toApprove(options = {}) {
      api.write('01-00-PLAN.md', contractPlan(options));
      api.commit({
        'libs/book/ports/book.port.ts': 'export interface BookPort { findById(id: string): Book }\n',
        'libs/book/tests/book.contract.spec.ts': 'throw new Error("red");\n',
      });
      api.write('01-00-SUMMARY.md', '# Summary\n');
      api.gateCommands();
      return api.verify('contract-gate');
    },
  };
  api.commit({ 'README.md': '# base\n' }, 'chore: base');
  return api;
}

describe('verify contract-need: the state machine', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
  });
  afterEach(() => cleanup(ctx.repo));

  test('a DESIGN.md that declares no cross-plan signature: no contract wave, nothing printed', () => {
    ctx.write('01-DESIGN.md', NO_CONTRACT_DESIGN);
    const out = ctx.need();
    assert.deepEqual([out.state, out.needed, out.decision, out.message], [CONTRACT_STATE.NONE, false, 'skip', null]);
  });

  test('a declared signature and no contract plan: state plan, suggested', () => {
    const out = ctx.need();
    assert.deepEqual([out.state, out.needed, out.declared_signatures, out.decision], ['plan', true, 1, 'suggest']);
    assert.match(out.message, /contract-first/);
  });

  test('walks plan, execute, gate, approve, done as the plan, its summary, the gate and the decision appear', () => {
    const seen = [ctx.need().state];
    ctx.write('01-00-PLAN.md', contractPlan());
    seen.push(ctx.need().state);
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort {}\n', 'libs/book/tests/book.contract.spec.ts': 'x\n' });
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    seen.push(ctx.need().state);
    ctx.gateCommands();
    ctx.verify('contract-gate');
    seen.push(ctx.need().state);
    ctx.decide('approve', 'owner');
    seen.push(ctx.need().state);
    assert.deepEqual(seen, ['plan', 'execute', 'gate', 'approve', 'done']);
  });

  test('a contract whose tests are green tests nothing: revise, and no decision can approve it', () => {
    ctx.write('01-00-PLAN.md', contractPlan());
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    ctx.gateCommands(OK_CMD, OK_CMD);
    const gate = ctx.verify('contract-gate');
    assert.equal(gate.recorded[0].tests, 'green');
    assert.match(gate.message, /contract tests: green/);
    const out = ctx.need();
    assert.equal(out.state, 'revise');
    assert.match(out.reason, /nothing red tests nothing/);
    const refused = ctx.decide('approve', 'owner');
    assert.equal(refused.ok, false);
    assert.equal(refused.refusal, 'not_ready');
  });

  test('a typecheck that fails is revise, whoever asks', () => {
    ctx.write('01-00-PLAN.md', contractPlan());
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    ctx.gateCommands(RED_CMD, RED_CMD);
    ctx.verify('contract-gate');
    assert.equal(ctx.need().state, 'revise');
    assert.equal(ctx.decide('approve', 'owner', ['--accept-unmeasured']).refusal, 'not_ready');
  });

  test('the gate record is about the files it saw: a contract file changed since it makes it stale (gate)', () => {
    ctx.toApprove();
    assert.equal(ctx.need().state, 'approve');
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort { more(): void }\n' }, 'feat(01-00): edit');
    const out = ctx.need();
    assert.equal(out.state, 'gate');
    assert.match(out.reason, /changed since the gate record/);
  });

  test('a gate with nothing configured is not a pass: revise, and only the owner may accept it', () => {
    ctx.write('01-00-PLAN.md', contractPlan());
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    const gate = ctx.verify('contract-gate');
    assert.deepEqual([gate.recorded[0].typecheck, gate.recorded[0].tests], ['unconfigured', 'unconfigured']);
    assert.equal(ctx.need().state, 'revise');
    assert.equal(ctx.decide('approve', 'agent', ['--accept-unmeasured']).refusal, 'not_ready');
    const accepted = ctx.decide('approve', 'owner', ['--accept-unmeasured']);
    assert.equal(accepted.ok, true);
    assert.equal(ctx.frontmatter().contract_gate_accepted, 'unmeasured');
    assert.equal(ctx.need().state, 'done');
  });

  test('a command that could not start is not measured, never a pass', () => {
    ctx.write('01-00-PLAN.md', contractPlan());
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    ctx.gateCommands('definitely-not-a-command-gsd-xyz', RED_CMD);
    const gate = ctx.verify('contract-gate');
    assert.equal(gate.recorded[0].typecheck, 'unmeasured');
    assert.equal(ctx.need().state, 'revise');
  });

  test('the typecheck falls back to the verify_gates check of that name', () => {
    ctx.write('01-00-PLAN.md', contractPlan());
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    ctx.config({ workflow: { verify_gates: { typecheck: OK_CMD } }, contract: { gate: { tests: RED_CMD } } });
    const gate = ctx.verify('contract-gate');
    assert.deepEqual([gate.recorded[0].typecheck, gate.recorded[0].tests], ['pass', 'red']);
  });

  test('a plan that is not a contract plan is never judged', () => {
    ctx.write('01-01-PLAN.md', contractPlan().replace('type: contract', 'type: execute'));
    assert.equal(ctx.need().state, 'plan');
  });

  test('a superseded contract plan is retired and not judged', () => {
    ctx.write('01-00-PLAN.md', contractPlan({ extra: 'status: superseded' }));
    assert.equal(ctx.need().state, 'plan');
  });
});

describe('verify contract-decide: who may approve', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
  });
  afterEach(() => cleanup(ctx.repo));

  test('an external contract is refused to the pipeline, and the phase waits for the owner', () => {
    ctx.toApprove({ klass: 'external' });
    const status = ctx.need();
    assert.deepEqual([status.state, status.class, status.waiting_for_owner], ['approve', 'external', true]);
    const refused = ctx.decide('approve', 'agent');
    assert.deepEqual([refused.ok, refused.refusal], [false, 'external_needs_owner']);
    assert.equal(ctx.need().state, 'approve');
    assert.equal(ctx.decide('approve', 'owner').ok, true);
  });

  test('a plan that does not say its class is external: the conservative reading', () => {
    ctx.toApprove({ klass: null });
    assert.equal(ctx.need().class, 'external');
    assert.equal(ctx.decide('approve', 'agent').refusal, 'external_needs_owner');
  });

  test('a file on contract.external_paths makes an internal plan external', () => {
    ctx.config({ contract: { external_paths: ['libs/book/ports/'] } });
    ctx.toApprove({ klass: 'internal' });
    assert.equal(ctx.need().class, 'external');
  });

  test('an internal contract the pipeline approves is labelled, stamped with HEAD and supersedes the text drift check', () => {
    ctx.toApprove();
    const head = runGit(['rev-parse', 'HEAD'], { cwd: ctx.repo }).stdout.trim();
    const out = ctx.decide('approve', 'agent');
    assert.deepEqual([out.ok, out.state, out.approved_sha], [true, 'done', head]);
    const fm = ctx.frontmatter();
    assert.deepEqual([fm.contract_approved, fm.contract_approved_by], [head, 'agent']);
    assert.match(fs.readFileSync(path.join(ctx.phaseDir, '01-DESIGN.md'), 'utf8'), /^contracts_superseded: true$/m);
    const drift = runMnCheck(ctx.repo, 'mn-contract-drift', ['--phase', '1']);
    assert.equal(drift.block, false, 'the code is the contract now');
  });

  test('the owner confirms an agent approval; confirming twice is refused', () => {
    ctx.toApprove();
    ctx.decide('approve', 'agent');
    const confirmed = ctx.decide('approve', 'owner');
    assert.equal(confirmed.ok, true);
    assert.equal(ctx.frontmatter().contract_confirmed, 'owner');
    assert.equal(ctx.decide('approve', 'owner').refusal, 'already_approved');
  });

  test('a confirmation does not launder a changed frozen file: that is an amendment', () => {
    ctx.toApprove();
    ctx.decide('approve', 'agent');
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort { changed(): void }\n' }, 'feat(01-01): sneaky');
    const refused = ctx.decide('approve', 'owner');
    assert.deepEqual([refused.ok, refused.refusal], [false, 'frozen_files_changed']);
  });

  test('reject, defer and amend need a reason', () => {
    ctx.toApprove();
    for (const decision of ['reject', 'defer', 'amend']) {
      const r = runGsdTools(['verify', 'contract-decide', '--phase', '1', '--decision', decision, '--by', 'owner'], ctx.repo);
      assert.notEqual(r.exitCode, 0, `${decision} without a reason must not pass`);
      assert.match(r.error, /needs --reason/);
    }
  });

  test('an unknown approver or decision is a usage error', () => {
    ctx.toApprove();
    assert.notEqual(runGsdTools(['verify', 'contract-decide', '--phase', '1', '--decision', 'approve', '--by', 'robot'], ctx.repo).exitCode, 0);
    assert.notEqual(runGsdTools(['verify', 'contract-decide', '--phase', '1', '--decision', 'bless', '--by', 'owner'], ctx.repo).exitCode, 0);
  });

  test('reject sends the contract to amend; an amendment re-stamps it and logs why', () => {
    ctx.toApprove();
    ctx.decide('approve', 'owner');
    ctx.decide('reject', 'owner', ['--reason', 'BookPort leaks the row type']);
    assert.equal(ctx.need().state, 'amend');
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort { findById(id: string): BookDto }\n' }, 'feat(01-00): amend');
    // The change is judged by a gate taken after it: the old record describes the contract as it was.
    assert.equal(ctx.decide('amend', 'owner', ['--reason', 'return the DTO']).refusal, 'amend_needs_gate');
    ctx.gateCommands(RED_CMD, RED_CMD);
    ctx.verify('contract-gate');
    assert.equal(ctx.decide('amend', 'owner', ['--reason', 'return the DTO']).refusal, 'amend_needs_gate', 'a typecheck that fails is not an amendment');
    ctx.gateCommands(OK_CMD, RED_CMD);
    ctx.verify('contract-gate');
    const head = runGit(['rev-parse', 'HEAD'], { cwd: ctx.repo }).stdout.trim();
    const out = ctx.decide('amend', 'owner', ['--reason', 'return the DTO']);
    assert.deepEqual([out.ok, out.state, out.approved_sha], [true, 'done', head]);
    assert.match(fs.readFileSync(path.join(ctx.phaseDir, '01-00-PLAN.md'), 'utf8'), /owner: return the DTO/);
  });

  test('an amendment of an external contract is the owner\'s alone', () => {
    ctx.toApprove({ klass: 'external' });
    ctx.decide('approve', 'owner');
    assert.equal(ctx.decide('amend', 'agent', ['--reason', 'x']).refusal, 'external_needs_owner');
  });

  test('defer sets an unconfirmed agent approval aside with its reason; nothing else can be deferred', () => {
    ctx.toApprove();
    assert.equal(ctx.decide('defer', 'owner', ['--reason', 'later']).refusal, 'nothing_to_defer');
    ctx.decide('approve', 'agent');
    assert.equal(ctx.decide('defer', 'owner', ['--reason', 'after the demo']).ok, true);
    assert.equal(ctx.frontmatter().contract_deferred, 'after the demo');
  });

  test('a phase with no contract plan has nothing to decide', () => {
    assert.equal(ctx.decide('approve', 'owner').refusal, 'no_contract_plan');
  });
});

describe('the freeze: verify contract-freeze and check mn-contract-freeze', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
  });
  afterEach(() => cleanup(ctx.repo));

  const freeze = () => ctx.verify('contract-freeze');

  test('nothing is frozen before the approval', () => {
    ctx.toApprove();
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort { early(): void }\n' }, 'feat(01-00): fix');
    assert.deepEqual([freeze().findings.length, freeze().decision], [0, 'skip']);
  });

  test('a frozen file changed after the approval is a finding that names the amendment', () => {
    ctx.toApprove();
    ctx.decide('approve', 'owner');
    assert.equal(freeze().findings.length, 0);
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort { invented(): void }\n' }, 'feat(01-01): invent');
    const out = freeze();
    assert.deepEqual(out.findings.map((f) => [f.plan, f.kind, f.files]), [['01-00-PLAN.md', 'changed', ['libs/book/ports/book.port.ts']]]);
    assert.match(out.message, /contract-decide --phase 1 --decision amend/);
  });

  test('a file the contract plan never listed is not frozen: the other plans fill the contract in', () => {
    ctx.toApprove();
    ctx.decide('approve', 'owner');
    ctx.commit({ 'libs/book/src/book.service.ts': 'export class BookService {}\n' }, 'feat(01-01): service');
    assert.equal(freeze().findings.length, 0);
  });

  test('contract_open names the stubs the executors fill; they are not frozen', () => {
    ctx.toApprove({ extra: 'contract_open: [libs/book/tests/book.contract.spec.ts]' });
    ctx.decide('approve', 'owner');
    ctx.commit({ 'libs/book/tests/book.contract.spec.ts': 'green now\n' }, 'feat(01-01): fill the test');
    assert.equal(freeze().findings.length, 0);
  });

  test('the wave-post gate blocks on a finding and passes silent otherwise (check mn-contract-freeze)', () => {
    ctx.toApprove();
    ctx.decide('approve', 'owner');
    const clean = runMnCheck(ctx.repo, 'mn-contract-freeze', ['--phase', '1']);
    assert.deepEqual([clean.block, clean.message], [false, '']);
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort { x(): void }\n' }, 'feat(01-01): x');
    const blocked = runMnCheck(ctx.repo, 'mn-contract-freeze', ['--phase', '1']);
    assert.equal(blocked.block, true);
    assert.equal(blocked.status, 'finding');
    assert.match(blocked.message, /frozen file\(s\) changed/);
  });

  test('a phase with no contract plan passes the gate untouched', () => {
    const out = runMnCheck(ctx.repo, 'mn-contract-freeze', ['--phase', '1']);
    assert.deepEqual([out.block, out.message], [false, '']);
  });

  test('contract.paths: a contract plan that lists a file outside the contract layers is a finding', () => {
    ctx.config({ contract: { paths: ['libs/*/ports/**', 'libs/*/tests/**'] } });
    ctx.write('01-00-PLAN.md', contractPlan({ files: '[libs/book/ports/book.port.ts, libs/book/src/book.service.ts]' }));
    const out = freeze();
    assert.deepEqual(out.findings.map((f) => [f.kind, f.files]), [['outside-layer', ['libs/book/src/book.service.ts']]]);
  });

  test('the listing is capped at 50 with the true total beside it: 49, 50, 51', () => {
    assert.equal(MAX_LISTED_FILES, 50);
    ctx.toApprove({ files: '[libs/book/ports/, libs/gen/]' });
    ctx.decide('approve', 'owner');
    const makeFiles = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`libs/gen/f${from + i}.ts`, `export const v${from + i} = 1;\n`]));
    const totals = [];
    for (const [from, to] of [[0, 49], [49, 50], [50, 51]]) {
      ctx.commit(makeFiles(from, to), 'feat(01-01): generated');
      const f = freeze().findings[0];
      totals.push([f.files.length, f.total]);
    }
    assert.deepEqual(totals, [[49, 49], [50, 50], [50, 51]]);
  });
});

describe('phase complete, milestone complete and the owner list', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
    ctx.write('01-01-PLAN.md', contractPlan().replace('type: contract', 'type: execute').replace('wave: 0', 'wave: 1'));
    ctx.write('01-01-SUMMARY.md', '# Summary\n');
    fs.writeFileSync(path.join(ctx.repo, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## Milestone v1.0\n\n- [ ] **Phase 1: Book**\n');
  });
  afterEach(() => cleanup(ctx.repo));

  const complete = () => runGsdTools(['phase', 'complete', '1'], ctx.repo);

  test('phase complete refuses a phase whose contract has no approval, and names the verb that says where it is', () => {
    ctx.toApprove();
    const r = complete();
    assert.notEqual(r.exitCode, 0);
    assert.match(r.error, /contract plan 01-00-PLAN\.md has no contract_approved/);
    assert.match(r.error, /verify contract-need/);
  });

  test('phase complete refuses a rejected contract', () => {
    ctx.toApprove();
    ctx.decide('approve', 'owner');
    ctx.decide('reject', 'owner', ['--reason', 'wrong shape']);
    const r = complete();
    assert.notEqual(r.exitCode, 0);
    assert.match(r.error, /was rejected \(wrong shape\)/);
  });

  test('an approved contract does not stand in the way: the refusal is not this gate\'s', () => {
    ctx.toApprove();
    ctx.decide('approve', 'owner');
    const r = complete();
    assert.doesNotMatch(r.error || '', /contract plan/);
  });

  test('an external contract approved by the pipeline cannot complete the phase', () => {
    ctx.toApprove({ klass: 'external' });
    // The verb refuses to write this state, so a hand-edit is the only way to reach it.
    const planFile = path.join(ctx.phaseDir, '01-00-PLAN.md');
    fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replace('autonomous: true', 'autonomous: true\ncontract_approved: abcdef1234567\ncontract_approved_by: agent'));
    const r = complete();
    assert.notEqual(r.exitCode, 0);
    assert.match(r.error, /external and was approved by the pipeline/);
  });

  test('the owner list counts an external contract awaiting approval and an unconfirmed agent approval', () => {
    const debt = () => JSON.parse(runGsdTools(['query', 'audit-uat'], ctx.repo).output).summary.owner_debt;
    assert.equal(debt().contracts, 0);
    ctx.toApprove({ klass: 'external' });
    let d = debt();
    assert.deepEqual([d.contracts, d.items, d.by_class['owner-decision'], d.minutes], [1, 1, 1, 10]);
    assert.match(d.line, /1 item waiting on you \(~10 min\)/);
    ctx.decide('approve', 'owner');
    assert.equal(debt().contracts, 0, 'an owner approval leaves nothing waiting');
  });

  test('milestone complete refuses over a contract the pipeline approved until the owner decides', () => {
    ctx.toApprove();
    ctx.decide('approve', 'agent');
    const refused = runGsdTools(['milestone', 'complete', 'v1.0', '--confirm'], ctx.repo);
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.error, /1 contract decision\(s\) wait on the owner/);
    assert.match(refused.error, /approved by the pipeline, not confirmed/);
    ctx.decide('defer', 'owner', ['--reason', 'after the demo']);
    const after = runGsdTools(['milestone', 'complete', 'v1.0', '--confirm'], ctx.repo);
    assert.doesNotMatch(after.error || '', /contract decision/);
  });
});

describe('D5: the manual path and autonomous walk the same states', () => {
  const walk = (ctx, by, klass) => {
    const states = [ctx.need().state];
    ctx.write('01-00-PLAN.md', contractPlan({ klass }));
    states.push(ctx.need().state);
    ctx.commit({ 'libs/book/ports/book.port.ts': 'export interface BookPort {}\n', 'libs/book/tests/book.contract.spec.ts': 'x\n' });
    ctx.write('01-00-SUMMARY.md', '# Summary\n');
    states.push(ctx.need().state);
    ctx.gateCommands();
    ctx.verify('contract-gate');
    states.push(ctx.need().state);
    const decided = ctx.decide('approve', by);
    states.push(ctx.need().state);
    return { states, decided };
  };

  test('an internal contract: same states; the owner approves in the manual path, the pipeline in autonomous with a label', () => {
    const manual = setup();
    const auto = setup();
    const a = walk(manual, 'owner', 'internal');
    const b = walk(auto, 'agent', 'internal');
    assert.deepEqual(a.states, b.states);
    assert.deepEqual(a.states, ['plan', 'execute', 'gate', 'approve', 'done']);
    assert.equal(manual.frontmatter().contract_approved_by, 'owner');
    assert.equal(auto.frontmatter().contract_approved_by, 'agent');
    const debt = (c) => JSON.parse(runGsdTools(['query', 'audit-uat'], c.repo).output).summary.owner_debt.contracts;
    assert.deepEqual([debt(manual), debt(auto)], [0, 1], 'only the owner\'s list differs');
    cleanup(manual.repo);
    cleanup(auto.repo);
  });

  test('an external contract: autonomous cannot pass the decision, so the phase waits in the list; the manual path is asked', () => {
    const manual = setup();
    const auto = setup();
    const a = walk(manual, 'owner', 'external');
    const b = walk(auto, 'agent', 'external');
    assert.deepEqual(a.states.slice(0, 4), b.states.slice(0, 4));
    assert.equal(a.states[4], 'done');
    assert.equal(b.decided.refusal, 'external_needs_owner');
    assert.equal(b.states[4], 'approve');
    assert.equal(auto.need().waiting_for_owner, true);
    const debt = JSON.parse(runGsdTools(['query', 'audit-uat'], auto.repo).output).summary.owner_debt;
    assert.deepEqual([debt.contracts, debt.items], [1, 1]);
    cleanup(manual.repo);
    cleanup(auto.repo);
  });
});

describe('the capability: the trigger is automatic', () => {
  const CAPABILITY = require('../capabilities/contract-first/capability.json');
  let repo;
  beforeEach(() => {
    repo = createTempGitProject('gsd-contract-cap-');
  });
  afterEach(() => cleanup(repo));

  const hooks = (point) => {
    const r = runGsdTools(['loop', 'render-hooks', point], repo);
    assert.equal(r.exitCode, 0, r.error);
    return JSON.parse(r.output).activeHooks;
  };
  const setFlag = (value) => assert.equal(runGsdTools(['config-set', 'workflow.contract_first', String(value)], repo).success, true);

  test('on: the plan:pre step and contribution and the wave-post gate are active; off: none of them', () => {
    setFlag(true);
    assert.deepEqual(hooks('plan:pre').filter((h) => h.capId === 'contract-first').map((h) => h.kind).sort(), ['contribution', 'step']);
    assert.deepEqual(hooks('execute:wave:post').filter((h) => h.capId === 'contract-first').map((h) => h.kind), ['gate']);
    setFlag(false);
    assert.equal(hooks('plan:pre').some((h) => h.capId === 'contract-first'), false);
    assert.equal(hooks('execute:wave:post').some((h) => h.capId === 'contract-first'), false);
  });

  test('the points belong to workflows both paths run: autonomous reaches them through plan-phase and execute-phase', () => {
    const points = [...CAPABILITY.steps, ...CAPABILITY.contributions, ...CAPABILITY.gates].map((h) => h.point).sort();
    assert.deepEqual(points, ['execute:wave:post', 'plan:pre', 'plan:pre']);
    const gate = CAPABILITY.gates[0];
    assert.deepEqual([gate.check.query, gate.blocking, gate.onError], ['mn-contract-freeze', true, 'halt']);
  });
});
