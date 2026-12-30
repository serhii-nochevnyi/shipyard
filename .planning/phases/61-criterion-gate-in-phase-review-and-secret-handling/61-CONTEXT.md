# Phase 61: Criterion gate in phase review and secret handling — Context

**Gathered:** 2026-12-30
**Status:** Ready for planning
**Source:** ADR Ingest Express Path (.planning/.adr-ingest/ADR-042-criterion-gate-and-unattended-delivery.ingest.md)
**Base:** `main` at `48dd58282` (v1.6.0). INV-027 research line numbers are against v1.5.0 and must be rechecked.

<domain>
## Phase boundary

The final phase code review returns a verdict with evidence for every acceptance criterion of every merged ticket, and
`not met` holds the epic. Gate 2 makes sure the criteria exist and trace to requirements. The secret-handling gaps
named by the phase 59 reviews are closed. Second of the two phases of ADR-042 (R-19); phase 60 (R-8 to R-14) is
delivered in v1.6.0. Work is limited to the Shipyard plugin, its installer, its tests and its documentation.
</domain>

<decisions>
## Locked decisions

- **D-01** (ADR-042 R-1, REQ-277): Verdicts: the final phase code review returns `met`, `not met` or `not verifiable` with evidence for every acceptance criterion of every merged ticket. Every final review, delta included, judges every criterion. A missing verdict makes the review `incomplete` under the existing counters, so the host never accepts a `pass` without all verdicts.
- **D-02** (ADR-042 R-2, REQ-278): Blocking: `not met` blocks on its own, without a file and line. This amends ADR-032 for criterion verdicts only. A wrong or impossible `not met` is answered through the existing disagreement record and then by a person; no command is added.
- **D-03** (ADR-042 R-3, REQ-279): Live check: only a criterion that can be judged from the diff may block. A criterion that needs a command run or a stand is `not verifiable`, is sealed into the review result and is posted in the epic pull request comment. Plan verification commands stay checked by the host.
- **D-04** (ADR-042 R-4, REQ-280): Reach: the gate applies to phase code review of epic phases with `code_review: hold`. In `report` mode verdicts are shown and nothing is held. Under `direct-to-main` there is no gate. For epic phases the integrator keeps only the check of behaviour that spans tickets; under `direct-to-main` it keeps its full acceptance sweep.
- **D-05** (ADR-042 R-5, REQ-281): Criteria: a repair plan states a criterion that can be checked, never a reference to its Goal, and Gate 2 refuses a plan with no listed criterion.
- **D-06** (ADR-042 R-6, REQ-282): Source: the source of criteria is the requirements held in the repository. Gate 2 checks that every requirement of the phase is in a plan and that plan criteria cite their requirement ids. An external story is first recorded as a requirement.
- **D-07** (ADR-042 R-7, REQ-283): Migration: the new review and Gate 2 rules apply only to phases with no delivered ticket.
- **D-08** (ADR-042 R-15, REQ-284): Secrets: the redaction shapes named by the phase 59 reviews are closed, and the kept failure output is denied to every Codex launch and to the Claude tools.
- **D-09** (ADR-042 R-16, REQ-285): Cloud-managed Codex policy: where the outbound check can detect it, a grant is refused. Where it cannot, the grant applies, the host warns, records the fact and the README states the limit.
- **D-10** (ADR-042 R-17, REQ-286): Documentation: the README states the grant refusals, and where raw output is kept and that it is unredacted.
- **D-11** (ADR-042 R-18, REQ-287): Linux sockets: ADR-041 R-4 is restated: a Linux socket grant is refused in its sockets with a warning, not in the launch. No code changes.

## Answers to the research open questions (operator, 2026-12-30)

- **D-12** (refines D-06): each requirement id of a plan is cited by at least one of its acceptance criteria. A criterion without an id is allowed.
- **D-13** (refines D-05): a host-written repair plan carries a fixed host sentence with the plan's requirement ids and one cleaned, length-bounded line, the fix title: no control characters, markup or newlines. When cleaning leaves nothing, the sentence names the listed files instead.
- **D-14** (refines D-07): a delivered ticket is a merged ticket. A phase with open pull requests and nothing merged gets the new rules; the release notes tell the operator to upgrade between epics.
- **D-15** (refines D-09): the outbound check keeps its private empty `CODEX_HOME` and never uses the operator's Codex sign-in. A policy layer it cannot see counts as not detectable: warn, record, document.

- **D-16** (refines D-04, operator decision 2026-12-30): in `report` mode criterion verdicts do not hold an epic on the enrolled Codex epic path (`--epic-enrollment`) either. Its aggregate review check keeps today's behaviour for every other finding and in `hold` mode.
  How it is met (planning note, follows from D-04): in `report` mode the normalizer records a `not met` in the criterion list and makes no blocking finding of it, so no reader of the verdict holds the epic and no review round is spent. `epic-runtime.cjs` and the round accounting stay unchanged; plan 61-06 proves it with a test on the enrolled path.
- **Reading of D-01 with D-04** (planning note): the gate applies in `hold` mode, so the rule that a missing verdict makes the review `incomplete` applies there. In `report` mode missing verdicts are listed. A report-mode review with a missing or `not met` criterion does not satisfy the gate after the mode is set back to `hold`.
- **D-17** (operator decision 2026-12-30): the 15 tickets are approved. The agent merges every ticket after review and fixes, merges the epic after the final reviews and releases 1.7.0. Every checkpoint in the plans is `merge`; the orchestrator records the pre-authorization.

## Planning mode

- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: at most 15 tickets including one release ticket.
  A plan, module, state file, command, config key or contract that no decision needs is out of scope.
- Both runtimes (Claude and Codex) enforce the same criterion gate.
- D-04 and D-07 are entry conditions of the gate: the change that makes a missing or `not met` verdict hold an epic must
  not land before the rules that limit where it applies.
- A repair plan admitted by the conveyor must itself pass the gate (D-05), so a repair never loops on its own criterion.
- D-09 starts with a check of what the outbound check can see; the plan covers both outcomes.
- D-11 changes no code; record it in the documentation only.
- Add a dependency only when the child needs the parent's code or edits the same file.
- The release ticket bumps the version, regenerates `plugins/shipyard/` and writes `docs/releases`. It does not tag.
- A change to packaged plugin files is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`; list those
  mirror files in the plan that changes their source.
- Verification commands name the existing test files that pin the changed behaviour, including exact deny lists and
  launch argument tests. A command that needs the host sandbox or runs longer than 600 s must say so in the plan.
- Plans name no target repository, user or machine path.
</decisions>

<canonical_refs>
## Canonical references

- `.planning/architecture/ADR-042-criterion-gate-and-unattended-delivery.md`
- `.planning/investigations/INV-027-review-gate-conveyor-defects/RESEARCH.md` and `research/`
- `.planning/investigations/INV-027-review-gate-conveyor-defects/DECISIONS.md`, `RISKS.md` (R1 to R9b, R23 to R27)
- `CLAUDE.md`
</canonical_refs>

<deferred>
## Out of scope

- Carry-forward of criterion verdicts between rounds, a scripted copy of source criteria, a story-to-verdict manifest.
- A new operator command that retires a criterion, and any new review packet input such as verification receipts.
- Reading Jira or PRD stories at decomposition.
- Conveyor defects found while phase 60 was delivered: a later investigation.
- Removing the second Codex verification runner or duplicated helpers, and flaky-test cleanup.
</deferred>
