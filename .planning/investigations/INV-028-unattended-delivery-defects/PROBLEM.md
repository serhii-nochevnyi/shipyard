---
status: closed
closed: 2027-01-01
adr: .planning/architecture/ADR-043-unattended-delivery-defects.md
---

# Problem

## What we are solving

Everything collected while delivering phases 58 to 61 and releasing v1.7.0: paths that stop an unattended run, gates that fail for reasons unrelated to the change, and smaller defects. The items are listed with IDs in `RESEARCH-CONTRACT.md`.

## For whom

The operator who runs Shipyard on several target repositories and expects long unattended runs.

## Current pain

- A change of head after a result is sealed (an amend, a comment fix, a moved base, a resolved conflict) throws the work away or needs manual Git repair.
- Verification and executor sandboxes refuse or fail commands for reasons unrelated to the change, often only after the whole executor run.
- A transient provider error, or a checker verdict with informational findings only, stops a line until a person steps in.
- Decomposition of a two-repository phase plans the second repository without reading it.

## What success will be

The operator asked for fixes that are effective and minimally necessary, and for every collected item to get an explicit outcome: fixed, or closed with a stated reason.

### Must (minimum acceptable outcome)

Confirmed by the operator (see `DECISIONS.md`):

- No confirmed defect stops an unattended run or needs a manual Git, publish, claim or planning-state repair.
- A command the plan and project configuration show to be unsatisfiable is refused or re-profiled before the executor runs, and a failing host verification shows its output.
- Decomposition roles can read a declared second repository.
- A gate never passes less than it states, and never publishes operator identity.
- Every listed item has a recorded outcome.

### Nice to have (would justify a larger option only if the human asks for it)

- Flaky and environment-dependent tests that do not stop a delivery run.
- Removal of duplicated helpers and of unused recorded fields.
- Cosmetic review output.

## What is definitely out of scope

- Default widening of sandbox access, new approval prompts during a run, provider switching, automatic tuning.
- Weakening a gate to make a failing check pass.
- Work already delivered by phases 60 and 61, unless research shows it does not hold.
