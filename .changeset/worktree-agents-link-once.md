---
type: Changed
pr: 0
---
**The parallel executor's prompt now says how to handle the two things that broke waves** — link `node_modules` only when the worktree has none (a second `ln -s` onto one that already resolves makes `node_modules/node_modules`), check the key package resolves, remove the link with `rm node_modules` (no trailing slash); and a git call that fails on `index.lock` is waiting on another agent: retry, nothing was rolled back.
