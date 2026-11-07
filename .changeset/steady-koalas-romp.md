---
type: Fixed
pr: 0
---
When the plans of a phase declare files_modified, the instruction-file block lists only the instruction files on the way to those paths (plus the repository ancestors and claude_md_path) and reports instruction_files_omitted for every other nested file, so an executor working in apps/web gets apps/web/CLAUDE.md instead of 24 unrelated service files and the block size no longer grows with the monorepo. Without declared paths (init without a plan, quick) the depth-ordered list capped at 24 still applies. The paths are the union over the phase, not per plan.
