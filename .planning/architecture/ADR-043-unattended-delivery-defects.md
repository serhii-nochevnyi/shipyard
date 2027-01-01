# ADR-043 — unattended-delivery-defects

- **Status:** accepted
- **Date:** 2027-01-01
- **Decision owner:** repository operator
- **Scope:** defects that stop an unattended run or let a gate pass less than it states, collected over phases 58 to 61 and the v1.7.0 release
- **Supersedes:** none (amends ADR-020, ADR-036, ADR-041 and ADR-042; replaces one rejected option of the proposed ADR-039)
- **Related:** ADR-004, ADR-013, ADR-014, ADR-032, ADR-035, ADR-039, ADR-040
- **UI design:** none
- **Architecture level:** minimal — 18–23 production files, +360 to +800 lines (850 to 2400 at the rate of phases 59 to 61), 16–21 tickets in two phases of at most 15

## Context

INV-028 (`.planning/investigations/INV-028-unattended-delivery-defects/`) checked 40 collected items at v1.7.0. A sealed
result names one head and cannot survive a changed head. A provider reconnect notice rejects a completed turn.
Verification admission silently sandboxes a near miss of a host command. Decomposition cannot read a second repository.
A few review and shared-CI paths refuse or narrow more than they state. The item ledger with an outcome for every item
is in `RESEARCH.md`.

The operator chose the Minimal level, with Must read by consequence, and added one decision above it (R-17).

## Decision

- R-1 Provider notice: in the Codex stream an `error` record followed by a completed turn is recovered. `turn.failed`, a non-zero exit and a stream with no completed turn stay fatal. No retry and no provider switch is added.
- R-2 Heredocs: the comment scanner does not read a heredoc body as comments, and cleanup never deletes inside an ambiguous region.
- R-3 Cleanup before sealing: both runtimes remove cleanable comments before verification and signing. The amend-and-republish instruction is removed. A finding that needs judgement goes into the existing single retry of the executor or fixer, and only a repeat refuses. R-2 lands first.
- R-4 Executor rule: every executor and fixer prompt on both runtimes states the comment policy.
- R-5 Moved base: when the base moves after work was done, the host merges the new base, reruns the plan verification and reseals. Work is not discarded and no gate accepts an unverified base. A merge conflict goes to a person. This replaces ADR-039's rejection of merging the live base before publication, because verification now runs on the merged tree.
- R-6 Resolved conflict: the base merge continues a conflict that a person resolved, runs the plan verification on the resolved tree before pushing and settles its claim.
- R-7 Generated files: a repository names its generated paths and their rebuild command in the `generated_files` project key, keyed by `owner/repo`. A merge conflict confined to those paths is resolved by running that command, never by taking one side. The command runs under the same admission and sandbox as plan verification commands, and a change outside the declared paths refuses.
- R-8 Coverage: a merge commit made under R-5, R-6 or R-7 is a covered link only when the host journals it and plan verification passed on its resulting tree. Review verdicts are not carried to the new head unless the existing identical-patch rule holds.
- R-9 Repair signing: the repair path passes the verified tree to the commit finalizer.
- R-10 Admission: a plan command that is a strict prefix or extension of a configured host command is refused at Gate 2 and at assignment. A command that matches no entry of a non-empty allow-list is reported as a warning. A failing host verification shows its redacted output in the refusal. The refusal applies only to phases with no delivered ticket.
- R-11 Scratch files: an untracked out-of-scope file that appears during a sandboxed verification command is moved aside and never deleted.
- R-12 Checker verdict: `issues_found` whose findings are all informational counts as `pass`, and the reported verdict stays sealed. A warning or a blocker still stops.
- R-13 Review results: carried unmet criteria displace model warnings like new ones; a carried criterion blocker with a claimed `pass` is answered by the stricter verdict instead of refusing; the integrator narrows to cross-ticket behaviour only when code review applies to the pull request.
- R-14 Decision ids: Gate 2 refuses a plan that names a missing decision record in plain text and says to write an example id as code.
- R-15 Long CI logs: a Codex job log over the size limit is given to the fixer as a bounded, redacted tail instead of being refused.
- R-16 Shared CI: a repair counts as open by one rule from its admission, and a legacy phase whose leftover epic record names no live owner and protects no target can publish its epic pull request without a binding. A live owner, a pending restart or a protected target still refuses.
- R-17 Sentinel access: a `github` field of the `sandbox_grants` entry of an `owner/repo` gives the background `pr-sentinel` the current `gh` token, network access to GitHub hosts only and write access to the delivery state its mechanical duties need, never to receipts or signing keys. The token value is never recorded. Duties that need a model or a signature return to the main loop. Without a grant no background guard is launched and duty passes are the path. This holds on both runtimes.
- R-18 Second repository: the ADR names repositories to read on its `Read repositories` line. Paths come only from `pipeline.repos`. The decomposition roles read a snapshot of a pinned commit, read-only, and the SHA is recorded. A named repository that does not resolve refuses before any launch. When `pipeline.repos` has entries and the ADR names none, the host warns before launch, and Gate 2 refuses a plan whose `delivery.repo` is not on the line, for phases with no delivered ticket.
- R-19 Reproduction: the causes of R-1, R-2, R-5 (fix round), R-12 (denied tools), R-17 and R-18 are reproduced by the first ticket of each before the change. A cause that does not reproduce is closed with that result, except R-1: that failure was observed repeatedly, so a fixture that disproves the record order returns to the operator with the captured stream.
- R-20 Delivery: two phases of at most 15 tickets, each with its own release. The first holds R-1 to R-12, the second R-13 to R-18.

## Consequences

- A moved base costs a merge and a verification run instead of an executor run.
- With a grant, text written by others in a pull request is read by a role that holds whatever the configured `gh` credential allows. The README states this risk and recommends a narrow credential.
- Edits to producer sources and review references owe sealed verdicts of open epics again, once per release.
- Tickets that change packaged files run in sequence until R-7 is installed.
- The installed conveyor keeps these defects while it delivers the fixes; the first phase is released before the second starts.

## Out of scope

- The items closed in the ledger of INV-028: C3, C4, C5, H1, H2, H3, H4, H5, I2, I7, J2, J3, K1, K2, K3, L1, L2, M1 and M2. I5 and I8 are already delivered.
- A pre-run probe of plan commands, a general reseal command, a conflict resolver role, and deduplication of runtime helpers.
- Default widening of sandbox access, new approval prompts during a run, provider switching and automatic tuning.
