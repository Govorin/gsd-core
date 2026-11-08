#!/usr/bin/env node
'use strict';

/**
 * Agent meta-review pilot runner (F9). Runs one agent's eval cases against the full prompt and,
 * optionally, against copies with one section cut out, then prints a summary.
 *
 *   node scripts/eval-agents.cjs --agent gsd-verifier [--adapter dry|exec] [--runs 3]
 *        [--ablate all|sec1,sec2] [--agent-cmd "<cmd>"] [--judge-cmd "<cmd>"]
 *        [--fixtures map.json] [--max-runs N] [--cases dir] [--json]
 *
 * The model call is an adapter. `dry` is deterministic and free (a pipeline check). `exec` spawns
 * `--agent-cmd` once per run, JSON payload on stdin, `{ "report": "...", "tokens": 0 }` on stdout.
 * Live runs cost money and are never part of `npm test`; see docs/AGENT-EVALS.md.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('./agent-eval-lib.cjs');

const DRY_MODES = Object.freeze(['oracle', 'silent', 'noisy']);
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

function parseArgs(argv) {
  const opts = {
    agent: null,
    adapter: 'dry',
    dryMode: 'oracle',
    runs: 3,
    ablate: [],
    agentCmd: null,
    judgeCmd: null,
    fixtures: null,
    maxRuns: Infinity,
    cases: null,
    json: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    root: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--agent') opts.agent = argv[++i];
    else if (arg === '--adapter') opts.adapter = argv[++i];
    else if (arg === '--dry-mode') opts.dryMode = argv[++i];
    else if (arg === '--runs') opts.runs = Number(argv[++i]);
    else if (arg === '--ablate') {
      const value = argv[++i];
      opts.ablate = value === 'all' ? 'all' : value.split(',').filter(Boolean);
    } else if (arg === '--agent-cmd') opts.agentCmd = argv[++i];
    else if (arg === '--judge-cmd') opts.judgeCmd = argv[++i];
    else if (arg === '--fixtures') opts.fixtures = argv[++i];
    else if (arg === '--max-runs') opts.maxRuns = Number(argv[++i]);
    else if (arg === '--cases') opts.cases = path.resolve(argv[++i]);
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (arg === '--root') opts.root = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!opts.agent || !lib.AGENT_SCOPES[opts.agent]) throw new Error(`--agent must be one of: ${Object.keys(lib.AGENT_SCOPES).join(', ')}`);
  if (!['dry', 'exec'].includes(opts.adapter)) throw new Error('--adapter must be dry or exec');
  if (!DRY_MODES.includes(opts.dryMode)) throw new Error(`--dry-mode must be one of: ${DRY_MODES.join(', ')}`);
  if (opts.adapter === 'exec' && !opts.agentCmd) throw new Error('--adapter exec needs --agent-cmd');
  if (!Number.isInteger(opts.runs) || opts.runs < 1) throw new Error('--runs must be a positive integer');
  if (Number.isNaN(opts.maxRuns)) throw new Error('--max-runs must be a number');
  return opts;
}

function loadCases(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'manifest.json')
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

/** Deterministic stand-in for a model. `oracle` finds every leak and nothing else, `silent` finds nothing, `noisy` repeats every anchor. */
function dryAdapter(mode) {
  return async ({ testCase }) => {
    const anchors = testCase.expect.anchors.join(' ');
    const finds = mode === 'noisy' || (mode === 'oracle' && testCase.kind === 'leak');
    const report = finds ? `Finding: ${anchors}` : 'No findings.';
    return { report, tokens: report.length };
  };
}

/** Split a command line on whitespace (no shell: quoting is not interpreted). */
function splitCommand(text) {
  return text.trim().split(/\s+/).filter(Boolean);
}

function execJson(command, payload, { cwd, timeoutMs }) {
  const [file, ...args] = splitCommand(command);
  const result = spawnSync(file, args, { input: JSON.stringify(payload), encoding: 'utf8', cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`adapter ${file} failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`adapter ${file} exited ${result.status}: ${String(result.stderr).slice(0, 500)}`);
  return JSON.parse(result.stdout);
}

function execAdapter(command, fixtures, timeoutMs) {
  return async ({ variant, testCase, run }) => {
    const fixture = fixtures[testCase.id];
    if (!fixture || !fixture.path) return { skipped: 'no fixture mapped' };
    const payload = { agent: testCase.agent, variant: { name: variant.name, removed: variant.removed, prompt: variant.prompt }, case: testCase, run, cwd: fixture.path };
    const out = execJson(command, payload, { cwd: fixture.path, timeoutMs });
    return { report: String(out.report ?? ''), tokens: Number(out.tokens) || 0 };
  };
}

function execJudge(command, timeoutMs) {
  return (testCase, report) => Boolean(execJson(command, { case: testCase, report }, { cwd: process.cwd(), timeoutMs }).flagged);
}

function formatPct(value) {
  return value === null ? 'n/a' : `${Math.round(value * 100)}%`;
}

function formatDelta(value) {
  return value === null ? 'n/a' : value.toFixed(2);
}

function formatSummary(agent, summary, runs, caseCount) {
  const lines = [
    `agent ${agent}: ${caseCount} cases x ${summary.variants.length} variants x ${runs} runs`,
    '',
    'variant | bytes | recall@1 | pass^k | FP | holdout recall@1 | skipped | tokens',
  ];
  for (const v of summary.variants) {
    lines.push(
      `${v.name} | ${v.bytes} | ${formatPct(v.all.recall_at_1)} | ${formatPct(v.all.pass_hat_k)} | ${formatPct(v.all.false_positive_rate)} | ${formatPct(v.holdout.recall_at_1)} | ${v.all.skipped} | ${v.all.tokens}`,
    );
  }
  if (summary.ablations.length > 0) {
    lines.push('', 'section | bytes saved | recall delta | FP delta | load-bearing');
    for (const a of summary.ablations) {
      lines.push(`${a.section} | ${a.bytes_saved} | ${formatDelta(a.recall_delta)} | ${formatDelta(a.fp_delta)} | ${a.load_bearing === null ? 'n/a' : a.load_bearing}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function main(argv, { root = path.join(__dirname, '..'), write = (text) => process.stdout.write(text) } = {}) {
  const opts = parseArgs(argv);
  if (opts.root) root = opts.root;
  const cases = loadCases(opts.cases || path.join(root, 'tests', 'evals', opts.agent));
  const markdown = fs.readFileSync(path.join(root, 'agents', `${opts.agent}.md`), 'utf8');
  const variants = lib.buildVariants(markdown, opts.ablate);
  const fixtures = opts.fixtures ? JSON.parse(fs.readFileSync(opts.fixtures, 'utf8')) : {};
  const runAgent = opts.adapter === 'dry' ? dryAdapter(opts.dryMode) : execAdapter(opts.agentCmd, fixtures, opts.timeoutMs);
  const judge = opts.judgeCmd ? execJudge(opts.judgeCmd, opts.timeoutMs) : undefined;
  const results = await lib.runEval({ cases, variants, runs: opts.runs, runAgent, judge, maxRuns: opts.maxRuns });
  const summary = lib.summarize(results, variants);
  write(opts.json ? `${JSON.stringify({ agent: opts.agent, runs: opts.runs, cases: cases.length, summary }, null, 2)}\n` : formatSummary(opts.agent, summary, opts.runs, cases.length));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
    },
  );
}

module.exports = { parseArgs, loadCases, dryAdapter, splitCommand, formatSummary, main };
