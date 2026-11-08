'use strict';

/**
 * Line H, the Storybook half (F7 / D2) and the advisor half (D6): `verify plan-structure` fails a
 * plan that creates a UI component without its story — in a Storybook project only; `config-advise`
 * offers `ui.skills` (installed skills only) and a `stories` check in `workflow.verify_gates`,
 * applies both at a phase start, and respects an owner who switched them off.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempProject, runGsdTools } = require('./helpers.cjs');

let tmp;

const write = (rel, text) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const pkg = (extra = {}) => JSON.stringify({ name: 'app', dependencies: { react: '19.0.0' }, ...extra });
const storybookPkg = (scripts = { 'test-storybook': 'vitest --project=storybook' }) =>
  pkg({ devDependencies: { storybook: '9.0.0' }, scripts });
const setConfig = (obj) => write('.planning/config.json', JSON.stringify(obj, null, 2));
const readConfig = () => JSON.parse(fs.readFileSync(path.join(tmp, '.planning', 'config.json'), 'utf8'));
const env = () => ({ HOME: tmp, USERPROFILE: tmp });
const installSkill = (name) => write(`.claude/skills/${name}/SKILL.md`, `---\nname: ${name}\n---\n`);

function plan(files) {
  return [
    '---', 'phase: 01', 'plan: 01', 'type: execute', 'wave: 1', 'depends_on: []',
    `files_modified: [${files.join(', ')}]`, 'autonomous: true', 'must_haves: {}', '---', '',
    '<tasks>', '<task type="auto">', '<name>t</name>', `<files>${files.join(', ')}</files>`,
    '<action>x</action>', '<verify>y</verify>', '<done>z</done>', '</task>', '</tasks>', '',
  ].join('\n');
}

function structure(files) {
  write('.planning/phases/01-ui/01-01-PLAN.md', plan(files));
  const r = runGsdTools(['verify', 'plan-structure', '.planning/phases/01-ui/01-01-PLAN.md'], tmp, env());
  return { ...r, json: JSON.parse(r.output || r.error) };
}

const storyErrors = (res) => res.json.errors.filter((e) => /has no story/.test(e));

describe('verify plan-structure: a new UI component needs a story (Storybook projects only)', () => {
  beforeEach(() => { tmp = createTempProject(); });
  afterEach(() => cleanup(tmp));

  test('a new component without a story fails the plan and names the story to add', () => {
    write('package.json', storybookPkg());
    const res = structure(['src/components/Card.tsx']);
    assert.equal(res.json.valid, false);
    assert.equal(storyErrors(res).length, 1);
    assert.match(storyErrors(res)[0], /src\/components\/Card\.tsx has no story.*src\/components\/Card\.stories\.\*/);
  });

  test('a story for it in the same plan satisfies the check', () => {
    write('package.json', storybookPkg());
    const res = structure(['src/components/Card.tsx', 'src/components/Card.stories.tsx']);
    assert.deepEqual(storyErrors(res), []);
  });

  test('a story that already exists beside the component also satisfies it', () => {
    write('package.json', storybookPkg());
    write('src/components/Card.stories.tsx', 'export default {};\n');
    assert.deepEqual(storyErrors(structure(['src/components/Card.tsx'])), []);
  });

  test('an existing component being changed is not a new one', () => {
    write('package.json', storybookPkg());
    write('src/components/Card.tsx', 'export const Card = () => null;\n');
    assert.deepEqual(storyErrors(structure(['src/components/Card.tsx'])), []);
  });

  test('tests, barrels and non-component files owe no story', () => {
    write('package.json', storybookPkg());
    const res = structure(['src/components/index.ts', 'src/components/Card.test.tsx', 'src/hooks/useCart.ts', 'src/types.ts']);
    assert.deepEqual(storyErrors(res), []);
  });

  test('two components, one story in each directory: only the bare one fails', () => {
    write('package.json', storybookPkg());
    const res = structure(['src/a/A.tsx', 'src/a/A.stories.tsx', 'src/b/B.tsx']);
    assert.equal(storyErrors(res).length, 1);
    assert.match(storyErrors(res)[0], /src\/b\/B\.tsx/);
  });

  test('a project without Storybook is not asked for stories', () => {
    write('package.json', pkg());
    assert.deepEqual(storyErrors(structure(['src/components/Card.tsx'])), []);
  });

  test('a component outside ui.paths is not UI when the project declared where its UI lives', () => {
    write('package.json', storybookPkg());
    setConfig({ ui: { paths: ['apps/web/'] } });
    assert.deepEqual(storyErrors(structure(['tools/preview/App.tsx'])), []);
    assert.equal(storyErrors(structure(['apps/web/Card.tsx'])).length, 1);
  });

  test('rewriting an accepted screenshot is a plan defect; a new one is not', () => {
    write('package.json', storybookPkg());
    write('src/__screenshots__/Card.stories.tsx/default.png', 'png');
    const res = structure(['src/__screenshots__/Card.stories.tsx/default.png', 'src/__screenshots__/Card.stories.tsx/new.png']);
    const hits = res.json.errors.filter((e) => /accepted screenshot/.test(e));
    assert.equal(hits.length, 1);
    assert.match(hits[0], /default\.png/);
    assert.match(hits[0], /owner-decision/);
  });

  test('screenshots are nobody\'s business in a project without Storybook', () => {
    write('package.json', pkg());
    write('src/__screenshots__/a/default.png', 'png');
    assert.deepEqual(structure(['src/__screenshots__/a/default.png']).json.errors.filter((e) => /accepted screenshot/.test(e)), []);
  });

  test('the .storybook directory alone is a Storybook signal', () => {
    write('package.json', pkg());
    write('.storybook/main.ts', 'export default {};\n');
    assert.equal(storyErrors(structure(['src/Card.vue'])).length, 1);
  });
});

describe('config-advise: ui_skills', () => {
  beforeEach(() => { tmp = createTempProject(); });
  afterEach(() => cleanup(tmp));

  const advise = () => JSON.parse(runGsdTools(['config-advise', '--json'], tmp, env()).output);
  const ruleOf = (a, name) => a.rules.find((r) => r.rule === name);
  const recOf = (a, name) => a.recommendations.find((r) => r.rule === name);

  test('a DOM project with design skills installed is offered exactly the installed ones', () => {
    write('package.json', pkg());
    installSkill('impeccable');
    installSkill('antislop-ui');
    const rec = recOf(advise(), 'ui_skills');
    assert.deepEqual(rec.settings, { 'ui.skills': ['impeccable', 'antislop-ui'] });
    assert.match(rec.reason, /package\.json depends on react/);
  });

  test('a skill that is not installed is never offered', () => {
    write('package.json', pkg());
    assert.equal(recOf(advise(), 'ui_skills'), undefined);
    assert.equal(ruleOf(advise(), 'ui_skills').fired, false);
  });

  test('a project without UI stays silent even with the skills installed', () => {
    write('package.json', pkg({ dependencies: { elysia: '1.4.0' } }));
    installSkill('impeccable');
    assert.equal(ruleOf(advise(), 'ui_skills').fired, false);
  });

  test('ui.skills already set: nothing to recommend', () => {
    write('package.json', pkg());
    installSkill('impeccable');
    setConfig({ ui: { skills: ['antislop-ui'] } });
    const a = advise();
    assert.equal(ruleOf(a, 'ui_skills').already_enabled, true);
    assert.equal(recOf(a, 'ui_skills'), undefined);
  });

  test('--apply writes ui.skills, commits it on its own, and the way back is one config-set', () => {
    write('package.json', pkg());
    installSkill('impeccable');
    const r = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], tmp, env()).output);
    assert.deepEqual(readConfig().ui.skills, ['impeccable']);
    assert.match(r.line, /enabled ui\.skills/);
    assert.match(r.line, /config-set ui\.skills/);
    assert.deepEqual(r.commit.files, ['.planning/config.json']);
  });

  test('an owner who emptied ui.skills is never overridden', () => {
    write('package.json', pkg());
    installSkill('impeccable');
    runGsdTools(['config-advise', '--apply', '--json'], tmp, env());
    const config = readConfig();
    config.ui.skills = [];
    setConfig(config);
    const again = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], tmp, env()).output);
    assert.deepEqual(again.applied, []);
    assert.deepEqual(readConfig().ui.skills, []);
    assert.equal(ruleOf(advise(), 'ui_skills').declined, true);
  });
});

describe('config-advise: ui_stories', () => {
  beforeEach(() => { tmp = createTempProject(); });
  afterEach(() => cleanup(tmp));

  const advise = () => JSON.parse(runGsdTools(['config-advise', '--json'], tmp, env()).output);
  const recOf = (a, name) => a.recommendations.find((r) => r.rule === name);

  test('Storybook with a story-test script: the run joins verify_gates', () => {
    write('package.json', storybookPkg());
    const rec = recOf(advise(), 'ui_stories');
    assert.deepEqual(rec.settings, { 'workflow.verify_gates': { stories: 'npm run test-storybook' } });
  });

  test('the package manager follows the lockfile', () => {
    write('package.json', storybookPkg());
    write('pnpm-lock.yaml', '');
    assert.equal(recOf(advise(), 'ui_stories').settings['workflow.verify_gates'].stories, 'pnpm run test-storybook');
  });

  test('Storybook without a script that runs the stories: silent (no command to guess)', () => {
    write('package.json', storybookPkg({ build: 'tsc' }));
    assert.equal(recOf(advise(), 'ui_stories'), undefined);
  });

  test('no Storybook: silent', () => {
    write('package.json', pkg({ scripts: { 'test-storybook': 'x' } }));
    assert.equal(recOf(advise(), 'ui_stories'), undefined);
  });

  test('the owner\'s existing checks are kept next to the new one', () => {
    write('package.json', storybookPkg());
    setConfig({ workflow: { verify_gates: { tests: 'npm test' } } });
    assert.deepEqual(recOf(advise(), 'ui_stories').settings['workflow.verify_gates'], { tests: 'npm test', stories: 'npm run test-storybook' });
  });

  test('already recorded (by name or by command): nothing to recommend', () => {
    write('package.json', storybookPkg());
    setConfig({ workflow: { verify_gates: { ui: 'npm run test-storybook' } } });
    assert.equal(recOf(advise(), 'ui_stories'), undefined);
  });

  test('--apply records the check and the line says it will run by itself', () => {
    write('package.json', storybookPkg());
    const r = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], tmp, env()).output);
    assert.deepEqual(readConfig().workflow.verify_gates, { stories: 'npm run test-storybook' });
    assert.match(r.line, /will run automatically at verification: stories: npm run test-storybook/);
  });

  test('a stories-only verify_gates does not hide the missing tests/lint rule', () => {
    write('package.json', storybookPkg());
    runGsdTools(['config-advise', '--apply', '--json'], tmp, env());
    const a = advise();
    const gates = a.rules.find((r) => r.rule === 'verify_gates');
    assert.equal(gates.already_enabled, false);
  });

  test('a monorepo script (needs --prefix) is recommended but not applied by itself', () => {
    write('package.json', pkg());
    write('apps/web/package.json', storybookPkg());
    const a = advise();
    assert.equal(recOf(a, 'ui_stories').settings['workflow.verify_gates'].stories, 'npm --prefix apps/web run test-storybook');
    const applied = JSON.parse(runGsdTools(['config-advise', '--apply', '--json'], tmp, env()).output);
    assert.equal(applied.applied.some((x) => x.rule === 'ui_stories'), false);
  });
});
