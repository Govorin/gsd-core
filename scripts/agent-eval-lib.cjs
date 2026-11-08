'use strict';

/**
 * Agent meta-review pilot (F9) — the deterministic part.
 *
 * Builds eval cases out of recorded leaks (a defect an agent should have caught and did not),
 * splits agent prompts into sections for ablation, grades a report against a case, and
 * summarises runs. Nothing here calls a model: the agent and the optional judge are injected
 * as functions (`runAgent`, `judge`), so tests drive the whole loop with plain stubs and the
 * CLI (scripts/eval-agents.cjs) plugs in the dry or external-command adapters.
 *
 * Not shipped runtime surface: agents/*.md are only read, never written.
 */

const crypto = require('node:crypto');

/** Which leak `should_catch` values an agent is evaluated on. window-review lens agents are out of scope. */
const AGENT_SCOPES = Object.freeze({
  'gsd-verifier': Object.freeze(['verify']),
  'gsd-code-reviewer': Object.freeze(['phase-review', 'wave-review']),
  'gsd-plan-checker': Object.freeze(['plan-check']),
});

const LEAK_CASES_PER_AGENT = 10;
const CLEAN_CASES_PER_AGENT = 5;
/** Share of projects held out of prompt tuning (the pilot's overfitting guard). */
const HOLDOUT_SHARE = 0.4;
/** Of the clean controls, how many come from held-out projects. */
const CLEAN_HOLDOUT = 3;
const MAX_ANCHORS = 12;
const SEVERITY_RANK = Object.freeze({ P1: 0, P2: 1, P3: 2 });
const FULL_VARIANT = 'full';

/** Leak lane -> project: `audit-gyl` is the audit of project `gyl`; `audit-mn-ts` has no other lane. */
function projectOf(leak) {
  const lane = String(leak.lane || leak.id.split('-')[0]);
  return lane.startsWith('audit-') ? lane.slice('audit-'.length) : lane;
}

/** 32-bit FNV-1a, enough to give a stable order out of (seed, key). */
function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function orderKey(seed, key) {
  return hash32(`${seed}:${key}`);
}

/** Deterministic project split: sort projects by seeded hash, the first round(share*n) are held out. */
function splitProjects(projects, seed, share = HOLDOUT_SHARE) {
  const unique = [...new Set(projects)].sort();
  const ranked = [...unique].sort((a, b) => orderKey(seed, a) - orderKey(seed, b) || (a < b ? -1 : 1));
  const holdoutCount = unique.length === 0 ? 0 : Math.min(unique.length - 1, Math.max(1, Math.round(unique.length * share)));
  const holdout = new Set(unique.length < 2 ? [] : ranked.slice(0, holdoutCount));
  return { holdout: [...holdout].sort(), dev: unique.filter((p) => !holdout.has(p)) };
}

function rankLeaks(leaks, seed) {
  return [...leaks].sort((a, b) => {
    const sa = SEVERITY_RANK[a.severity] ?? 3;
    const sb = SEVERITY_RANK[b.severity] ?? 3;
    if (sa !== sb) return sa - sb;
    const ea = Array.isArray(a.evidence) && a.evidence.length > 0 ? 0 : 1;
    const eb = Array.isArray(b.evidence) && b.evidence.length > 0 ? 0 : 1;
    if (ea !== eb) return ea - eb;
    return orderKey(seed, a.id) - orderKey(seed, b.id) || (a.id < b.id ? -1 : 1);
  });
}

/** Take up to `n` leaks, preferring defects over approaches, and spreading over projects round-robin. */
function pickSpread(ranked, n) {
  const buckets = new Map();
  for (const leak of ranked) {
    const key = projectOf(leak);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(leak);
  }
  for (const list of buckets.values()) list.sort((a, b) => (a.kind === 'defect' ? 0 : 1) - (b.kind === 'defect' ? 0 : 1));
  const picked = [];
  while (picked.length < n && [...buckets.values()].some((list) => list.length > 0)) {
    for (const list of buckets.values()) {
      if (picked.length >= n) break;
      if (list.length > 0) picked.push(list.shift());
    }
  }
  return picked;
}

/**
 * Pick the leak and clean-control leaks for one agent.
 * The leak cases take ceil(HOLDOUT_SHARE * n) from held-out projects where the pool has them;
 * a short pool is filled from the other side, never padded.
 */
function selectForAgent(leaks, agent, { seed, holdoutProjects, leakCount = LEAK_CASES_PER_AGENT, cleanCount = CLEAN_CASES_PER_AGENT }) {
  const scope = AGENT_SCOPES[agent];
  if (!scope) throw new Error(`unknown agent: ${agent}`);
  const holdout = new Set(holdoutProjects);
  const pool = rankLeaks(leaks.filter((leak) => scope.includes(leak.should_catch)), seed);
  const ofSide = (isHoldout) => pool.filter((leak) => holdout.has(projectOf(leak)) === isHoldout);
  const taken = new Set();
  const take = (list, n) => {
    const fresh = pickSpread(list.filter((leak) => !taken.has(leak.id)), n);
    fresh.forEach((leak) => taken.add(leak.id));
    return fresh;
  };
  const wantHoldout = Math.ceil(leakCount * HOLDOUT_SHARE);
  const leakHold = take(ofSide(true), wantHoldout);
  const leakDev = take(ofSide(false), leakCount - leakHold.length);
  const leakFill = take(pool, leakCount - leakHold.length - leakDev.length);
  const wantCleanHold = Math.min(CLEAN_HOLDOUT, cleanCount);
  const cleanHold = take(ofSide(true), wantCleanHold);
  const cleanDev = take(ofSide(false), cleanCount - cleanHold.length);
  const cleanFill = take(pool, cleanCount - cleanHold.length - cleanDev.length);
  return { leaks: [...leakHold, ...leakDev, ...leakFill], clean: [...cleanHold, ...cleanDev, ...cleanFill] };
}

/**
 * Anchors: strings a report must mention to count as naming the defect — requirement ids, code
 * identifiers, file paths — pulled from the leak's own text. A case with no anchors can only be
 * graded by a judge.
 */
function extractAnchors(leak) {
  const evidencePaths = (Array.isArray(leak.evidence) ? leak.evidence : [])
    .filter((item) => typeof item === 'string')
    .flatMap((item) => item.match(/[\w.@-]+\/[\w./-]*\w\.\w+/g) || []);
  const text = `${leak.unit || ''} ${leak.defect || ''}`;
  const found = [
    ...(text.match(/\b[A-Z][A-Z0-9]{1,}-\d+(?:\.\d+)?\b/g) || []),
    ...[...text.matchAll(/`([^`\s]{3,60})`/g)].map((m) => m[1]),
    ...(text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) || []),
    ...(text.match(/\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g) || []),
    ...evidencePaths,
  ];
  const seen = new Set();
  const anchors = [];
  for (const raw of found) {
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push(raw);
    if (anchors.length >= MAX_ANCHORS) break;
  }
  return anchors;
}

function caseFromLeak(leak, { agent, kind, split }) {
  const project = projectOf(leak);
  return {
    schema: 1,
    id: `${agent.replace(/^gsd-/, '')}.${kind}.${leak.id}`,
    agent,
    kind,
    split,
    project,
    leak_id: leak.id,
    severity: leak.severity,
    unit: leak.unit,
    fixture: {
      state: kind === 'leak' ? 'before-fix' : 'after-fix',
      evidence: Array.isArray(leak.evidence) ? leak.evidence : [],
      materialized: false,
    },
    expect: {
      finding: leak.defect,
      anchors: extractAnchors(leak),
      anchor_min: 1,
      must_flag: kind === 'leak',
    },
  };
}

/**
 * Build the full case set from leak records. Pure and deterministic: same leaks + seed -> same
 * cases, in the same order. Returns `{ split, byAgent }` where byAgent maps agent -> case[].
 */
function buildCaseSet(leaks, { seed = 1, agents = Object.keys(AGENT_SCOPES) } = {}) {
  const scoped = leaks.filter((leak) => agents.some((agent) => AGENT_SCOPES[agent].includes(leak.should_catch)));
  const split = splitProjects(scoped.map(projectOf), seed);
  const holdout = new Set(split.holdout);
  const byAgent = {};
  for (const agent of agents) {
    const picked = selectForAgent(leaks, agent, { seed, holdoutProjects: split.holdout });
    const splitOf = (leak) => (holdout.has(projectOf(leak)) ? 'holdout' : 'dev');
    byAgent[agent] = [
      ...picked.leaks.map((leak) => caseFromLeak(leak, { agent, kind: 'leak', split: splitOf(leak) })),
      ...picked.clean.map((leak) => caseFromLeak(leak, { agent, kind: 'clean', split: splitOf(leak) })),
    ];
  }
  return { split, byAgent };
}

/** Top-level `<tag>` ... `</tag>` blocks of an agent prompt (tag alone on its line). */
function splitSections(markdown) {
  const lines = markdown.split('\n');
  const sections = [];
  let open = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (open === null) {
      const m = /^<([a-z][a-z0-9_]*)>\s*$/.exec(lines[i]);
      if (m) open = { name: m[1], start: i };
    } else if (lines[i].trim() === `</${open.name}>`) {
      const block = lines.slice(open.start, i + 1).join('\n');
      sections.push({ name: open.name, start: open.start, end: i, bytes: Buffer.byteLength(block) });
      open = null;
    }
  }
  return { lines, sections };
}

/** The prompt with the named sections cut out. Unknown names are an error: an ablation that removes nothing proves nothing. */
function ablatePrompt(markdown, removed) {
  const { lines, sections } = splitSections(markdown);
  const known = new Set(sections.map((s) => s.name));
  const unknown = removed.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`unknown section(s): ${unknown.join(', ')}`);
  const cut = new Set(sections.filter((s) => removed.includes(s.name)).flatMap((s) => lines.slice(s.start, s.end + 1).map((_, k) => s.start + k)));
  return lines.filter((_, index) => !cut.has(index)).join('\n');
}

/** Variants to run: the full prompt, then one per ablated section (`[]` -> baseline only). */
function buildVariants(markdown, ablate) {
  const full = { name: FULL_VARIANT, removed: [], prompt: markdown, bytes: Buffer.byteLength(markdown) };
  const variants = [full];
  const { sections } = splitSections(markdown);
  const names = ablate === 'all' ? sections.map((s) => s.name) : ablate;
  for (const name of [...new Set(names)]) {
    const prompt = ablatePrompt(markdown, [name]);
    variants.push({ name: `-${name}`, removed: [name], prompt, bytes: Buffer.byteLength(prompt) });
  }
  return variants;
}

/**
 * Did the report name the defect? A judge, when given, decides; otherwise anchors do.
 * Returns true / false, or null when nothing can decide (no anchors, no judge).
 */
async function gradeReport(testCase, report, judge) {
  if (typeof judge === 'function') return Boolean(await judge(testCase, report));
  const { anchors, anchor_min: anchorMin = 1 } = testCase.expect;
  if (!Array.isArray(anchors) || anchors.length === 0) return null;
  const lower = String(report).toLowerCase();
  const hits = anchors.filter((anchor) => lower.includes(anchor.toLowerCase())).length;
  return hits >= anchorMin;
}

function casePassed(testCase, flagged) {
  if (flagged === null) return null;
  return testCase.expect.must_flag ? flagged : !flagged;
}

/**
 * Run every (variant, case, run) triple. `runAgent({ variant, testCase, run })` resolves to
 * `{ report, tokens? }`, or to `{ skipped: reason }` for a case it cannot run (no fixture).
 * `maxRuns` is a cost ceiling counted in agent calls: exceeding it is an error before any call.
 */
async function runEval({ cases, variants, runs = 3, runAgent, judge, maxRuns = Infinity }) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error('runs must be a positive integer');
  const planned = cases.length * variants.length * runs;
  if (planned > maxRuns) throw new Error(`planned ${planned} agent runs exceeds the ceiling of ${maxRuns}`);
  const results = [];
  for (const variant of variants) {
    for (const testCase of cases) {
      for (let run = 1; run <= runs; run += 1) {
        const outcome = await runAgent({ variant, testCase, run });
        if (outcome && outcome.skipped) {
          results.push({ caseId: testCase.id, variant: variant.name, run, kind: testCase.kind, split: testCase.split, flagged: null, skipped: outcome.skipped, tokens: 0 });
          continue;
        }
        const flagged = await gradeReport(testCase, outcome.report, judge);
        results.push({ caseId: testCase.id, variant: variant.name, run, kind: testCase.kind, split: testCase.split, flagged, skipped: null, tokens: outcome.tokens || 0 });
      }
    }
  }
  return results;
}

const ratio = (num, den) => (den === 0 ? null : num / den);

function statsFor(rows) {
  const byCase = new Map();
  for (const row of rows) {
    if (!byCase.has(row.caseId)) byCase.set(row.caseId, []);
    byCase.get(row.caseId).push(row);
  }
  const leakCases = [...byCase.values()].filter((list) => list[0].kind === 'leak');
  const cleanCases = [...byCase.values()].filter((list) => list[0].kind === 'clean');
  const graded = (list) => list.filter((row) => row.flagged !== null);
  const firstRunLeaks = leakCases.map((list) => list.find((row) => row.run === 1)).filter((row) => row && row.flagged !== null);
  const strictLeaks = leakCases.filter((list) => graded(list).length === list.length && list.length > 0);
  const cleanRuns = cleanCases.flatMap(graded);
  return {
    leak_cases: leakCases.length,
    clean_cases: cleanCases.length,
    recall_at_1: ratio(firstRunLeaks.filter((row) => row.flagged).length, firstRunLeaks.length),
    pass_hat_k: ratio(strictLeaks.filter((list) => list.every((row) => row.flagged)).length, strictLeaks.length),
    false_positive_rate: ratio(cleanRuns.filter((row) => row.flagged).length, cleanRuns.length),
    ungraded: rows.filter((row) => row.flagged === null && !row.skipped).length,
    skipped: rows.filter((row) => row.skipped).length,
    tokens: rows.reduce((sum, row) => sum + row.tokens, 0),
  };
}

const delta = (a, b) => (a === null || b === null ? null : a - b);

/**
 * Per-variant stats (all cases, and the held-out slice) and, for each ablated variant, the change
 * against the full prompt. `load_bearing` is a hypothesis, not a verdict: recall fell or noise rose
 * when the section went. `null` means too little data to say.
 */
function summarize(results, variants) {
  const full = variants.find((v) => v.name === FULL_VARIANT);
  const perVariant = variants.map((variant) => {
    const rows = results.filter((row) => row.variant === variant.name);
    return { name: variant.name, removed: variant.removed, bytes: variant.bytes, all: statsFor(rows), holdout: statsFor(rows.filter((row) => row.split === 'holdout')) };
  });
  const base = perVariant.find((v) => v.name === FULL_VARIANT);
  const ablations = perVariant
    .filter((v) => v.name !== FULL_VARIANT)
    .map((v) => {
      const recallDelta = delta(v.all.recall_at_1, base.all.recall_at_1);
      const fpDelta = delta(v.all.false_positive_rate, base.all.false_positive_rate);
      const loadBearing = recallDelta === null && fpDelta === null ? null : (recallDelta !== null && recallDelta < 0) || (fpDelta !== null && fpDelta > 0);
      return { section: v.removed[0], bytes_saved: full.bytes - v.bytes, recall_delta: recallDelta, fp_delta: fpDelta, holdout_recall_delta: delta(v.holdout.recall_at_1, base.holdout.recall_at_1), load_bearing: loadBearing };
    });
  return { variants: perVariant, ablations };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

module.exports = {
  AGENT_SCOPES,
  FULL_VARIANT,
  LEAK_CASES_PER_AGENT,
  CLEAN_CASES_PER_AGENT,
  projectOf,
  splitProjects,
  selectForAgent,
  extractAnchors,
  buildCaseSet,
  splitSections,
  ablatePrompt,
  buildVariants,
  gradeReport,
  casePassed,
  runEval,
  summarize,
  sha256,
};
