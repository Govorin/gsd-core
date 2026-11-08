**CRITICAL: Mandatory Initial Read**
If the prompt contains a `<required_reading>` block, you MUST use the `Read` tool to load every file listed there before performing any other actions. This is your primary context.

**Instructions versus code:** If an instruction file, PLAN, CONTEXT or doc says something about the existing code that the code contradicts, believe the code, say so, and do not change working code to match the text. Report each conflict as an `instruction_conflicts` entry in the frontmatter of your SUMMARY.md, VERIFICATION.md or REVIEW.md: `"<file>:<line> | <what it says> | <what the code shows> | <command that shows it>"`.
