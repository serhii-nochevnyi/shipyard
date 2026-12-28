# ADR-042 — criterion-gate-and-unattended-delivery

- **Status:** proposed
- **Date:** 2026-12-28
- **Decision owner:** repository operator
- **Scope:** per-criterion verdicts in phase code review, verifier write access, run-stopping delivery defects and the secret-handling gaps deferred after phase 59
- **Supersedes:** none (amends ADR-020, ADR-032 and ADR-041)
- **Related:** ADR-004, ADR-013, ADR-017, ADR-035, ADR-036, ADR-038, ADR-040
- **UI design:** none
- **Architecture level:** minimal — 23–25 production files, +290 to +700 lines, 19–25 tickets in two phases of at most 15

## Context

INV-027 (`.planning/investigations/INV-027-review-gate-conveyor-defects/`) studied v1.5.0. Code review returns a verdict
and findings but says nothing about each acceptance criterion, so a criterion that was never implemented can pass. The
verification sandbox denies most writes inside the worktree, so cache-class commands fail. Delivery of phase 59 needed
manual publish, git and planning-state repair. Some secret shapes stay readable and the kept failure output is not
protected on every launch path.

The operator chose the Minimal level.

## Decision

- R-1 Verdicts: the final phase code review returns `met`, `not met` or `not verifiable` with evidence for every acceptance criterion of every merged ticket. Every final review, delta included, judges every criterion. A missing verdict makes the review `incomplete` under the existing counters, so the host never accepts a `pass` without all verdicts.
- R-2 Blocking: `not met` blocks on its own, without a file and line. This amends ADR-032 for criterion verdicts only. A wrong or impossible `not met` is answered through the existing disagreement record and then by a person; no command is added.
- R-3 Live check: only a criterion that can be judged from the diff may block. A criterion that needs a command run or a stand is `not verifiable`, is sealed into the review result and is posted in the epic pull request comment. Plan verification commands stay checked by the host.
- R-4 Reach: the gate applies to phase code review of epic phases with `code_review: hold`. In `report` mode verdicts are shown and nothing is held. Under `direct-to-main` there is no gate. For epic phases the integrator keeps only the check of behaviour that spans tickets; under `direct-to-main` it keeps its full acceptance sweep.
- R-5 Criteria: a repair plan states a criterion that can be checked, never a reference to its Goal, and Gate 2 refuses a plan with no listed criterion.
- R-6 Source: the source of criteria is the requirements held in the repository. Gate 2 checks that every requirement of the phase is in a plan and that plan criteria cite their requirement ids. An external story is first recorded as a requirement.
- R-7 Migration: the new review and Gate 2 rules apply only to phases with no delivered ticket.
- R-8 Verifier writes: the host verification sandbox may write anywhere in the worktree except Git data and installed dependencies, where only cache folders are writable. A command that changes the scoped source tree still fails. This amends ADR-020 and ADR-041 R-2 for the verification sandbox only.
- R-9 Verifier environment: verification keeps passing only `PATH`, `LANG`, `LC_ALL` and the sandbox and grant variables, and a test pins it.
- R-10 Executor limits: the executor is told which verification commands the host runs, and a sandbox denial is not a reason to report `blocked`.
- R-11 Time limits: the run lease is renewed or recovered by its own owner before the verification limit is raised, and the limit then covers this repository's slowest test file. A takeover by another owner still fences the previous one.
- R-12 Base merge: the base check expects the remote tip, a leftover `AUTO_MERGE` without a merge does not stop the run, and a claim with nothing published is settled.
- R-13 Publication and planning state: a child of a merged parent can be published, the projection never unchecks a finished requirement or rewrites the record of a merged plan without new facts, and graph validation keeps the branch names already recorded.
- R-14 Installer: the `codex plugin list` limit covers a cold profile.
- R-15 Secrets: the redaction shapes named by the phase 59 reviews are closed, and the kept failure output is denied to every Codex launch and to the Claude tools.
- R-16 Cloud-managed Codex policy: where the outbound check can detect it, a grant is refused. Where it cannot, the grant applies, the host warns, records the fact and the README states the limit.
- R-17 Documentation: the README states the grant refusals, and where raw output is kept and that it is unredacted.
- R-18 Linux sockets: ADR-041 R-4 is restated: a Linux socket grant is refused in its sockets with a warning, not in the launch. No code changes.
- R-19 Delivery: two phases, each with its own release. The first holds the items that stop unattended runs (R-8 to R-14), the second the review gate and the secrets (R-1 to R-7, R-15 to R-18).

## Consequences

- A review can now stop a phase for a criterion that no line of code shows.
- Editing the review reference makes the sealed review verdicts of open epics owed again, once per release that edits it.
- A verification command may change ignored files that a later command reads; the tree check does not see them.
- Each item whose cause is inferred (the lease expiry, the unchecked requirements) is reproduced before it is changed.
- The unknowns moved to `RISKS.md` are checked in the tickets that depend on them.

## Out of scope

- Carry-forward of criterion verdicts between rounds, a scripted copy of source criteria, and a story-to-verdict manifest.
- Verification in a disposable copy and asynchronous verification.
- Removing the duplicated helpers or the second Codex verification runner.
- Network access for the sentinel role, and any default widening of the executor sandbox.
- Flaky-test cleanup that does not stop a run.
