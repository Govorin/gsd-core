---
type: Changed
pr: 0
---
A red post-merge lint gate is now recorded per wave in its own wave-lint-red handoff file and reported as the line 'lint: red (N waves)' by the phase verification step, so an autonomous run cannot lose it; it stays non-blocking and out of the step 5.8 test-failure tally. The execute-phase reset clears it at the start of a run.
