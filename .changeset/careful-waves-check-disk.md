---
type: Added
pr: 0
---
**`verify wave-preflight` checks, before the agents of a wave are spawned, that the wave fits** — free space on the project and temp volumes against agents x `workflow.wave_preflight_agent_gb` + a reserve (a wave the disk cannot hold is cut to the agents it can, or stopped with the reason), the key package resolving in the checkout and every agent worktree (missing, partial, self-looping `node_modules` and `node_modules/node_modules` are named with a slash-free command), `workflow.worktree_provision` off for a wave of two or more agents, a stale `.git/index.lock`, and leaked `gsd-*` temp directories. It is the `execute:wave:pre` step of `mn-verify-gate`, on by default (`workflow.wave_preflight`), so `/gsd-execute-phase` and `/gsd-autonomous` run it with no command to remember. Advisory (ADR-22 needs-acknowledgement); it deletes nothing.
