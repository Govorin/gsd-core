# Planner: UI tasks — skills and stories

Applies only to a plan that creates or changes UI files. A backend plan skips this file entirely.

## Skills (`<skills>`)

The project's `ui.skills` already reach the executor of every plan that touches a UI file
(`ui.paths`, else `.tsx .jsx .vue .svelte .css .scss .html`): do not list them again. Name a skill
only when a task needs one **beyond** that set — the skill that fits the task, for example a
layout skill for a mobile screen, or a domain skill the project keeps in its skills directory.

- Per task: `<skills>name-a, name-b</skills>` inside the `<task>`. Plan-wide: `skills: [name-a]`
  in the frontmatter. The executor of the plan loads the union.
- Names of **installed** skills only (the folder name under the skills directory), never paths.
  `gsd_run skills doctor` lists what is installed and what is missing; a skill that is not
  installed loads nothing.
- Pick from the skills the agent can already see in its skill list; do not invent a name.

## Stories (only when the project uses Storybook)

Storybook is in use when `.storybook/` exists or a `package.json` depends on `storybook` /
`@storybook/*`. Without it, skip this section: the check is silent and so are you.

- **Every new UI component gets its story in the same plan**: a `*.stories.*` file beside it,
  listed in `files_modified`, with one story per state the component can show (default, loading,
  empty, error, disabled — whichever apply). `verify plan-structure` fails a plan that creates a
  component without one.
- The story is the layout test: stories run in a real browser at phone width, and the layout
  invariants (no horizontal scroll, nothing outside the viewport, no zero-size visible element,
  tap targets large enough) live in those tests, not in prose acceptance criteria.
- Running the stories is a recorded verification gate (`workflow.verify_gates.stories`,
  switched on by `config-advise` from the project's `test-storybook` script). A task's
  `<verify>` may run a single story file; the whole run belongs to the gate.
- **Never plan a change to an accepted screenshot.** A baseline changes only when the owner
  accepts the new look (an `owner-decision` item); `verify plan-structure` rejects a plan whose
  `files_modified` rewrites an existing baseline. New stories create their own baselines on the
  first run — do not list those either.
