# ADR-040 — review-coverage-and-unattended-repair

- **Status:** accepted
- **Date:** 2026-12-22
- **Decision owner:** repository operator
- **Scope:** review coverage and rounds, repairs without a human, needless stops, runtime prompt cleanup and the Claude model grid
- **Supersedes:** none (amends ADR-014, ADR-024, ADR-032 and ADR-035)
- **Related:** ADR-014, ADR-021, ADR-024, ADR-032, ADR-033, ADR-035, ADR-036, ADR-038
- **UI design:** none
- **Architecture level:** full — 33–40 production files, +970–1650 / −310–550 production lines, 33–50 tickets

## Context

INV-025 (`.planning/investigations/INV-025-review-autonomy-models/`) audited v1.3.0. Ticket code reaches an epic on
green CI alone. The only code review runs once, late and on a very large diff, and `report` mode accepts an epic it never
judged. Passing reviews spend the round limit, every repair waits for a human, and one CI cause stops many tickets.
Runtime prompts carry contradictions and Shipyard's own history. The Claude grid names superseded models.

The operator amended R-8 and added R-22 during decomposition on 2026-12-22: reviewer bots are removed, and epics are
reviewed by the internal roles and by pdf-review.

The operator chose the Full level, although Minimal met every criterion as worded, so that a changed ADR decision is
found before a repair is made.

## Decision

- R-1 Models: the Claude grid uses `claude-sonnet-5-6` and `claude-opus-5-6` with the same efforts per role. The policy becomes `adr-014.v10`, and `adr-014.v9` is retired. Work recorded under v9 is rerun, as ADR-014's amendment of 2026-10-29 says; the older rollout rule of ADR-024 does not apply.
- R-2 Prompts: `commands/deliver.md` tells the orchestrator near its top to re-read the section of its current step after compaction. The file is not split.
- R-3 Cleanup: runtime prompts carry no Shipyard project history. The one commit rule is that the executor leaves changes uncommitted and the host commits. The unused `row.critical` reads and the duplicated architecture-review preamble are removed.
- R-4 Portions: a script reports a portion review as owed when the unreviewed epic diff nears one review session. It runs in the background as a delta of the epic with the existing `code-review` role, and never blocks a ticket merge.
- R-5 Rounds: only a `needs-fix` verdict of a final code review spends the limit of three. Spend is counted apart from the delta lineage. Automatic repair follows the first and second such verdict; the third goes to the human. One `extend` record still grants one more round, up to five.
- R-6 Ceiling: at most eight complete final code reviews run per epic, passes and extended rounds included. After two `incomplete` reviews of one head, or at the ceiling, the work goes to the human.
- R-7 Readiness: an epic becomes ready only with a complete code review of its head, in `report` mode too. Without one it stays draft and the human may merge it in GitHub.
- R-8 Bots: Shipyard has no CodeRabbit or Copilot integration. It requests no reviewer bot on any PR and keeps no bot-specific rule, command or text. An unresolved thread is handled the same way whoever wrote it, and a bot account never counts as a human approval. Requests recorded before the upgrade stay readable and settle without a new request.
- R-9 One batch: code review, integrator and architecture review judge the same head, and their findings are repaired together. The epic is not refreshed while they run.
- R-10 Complexity: a new module, state file, command, config key or contract that no requirement or ADR decision names is a blocker. Other complexity remarks are warnings.
- R-11 Repairs: a fix inside the phase's files that changes no ADR decision becomes a ticket in the same run after the mechanical part of Gate 2, without a human approval. One module collects these fixes from every source.
- R-12 Decision check: the reviewer names the ADR decisions a fix touches and whether it changes them, and a script checks that they exist. The ADR template gives every decision a label such as `R-1`, and `adr-ingest.cjs` returns the labels. A changed decision, an unsure reviewer or an ADR without labels goes to the human. The field is added to the sealed finding under the existing contract id, as `review_extension` was in phase 54.
- R-13 File scope: a script may add up to three exact files to a ticket when no unfinished ticket owns them and none is protected. The record stays outside the plan and graph digests and is read through the one ownership matcher.
- R-14 Shared CI cause: the same known failure on the base, or on two tickets whose changes do not touch the failing file, gets one repair. The other tickets wait; their own windows and receipts do not change.
- R-15 Epic CI: the checks of the epic PR are recorded and must be green for readiness. A red epic PR and a shared cause are repaired by an automatic ticket within `max_attempts`, which alone may touch a lock file or CI configuration outside the phase.
- R-16 Gate 2 inputs: decomposition asks once for the access, inputs and approvals the tickets need. It records a name and a presence check, never a value.
- R-17 Run scope: a ticket outside the run is filtered and listed in the summary, never parked or escalated.
- R-18 Template: a new investigation gets `RESEARCH-CONTRACT.md` from a template.
- R-19 Order: models and prompts first, then reviews, then repairs and stops. All reviewer reference edits ship in one release.
- R-20 Lineage bound: seal validation, normalization and replay share one absolute bound of 32 complete code reviews per epic, in place of five. Portions stop at 24, so the eight final reviews always fit. A spike proves the bound before the change.
- R-21 Release evidence: before the release each changed Claude pair has a dispatch receipt whose requested, applied and observed model and effort agree: Sonnet at low, medium, high and xhigh, and Opus at high.
- R-22 pdf-review: in a repository connected through `.revmux/pdf-review.json`, the conveyor runs the installed `pdf-review:run` skill once per epic PR, without asking, after the internal reviews pass on its head. The findings enter the one repair path of R-11 and R-12. A script reports the review as owed until its result is on the PR, and the epic stays draft while it is owed. When the skill cannot run or its result is degraded, the work goes to the human. The label `pdf-review:skip` on the epic PR opts out. A red pdf-review check is an owed review, never a CI failure to repair. Ticket PRs keep `pdf-review:skip`.

## Consequences

- ADR-014 and the Claude ids and rollout rule of ADR-024 are amended by R-1. ADR-032 is amended by R-4, R-7 and R-9: reviews also run during the phase, `report` needs a complete review, and the three final reviews no longer wait for each other. ADR-035 is amended by R-5, R-6 and R-20.
- The live round covers base rungs only, so R-21 needs separate dispatches for the higher rungs, Opus included.
- Active runs must be finished or parked before the upgrade, on both runtimes. Verdicts sealed before the reviewer edits are owed again once.
- A phase spends more review sessions while it runs and fewer at its end.
- The phase adds more production lines than it removes. The offsetting deletions are the preamble, the project history, the dead reads and the serial repair prose.
- Two spikes come before the code that depends on them: a review lineage up to the new bound, and a portion review on a partly merged epic on both hosts.
- R-22 is a standing consent for pdf-review on epic PRs only. The skill publishes its log and comments under the operator's account.
- Repositories that relied on CodeRabbit or Copilot requests from Shipyard lose them at the upgrade.
- Repairs without a human raise the cost of a wrong verdict. The bounds are R-6, R-12, `max_attempts` and the human merge of the epic.

## Out of scope

- The Codex model grid and the Fable ceiling.
- A new role, a new contract id or a protocol version other than the model policy version.
- Splitting `commands/deliver.md` into several files.
- Holding a ticket merge for a review.
- Running pdf-review on a ticket PR, or changing the pdf-review plugin.
- Merging an epic into the default branch automatically.
- Any weakening of the comment policy, receipts, post-run scope check, head binding, plan and ADR digests, plan checker or live round.
