/**
 * Carry-over queue for the ADR-22 source-grounding pass (plan-checker Dimension 13).
 *
 * The pass checks at most `cap` symbols. The checker is a fresh agent on every `plan-phase` iteration and
 * remembers nothing, so "the rest is checked next pass" needs a carrier that is not the agent: a small file in the
 * phase directory. Without it every pass would see itself as the first, re-check the same first `cap` symbols and
 * never reach symbol `cap + 1`.
 *
 * `planGroundingPass` is pure: carried symbols (left over by earlier passes) go first, then the symbols this pass
 * wants (new or changed), duplicates dropped; the first `cap` are checked now, the rest is the new carry-over.
 * `runGroundingQueue` wraps it with the carry-over file: read it, plan, write the remainder back (or delete the
 * file when nothing remains).
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_GROUNDING_CAP = 60;

export interface GroundingPassPlan {
  check: string[];
  remaining: string[];
  unchecked: number;
}

function cleanList(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const s = raw.trim();
    if (s === '' || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** Pure: carried first, then wanted, deduplicated; the first `cap` are checked now, the rest carries over. */
export function planGroundingPass(input: { carried: readonly string[]; wanted: readonly string[]; cap: number }): GroundingPassPlan {
  const cap = Math.max(0, Math.floor(input.cap));
  const queue = cleanList([...input.carried, ...input.wanted]);
  const check = queue.slice(0, cap);
  const remaining = queue.slice(cap);
  return { check, remaining, unchecked: remaining.length };
}

function readCarried(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return text.split(/\r?\n/);
}

/** I/O wrapper: plan one pass against the carry-over file and persist what is left. */
export function runGroundingQueue(input: { file: string; wanted: readonly string[]; cap?: number }): GroundingPassPlan {
  const plan = planGroundingPass({ carried: readCarried(input.file), wanted: input.wanted, cap: input.cap ?? DEFAULT_GROUNDING_CAP });
  if (plan.remaining.length === 0) {
    fs.rmSync(input.file, { force: true });
  } else {
    fs.mkdirSync(path.dirname(input.file), { recursive: true });
    fs.writeFileSync(input.file, plan.remaining.join('\n') + '\n');
  }
  return plan;
}
