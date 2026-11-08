# Taste pass (`audit-fix --source taste`)

The loop starts this by itself at `execute:post`, after the boy-scout lane (`gsd_run code-health taste --phase N`,
manual run and autonomous alike). It judges; it edits nothing. What the owner accepts is cleaned later by the lane,
in its budget, in a `refactor:` commit.

`${TASTE_DIR}/pass.json` (`gsd_run code-health taste avoid --raw` prints the sibling path) holds the candidates the
detectors found in the files this phase touched, already cut to the caps. Each carries `id`, `smell`, `file`, `line`,
`quote` (the code around the hit, at most 12 lines), `rule` (`text` and `cite`: the norm the project declared and where),
`justifiedWhen` and `smellWhen` (the project's own criterion), and the top-level `allow` list (places the owner declared
deliberate, with the reason). A smell with no recorded norm is not here: it is already a question on the owner's list.

## 1. Judge: `gsd-standards-reviewer`, `lens: taste`

One agent, one context, all candidates. For each candidate it reads the file, applies `smellWhen` against `justifiedWhen`,
and writes `judged.json` next to `pass.json`:

```json
{ "cards": [ { "id": "<candidate id>", "smell": "<candidate smell>", "quote": "<at most 12 lines, copied from the file>",
  "rule": { "cite": "<the candidate's rule.cite, unchanged>" }, "proposal": "<the change>", "risk": "<what could break>",
  "proof": "<the command or test that shows the change safe>", "evidence_cmd": "<command that lists the place>",
  "confidence": "low|med|high", "counter": "<the best argument that the code is fine as it is>" } ],
  "candidates": [ { "title": "<an antipattern the catalog has no smell for>", "evidence": "<file:line>" } ] }
```

A candidate that is justified is simply left out. A card without a `counter`, a `proof` or the project's own `cite` is
refused by `submit`; so is a quote that is longer than 12 lines or does not reproduce in the file.

## 2. Refute: `gsd-finding-refuter`, `<mode>taste</mode>`

Spawned with `judged.json` and `pass.json`, in a fresh context. It reads each card's surroundings before the owner sees
it (see the mode) and returns `### <card id>: <title>` with `verdict: UPHELD|REFUTED` and `evidence:`. Write its output,
verbatim, to `refutation.md` beside `pass.json`. A card with no verdict is not shown.

## 3. Submit

```bash
gsd_run code-health taste submit --cards "<dir>/judged.json" --refutation "<dir>/refutation.md" --tokens <N>
```

`<N>` is what the two agents reported spending, when they said. The upheld cards join the owner's list (`uat` prints
them with the rest of the owner's debt); the refuted ones are written to the registry's journal and never shown. The
owner answers with `gsd_run code-health taste answer <id> --verdict accept|reject|conscious --reason "<why>"`:

- `accept` — the card becomes an approved card of the debt register; the lane edits it next time its file is touched.
- `reject` — not a smell here; the place stays silent. A class rejected too often (`code_health.taste_disable_pct`
  of at least `code_health.taste_min_sample` answers) switches itself off, and the owner's list says so.
- `conscious` — deliberate, with a reason. The reason is the rule's exception: it silences the place and the same
  symbol under the same smell, and the judge and the refuter read it from `allow`. Write it where the next reader will see it too.

The same registry feeds `gsd_run code-health taste avoid`: the places no new code takes as its model, for the pattern
mapper and the planner.
