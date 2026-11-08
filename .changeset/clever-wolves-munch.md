---
type: Added
pr: 0
---
Agents that read project instructions, a PLAN, a CONTEXT or a doc now carry one rule: when the text and the code disagree about the code, believe the code and report the conflict as an instruction_conflicts entry in SUMMARY, VERIFICATION or REVIEW frontmatter. The rule rides in the instruction-files block and in the shared mandatory-initial-read preamble, so no agent file grows; the verifier spawn now gets the instruction block too.
