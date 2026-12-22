# Decisions

<!-- Every accepted position is recorded IMMEDIATELY at the moment of the decision, not at the end. -->
<!-- Record format: -->
<!-- ## <decision, as an affirmative statement> -->
<!-- **Why:** ... -->
<!-- **What was rejected:** ... -->
<!-- **Scope fence:** what this decision explicitly does NOT cover -->
<!-- The first decision chooses the architecture level and must carry two lines: -->
<!-- **Architecture level:** minimal | balanced | full -->
<!-- **Why not smaller:** the Must criterion the smaller level fails (or "n/a" for minimal) -->
<!-- A later decision that adds a mechanism names the Must criterion it serves; otherwise it is deferred. -->
<!-- These sections become the locked decisions in the ADR when Gate 1 is closed. -->

## The Full architecture level is built

**Architecture level:** full
**Why not smaller:** M6. Operator choice 2026-12-22. In Minimal and Balanced a repair that changes an ADR decision is found only after it reached the epic; Full checks it before the repair is made. The operator also takes durable CI-cause and scope-extension records and the deletion pass.
**What was rejected:** Minimal (+300–540 / −80–140 production lines, 13–18 tickets) and Balanced (+600–1000 / −140–250, 21–30 tickets), although Minimal meets every criterion as worded.
**Scope fence:** estimate +970–1650 / −310–550 production lines, 33–40 production files, 33–50 tickets. Full does not by itself lift the limit on new contract ids.

## Only a needs-fix verdict spends the code-review round limit

**Why:** operator decision 2026-12-22. A `pass` found nothing to repair, so it is not a repair round; one phase spent its whole limit on three passes.
**What was rejected:** keeping every complete verdict countable and relying on the human `extend` command.
**Scope fence:** the numeric limit, and how a repeated `pass` on moving heads is bounded, are not decided here. This amends ADR-032 and ADR-035.

## A needs-fix inside the phase's files and the ADR's decisions is repaired without a second Gate 2

**Why:** operator decision 2026-12-22. Sending every small repair to a human breaks unattended delivery.
**What was rejected:** returning every fix through decompose Step 4 and a new approval.
**Scope fence:** a repair that leaves the phase's declared files or changes an accepted decision still goes to the human. The deterministic check that decides this is open.

## Opus 5.6 and Sonnet 5.6 replace Opus 5.5 and Sonnet 5.5 in the Claude grid

**Why:** operator decision 2026-12-22; the 5.6 models are released.
**What was rejected:** keeping the 5.5 ids as active grid entries.
**Scope fence:** the Codex grid and Fable stay. Efforts per role stay unless research shows that one is unsupported.

## Every audit item is part of the minimum outcome

**Why:** operator decision 2026-12-22 at intake: all four offered groups and the remaining audit recommendations are required.
**What was rejected:** treating the remaining items as nice to have.
**Scope fence:** research may still reject an item whose evidence does not hold.

## An epic portion is reviewed when its unreviewed diff nears one review session

**Why:** M3; operator choice 2026-12-22. The four `incomplete` reviews of one phase read production code in full but only sampled tests, so size is the cause to remove. A script computes that a portion is owed; it runs in the background as a delta of the epic.
**What was rejected:** every five merges, and every merge.
**Scope fence:** a portion never blocks a ticket merge and never makes the epic ready. A portion's `needs-fix` does not spend the final limit; what one automatic repair leaves open waits for the final review.

## At most eight final reviews run per epic, passes included

**Why:** M4 and M6; operator choice 2026-12-22. Free passes and automatic repairs otherwise have no bound. A repair always moves the head and owes a new review, so this ceiling bounds the integrator and architecture repairs too.
**What was rejected:** 5 and 12.
**Scope fence:** the limit of three `needs-fix` rounds stays, and `extend` adds rounds only inside the eight. Seal, normalization and replay share one bound of 32 complete reviews, of which portions may use 24. After two `incomplete` reviews of one head the work goes to the human.

## In report mode an epic without a complete review stays draft

**Why:** M3; operator choice 2026-12-22. `report` shows findings and holds nothing for them, but a review must have completed on the head. When none can be reached, the human merges in GitHub.
**What was rejected:** a head-bound waiver command.
**Scope fence:** every text that names `report` as the exit for `limit` or `incomplete` changes with it. The `extend` command stays.

## An untraced new mechanism is a blocker

**Why:** M8; operator choice 2026-12-22. In an unattended run a warning would leave it in the code.
**What was rejected:** warnings only.
**Scope fence:** only a new module, state file, command, config key or contract that no requirement or ADR decision names. Other complexity remarks are warnings.

## The reviewer names the ADR decisions a repair touches, and a script checks the claim

**Why:** M6; operator choice 2026-12-22. A script can check files and decision labels exactly, but only a model can judge meaning. A repair that changes a decision, or an unsure reviewer, goes to the human.
**What was rejected:** a separate drift-check run before every repair.
**Scope fence:** no new contract id. Commit `6aef8047e` (T-54-08) added the sealed field `review_extension` under `shipyard.phase-code-review.v1`; this field follows it. Decisions get labels in the ADR template; an ADR without labels goes to the human. Architecture review of the repaired head stays.

## A script may add up to three exact files to a ticket

**Why:** M7; operator choice 2026-12-22. Two tickets stopped because a mandated change broke tests outside their list.
**What was rejected:** test files only, and no limit on the count.
**Scope fence:** exact paths, no unfinished ticket owns them, and none is protected (CI configuration, `.planning`, lock files). The extension is recorded outside the plan and graph digests, read through the one ownership matcher, and shown in the summary.

## The same failure on the base or on two unrelated tickets proves a shared CI cause

**Why:** M7; operator choice 2026-12-22. One advisory stopped twelve tickets one by one.
**What was rejected:** failure on the base only.
**Scope fence:** the tickets' changes must not touch the failing file, and an unknown signature is never shared. Per-ticket windows and receipts stay per ticket.

## A shared CI cause and a red epic PR are repaired by an automatic ticket

**Why:** M7; operator choice 2026-12-22. The epic moves only by ticket PRs, so the repair is one more ticket in the phase, within `max_attempts`.
**What was rejected:** stopping for a human when the repair needs a file outside the phase.
**Scope fence:** only this kind of ticket may touch a lock file or CI configuration outside the phase, and the summary shows it.

## ADR-040 is accepted with the values the assistant proposed

**Why:** operator approval 2026-12-22, after these values were listed separately: two `incomplete` reviews of one head, free portions, no epic refresh during the final reviews, the 32/24 lineage bound, the third `needs-fix` to the human, inputs recorded without values, ADRs without labels to the human, and the reason for choosing Full.
**What was rejected:** n/a
**Scope fence:** ADR-040. The ticket set is approved separately at Gate 2.

## Remove reviewer bots and review epics with pdf-review

Added on 2026-12-22, during decomposition, by the operator.

- Bots: Shipyard has no CodeRabbit or Copilot integration. It requests no reviewer bot on any PR and keeps no bot-specific rule, command or text. An unresolved thread is handled the same way whoever wrote it, and a bot account never counts as a human approval. Requests recorded before the upgrade stay readable and settle without a new request.
- pdf-review: in a repository connected through `.revmux/pdf-review.json`, the conveyor runs the installed `pdf-review:run` skill once per epic PR, without asking, after the internal reviews pass on its head. The findings enter the one repair path of R-11 and R-12. A script reports the review as owed until its result is on the PR, and the epic stays draft while it is owed. When the skill cannot run or its result is degraded, the work goes to the human. The label `pdf-review:skip` on the epic PR opts out. A red pdf-review check is an owed review, never a CI failure to repair. Ticket PRs keep `pdf-review:skip`.

**Why:** the operator reviews with the internal roles and pdf-review, so bot requests only add waiting and code.
**What was rejected:** asking before each pdf-review run; leaving it to the human; an internal review of every ticket PR; ignoring comments that a bot leaves by itself.
**Scope fence:** ticket PRs get no pdf-review. The pdf-review plugin is not changed.
