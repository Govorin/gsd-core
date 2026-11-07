/**
 * `ui.skills` / `ui.paths` and the skills a plan names for its own tasks (TC-8 and the UI line of
 * the November 2026 usage review), resolved on top of `agent_skills` — the one mechanism that
 * already puts skills into an agent's prompt (`query agent-skills`, `buildAgentSkillsBlock`).
 *
 *   ui.skills  string[]  skills a UI task loads (bare name = `global:<name>`; paths/`global:` as in agent_skills)
 *   ui.paths   string[]  what counts as UI (`dir/`, a path, or a glob); absent = the default UI extensions
 *
 * The union is computed here and nothing else changes: no `ui` section means no extra skills, and a
 * plan that names no skills adds none. `skills doctor` answers whether the names resolve to an
 * installed skill, so a missing one is a one-line report, not a silent no-op.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- io.cjs is an export= CommonJS module
import ioMod = require('./io.cjs');
import { getGlobalSkillsBase } from './runtime-homes.cjs';
import { tryWithinRoot } from './security.cjs';
import { acceptedBaselinesTouched, detectStorybook, isUiPath, newComponentsWithoutStory } from './ui-signals.cjs';

const { extractFrontmatter } = frontmatterMod;
const { output } = ioMod;

/** Agents that write, judge or repair UI code, or design it: the ones `ui.skills` reaches. */
export const UI_SKILL_AGENTS: ReadonlySet<string> = new Set([
  'gsd-executor', 'gsd-code-reviewer', 'gsd-code-fixer', 'gsd-standards-reviewer',
  'gsd-ui-auditor', 'gsd-ui-researcher', 'gsd-ui-checker',
]);

/** Only the executor of a plan loads the skills that plan names. */
export const PLAN_SKILL_AGENTS: ReadonlySet<string> = new Set(['gsd-executor']);

/** A skill name a plan may declare. Paths are not accepted from a plan: it names installed skills only. */
const PLAN_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface UiConfig {
  skills: string[];
  /** `null` = the project did not declare UI paths. */
  paths: string[] | null;
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string') return value.trim().length > 0 ? [value.trim()] : [];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()) : [];
}

/** `ui` from a resolved config; `null` when it names no skills. */
export function readUiConfig(config: Record<string, unknown> | null | undefined): UiConfig | null {
  const ui = config?.['ui'];
  if (ui === null || typeof ui !== 'object' || Array.isArray(ui)) return null;
  const skills = stringList((ui as Record<string, unknown>)['skills']);
  if (skills.length === 0) return null;
  const paths = stringList((ui as Record<string, unknown>)['paths']);
  return { skills, paths: paths.length > 0 ? paths : null };
}

/** An `agent_skills` entry for a skill name: a bare name is a global skill. */
export function skillEntry(name: string): string {
  return name.includes('/') || name.includes(':') || name.startsWith('.') ? name : `global:${name}`;
}

export interface TaskScope {
  /** Every file the plan says it touches (`files_modified` and each task's `<files>`). */
  files: string[];
  /** Skills the plan names, from frontmatter `skills:` and each task's `<skills>`. */
  declaredSkills: string[];
}

function splitTokens(text: string): string[] {
  return text.split(/[\n,]/).map((t) => t.trim().replace(/^[-*]\s+/, '').replace(/^`|`$/g, '').trim()).filter((t) => t.length > 0);
}

/** What a PLAN.md says about the files it touches and the skills it wants. Never throws. */
export function planScope(planText: string, planFile: string): TaskScope {
  let fm: Record<string, unknown> = {};
  try {
    fm = extractFrontmatter(planText, planFile);
  } catch {
    fm = {};
  }
  const files = new Set<string>(stringList(fm['files_modified']));
  for (const m of planText.matchAll(/<files>([\s\S]*?)<\/files>/g)) for (const t of splitTokens(m[1])) files.add(t);
  const declared = new Set<string>(stringList(fm['skills']));
  for (const m of planText.matchAll(/<skills>([\s\S]*?)<\/skills>/g)) for (const t of splitTokens(m[1])) declared.add(t);
  return { files: [...files], declaredSkills: [...declared].filter((s) => PLAN_SKILL_NAME_RE.test(s)) };
}

export interface ResolvedExtras {
  /** `agent_skills` entries to add to the agent's own list, in order, without duplicates. */
  entries: string[];
  /** Why each came: `ui.skills` or `plan`. */
  sources: Record<string, string>;
}

/**
 * The skills `ui.skills` and the plan add for `agentType`. With evidence about what the task touches
 * (`scope.files`) `ui.skills` applies only when one of those files is UI; with none (a reviewer for
 * the whole phase, a quick task) it applies to the agents in `UI_SKILL_AGENTS` as configured.
 */
export function resolveExtraSkills(
  agentType: string,
  config: Record<string, unknown> | null | undefined,
  scope: { files: readonly string[] | null; declaredSkills: readonly string[] } | null,
): ResolvedExtras {
  const out: ResolvedExtras = { entries: [], sources: {} };
  const add = (entry: string, source: string): void => {
    if (!out.entries.includes(entry)) {
      out.entries.push(entry);
      out.sources[entry] = source;
    }
  };
  const ui = readUiConfig(config);
  if (ui !== null && UI_SKILL_AGENTS.has(agentType)) {
    const files = scope?.files ?? null;
    const touchesUi = files === null || files.length === 0 || files.some((f) => isUiPath(f, ui.paths));
    if (touchesUi) for (const s of ui.skills) add(skillEntry(s), 'ui.skills');
  }
  if (scope !== null && PLAN_SKILL_AGENTS.has(agentType)) {
    for (const s of scope.declaredSkills) add(skillEntry(s), 'plan');
  }
  return out;
}

/** `agent_skills` with `extras` appended to the list that serves `baseKey`, stored under `agentType`. */
export function withExtraSkills(
  config: Record<string, unknown>,
  agentType: string,
  baseKey: string,
  extras: readonly string[],
): Record<string, unknown> {
  if (extras.length === 0) return config;
  const map = (config['agent_skills'] && typeof config['agent_skills'] === 'object' ? config['agent_skills'] : {}) as Record<string, unknown>;
  const base = stringList(map[baseKey]);
  const merged = [...base, ...extras.filter((e) => !base.includes(e))];
  return { ...config, agent_skills: { ...map, [agentType]: merged } };
}

/** `ui.paths` from the project's `.planning/config.json` (also for a project that sets no `ui.skills`). */
export function projectUiPaths(cwd: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(cwd, '.planning', 'config.json'), 'utf8'));
    const ui = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>)['ui'] : undefined;
    const paths = ui !== null && typeof ui === 'object' ? stringList((ui as Record<string, unknown>)['paths']) : [];
    return paths.length > 0 ? paths : null;
  } catch {
    return null;
  }
}

/**
 * Plan defects for a Storybook project (D2): every new UI component the plan creates comes with a
 * story in the same plan. Empty for a project that does not use Storybook — the check is silent there.
 */
export function planStoryDefects(cwd: string, planText: string, planFile: string): string[] {
  const storybook = detectStorybook(cwd);
  if (storybook === null) return [];
  const { files } = planScope(planText, planFile);
  const defects = newComponentsWithoutStory(cwd, files, projectUiPaths(cwd)).map((file) =>
    `New UI component ${file} has no story: the project uses Storybook (${storybook.evidence}), so add ${file.replace(/\.[^./]+$/, '')}.stories.* to files_modified with one story per state (default, loading, empty, error as applicable)`);
  // D3: an accepted screenshot changes by the owner's acceptance, never by a plan.
  for (const file of acceptedBaselinesTouched(cwd, files)) {
    defects.push(`Plan rewrites the accepted screenshot ${file}: baselines change only when the owner accepts the new look (owner-decision), so drop it from the plan`);
  }
  return defects;
}

// ─── skills doctor ───────────────────────────────────────────────────────────

export const SKILL_STATUS = Object.freeze({
  OK: 'ok',
  /** Installed, but not under the root this runtime reads `global:` skills from. */
  OTHER_ROOT: 'other_root',
  MISSING: 'missing',
  /** A plugin-provided skill (`global:<plugin>:<skill>`): nothing on disk to look for. */
  PLUGIN: 'plugin',
} as const);
export type SkillStatus = (typeof SKILL_STATUS)[keyof typeof SKILL_STATUS];

export interface SkillCheck {
  skill: string;
  status: SkillStatus;
  /** Where the config names it: `ui.skills`, `agent_skills.<agent>`. */
  wanted_by: string[];
}

export interface DoctorReport {
  checked: number;
  problems: SkillCheck[];
  plugin_skills: string[];
  roots: string[];
  line: string;
}

function hasSkill(root: string, name: string): boolean {
  return fs.existsSync(path.join(root, name, 'SKILL.md'));
}

/** Where `global:` skills live for `runtime`, and where else skills are commonly installed. */
function skillRoots(runtime: string, home: string): { runtimeRoot: string | null; others: string[] } {
  let runtimeRoot: string | null = null;
  try {
    runtimeRoot = getGlobalSkillsBase(runtime);
  } catch {
    runtimeRoot = null;
  }
  const others = [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills')]
    .filter((r) => r !== runtimeRoot);
  return { runtimeRoot, others };
}

/** Which of `names` are installed where `runtime` reads `global:` skills from (so `agent_skills` can load them). */
export function installedGlobalSkills(runtime: string, names: readonly string[], home: string = os.homedir()): string[] {
  const { runtimeRoot } = skillRoots(runtime, home);
  return runtimeRoot === null ? [] : names.filter((n) => hasSkill(runtimeRoot, n));
}

/** Every skill the config names, with who wants it. */
function configuredSkills(config: Record<string, unknown>): Map<string, string[]> {
  const wanted = new Map<string, string[]>();
  const want = (entry: string, by: string): void => {
    const list = wanted.get(entry) ?? [];
    if (!list.includes(by)) list.push(by);
    wanted.set(entry, list);
  };
  const ui = readUiConfig(config);
  if (ui !== null) for (const s of ui.skills) want(skillEntry(s), 'ui.skills');
  const map = config['agent_skills'];
  if (map !== null && typeof map === 'object' && !Array.isArray(map)) {
    for (const [agent, value] of Object.entries(map as Record<string, unknown>)) {
      for (const s of stringList(value)) want(s, `agent_skills.${agent}`);
    }
  }
  return wanted;
}

export function skillsDoctor(
  projectRoot: string,
  config: Record<string, unknown>,
  home: string = os.homedir(),
): DoctorReport {
  const runtime = typeof config['runtime'] === 'string' && config['runtime'] ? config['runtime'] : 'claude';
  const { runtimeRoot, others } = skillRoots(runtime, home);
  const roots = [...(runtimeRoot === null ? [] : [runtimeRoot]), ...others];
  const checks: SkillCheck[] = [];
  const plugins: string[] = [];
  for (const [entry, wantedBy] of configuredSkills(config)) {
    if (entry.startsWith('global:')) {
      const name = entry.slice('global:'.length);
      if (name.includes(':')) {
        plugins.push(entry);
        continue;
      }
      let status: SkillStatus = SKILL_STATUS.MISSING;
      if (runtimeRoot !== null && hasSkill(runtimeRoot, name)) status = SKILL_STATUS.OK;
      else if (others.some((r) => hasSkill(r, name))) status = SKILL_STATUS.OTHER_ROOT;
      checks.push({ skill: entry, status, wanted_by: wantedBy });
      continue;
    }
    const dir = tryWithinRoot(entry, projectRoot);
    const ok = dir !== null && (fs.existsSync(path.join(dir, 'SKILL.md')) || (fs.existsSync(dir) && fs.statSync(dir).isFile()));
    checks.push({ skill: entry, status: ok ? SKILL_STATUS.OK : SKILL_STATUS.MISSING, wanted_by: wantedBy });
  }
  const problems = checks.filter((c) => c.status !== SKILL_STATUS.OK);
  const label = (c: SkillCheck): string => `${c.skill.replace(/^global:/, '')} (${c.wanted_by.join(', ')}${c.status === SKILL_STATUS.OTHER_ROOT ? `; not under ${runtimeRoot ?? 'the runtime skills root'}` : ''})`;
  const line = problems.length === 0
    ? `skills doctor: all ${checks.length} configured skill${checks.length === 1 ? '' : 's'} installed${plugins.length > 0 ? ` (${plugins.length} plugin skill${plugins.length === 1 ? '' : 's'} not checked)` : ''}`
    : `skills doctor: ${problems.length} of ${checks.length} configured skills cannot be loaded — ${problems.map(label).join('; ')}; install them under ${roots.join(' or ')} or drop them from config`;
  return { checked: checks.length, problems, plugin_skills: plugins, roots, line };
}

export function cmdSkills(
  projectRoot: string,
  config: Record<string, unknown>,
  args: readonly string[],
): void {
  const sub = args[0];
  if (sub !== 'doctor') {
    ioMod.error('usage: skills doctor [--json]');
    return;
  }
  const report = skillsDoctor(projectRoot, config);
  // The one-line verdict by default (what a person or a workflow echoes); the whole report with --json.
  if (args.includes('--json')) output(report, false);
  else output(report, true, report.line);
}
