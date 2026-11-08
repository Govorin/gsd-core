/**
 * Project rules by ID (F5 / TC-9 / CU-8, November 2026 usage review).
 *
 * A project keeps its norms in a registry — a JSON file the project owns — and a plan names the
 * ones its tasks must honour by ID instead of paraphrasing them. The ID reaches the executor as the
 * rule's own text, word for word, so the model does not judge by the shape of nearby code (the
 * D4 lesson: a rule without its reason and its exceptions is applied by form, and the form is
 * wrong exactly at the exception).
 *
 * Registry (config `rules_registry`, else `.plans/rules-registry/merged.json` — the file `retro`
 * already reads; absent = no rules block, nothing changes). One array under `rules` (or the
 * `clusters` / `rows` of the existing mn registry), each entry:
 *
 *   id          string        the handle a plan writes (`cluster` in the mn file)
 *   text        string        the rule, as the executor reads it
 *   why         string        the reason — what breaks when it is ignored
 *   exceptions  string[]      where it does not apply; `[]` says there are none, absent says nobody wrote them down
 *   scope       string[]      path prefixes / globs it applies to; absent = everywhere
 *   enforcement string[]      the checks that enforce it (`enforced_by` in the mn file); empty = prose only
 *   ratchet     string        the baseline a count-limited rule is held to; absent = none
 *   strength, checkable, sources   as the mn registry has them (`checkable: semantic` = needs judgement)
 *
 * What goes into a task is the rules a machine cannot check: `semantic` ones. A rule a linter
 * enforces speaks for itself and costs the executor prompt nothing. A plan names at most
 * `MAX_RULES_PER_TASK` per task (`<rules>ID, ID</rules>`), plus an optional plan-wide `rules:`.
 *
 * Delivery is by construction: `query agent-skills gsd-executor --plan <PLAN.md>` appends the
 * `<project_rules>` block to the executor's prompt, with the instruction to answer by ID in the
 * SUMMARY (`rules: {ID: followed | n/a | "deviated: why"}`); `verify-summary` then requires an
 * answer for each ID the registry knows. An ID the registry does not know is a plan-structure
 * warning, never silently delivered as nothing.
 */

import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
import { tryWithinRoot, PathAcceptance } from './security.cjs';
import { pathMatcher } from './ui-signals.cjs';

const { extractFrontmatter } = frontmatterMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module
import planScanMod = require('./plan-scan.cjs');
const { scanPhasePlans } = planScanMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- core-utils.cjs is an export= CommonJS module
import coreUtils = require('./core-utils.cjs');
const { findUnsummarizedPlans } = coreUtils;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-scope.cjs is an export= CommonJS module
import planningScope = require('./planning-scope.cjs');
const { SCOPE } = planningScope;
const { output, error } = ioMod;

/** The most rules one task names: a longer list is not read. */
export const MAX_RULES_PER_TASK = 8;

/** A rule ID as a plan may write it (the mn registry's `C007`, `R-A-001`). */
export const RULE_ID_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

export const DEFAULT_REGISTRY_PATH = '.plans/rules-registry/merged.json';

export interface Rule {
  id: string;
  text: string;
  why: string | null;
  /** `null` = never written down; `[]` = declared none. */
  exceptions: string[] | null;
  scope: string[] | null;
  enforcement: string[];
  ratchet: string | null;
  strength: string | null;
  checkable: string | null;
  sources: string[];
}

export interface Registry {
  /** Repo-relative, posix. */
  path: string;
  rules: Map<string, Rule>;
  problems: string[];
}

function strings(value: unknown): string[] | null {
  if (typeof value === 'string') return value.trim() === '' ? [] : [value.trim()];
  if (!Array.isArray(value)) return null;
  return value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim());
}

function scalar(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function toRule(raw: unknown): Rule | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = scalar(r['id']) ?? scalar(r['cluster']);
  const text = scalar(r['text']);
  if (id === null || text === null || !RULE_ID_RE.test(id)) return null;
  const ratchet = r['ratchet'];
  return {
    id,
    text,
    why: scalar(r['why']),
    exceptions: strings(r['exceptions']),
    scope: strings(r['scope']),
    enforcement: strings(r['enforcement']) ?? strings(r['enforced_by']) ?? [],
    ratchet: scalar(ratchet) ?? (ratchet !== null && typeof ratchet === 'object' ? JSON.stringify(ratchet) : null),
    strength: scalar(r['strength']),
    checkable: scalar(r['checkable']),
    sources: strings(r['sources']) ?? strings(r['source']) ?? [],
  };
}

/** The registry file for a project: config `rules_registry`, else the default path, else none. */
export function registryFile(root: string, config: Record<string, unknown> | null | undefined): { file: string | null; problem?: string } {
  const configured = scalar(config?.['rules_registry']);
  const candidate = configured ?? DEFAULT_REGISTRY_PATH;
  const resolved = tryWithinRoot(candidate, root, PathAcceptance.AbsoluteInsideRoot);
  if (resolved === null) {
    return configured === null ? { file: null } : { file: null, problem: `rules_registry ${JSON.stringify(configured)} is outside the project` };
  }
  if (!fs.existsSync(resolved)) {
    return configured === null ? { file: null } : { file: null, problem: `rules_registry ${configured} does not exist` };
  }
  return { file: resolved };
}

/** The registry, or `null` when the project has none. An unreadable file is a registry with a problem, not silence. */
export function loadRegistry(root: string, config: Record<string, unknown> | null | undefined): Registry | null {
  const located = registryFile(root, config);
  if (located.file === null) {
    return located.problem === undefined ? null : { path: '', rules: new Map(), problems: [located.problem] };
  }
  const rel = path.relative(root, located.file).split(path.sep).join('/');
  const registry: Registry = { path: rel, rules: new Map(), problems: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(located.file, 'utf8'));
  } catch (err) {
    registry.problems.push(`${rel}: not readable JSON (${(err as Error).message})`);
    return registry;
  }
  const holder = parsed as Record<string, unknown> | unknown[] | null;
  const list = Array.isArray(holder)
    ? holder
    : [holder?.['rules'], holder?.['clusters'], holder?.['rows']].find((v) => Array.isArray(v) && v.length > 0);
  if (!Array.isArray(list)) {
    registry.problems.push(`${rel}: no "rules" array`);
    return registry;
  }
  for (const raw of list) {
    const rule = toRule(raw);
    if (rule === null) {
      registry.problems.push(`${rel}: an entry without a usable id and text was skipped`);
      continue;
    }
    if (registry.rules.has(rule.id)) registry.problems.push(`${rel}: duplicate rule id ${rule.id}`);
    else registry.rules.set(rule.id, rule);
  }
  return registry;
}

// ─── What a plan names ────────────────────────────────────────────────────────

export interface PlanRules {
  /** `rules:` in the frontmatter. */
  planWide: string[];
  /** One entry per `<task>` that has a `<rules>` block, in order. */
  tasks: Array<{ name: string; ids: string[] }>;
}

function tokens(body: string): string[] {
  return body.split(/[\s,]+/).map((t) => t.trim()).filter((t) => t !== '');
}

export function planRules(planText: string, planFile = ''): PlanRules {
  let fm: Record<string, unknown> = {};
  try {
    fm = extractFrontmatter(planText, planFile);
  } catch {
    fm = {};
  }
  const planWide = strings(fm['rules']) ?? [];
  const tasks: PlanRules['tasks'] = [];
  for (const task of planText.matchAll(/<task\b[\s\S]*?<\/task>/g)) {
    const body = task[0];
    const ids: string[] = [];
    for (const m of body.matchAll(/<rules>([\s\S]*?)<\/rules>/g)) ids.push(...tokens(m[1] ?? ''));
    if (ids.length === 0) continue;
    const name = /<name>([\s\S]*?)<\/name>/.exec(body)?.[1]?.trim() ?? 'unnamed';
    tasks.push({ name, ids });
  }
  return { planWide, tasks };
}

/** Every distinct ID the plan names, plan-wide first, in order. */
export function allRuleIds(rules: PlanRules): string[] {
  const out: string[] = [];
  for (const id of [...rules.planWide, ...rules.tasks.flatMap((t) => t.ids)]) if (!out.includes(id)) out.push(id);
  return out;
}

/** `verify plan-structure`'s rules defects: size, shape, and (with a registry) unknown IDs. */
export function planRuleDefects(planText: string, planFile: string, registry: Registry | null): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const named = planRules(planText, planFile);
  if (named.planWide.length > MAX_RULES_PER_TASK) {
    errors.push(`Plan names ${named.planWide.length} rules in frontmatter \`rules:\`; at most ${MAX_RULES_PER_TASK} — move the rest to the tasks they govern`);
  }
  for (const t of named.tasks) {
    if (t.ids.length > MAX_RULES_PER_TASK) {
      errors.push(`Task "${t.name}" names ${t.ids.length} rules in <rules>; at most ${MAX_RULES_PER_TASK} per task (a longer list is not read)`);
    }
  }
  const ids = allRuleIds(named);
  const malformed = ids.filter((id) => !RULE_ID_RE.test(id));
  if (malformed.length > 0) warnings.push(`<rules> entries that are not rule IDs: ${malformed.join(', ')}`);
  const wellFormed = ids.filter((id) => RULE_ID_RE.test(id));
  if (wellFormed.length > 0) {
    if (registry === null) {
      warnings.push(`Plan names rules (${wellFormed.join(', ')}) but the project has no rules registry (config rules_registry): nothing will be delivered`);
    } else {
      const unknown = wellFormed.filter((id) => !registry.rules.has(id));
      if (unknown.length > 0) warnings.push(`Rule IDs not in ${registry.path}: ${unknown.join(', ')}`);
    }
  }
  return { errors, warnings };
}

// ─── Delivery ─────────────────────────────────────────────────────────────────

/** The `<project_rules>` block for an executor prompt; `''` when the plan names no rule the registry knows. */
export function renderRulesBlock(registry: Registry | null, ids: readonly string[]): string {
  if (registry === null) return '';
  const known = ids.map((id) => registry.rules.get(id)).filter((r): r is Rule => r !== undefined);
  if (known.length === 0) return '';
  const lines: string[] = [
    '<project_rules>',
    `Rules this plan names, word for word from ${registry.path}. They bind every task of the plan; where a task's own <rules> lists IDs, those are the ones that task answers for.`,
    'In SUMMARY.md frontmatter answer each ID: `rules: {ID: followed}` / `{ID: n/a}` (does not apply here) / `{ID: "deviated: why"}`. An unanswered ID fails verify-summary.',
    '',
  ];
  for (const r of known) {
    lines.push(`- ${r.id}${r.strength !== null ? ` (${r.strength})` : ''}: ${r.text}`);
    lines.push(`  why: ${r.why ?? 'not recorded — ask before inferring one'}`);
    lines.push(`  exceptions: ${r.exceptions === null ? 'not recorded — do not assume there are none' : r.exceptions.length === 0 ? 'none' : r.exceptions.join('; ')}`);
    if (r.enforcement.length > 0) lines.push(`  also enforced by: ${r.enforcement.join(', ')}`);
    if (r.ratchet !== null) lines.push(`  ratchet: ${r.ratchet}`);
  }
  lines.push('</project_rules>');
  return lines.join('\n');
}

/** The block `query agent-skills <agent> --plan <PLAN.md>` appends for the executor. */
export function rulesBlockForPlan(root: string, config: Record<string, unknown> | null | undefined, planText: string, planFile: string): string {
  const ids = allRuleIds(planRules(planText, planFile));
  if (ids.length === 0) return '';
  return renderRulesBlock(loadRegistry(root, config), ids);
}

// ─── Reporting back ───────────────────────────────────────────────────────────

const ANSWER_RE = /^(?:followed|n\/a|deviated:\s*\S.*)$/i;

export interface SummaryRules {
  required: string[];
  missing: string[];
  invalid: string[];
}

/** The plan a SUMMARY belongs to, paired by the one owner of that pairing (`findUnsummarizedPlans`). */
export function planBesideSummary(summaryAbs: string): string | null {
  const dir = path.dirname(summaryAbs);
  const scan = scanPhasePlans(dir);
  if (scan.scope !== SCOPE.COMPLETE) return null;
  const summary = path.basename(summaryAbs);
  const plan = [...scan.allPlanFiles].find((p) => findUnsummarizedPlans([p], [summary]).length === 0);
  return plan === undefined ? null : path.join(dir, plan);
}

/**
 * Did the SUMMARY answer for every rule its plan named that the registry knows? Nothing is
 * required when the plan names none, when the project has no registry, or for an ID the registry
 * does not know (the executor was never given it).
 */
export function summaryRuleAnswers(
  root: string,
  getConfig: () => Record<string, unknown> | null | undefined,
  summaryAbs: string,
  summaryText: string,
): SummaryRules | null {
  const planAbs = planBesideSummary(summaryAbs);
  if (planAbs === null) return null;
  let planText: string;
  try {
    planText = fs.readFileSync(planAbs, 'utf8');
  } catch {
    return null;
  }
  const ids = allRuleIds(planRules(planText, planAbs));
  if (ids.length === 0) return null;
  const registry = loadRegistry(root, getConfig());
  const required = registry === null ? [] : ids.filter((id) => registry.rules.has(id));
  if (required.length === 0) return null;
  let answers: Record<string, unknown> = {};
  try {
    const fm = extractFrontmatter(summaryText, summaryAbs)['rules'];
    if (fm !== null && typeof fm === 'object' && !Array.isArray(fm)) answers = fm;
  } catch {
    answers = {};
  }
  const missing = required.filter((id) => !(id in answers));
  const invalid = required.filter((id) => id in answers && !(typeof answers[id] === 'string' && ANSWER_RE.test((answers[id]).trim())));
  return { required, missing, invalid };
}

// ─── The `rules` verbs ────────────────────────────────────────────────────────

export interface RuleFinding {
  id: string;
  kind: 'no-why' | 'no-exceptions';
}

/** Registry hygiene (D4): a judgement rule without its reason or its exceptions is applied by form. */
export function validateRegistry(registry: Registry): { total: number; semantic: number; findings: RuleFinding[] } {
  const findings: RuleFinding[] = [];
  let semantic = 0;
  for (const r of registry.rules.values()) {
    if (r.checkable !== 'semantic') continue;
    semantic++;
    if (r.why === null) findings.push({ id: r.id, kind: 'no-why' });
    if (r.exceptions === null) findings.push({ id: r.id, kind: 'no-exceptions' });
  }
  return { total: registry.rules.size, semantic, findings };
}

/** The rules a planner may name: `semantic`, narrowed to `files` when given (a rule with no scope applies everywhere). */
export function candidateRules(registry: Registry, files: readonly string[] | null): Rule[] {
  const out: Rule[] = [];
  for (const r of registry.rules.values()) {
    if (r.checkable !== 'semantic') continue;
    if (files !== null && files.length > 0 && r.scope !== null && r.scope.length > 0) {
      const matchers = r.scope.map(pathMatcher);
      if (!files.some((f) => matchers.some((m) => m(f.replace(/\\/g, '/').replace(/^\.\//, ''))))) continue;
    }
    out.push(r);
  }
  return out;
}

/**
 * `rules validate [--json]` — registry hygiene; `rules list [--files a,b] [--json]` — the rules a
 * planner may name; `rules show <ID…>` — the block an executor would receive for those IDs.
 */
export function cmdRules(root: string, config: Record<string, unknown> | null | undefined, args: readonly string[]): void {
  const usage = 'Usage: rules validate | list [--files a,b] | show <ID…> [--json]';
  const sub = args[0];
  const json = args.includes('--json');
  const registry = loadRegistry(root, config);
  if (registry === null) {
    output({ registry: null, message: `no rules registry (config rules_registry, or ${DEFAULT_REGISTRY_PATH})` }, true, json ? undefined : 'no rules registry');
    return;
  }
  if (sub === 'validate') {
    const report = validateRegistry(registry);
    const missingWhy = report.findings.filter((f) => f.kind === 'no-why').length;
    const missingExc = report.findings.filter((f) => f.kind === 'no-exceptions').length;
    output(
      { registry: registry.path, ...report, problems: registry.problems },
      true,
      json ? undefined
        : `${registry.path}: ${report.total} rules, ${report.semantic} semantic; semantic without why: ${missingWhy}; without exceptions: ${missingExc}; problems: ${registry.problems.length}`,
    );
    return;
  }
  if (sub === 'list') {
    const at = args.indexOf('--files');
    const files = at !== -1 && args[at + 1] !== undefined ? (args[at + 1]).split(',').map((f) => f.trim()).filter(Boolean) : null;
    const rules = candidateRules(registry, files);
    output(rules, true, json ? undefined : rules.map((r) => `${r.id}\t${r.strength ?? '-'}\t${r.text}`).join('\n'));
    return;
  }
  if (sub === 'show') {
    const ids = args.slice(1).filter((a) => !a.startsWith('--'));
    output({ ids }, true, renderRulesBlock(registry, ids));
    return;
  }
  error(usage);
}
