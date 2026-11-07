/**
 * Discuss-bypass routing (I1 + I2): where the signal from `init` is acted on.
 *
 * The signal itself is pinned in tests/discuss-bypass.test.cjs. This suite pins the places that
 * read it, because a signal nobody reads closes nothing (D5): plan-phase §4 for the manual path,
 * autonomous §3a for the unattended one, and insert-phase / add-phase so a fresh phase starts
 * at discuss instead of at plan.
 *
 * It also pins the contract between the signal and the writers: every shipped path that writes a
 * CONTEXT.md without a DISCUSSION-LOG.md must stamp itself, or the signal would fire on its output.
 * It cannot prove a model follows the text.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { detectDiscussBypass } = require('../gsd-core/bin/lib/discuss-bypass.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

function section(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  assert.notEqual(a, -1, `missing section start: ${startMarker}`);
  const b = text.indexOf(endMarker, a + startMarker.length);
  assert.notEqual(b, -1, `missing section end: ${endMarker}`);
  return text.slice(a, b);
}

describe('insert-phase and add-phase start a fresh phase at discuss, not at plan', () => {
  const insert = read('gsd-core', 'workflows', 'insert-phase.md');
  const add = read('gsd-core', 'workflows', 'add-phase.md');

  test('insert-phase: the STATE pointer and Next Up name discuss-phase', () => {
    assert.match(insert, /"Next recommended run":"\/gsd:discuss-phase \{decimal_phase\}"/);
    const completion = section(insert, '<step name="completion">', '</step>');
    assert.match(completion, /`\/gsd:discuss-phase \{decimal_phase\}`/);
    assert.doesNotMatch(completion, /`\/gsd:plan-phase \{decimal_phase\}`/);
    assert.doesNotMatch(insert, /"Next recommended run":"\/gsd:plan-phase/);
  });

  test('insert-phase: the impact review also asks what the new phase needs scheduled after it', () => {
    assert.match(insert, /whether \{decimal_phase\} needs anything scheduled after it/);
  });

  test('add-phase: Next Up names discuss-phase', () => {
    const next = section(add, '## ▶ Next Up', '**Also available:**');
    assert.match(next, /`\/gsd:discuss-phase \{N\}`/);
    assert.doesNotMatch(next, /`\/gsd:plan-phase \{N\}`/);
  });
});

describe('plan-phase §4 acts on discuss_bypass (manual path)', () => {
  const planPhase = read('gsd-core', 'workflows', 'plan-phase.md');
  const step = read('gsd-core', 'workflows', 'plan-phase', 'steps', 'discuss-bypass.md');

  test('init parsing lists the field and §4 reads the step file when it is set', () => {
    assert.match(planPhase, /`has_context`, `discuss_bypass`, `has_reviews`/);
    const s4 = section(planPhase, '## 4. Load CONTEXT.md', '## 4.5.');
    assert.match(s4, /If `discuss_bypass` is not null, first read and execute `gsd-core\/workflows\/plan-phase\/steps\/discuss-bypass\.md`/);
  });

  test('the step offers exactly two options, discuss first and carrying the pointer', () => {
    assert.match(step, /1\. \*\*Run discuss-phase first \(Recommended\)\*\*/);
    assert.match(step, /2\. \*\*Plan without discussion\*\*/);
    assert.ok(step.indexOf('Run discuss-phase first') < step.indexOf('Plan without discussion'));
    assert.match(step, /Do not add, rename, reorder or move the pointer/);
  });

  test('discuss is never invoked nested, and the owner choice to continue is put on the record', () => {
    assert.match(step, /Do NOT invoke discuss-phase nested/);
    assert.match(step, /\*\*Source:\*\* Owner accepted CONTEXT\.md without discussion/);
  });

  test('the stamp the step writes clears the signal', () => {
    const text = '# Phase 2 - Context\n\n**Gathered:** d\n**Status:** Ready\n**Source:** Owner accepted CONTEXT.md without discussion (2026-11-06)\n';
    assert.equal(detectDiscussBypass({ phaseHeading: 'X', files: ['02-CONTEXT.md'], contextText: text }), null);
  });
});

describe('autonomous §3a acts on discuss_bypass (unattended path)', () => {
  const auto = read('gsd-core', 'workflows', 'autonomous.md');
  const s3a = section(auto, '**3a. Smart Discuss**', '**3a.5.');

  test('a present CONTEXT.md only skips discuss when no bypass signal is set', () => {
    assert.match(s3a, /Parse `has_context` and `discuss_bypass` from JSON/);
    assert.match(s3a, /\*\*If has_context is true and `discuss_bypass` is null:\*\* Skip discuss/);
    assert.match(s3a, /\*\*If has_context is true and `discuss_bypass` is not null:\*\*[^\n]*do not skip/);
  });

  test('discuss runs in the main context, never as a subagent', () => {
    assert.match(s3a, /Run it here, never as a subagent \(it cannot ask, #1009\)/);
  });
});

describe('every CONTEXT.md writer without a DISCUSSION-LOG stamps itself', () => {
  // The signal keys on a line-initial **Source:** / **Mode:**. These are the shipped writers that
  // produce a CONTEXT.md and no log; if one lost its stamp the signal would flag its own output.
  const writers = [
    ['smart discuss (autonomous)', ['gsd-core', 'references', 'autonomous-smart-discuss.md']],
    ['skip_discuss minimal context', ['gsd-core', 'workflows', 'autonomous', 'templates', 'minimal-context.md']],
    ['PRD express path', ['gsd-core', 'workflows', 'plan-phase', 'steps', 'prd-express-path.md']],
  ];
  for (const [name, parts] of writers) {
    test(`${name} writes a stamped CONTEXT.md`, () => {
      const text = read(...parts);
      assert.match(text, /^\*\*(?:Source|Mode):\*\*/m, `${parts.join('/')} must carry a line-initial **Source:** or **Mode:** stamp`);
    });
  }

  test('ADR ingest express path names its **Source:** stamp', () => {
    assert.match(read('gsd-core', 'workflows', 'plan-phase', 'steps', 'adr-ingest-express-path.md'), /include `\*\*Source:\*\* ADR Ingest Express Path/);
  });

  test('the smart-discuss template stamp is the one the signal recognises', () => {
    const text = read('gsd-core', 'references', 'autonomous-smart-discuss.md');
    const template = section(text, '# Phase {PHASE_NUM}: {Phase Name} - Context', '<domain>');
    assert.equal(detectDiscussBypass({ phaseHeading: 'X', files: ['01-CONTEXT.md'], contextText: template }), null);
  });
});

describe('smart discuss starts from an existing hand-written CONTEXT.md instead of overwriting it (CR-01)', () => {
  const smart = read('gsd-core', 'references', 'autonomous-smart-discuss.md');
  const existing = section(smart, '**Existing CONTEXT.md of THIS phase', '## Sub-step 2');

  test('it reads the existing file in full and builds its starting decisions from it', () => {
    assert.match(existing, /Read `\$\{phase_dir\}\/\$\{padded_phase\}-CONTEXT\.md`\s+in full before anything else/);
    assert.match(existing, /every `D-NN`/);
  });

  test('the existing decision is the recommended answer and the rewrite drops none silently', () => {
    assert.match(existing, /the recommended answer to a question the file already decides is \*\*that decision\*\*/);
    assert.match(existing, /same `D-NN` ids/);
    assert.match(existing, /dropping none silently/);
  });

  test('the fixed template applies to a new file only; an existing one is extended, not flattened (WR-N5)', () => {
    assert.match(existing, /\*\*The Sub-step 5 template is for a NEW file\.\*\*/);
    assert.match(existing, /numbered decisions stay `\*\*D-NN:\*\* …`, a `<canonical_refs>` block, a `## Owner Questions` section and\s+any other section of the original/);
    assert.match(existing, /"Use exactly this\s+structure" applies only when there was no CONTEXT\.md to start from/);
  });

  test('the infrastructure shortcut never replaces an existing file', () => {
    assert.match(existing, /Infrastructure detection \(below\) does NOT apply/);
    assert.match(smart, /\*\*If infrastructure-only \(and no CONTEXT\.md exists for this phase\):\*\*/);
  });
});

describe('the plan-phase step does not repeat itself or ask where it must not (WR-01)', () => {
  const step = read('gsd-core', 'workflows', 'plan-phase', 'steps', 'discuss-bypass.md');

  test('it states the signal is silent for skip_discuss and for plans, so reviews, gaps and re-plans never ask', () => {
    assert.match(step, /silent when `workflow\.skip_discuss` is on and when the phase has PLAN files/);
    assert.match(step, /`--reviews`,\s+`--gaps` and every re-plan never reach this step/);
  });

  test('an inserted phase planned without discussion gets a stamped CONTEXT.md that is the record', () => {
    assert.match(step, /\*\*Mode:\*\* Owner chose to plan without discussion \(\{date\}\)/);
    assert.match(step, /is why the question is not asked again on the next run/);
    const stamped = '# Phase 2.1 - Context\n\n**Status:** Ready\n**Mode:** Owner chose to plan without discussion (2026-11-06)\n';
    assert.equal(detectDiscussBypass({ phaseHeading: 'X (INSERTED)', files: ['02.1-CONTEXT.md'], contextText: stamped }), null);
  });

  test('assumptions mode relabels option 1 as section 4 does', () => {
    assert.match(step, /"Gather context \(assumptions mode\)" when `DISCUSS_MODE` is `assumptions`/);
  });
});
