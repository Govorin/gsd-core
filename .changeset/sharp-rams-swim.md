---
type: Fixed
pr: 0
---
The executor exit gate no longer loops an executor when its retry ledger cannot be written: the host's stop_hook_active flag now ends the loop.
