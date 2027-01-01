# Decisions

## Build the Minimal level

**Architecture level:** minimal

**Why not smaller:** n/a

**Why:** The operator asked for fixes that are effective and minimally necessary. Minimal meets every Must criterion; Balanced and Full add none.

**What was rejected:** Balanced (11 further small defects) and Full (structural work). Their items are closed with the reason in the ledger of `RESEARCH.md`.

**Scope fence:** The 19 items marked "fix" in the Minimal column of the ledger. I5 and I8 are recorded as delivered.

## Must 1 is read by consequence

**Why:** The split by group letter would have left confirmed run stoppers (C2, I1, I4, I6, I9, J1) unfixed although each is a few lines.

**What was rejected:** The split by groups A, D, E and G.

**Scope fence:** No confirmed defect stops an unattended run or needs a manual repair. Resolving a genuine merge conflict stays with a person; adopting the resolution is the conveyor's job.

## Must 2 is decided from the plan and the configuration

**Why:** An undeclared cache, port or socket need shows only when a command runs, so the literal wording cannot be guaranteed by any level.

**What was rejected:** A pre-run probe of plan commands on the unchanged base (heuristic, 40-100 lines).

**Scope fence:** Admission refuses what the plan and project configuration show to be wrong, and a failing host verification shows its output.

## A moved base is verified again and the result resealed

**Why:** Must 1 needs the work kept, and Must 4 forbids publishing a tree that was never verified on its base. Applies to A2 and A3.

**What was rejected:** Rerunning the executor on every base move (hours and tokens per move); accepting an ancestor base without verification (passes less than it states).

**Scope fence:** The host merges the new base, reruns the plan verification and reseals. A real merge conflict still goes to a person.

## A second repository is named in the ADR and resolved through operator configuration

**Why:** Must 3. The model cannot name an arbitrary directory, and the read access is limited to the phase.

**What was rejected:** A project configuration list readable by every decomposition.

**Scope fence:** Read-only access to a snapshot of a pinned commit, with the SHA recorded. Paths come only from `pipeline.repos`. A declared repository that does not resolve refuses before any launch.

## Causes read in code but not reproduced are reproduced by the first ticket of each item

**Why:** A cause that is only inferred is not changed blindly. Applies to A3, B2, D1, E1 and F1.

**What was rejected:** Separate spikes before Gate 1.

**Scope fence:** An item that does not reproduce is closed with that result.

## The background sentinel gets GitHub access by per-repository opt-in

**Why:** Operator's choice: keep a detached guard instead of retiring it. It is the one decision above the Minimal level; the duty pass stays the path where no grant exists. With a grant the role holds whatever the configured `gh` credential allows while it reads pull request comments written by others; that risk is accepted, and the README states it and recommends a narrow credential.

**What was rejected:** Stopping the detached launch with no access; a separate narrow token per repository; access by default in every project.

**Scope fence:** A `github` field of the existing `sandbox_grants` entry per `owner/repo`, GitHub hosts only, write access only to the delivery state the mechanical duties need, never receipts or signing keys, token value never recorded. Duties that need a model or a signature return to the main loop. No provider credential is passed.

## Conflicts in generated files are resolved by rebuilding them

**Why:** Must 1. Sibling tickets conflict on generated package files, and neither side of such a conflict is correct.

**What was rejected:** Taking the base side through a Git attribute (the digest no longer matches the merged sources).

**Scope fence:** A `generated_files` project key per `owner/repo` with paths and a rebuild command. The command runs in the verification sandbox under the same admission as plan commands, and a change outside the declared paths refuses.

## The estimate includes the two additions

**Why:** The sentinel grant and the rebuild key raise the Minimal estimate from 300-650 lines and 14-18 tickets to 360-800 lines and 16-21 tickets.

**What was rejected:** Keeping the earlier figure.

**Scope fence:** An estimate, not a limit on a single ticket.

## Moved base in epic-coordinator runs goes to the second phase

Found while phase 62 was planned (2027-01-01): the coordinator path has no designed way to advance an admitted base.
The operator moved it into the second phase of ADR-043; phase 62 keeps the refusal.
