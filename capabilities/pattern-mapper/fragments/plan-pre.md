<pattern_mapping_context>
**Phase:** {phase_number} - {phase_name}
**Phase directory:** {phase_dir}
**Padded phase:** {padded_phase}

<required_reading>
- {context_path} (USER DECISIONS from /gsd:discuss-phase)
- {research_path} (Technical Research)
</required_reading>

**Output file:** {phase_dir}/{padded_phase}-PATTERNS.md

Run `gsd_run code-health taste avoid --raw` first: the places it lists are ones the owner marked as a smell or as not to be copied. Never choose one as an analog (take the next-closest), and name each you passed over under `## Do Not Copy` in PATTERNS.md. Nothing printed, or the command failing, means no exclusions.

Extract the list of files to be created/modified from CONTEXT.md and RESEARCH.md. For each file, classify by role and data flow, find the closest existing analog in the codebase, extract concrete code excerpts, and produce PATTERNS.md.
</pattern_mapping_context>
