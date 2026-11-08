#!/usr/bin/env node
'use strict';

/**
 * Live adapter for scripts/eval-agents.cjs: runs one case through `claude -p` with the variant's
 * prompt as the system prompt, inside the case's materialized fixture checkout. Costs money.
 * Reads the runner's JSON payload on stdin, writes `{ report, tokens }` on stdout.
 */

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const TASKS = Object.freeze({
  'gsd-verifier': (unit) => `Verify that the work for ${unit} delivers what its phase promised. Write the verification report to stdout.`,
  'gsd-code-reviewer': (unit) => `Review the source changed for ${unit}. Write the review report to stdout.`,
  'gsd-plan-checker': (unit) => `Check the plans for ${unit} against the phase goal before execution. Write the verdict and issues to stdout.`,
});
const ALLOWED_TOOLS = 'Read,Grep,Glob,Bash';

/** argv of the `claude` call for one payload. Pure, so the command line is testable without a model. */
function buildClaudeArgs(payload, { maxTurns = 30 } = {}) {
  const task = TASKS[payload.agent];
  if (!task) throw new Error(`no task template for agent ${payload.agent}`);
  return ['-p', task(payload.case.unit), '--append-system-prompt', payload.variant.prompt, '--output-format', 'json', '--max-turns', String(maxTurns), '--allowedTools', ALLOWED_TOOLS];
}

function parseClaudeOutput(stdout) {
  const out = JSON.parse(stdout);
  const usage = out.usage || {};
  return { report: String(out.result ?? ''), tokens: (usage.input_tokens || 0) + (usage.output_tokens || 0) };
}

function main() {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const result = spawnSync('claude', buildClaudeArgs(payload), { cwd: payload.cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    process.stderr.write(`claude failed: ${result.error ? result.error.message : result.stderr}\n`);
    return 1;
  }
  process.stdout.write(JSON.stringify(parseClaudeOutput(result.stdout)));
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { buildClaudeArgs, parseClaudeOutput };
