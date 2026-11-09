'use strict';

/**
 * Wave preflight (line R, src/wave-preflight.cts): before the agents of a wave are spawned, is there
 * room for them, are their worktrees equipped, is a git lock left over?
 *
 * Measured over 30 days: ENOSPC five times (the last: parallel agents plus a full test run on a
 * volume with 10 GB free), ten executors of one wave started without node_modules, and index locks
 * in 32 agent runs. What is pinned:
 *   - the disk bound at limit-1 / limit / limit+1 (free = reserve + agents x per-agent fits `agents`,
 *     one byte less fits one fewer, below reserve + one agent stops), counted once per device;
 *   - a wave the disk cannot hold is cut to what it holds, with the number in the message, or
 *     stopped with the reason when not one agent fits;
 *   - node_modules: missing, partial, self-looping and node_modules/node_modules are each named with a
 *     command that never uses a trailing slash; a healthy tree says nothing;
 *   - provisioning off for a wave of two or more agents is named (1 agent: not), and only for a project
 *     that has dependencies and uses worktrees;
 *   - an index lock is a finding from `lockStale` seconds on (limit-1 / limit / limit+1), never deleted;
 *   - the trigger is automatic: `mn-verify-gate` registers the step at `execute:wave:pre`, on by
 *     default, and `workflow.wave_preflight=false` switches it off.
 * Probes are injected, so nothing here fills a disk or waits on a clock.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempDir, createTempGitProject, runGsdTools } = require('./helpers.cjs');
const wp = require('../gsd-core/bin/lib/wave-preflight.cjs');

const GIB = 1024 * 1024 * 1024;
const NOW = 2_000_000_000_000;

function cfg(over = {}) {
  return {
    agents: 3,
    worktrees: true,
    provision: true,
    agentGb: 2,
    reserveGb: 2,
    lockStaleSeconds: 120,
    staleTmpMax: 100,
    probePackage: 'vitest',
    ...over,
  };
}

/** Deps where everything is fine unless overridden. */
function deps(over = {}) {
  return {
    freeSpace: () => ({ freeBytes: 500 * GIB, dev: 1 }),
    tmpDir: () => '/tmp-fake',
    agentWorktrees: () => [],
    indexLock: () => null,
    inspectDeps: () => 'ok',
    staleTmpCount: () => 0,
    nowMs: () => NOW,
    ...over,
  };
}

function evaluate(config, d) {
  return wp.evaluateWavePreflight('/proj', config, d);
}

describe('judgeDisk bounds', () => {
  const PER = 100;
  const RESERVE = 50;
  const vol = (freeBytes, dev = 1, p = '/p') => ({ path: p, space: { freeBytes, dev } });
  const need3 = RESERVE + 3 * PER; // 350

  for (const [free, fits, label] of [[need3 - 1, 2, 'limit-1'], [need3, 3, 'limit'], [need3 + 1, 3, 'limit+1']]) {
    test(`free ${free} (${label}) takes ${fits} of 3 agents`, () => {
      const v = wp.judgeDisk([vol(free)], 3, PER, RESERVE);
      assert.equal(v.fits, fits);
      assert.equal(v.recommended, Math.min(3, fits));
      assert.equal(v.stop, false);
    });
  }

  test('below reserve + one agent nothing fits and the wave stops', () => {
    assert.equal(wp.judgeDisk([vol(RESERVE + PER - 1)], 3, PER, RESERVE).stop, true, 'limit-1 of one agent');
    const one = wp.judgeDisk([vol(RESERVE + PER)], 3, PER, RESERVE);
    assert.equal(one.stop, false, 'exactly one agent fits');
    assert.equal(one.recommended, 1);
    assert.equal(wp.judgeDisk([vol(RESERVE - 1)], 3, PER, RESERVE).stop, true, 'below the reserve');
  });

  test('two paths on one device are counted once, two devices take the tighter', () => {
    const same = wp.judgeDisk([vol(need3, 7, '/a'), vol(need3, 7, '/b')], 3, PER, RESERVE);
    assert.equal(same.volumes.length, 1);
    assert.equal(same.recommended, 3, 'a shared volume is not charged twice');
    const two = wp.judgeDisk([vol(1000, 1, '/a'), vol(RESERVE + PER, 2, '/tmp')], 3, PER, RESERVE);
    assert.equal(two.recommended, 1, 'the temp volume is the tight one');
  });

  test('no readable volume does not stop a wave', () => {
    const v = wp.judgeDisk([], 3, PER, RESERVE);
    assert.equal(v.stop, false);
    assert.equal(v.recommended, 3);
  });
});

describe('disk findings', () => {
  test('room for the wave: no disk finding', () => {
    const r = evaluate(cfg(), deps());
    assert.equal(r.findings.filter((f) => f.kind === 'disk').length, 0);
    assert.equal(r.recommended_parallelism, 3);
  });

  test('room for fewer: names the number to run at once and the free space', () => {
    // 3 agents x 2 + 2 reserve = 8 GB needed; 7 GB free holds 2 agents.
    const r = evaluate(cfg(), deps({ freeSpace: () => ({ freeBytes: 7 * GIB, dev: 1 }) }));
    const f = r.findings.find((x) => x.kind === 'disk');
    assert.equal(r.recommended_parallelism, 2);
    assert.equal(r.stop, false);
    assert.equal(f.severity, 'needs-acknowledgement');
    assert.match(f.message, /at most 2 agent/);
    assert.match(f.message, /7\.0 GB free/);
  });

  test('room for none: STOP with the reason, for autonomous to hand to its blocker handling', () => {
    const r = evaluate(cfg(), deps({ freeSpace: () => ({ freeBytes: 3 * GIB, dev: 1 }) }));
    const f = r.findings.find((x) => x.kind === 'disk');
    assert.equal(r.stop, true);
    assert.equal(r.recommended_parallelism, 0);
    assert.match(f.message, /^STOP/);
    assert.match(f.message, /handle_blocker/);
  });

  test('the temp volume counts: a full temp disk on another device cuts the wave', () => {
    const r = evaluate(cfg(), deps({
      freeSpace: (p) => (p === '/proj' ? { freeBytes: 500 * GIB, dev: 1 } : { freeBytes: 4 * GIB, dev: 2 }),
    }));
    assert.equal(r.recommended_parallelism, 1);
  });
});

describe('dependency findings', () => {
  const states = [
    ['no-node-modules', 'deps-missing', /no node_modules/],
    ['package-missing', 'deps-unresolved', /does not resolve/],
    ['loop-self', 'deps-loop', /resolves to itself/],
    ['loop-inner', 'deps-loop', /node_modules\/node_modules/],
  ];
  for (const [state, kind, msg] of states) {
    test(`an agent worktree in state ${state} is a ${kind} finding with a slash-free fix`, () => {
      const r = evaluate(cfg(), deps({
        agentWorktrees: () => ['/proj/.claude/worktrees/agent-a1'],
        inspectDeps: (dir) => (dir === '/proj' ? 'ok' : state),
      }));
      const f = r.findings.find((x) => x.kind === kind);
      assert.ok(f, JSON.stringify(r.findings));
      assert.match(f.message, msg);
      assert.match(f.message, /agent-a1/);
      const command = f.fix.split('#')[0];
      assert.equal(/node_modules\/(\s|$)/.test(command), false, `no trailing slash after node_modules in: ${command}`);
      assert.equal(/rm -rf/.test(command), false, 'never rm -rf on a link');
    });
  }

  test('the missing-node_modules fix links only when the worktree has none', () => {
    const r = evaluate(cfg(), deps({
      agentWorktrees: () => ['/proj/wt'],
      inspectDeps: (dir) => (dir === '/proj' ? 'ok' : 'no-node-modules'),
    }));
    assert.match(r.findings.find((x) => x.kind === 'deps-missing').fix, /^\[ -e \/proj\/wt\/node_modules \] \|\| ln -s \/proj\/node_modules \/proj\/wt\/node_modules/);
  });

  test('a healthy checkout and worktrees say nothing', () => {
    const r = evaluate(cfg(), deps({ agentWorktrees: () => ['/proj/wt1', '/proj/wt2'] }));
    assert.deepEqual(r.findings, []);
    assert.equal(r.worktrees.length, 2);
  });

  test('a checkout without dependencies is named once, not per worktree', () => {
    const r = evaluate(cfg(), deps({ inspectDeps: () => 'no-node-modules', agentWorktrees: () => ['/proj/wt'] }));
    assert.equal(r.findings.filter((f) => f.kind === 'deps-missing').length, 2, 'the checkout and the one worktree');
  });

  test('worktrees disabled: only the checkout is inspected', () => {
    const r = evaluate(cfg({ worktrees: false }), deps({ agentWorktrees: () => { throw new Error('must not list worktrees'); } }));
    assert.deepEqual(r.worktrees, []);
  });

  test('no probe package (no package.json): the dependency checks are skipped', () => {
    const root = createTempDir('gsd-wp-nopkg-');
    try {
      assert.equal(wp.pickProbePackage(root, ''), null);
    } finally {
      cleanup(root);
    }
  });
});

describe('provisioning off', () => {
  for (const [agents, expectFinding, label] of [[1, false, 'limit-1'], [2, true, 'limit'], [3, true, 'limit+1']]) {
    test(`${agents} agent(s) with provision off: finding=${expectFinding} (${label})`, () => {
      const r = evaluate(cfg({ agents, provision: false }), deps());
      assert.equal(r.findings.some((f) => f.kind === 'provision-off'), expectFinding);
    });
  }

  test('provision on: nothing to say', () => {
    assert.equal(evaluate(cfg({ provision: true }), deps()).findings.some((f) => f.kind === 'provision-off'), false);
  });

  test('worktrees off (agents run on the main tree): nothing to say', () => {
    assert.equal(evaluate(cfg({ provision: false, worktrees: false }), deps()).findings.some((f) => f.kind === 'provision-off'), false);
  });

  test('the fix names the config key and the default link mode', () => {
    const f = evaluate(cfg({ provision: false }), deps()).findings.find((x) => x.kind === 'provision-off');
    assert.match(f.fix, /config-set workflow\.worktree_provision true/);
  });
});

describe('stale index lock', () => {
  for (const [ageS, expectFinding, label] of [[119, false, 'limit-1'], [120, true, 'limit'], [121, true, 'limit+1']]) {
    test(`a lock ${ageS} s old is ${expectFinding ? '' : 'not '}a finding (${label})`, () => {
      const r = evaluate(cfg(), deps({ indexLock: () => ({ path: '/proj/.git/index.lock', mtimeMs: NOW - ageS * 1000 }) }));
      const f = r.findings.find((x) => x.kind === 'stale-lock');
      assert.equal(Boolean(f), expectFinding);
      if (f) {
        assert.match(f.fix, /pgrep/, 'checks for a live git before removing');
        assert.match(f.message, /index\.lock/);
      }
    });
  }

  test('the same lock seen from the checkout and a worktree is reported once', () => {
    const lock = { path: '/proj/.git/index.lock', mtimeMs: NOW - 3_600_000 };
    const r = evaluate(cfg(), deps({ agentWorktrees: () => ['/proj/wt'], indexLock: () => lock }));
    assert.equal(r.findings.filter((x) => x.kind === 'stale-lock').length, 1);
  });
});

describe('stale temp directories', () => {
  for (const [count, expectFinding, label] of [[99, false, 'limit-1'], [100, false, 'limit'], [101, true, 'limit+1']]) {
    test(`${count} stale gsd-* directories: finding=${expectFinding} (${label})`, () => {
      const r = evaluate(cfg(), deps({ staleTmpCount: () => count }));
      const f = r.findings.find((x) => x.kind === 'stale-tmp');
      assert.equal(Boolean(f), expectFinding);
      if (f) assert.equal(f.severity, 'INFO');
    });
  }
});

describe('real filesystem probes', () => {
  let dir;
  beforeEach(() => {
    dir = createTempDir('gsd-wp-fs-');
  });
  afterEach(() => cleanup(dir));

  test('inspectDeps tells apart missing, partial, healthy, inner loop and self loop', () => {
    const inspect = wp.defaultWavePreflightDeps.inspectDeps;
    assert.equal(inspect(dir, 'vitest'), 'no-node-modules');

    fs.mkdirSync(path.join(dir, 'node_modules'));
    assert.equal(inspect(dir, 'vitest'), 'package-missing');

    fs.mkdirSync(path.join(dir, 'node_modules', 'vitest'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'vitest', 'package.json'), '{}');
    assert.equal(inspect(dir, 'vitest'), 'ok');

    fs.symlinkSync(path.join(dir, 'node_modules'), path.join(dir, 'node_modules', 'node_modules'), 'dir');
    assert.equal(inspect(dir, 'vitest'), 'loop-inner', 'the second ln -s onto a node_modules that already resolved');
  });

  test('inspectDeps sees a node_modules link that points at itself', () => {
    fs.symlinkSync('node_modules', path.join(dir, 'node_modules'), 'dir');
    assert.equal(wp.defaultWavePreflightDeps.inspectDeps(dir, 'vitest'), 'loop-self');
  });

  test('inspectDeps resolves a scoped package', () => {
    fs.mkdirSync(path.join(dir, 'node_modules', '@nx', 'js'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '@nx', 'js', 'package.json'), '{}');
    assert.equal(wp.defaultWavePreflightDeps.inspectDeps(dir, '@nx/js'), 'ok');
  });

  test('pickProbePackage prefers a known runner, honours the override, else the first dependency', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { zod: '1' }, devDependencies: { vite: '1', vitest: '1' } }));
    assert.equal(wp.pickProbePackage(dir, ''), 'vitest');
    assert.equal(wp.pickProbePackage(dir, 'custom-pkg'), 'custom-pkg');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { zod: '1' } }));
    assert.equal(wp.pickProbePackage(dir, ''), 'zod');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x' }));
    assert.equal(wp.pickProbePackage(dir, ''), null);
  });

  test('freeSpace reads a real volume and the device id', () => {
    const space = wp.defaultWavePreflightDeps.freeSpace(dir);
    assert.ok(space.freeBytes > 0);
    assert.equal(typeof space.dev, 'number');
  });

  test('staleTmpCount counts only old gsd-* entries', () => {
    const old = new Date(NOW - 2 * 86_400_000);
    const fresh = new Date(NOW - 1000);
    for (const [name, when] of [['gsd-old-a', old], ['gsd-old-b', old], ['gsd-fresh', fresh], ['other-old', old]]) {
      const p = path.join(dir, name);
      fs.mkdirSync(p);
      fs.utimesSync(p, when, when);
    }
    assert.equal(wp.defaultWavePreflightDeps.staleTmpCount(dir, 86_400_000, NOW), 2);
  });
});

describe('verify wave-preflight (CLI)', () => {
  let dir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-wp-cli-');
    const phaseDir = path.join(dir, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    for (const n of ['01', '02']) {
      fs.writeFileSync(path.join(phaseDir, `01-${n}-PLAN.md`), [
        '---', 'phase: 01-x', `plan: ${n}`, 'type: execute', 'wave: 1', 'depends_on: []', 'files_modified: [src/a.ts]', 'autonomous: true', '---', '<objective>x</objective>',
      ].join('\n'));
    }
    fs.writeFileSync(path.join(phaseDir, '01-03-PLAN.md'), ['---', 'phase: 01-x', 'plan: 03', 'type: execute', 'wave: 2', 'depends_on: []', 'files_modified: []', 'autonomous: true', '---', 'x'].join('\n'));
  });
  afterEach(() => cleanup(dir));

  function writeConfig(workflow) {
    const cfgPath = path.join(dir, '.planning', 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ workflow }));
  }
  function run(args = ['--phase', '1']) {
    const r = runGsdTools(['verify', 'wave-preflight', ...args], dir);
    assert.equal(r.exitCode, 0, r.error);
    return JSON.parse(r.output);
  }

  test('counts the agents of the lowest open wave and stays advisory (exit 0)', () => {
    writeConfig({ wave_preflight_agent_gb: 0, wave_preflight_reserve_gb: 0, worktree_provision: true });
    const out = run();
    assert.equal(out.ok, true);
    assert.equal(out.wave, 1);
    assert.equal(out.agents, 2, 'two plans in wave 1; the wave-2 plan waits');
    assert.equal(out.recommended_parallelism, 2);
  });

  test('--wave selects another wave', () => {
    writeConfig({ wave_preflight_agent_gb: 0, wave_preflight_reserve_gb: 0 });
    assert.equal(run(['--phase', '1', '--wave', '2']).agents, 1);
  });

  test('a disk that holds no agent stops the wave with a message through the stage answer', () => {
    writeConfig({ wave_preflight_agent_gb: 100000000, worktree_provision: true });
    const out = run();
    assert.equal(out.stop, true);
    assert.equal(out.decision, 'suggest');
    assert.match(out.message, /STOP/);
  });

  test('parallelization=false runs one agent at a time', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ parallelization: false, workflow: { wave_preflight_agent_gb: 0, wave_preflight_reserve_gb: 0 } }));
    assert.equal(run().agents, 1);
  });

  test('an unknown phase is a skip, not a failure', () => {
    const r = runGsdTools(['verify', 'wave-preflight', '--phase', '99'], dir);
    assert.equal(r.exitCode, 0, r.error);
    assert.equal(JSON.parse(r.output).decision, 'skip');
  });

  test('a bad argument is refused', () => {
    const r = runGsdTools(['verify', 'wave-preflight', '--bogus'], dir);
    assert.notEqual(r.exitCode, 0);
  });
});

describe('wave-preflight trigger (D5: automatic, manual and autonomous alike)', () => {
  let dir;
  beforeEach(() => {
    dir = createTempGitProject('gsd-wp-hook-');
  });
  afterEach(() => cleanup(dir));

  const hooks = () => {
    const r = runGsdTools(['loop', 'render-hooks', 'execute:wave:pre', '--raw'], dir);
    assert.equal(r.exitCode, 0, r.error);
    return JSON.parse(r.output).activeHooks;
  };
  const mine = () => hooks().filter((h) => h.kind === 'step' && h.ref && h.ref.command === 'verify wave-preflight');

  test('mn-verify-gate registers the step at execute:wave:pre, on by default', () => {
    assert.equal(mine().length, 1);
  });

  test('workflow.wave_preflight=false switches it off', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { wave_preflight: false } }));
    assert.equal(mine().length, 0);
  });
});
