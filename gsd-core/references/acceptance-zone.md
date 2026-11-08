# Acceptance Zone

Acceptance is settled where the question costs one reply, not after the phase ships. Without it a criterion like "frame time under 16 ms" is accepted by eye, a Figma-based criterion meets a missing token on verify day, and a phase gets inserted to rebuild the proof (01.1, 132.1, 17 in the reviewed projects).

## The three answers

Every acceptance criterion carries, next to the pass/fail line:

| Answer | Question | Forms |
|--------|----------|-------|
| **Method** | What proves it? | a **number** (metric, threshold, how it is measured), an **eye** check (what exactly to look at, on which screen), or a **scenario** (steps and the expected result) |
| **Environment** | Where is it proven? | prod, stand, local, device (a real phone, a real display) |
| **Access** | What must be reachable for the proof to run? | a design file, a test account, a stand URL, a credential, a device. Checked now, not on verify day |

A criterion with no method, or whose environment does not exist yet, is not pass/fail: it is an assumption. Record it as one, and put "get the stand / the access" ahead of the work that needs it.

## Where each answer is asked

- **new-project / new-milestone questioning** (`questioning.md`): what is needed first, and which external sources and accesses the criteria stand on. The answers go to PROJECT.md under Constraints as `Environments` and `External access`, so later steps read them without a second question.
- **spec-phase** (`workflow.spec_phase`): the Acceptance Criteria dimension scores method, environment and access, not only pass/fail wording. The advisor (`config-advise`) switches spec-phase on when PROJECT.md declares an environment or external access, and when phases ended `gaps_found` without a SPEC.md.
- **discuss-phase**, every mode, when no SPEC.md locks acceptance: one area, "Acceptance" (method, environment, access). In `--auto` it is not closed by a default: an unanswered method or environment becomes a recorded assumption, never a guess.

## Rules

- A number names how it is measured and on what; "fast" and "smooth" are not numbers.
- An eye check names what to look at; a device-only check is a `device` item for the owner (it is not retried by the executor).
- Missing access is a finding at questioning or spec time, with the person who can grant it. It is never discovered at verify.
