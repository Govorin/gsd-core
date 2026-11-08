# Code-health lane (`audit-fix --source code-health`)

The boy-scout lane hands you cards of the debt register: a finding of a detector (a dead export, an exact
duplicate) in a file this phase touched. You clean what the phase already has in its head, inside a budget,
and leave everything structural to the owner.

`gsd_run code-health findings` returns `findings[]`; each carries:

- `id` — the card id; the commit message and `settle` cite it.
- `description`, `file_refs`, `origin` (`introduced` by this phase or `inherited`).
- `commit_type` — the subject prefix: `refactor` or `docs`. Never `fix` or `feat`: the hotfix cherry-pick
  filter routes by prefix, and a cleanup must not ride a hotfix.
- `proof_cmd` — the detector command; after the edit the item must be gone from its output.
- `constraints` — the guards below, word for word.

## Rules

1. One card, one commit. Subject `<commit_type>(<scope>): <what>` with the card id in the body.
2. Public API unchanged. A dead export that a package's `index.ts` publishes is a public name; if removing it
   changes what a consumer outside the repo can import, it is not yours: `settle <id> --outcome release`.
3. Tests green after the edit (the fix loop's test gate). Red: revert, `release`, stop — the loop already does.
4. The diff stays in the card's `file_refs`. A rename or move that reaches other files is structural: release it.
5. Do not touch a line the card does not name. No drive-by formatting, no neighbouring cleanup.
6. Re-run `proof_cmd` when it is cheap: the item should no longer be listed. The next `code-health sync` checks it
   anyway and reopens a card whose item is still there — a claim of "fixed" is checked, not believed.

Cards of an `ask-owner` class reach you only after the owner approved them; cards of an `auto-patch` class reach
you inside the budget (`code_health.scout_max_edits`, `code_health.scout_max_lines`).
