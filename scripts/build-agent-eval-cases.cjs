#!/usr/bin/env node
'use strict';

/**
 * Build the agent eval case files (tests/evals/<agent>/*.json) from recorded leaks.
 *
 *   node scripts/build-agent-eval-cases.cjs --leaks <merged-leaks.json> [--out tests/evals] [--seed 1] [--check]
 *
 * Deterministic: the same leaks and seed write the same bytes. `--check` writes nothing and exits 1
 * when the files on disk differ from what the build would write. See docs/AGENT-EVALS.md.
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildCaseSet, AGENT_SCOPES } = require('./agent-eval-lib.cjs');

function parseArgs(argv) {
  const opts = { out: path.join(__dirname, '..', 'tests', 'evals'), seed: 1, check: false, leaks: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--leaks') opts.leaks = argv[++i];
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--seed') opts.seed = Number(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!opts.leaks) throw new Error('--leaks <merged-leaks.json> is required');
  if (!Number.isInteger(opts.seed)) throw new Error('--seed must be an integer');
  return opts;
}

/** The files a build writes, as `[relativePath, text]` pairs: one JSON file per case plus a manifest per agent. */
function renderFiles(leaks, seed) {
  const { split, byAgent } = buildCaseSet(leaks, { seed });
  const files = [];
  for (const agent of Object.keys(AGENT_SCOPES)) {
    const cases = byAgent[agent];
    for (const testCase of cases) files.push([path.join(agent, `${testCase.id}.json`), `${JSON.stringify(testCase, null, 2)}\n`]);
    const manifest = {
      schema: 1,
      agent,
      seed,
      leak_cases: cases.filter((c) => c.kind === 'leak').length,
      clean_cases: cases.filter((c) => c.kind === 'clean').length,
      holdout_projects: split.holdout,
      dev_projects: split.dev,
      cases: cases.map((c) => c.id),
    };
    files.push([path.join(agent, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`]);
  }
  return files;
}

function main(argv) {
  const opts = parseArgs(argv);
  const leaks = JSON.parse(fs.readFileSync(opts.leaks, 'utf8'));
  const files = renderFiles(leaks, opts.seed);
  if (opts.check) {
    const drift = files.filter(([rel, text]) => !fs.existsSync(path.join(opts.out, rel)) || fs.readFileSync(path.join(opts.out, rel), 'utf8') !== text);
    drift.forEach(([rel]) => process.stderr.write(`drift: ${rel}\n`));
    return drift.length === 0 ? 0 : 1;
  }
  for (const agent of Object.keys(AGENT_SCOPES)) fs.rmSync(path.join(opts.out, agent), { recursive: true, force: true });
  for (const [rel, text] of files) {
    fs.mkdirSync(path.dirname(path.join(opts.out, rel)), { recursive: true });
    fs.writeFileSync(path.join(opts.out, rel), text);
  }
  process.stdout.write(`${files.length} files written under ${opts.out}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { parseArgs, renderFiles, main };
