'use strict';

/**
 * `ui.skills` / `ui.paths`, the skills a plan names for its own tasks (TC-8) and `skills doctor`
 * (line H of the November 2026 usage review). The skills ride on `agent_skills`: the block
 * `query agent-skills <agent> --plan <PLAN.md>` returns is the agent's own list plus what the
 * UI config and the plan add — and nothing more for a task that touches no UI.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const uiSkills = require('../gsd-core/bin/lib/ui-skills.cjs');
const uiSignals = require('../gsd-core/bin/lib/ui-signals.cjs');

let tmp;

function writeConfig(obj) {
  fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), JSON.stringify(obj, null, 2));
}

function installGlobal(root, ...names) {
  for (const name of names) {
    const dir = path.join(tmp, root, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`);
  }
}

function writePlan(name, { files = [], skills = null, taskSkills = null, taskFiles = null } = {}) {
  const dir = path.join(tmp, '.planning', 'phases', '01-ui');
  fs.mkdirSync(dir, { recursive: true });
  const fm = [
    '---', 'phase: 01', 'plan: 01', 'type: execute', 'wave: 1', 'depends_on: []',
    `files_modified: [${files.join(', ')}]`,
    ...(skills ? [`skills: [${skills.join(', ')}]`] : []),
    'autonomous: true', 'must_haves: {}', '---', '',
  ];
  const task = [
    '<tasks>', '<task type="auto">', '<name>t</name>',
    ...(taskFiles ? [`<files>${taskFiles}</files>`] : []),
    ...(taskSkills ? [`<skills>${taskSkills}</skills>`] : []),
    '<action>x</action>', '<verify>y</verify>', '<done>z</done>', '</task>', '</tasks>', '',
  ];
  const file = path.join(dir, name);
  fs.writeFileSync(file, [...fm, ...task].join('\n'));
  return path.relative(tmp, file);
}

function block(agent, extra = []) {
  const r = runGsdTools(['agent-skills', '--json', agent, ...extra], tmp, { HOME: tmp, USERPROFILE: tmp });
  assert.equal(r.success, true, r.error);
  return JSON.parse(r.output);
}

const mentions = (res, name) => res.block.includes(`${name}/SKILL.md`) || res.block.includes(`skill="${name}"`) || res.block.includes(name);

describe('ui.skills on agent-skills', () => {
  beforeEach(() => {
    tmp = createTempProject();
    installGlobal('.claude', 'impeccable', 'antislop-ui', 'my-base');
  });
  afterEach(() => cleanup(tmp));

  test('a project without a ui section gets exactly what it got before', () => {
    writeConfig({ agent_skills: { 'gsd-executor': ['global:my-base'] } });
    const plan = writePlan('01-01-PLAN.md', { files: ['src/App.tsx'] });
    const res = block('gsd-executor', ['--plan', plan]);
    assert.equal(res.skills_count, 1);
    assert.equal(mentions(res, 'impeccable'), false);
  });

  test('a plan that touches UI loads ui.skills after the executor base skills', () => {
    writeConfig({ agent_skills: { 'gsd-executor': ['global:my-base'] }, ui: { skills: ['impeccable', 'antislop-ui'] } });
    const plan = writePlan('01-01-PLAN.md', { files: ['src/App.tsx', 'src/api.ts'] });
    const res = block('gsd-executor', ['--plan', plan]);
    assert.equal(res.skills_count, 3);
    assert.ok(res.block.indexOf('my-base') < res.block.indexOf('impeccable'));
    assert.ok(mentions(res, 'antislop-ui'));
  });

  test('a plan that touches no UI file adds no ui.skills', () => {
    writeConfig({ agent_skills: { 'gsd-executor': ['global:my-base'] }, ui: { skills: ['impeccable'] } });
    const plan = writePlan('01-01-PLAN.md', { files: ['src/api.ts', 'src/db/schema.ts'] });
    const res = block('gsd-executor', ['--plan', plan]);
    assert.equal(res.skills_count, 1);
    assert.equal(mentions(res, 'impeccable'), false);
  });

  test('ui.paths replaces the default extensions: a path rule decides what is UI', () => {
    writeConfig({ ui: { skills: ['impeccable'], paths: ['apps/web/', 'packages/ui/**/*.ts'] } });
    const inside = writePlan('01-01-PLAN.md', { files: ['apps/web/lib/format.ts'] });
    assert.equal(mentions(block('gsd-executor', ['--plan', inside]), 'impeccable'), true);
    const glob = writePlan('01-02-PLAN.md', { files: ['packages/ui/button/theme.ts'] });
    assert.equal(mentions(block('gsd-executor', ['--plan', glob]), 'impeccable'), true);
    // a .tsx file outside ui.paths is not UI once the project said where its UI lives
    const outside = writePlan('01-03-PLAN.md', { files: ['tools/preview/App.tsx'] });
    assert.equal(mentions(block('gsd-executor', ['--plan', outside]), 'impeccable'), false);
  });

  test('the executor reads task <files> as well as files_modified', () => {
    writeConfig({ ui: { skills: ['impeccable'] } });
    const plan = writePlan('01-01-PLAN.md', { files: ['src/api.ts'], taskFiles: 'src/components/Card.vue, src/api.ts' });
    assert.equal(mentions(block('gsd-executor', ['--plan', plan]), 'impeccable'), true);
  });

  test('without --plan or --files a reviewer of a UI project still gets ui.skills', () => {
    writeConfig({ ui: { skills: ['impeccable'] } });
    assert.equal(mentions(block('gsd-code-reviewer'), 'impeccable'), true);
  });

  test('--files scopes a reviewer the way --plan scopes the executor', () => {
    writeConfig({ ui: { skills: ['impeccable'] } });
    assert.equal(mentions(block('gsd-code-reviewer', ['--files', 'src/a.ts,src/b.ts']), 'impeccable'), false);
    assert.equal(mentions(block('gsd-code-reviewer', ['--files', 'src/a.ts,src/b.css']), 'impeccable'), true);
  });

  test('agents that do not write or judge UI are untouched', () => {
    writeConfig({ ui: { skills: ['impeccable'] } });
    const plan = writePlan('01-01-PLAN.md', { files: ['src/App.tsx'] });
    assert.equal(block('gsd-planner', ['--plan', plan]).skills_count, 0);
  });

  test('a skill the plan names is loaded by its executor only (TC-8)', () => {
    writeConfig({ agent_skills: { 'gsd-executor': ['global:my-base'] } });
    const plan = writePlan('01-01-PLAN.md', { files: ['src/api.ts'], skills: ['antislop-ui'], taskSkills: 'impeccable' });
    const exec = block('gsd-executor', ['--plan', plan]);
    assert.equal(exec.skills_count, 3);
    assert.equal(mentions(exec, 'impeccable'), true);
    // the reviewer inherits the executor's base list (CR-3) but not the skills this plan names
    const reviewer = block('gsd-code-reviewer', ['--plan', plan]);
    assert.equal(reviewer.skills_count, 1);
    assert.equal(mentions(reviewer, 'impeccable'), false);
  });

  test('a plan can name an installed skill but never a path', () => {
    writeConfig({});
    const plan = writePlan('01-01-PLAN.md', { files: ['src/api.ts'], taskSkills: '../../etc/passwd, global:x, /abs/dir' });
    assert.equal(block('gsd-executor', ['--plan', plan]).skills_count, 0);
  });

  test('a plan outside the project is ignored, not read', () => {
    writeConfig({ ui: { skills: ['impeccable'] } });
    fs.writeFileSync(path.join(path.dirname(tmp), 'outside-PLAN.md'), '---\nfiles_modified: [src/a.ts]\n---\n');
    const res = block('gsd-executor', ['--plan', '../outside-PLAN.md']);
    // no readable plan = no evidence = the agent's configured behavior
    assert.equal(mentions(res, 'impeccable'), true);
  });
});

describe('ui.paths matching (boundaries)', () => {
  const paths = ['apps/web/', 'src/ui/*.ts', '**/*.view.ts', '*.tsx'];
  test('a directory prefix matches whole segments only', () => {
    assert.equal(uiSignals.isUiPath('apps/web/a.ts', paths), true);
    assert.equal(uiSignals.isUiPath('apps/web', paths), true);
    assert.equal(uiSignals.isUiPath('apps/webx/a.ts', paths), false);
  });
  test('a single star stays inside a segment, a double star crosses them', () => {
    assert.equal(uiSignals.isUiPath('src/ui/a.ts', paths), true);
    assert.equal(uiSignals.isUiPath('src/ui/deep/a.ts', paths), false);
    assert.equal(uiSignals.isUiPath('x/y/z/cart.view.ts', paths), true);
    assert.equal(uiSignals.isUiPath('cart.view.ts', paths), true);
  });
  test('a pattern without a slash matches the basename anywhere', () => {
    assert.equal(uiSignals.isUiPath('deep/dir/Card.tsx', paths), true);
    assert.equal(uiSignals.isUiPath('deep/dir/Card.ts', paths), false);
  });
  test('no ui.paths falls back to the default UI extensions', () => {
    assert.equal(uiSignals.isUiPath('src/x.scss', null), true);
    assert.equal(uiSignals.isUiPath('src/x.ts', null), false);
    assert.equal(uiSignals.isUiPath('src/x.stories.ts', []), true);
  });
});

describe('plan scope parsing', () => {
  test('frontmatter and per-task entries are united, deduplicated, and only names survive', () => {
    const text = '---\nfiles_modified: [a.tsx]\nskills: [one, two]\n---\n<task><files>b.css\n- a.tsx</files><skills>`two`, three\n- four five</skills></task>';
    const scope = uiSkills.planScope(text, 'P.md');
    assert.deepEqual(scope.files.sort(), ['a.tsx', 'b.css']);
    assert.deepEqual(scope.declaredSkills.sort(), ['one', 'three', 'two']);
  });
  test('a broken plan yields an empty scope instead of throwing', () => {
    assert.deepEqual(uiSkills.planScope('\0\0', 'P.md'), { files: [], declaredSkills: [] });
  });
});

describe('skills doctor', () => {
  beforeEach(() => {
    tmp = createTempProject();
  });
  afterEach(() => cleanup(tmp));

  const doctor = (extra = []) => runGsdTools(['skills', 'doctor', ...extra], tmp, { HOME: tmp, USERPROFILE: tmp });

  test('says so in one line when every configured skill is installed', () => {
    installGlobal('.claude', 'impeccable', 'antislop-ui');
    writeConfig({ ui: { skills: ['impeccable'] }, agent_skills: { 'gsd-executor': ['global:antislop-ui'] } });
    const r = doctor();
    assert.equal(r.success, true, r.error);
    assert.equal(r.output.trim().split('\n').length, 1);
    assert.match(r.output, /all 2 configured skills installed/);
  });

  test('names every skill that cannot be loaded, and who wants it', () => {
    installGlobal('.claude', 'impeccable');
    writeConfig({ ui: { skills: ['impeccable', 'antislop-ui', 'antislop-human'] } });
    const r = JSON.parse(doctor(['--json']).output);
    assert.deepEqual(r.problems.map((p) => p.skill).sort(), ['global:antislop-human', 'global:antislop-ui']);
    assert.deepEqual(r.problems[0].wanted_by, ['ui.skills']);
    const line = doctor().output.trim();
    assert.equal(line.split('\n').length, 1);
    assert.match(line, /2 of 3 configured skills cannot be loaded/);
    assert.match(line, /antislop-ui \(ui\.skills\)/);
  });

  test('a skill only under ~/.agents/skills is reported: the runtime does not read it', () => {
    installGlobal('.agents', 'antislop-ui');
    writeConfig({ ui: { skills: ['antislop-ui'] } });
    const r = JSON.parse(doctor(['--json']).output);
    assert.equal(r.problems[0].status, 'other_root');
    assert.match(r.line, /not under/);
  });

  test('project-relative skills are checked inside the project', () => {
    fs.mkdirSync(path.join(tmp, 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\n');
    writeConfig({ agent_skills: { 'gsd-executor': ['skills/mine', 'skills/gone', '../escape'] } });
    const r = JSON.parse(doctor(['--json']).output);
    assert.deepEqual(r.problems.map((p) => p.skill).sort(), ['../escape', 'skills/gone']);
  });

  test('a config without skills is a clean report, not an error', () => {
    writeConfig({});
    assert.match(doctor().output, /all 0 configured skills installed/);
  });
});
