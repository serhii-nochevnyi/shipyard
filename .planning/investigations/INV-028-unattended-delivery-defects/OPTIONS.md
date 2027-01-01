# Options

Sizes are estimates of hand-written production lines, without tests and the generated mirror. Phases 59 to 61 ran at 54 to 115 lines per commit, so the historical-rate range is shown beside the low, reuse-heavy estimate. The per-item outcome of each level is the ledger in `RESEARCH.md`.

The levels assume Must 1 read by consequence: no confirmed defect stops an unattended run or needs manual repair. The split by group letter in `PROBLEM.md` would close confirmed run stoppers (C2, I1, I4, I6, I9, J1) that are each a few lines.

## Option A — Minimal

Fix the 19 confirmed items that stop a run or let a gate pass less than it states: A1-A5, B1, B2, C1, C2, D1, E1, F1, G1, I1, I3, I4, I6, I9, J1. Close I5 and I8 as delivered and the other 19 with the reason in the ledger.

- A2 and A3 rerun verification on the new base and reseal; accepting an ancestor base without verification is not part of this option.
- B2 lands before A1, because automatic comment cleanup before signing would otherwise delete heredoc lines.
- G1 as shown: stop offering the detached launch and keep the `pr-sentinel` policy entry. Superseded at Gate 1 by opt-in GitHub access (see `DECISIONS.md`); the policy entry stays either way.

The chosen scope is A with the sentinel grant and the `generated_files` key: 18-23 production files, 360-800 lines (850-2400 at the historical rate), new keys `sandbox_grants` `github` field, `generated_files` and the ADR `Read repositories` line, 16-21 tickets in two phases.

## Option B — Balanced

A, plus the small confirmed defects that do not stop a run: C4, H1, H2, H4, I2, I7, J2, K1, K2, M1, M2.

## Option C — Full

B, plus structural work: a general reseal command, a structural decision for the sentinel role, a conflict resolver role, one open-repair rule with legacy owner binding, flaky and local-only test hardening, helper deduplication.

## Add-on: pre-run probe

Needed only if Must 2 is read literally. It runs the plan's sandbox commands against the unchanged base before the executor and refuses on recognised environment denials. +40 to 100 lines, 1 to 2 tickets. It is a heuristic and still guarantees nothing.

## Comparison

| | A — Minimal | B — Balanced | C — Full |
|---|---|---|---|
| Production files touched (estimate) | 17-20 | 22-26 | 30-41 |
| Production lines added (estimate) | 300-650 | 350-730 | 950-2100 |
| Same at the historical rate | 750-2100 | 1100-3000 | 1500-4100 |
| New state, contracts, schemas, commands, config keys | 1 declaration line, 1 recorded SHA, 1 generated-file mechanism | + 1 invalid-graph marker | + 1-2 commands, 1 schema, maybe a role |
| Tickets (estimate) | 14-18 | 20-26 | 28-36 |
| Phases at most 15 tickets each | 1-2 | 2 | 3 |
| Must criteria met | 1, 3, 4, 5; Must 2 only as "decidable from plan and configuration" | same | same |
| What it adds over the previous level | — | 11 defect fixes; no Must criterion | robustness and hygiene; no Must criterion |
| Later upgrade to the next level without rework | yes | yes | n/a |
| Risks | rerun-and-reseal design; sentinel duty spends main-loop context | wider diff | wider change surface in receipt code; new role evidence |
| What it forecloses | nothing | nothing | deleting the guard forecloses a detached sentinel |

## Sufficiency check

Minimal is sufficient: no, as Must 2 is literally worded. "A command that the change cannot satisfy in the sandbox is refused or re-profiled before the executor runs" cannot be met from the plan and configuration alone: an undeclared cache, port or socket need shows only when the command runs. No level guarantees it; the probe narrows it.

Minimal is sufficient: yes, if Must 2 reads "decidable from the plan and the project configuration, and a failing host verification shows its output".

B and C add no Must criterion.
