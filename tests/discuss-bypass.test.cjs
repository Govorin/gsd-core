/**
 * Discuss-bypass signal (I1 + I2): a phase planned without a discussion is detected from the files.
 *
 * Evidence: asgard 01 and 01.2 and legion 13 held a CONTEXT.md and no DISCUSSION-LOG.md (nine other
 * legion phases had the log); in asgard the orchestrator filled an inserted phase's Goal and
 * Requirements by hand right after `phase insert`, so the Goal-placeholder guess (`inserted_placeholder`)
 * would never have fired. The signal reads the files and the `(INSERTED)` heading instead.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, cleanup } = require('./helpers.cjs');
const { createFixture, seedPhase } = require('./fixtures/index.cjs');
const {
  detectDiscussBypass,
  discussBypassFacts,
  DISCUSS_BYPASS_KIND,
} = require('../gsd-core/bin/lib/discuss-bypass.cjs');

const HAND_WRITTEN = '# Phase 2: Hotfix - Context\n\n**Gathered:** 2026-11-06\n**Status:** Ready for planning\n';
const STAMPED = (line) => `# Phase 2: Hotfix - Context\n\n**Gathered:** 2026-11-06\n${line}\n`;

describe('detectDiscussBypass (pure)', () => {
  test('an inserted phase with no CONTEXT.md and no DISCUSSION-LOG.md is a bypass', () => {
    const signal = detectDiscussBypass({ phaseHeading: 'Hotfix (INSERTED)', files: ['02.1-01-PLAN.md'], contextText: null });
    assert.equal(signal.kind, DISCUSS_BYPASS_KIND.INSERTED_WITHOUT_DISCUSS);
    assert.equal(signal.route, 'discuss-phase');
  });

  test('a filled-in Goal does not hide an inserted phase: only the files and the tag decide', () => {
    // The orchestrator wrote Goal and Requirements by hand; nothing about the heading changed.
    const signal = detectDiscussBypass({ phaseHeading: 'Scene graph core (INSERTED)', files: [], contextText: null });
    assert.equal(signal?.kind, DISCUSS_BYPASS_KIND.INSERTED_WITHOUT_DISCUSS);
  });

  test('a phase that is not inserted and has no CONTEXT.md is not a bypass (fix-up phases plan without one)', () => {
    assert.equal(detectDiscussBypass({ phaseHeading: 'Hotfix', files: [], contextText: null }), null);
  });

  test('a hand-written CONTEXT.md without DISCUSSION-LOG.md is a bypass', () => {
    const signal = detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md'], contextText: HAND_WRITTEN });
    assert.equal(signal.kind, DISCUSS_BYPASS_KIND.CONTEXT_WITHOUT_LOG);
  });

  test('a CONTEXT.md with its DISCUSSION-LOG.md is a discussed phase', () => {
    for (const log of ['02-DISCUSSION-LOG.md', 'DISCUSSION-LOG.md']) {
      assert.equal(
        detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md', log], contextText: HAND_WRITTEN }),
        null,
        log,
      );
    }
  });

  test('every generating path that writes no log stamps itself and is not a bypass', () => {
    for (const stamp of [
      '**Source:** PRD Express Path (docs/prd.md)',
      '**Source:** ADR Ingest Express Path (docs/adr)',
      '**Mode:** Auto-generated (discuss skipped via workflow.skip_discuss)',
      '**Source:** Smart discuss (autonomous)',
    ]) {
      assert.equal(
        detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md'], contextText: STAMPED(stamp) }),
        null,
        stamp,
      );
    }
  });

  test('a stamp must open a line: prose that merely mentions Source is still hand-written', () => {
    const text = '# Phase 2 - Context\n\nThe **Source:** of truth is the roadmap.\n';
    assert.equal(
      detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md'], contextText: text })?.kind,
      DISCUSS_BYPASS_KIND.CONTEXT_WITHOUT_LOG,
    );
  });

  test('an inserted phase with a hand-written CONTEXT.md reports the context rule, not silence', () => {
    const signal = detectDiscussBypass({ phaseHeading: 'Hotfix (INSERTED)', files: ['02.1-CONTEXT.md'], contextText: HAND_WRITTEN });
    assert.equal(signal?.kind, DISCUSS_BYPASS_KIND.CONTEXT_WITHOUT_LOG);
  });
});

describe('detectDiscussBypass is silent where skipping is not a bypass (CR-01, WR-01)', () => {
  test('workflow.skip_discuss is the owner choosing to skip: no signal for either kind', () => {
    assert.equal(detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md'], contextText: HAND_WRITTEN, skipDiscuss: true }), null);
    assert.equal(detectDiscussBypass({ phaseHeading: 'Hotfix (INSERTED)', files: [], contextText: null, skipDiscuss: true }), null);
  });

  test('a phase that already has plans is being re-planned: no signal for either kind', () => {
    assert.equal(detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md', '02-01-PLAN.md'], contextText: HAND_WRITTEN, hasPlans: true }), null);
    assert.equal(detectDiscussBypass({ phaseHeading: 'Hotfix (INSERTED)', files: ['02.1-01-PLAN.md'], contextText: null, hasPlans: true }), null);
  });

  test('the explicit false values leave the signal on', () => {
    const signal = detectDiscussBypass({ phaseHeading: 'Hotfix', files: ['02-CONTEXT.md'], contextText: HAND_WRITTEN, skipDiscuss: false, hasPlans: false });
    assert.equal(signal?.kind, DISCUSS_BYPASS_KIND.CONTEXT_WITHOUT_LOG);
  });

  test('the stamp plan-phase writes when the owner plans an inserted phase without discussion clears it', () => {
    const text = '# Phase 2.1 - Context\n\n**Gathered:** d\n**Status:** Ready\n**Mode:** Owner chose to plan without discussion (2026-11-06)\n';
    assert.equal(detectDiscussBypass({ phaseHeading: 'Hotfix (INSERTED)', files: ['02.1-CONTEXT.md'], contextText: text }), null);
  });
});

describe('init plan-phase / init phase-op report discuss_bypass', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.realpathSync(createFixture());
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 2: Core',
        '',
        '**Goal:** Build the core.',
        '',
        '### Phase 2.1: Hotfix (INSERTED)',
        '',
        '**Goal:** Fix the scene graph. Filled in by hand after phase insert.',
        '**Requirements**: MVP-01',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State\n');
  });
  afterEach(() => cleanup(tmpDir));

  function payload(verb, phase) {
    const result = runGsdTools(`init ${verb} ${phase}`, tmpDir);
    assert.ok(result.success, `init ${verb} ${phase} failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  for (const verb of ['plan-phase', 'phase-op']) {
    test(`init ${verb}: inserted phase with no CONTEXT.md and no log carries the bypass signal`, () => {
      seedPhase(tmpDir, '02.1-hotfix', {});
      const out = payload(verb, '2.1');
      assert.equal(out.discuss_bypass?.kind, DISCUSS_BYPASS_KIND.INSERTED_WITHOUT_DISCUSS);
      assert.equal(out.discuss_bypass.route, 'discuss-phase');
    });

    test(`init ${verb}: a hand-written CONTEXT.md is flagged; adding the log clears it`, () => {
      const dir = seedPhase(tmpDir, '02-core', { '02-CONTEXT.md': HAND_WRITTEN });
      assert.equal(payload(verb, '2').discuss_bypass?.kind, DISCUSS_BYPASS_KIND.CONTEXT_WITHOUT_LOG);
      fs.writeFileSync(path.join(dir, '02-DISCUSSION-LOG.md'), '# Log\n');
      assert.equal(payload(verb, '2').discuss_bypass, null);
    });

    test(`init ${verb}: an ordinary discussed phase reports no signal`, () => {
      seedPhase(tmpDir, '02-core', { '02-CONTEXT.md': HAND_WRITTEN, '02-DISCUSSION-LOG.md': '# Log\n' });
      assert.equal(payload(verb, '2').discuss_bypass, null);
    });
  }

  for (const verb of ['plan-phase', 'phase-op']) {
    test(`init ${verb}: workflow.skip_discuss=true silences a hand-written CONTEXT.md (CR-01 repro)`, () => {
      seedPhase(tmpDir, '02-core', { '02-CONTEXT.md': HAND_WRITTEN });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ workflow: { skip_discuss: true } }));
      assert.equal(payload(verb, '2').discuss_bypass, null);
    });

    test(`init ${verb}: a phase that already has a PLAN is not routed back to discuss (CR-01)`, () => {
      seedPhase(tmpDir, '02-core', { '02-CONTEXT.md': HAND_WRITTEN, '02-01-PLAN.md': '---\nphase: 02\n---\n' });
      assert.equal(payload(verb, '2').discuss_bypass, null);
    });
  }

  test('discussBypassFacts: an unreadable or missing phase directory yields no signal and no throw', () => {
    assert.equal(discussBypassFacts(path.join(tmpDir, 'does-not-exist'), 'Hotfix'), null);
    assert.equal(discussBypassFacts(null, 'Hotfix'), null);
    assert.equal(discussBypassFacts(null, 'Hotfix (INSERTED)')?.kind, DISCUSS_BYPASS_KIND.INSERTED_WITHOUT_DISCUSS);
  });
});
