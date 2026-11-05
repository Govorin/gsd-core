---
type: Changed
pr: 0
---
gsd-verifier classifies every manual item as automatable, device or owner-decision (automatable becomes a gap, not a manual check) and checks boundary literals (error codes, statuses, headers, metric names, env vars) at the producer; a mismatch is FAILED.
