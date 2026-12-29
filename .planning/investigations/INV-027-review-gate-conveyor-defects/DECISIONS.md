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

## Build the Minimal level in two phases, unattended runs first

**Architecture level:** minimal
**Why not smaller:** n/a

**Why:** Minimal meets every Must criterion; Balanced and Full add no Must criterion. The human chose it on 2026-12-28, with the two-phase split agreed at intake.

**What was rejected:** Balanced (30-36 tickets, three phases); Full (40-55 tickets).

**Scope fence:** criterion carry-forward, scripted copy of source criteria, asynchronous verification, shared-helper cleanup, sentinel observations, the redaction tokenizer and flaky-test cleanup are not part of this investigation's delivery.

## The host verifier may write anywhere in the worktree except Git data and installed dependencies

Variant VS1-a: the worktree is writable in the verification profile; `.git` and `node_modules` stay denied, except cache folders at any depth; a source change still fails the existing before/after tree check. Serves the Must that a command writing only its own caches or temporary files passes. Amends ADR-020 and ADR-041 R-2 for the verification sandbox only.

**Why:** a fixed directory list cannot cover temporary directories created inside the worktree, and an opt-in would leave every repository failing until configured.

**What was rejected:** a `sandbox_grants` field (VS1-b); verification in a disposable copy (VS1-c).

**Scope fence:** the executor sandbox, network access and grants are unchanged. The tree check does not see ignored files; that limit is accepted and recorded as a risk.

## The source of acceptance criteria is the requirements held in the repository

Gate 2 checks that every requirement of the phase is in a plan and that plan criteria cite their requirement ids. Serves the Must that criteria from source stories reach the plans. An external story is first recorded as a requirement.

**Why:** no new input format or external access is needed.

**What was rejected:** reading Jira or PRD stories at decomposition.

**Scope fence:** an id citation proves a link, not that the meaning survived.

## A `not met` criterion blocks on its own, without a file and line

Amends ADR-032 for criterion verdicts only; other BLOCKER findings still need a file and line. Serves the Must that `not met` blocks.

**Why:** a criterion that was never implemented has no line to cite, and today such a finding becomes a WARNING and the review passes.

**What was rejected:** requiring a nominal file and line.

**Scope fence:** the operator exit from a wrong verdict is decided separately.

## An undetectable cloud-managed Codex policy is warned about and recorded, not refused

If the spike shows the outbound check cannot see it, a grant still applies, the host prints a warning and the README states the limit. If it can be detected, the grant is refused there.

**Why:** refusing every Codex grant would remove the Codex half of the grant mechanism and could stop runs.

**What was rejected:** refusing every Codex grant.

**Scope fence:** this relaxes the security Must on this point; PROBLEM.md is updated to match.

## Criteria marked `not verifiable` are published on the epic pull request

The host seals the list into the review result and posts it in the epic pull request comment. Serves the Must that such criteria go to a list for a live check.

**Why:** a list kept only in the sealed result is easy to miss.

**What was rejected:** the sealed result alone.

**Scope fence:** nothing tracks whether the live check was done.

## A wrong or impossible `not met` is answered through the existing disagreement record, then by a person

No new command or state. Serves the Must that the gate stays usable in an unattended run.

**Why:** the disagreement record and the round limit already exist.

**What was rejected:** an operator command that retires a criterion.

**Scope fence:** a sealed verdict is not edited.

## The criterion gate applies to phase code review of epic phases with `code_review: hold`

In `report` mode the verdicts are shown and nothing is held. Under `direct-to-main` there is no gate and the integrator keeps its full acceptance sweep; for epic phases the integrator keeps only the check of behaviour that spans tickets.

**Why:** the gate needs a diff review of the whole phase.

**What was rejected:** a criterion gate in ticket review.

**Scope fence:** delivery without an epic is unchanged.

## The new review and Gate 2 rules apply only to phases with no delivered ticket

Old phases are judged by the old rules.

**Why:** old plans often carry formal criteria and would stop delivery.

**What was rejected:** applying the rules to open epics.

**Scope fence:** editing the review reference still makes the sealed verdicts of open epics owed again.

## Only criteria that can be judged from the diff may block

A criterion that needs a command run or a stand is `not verifiable` and goes to the live-check list; plan verification commands stay checked by the host.

**Why:** the reviewer reads the diff and runs nothing.

**What was rejected:** giving the reviewer verification receipts.

**Scope fence:** no new review packet input.

## A missing criterion verdict makes the review `incomplete`

The existing counter applies: one retry on the head, then a person. Serves the Must that the host refuses a `pass` without every verdict.

**Why:** no new mechanism is needed.

**What was rejected:** a separate format retry with its own counter.

**Scope fence:** other incomplete causes are unchanged.

## A Linux socket grant is refused in its sockets, not in the launch

The code keeps warning and launching without sockets; ADR-041 R-4 is restated to say so.

**Why:** the launch gets less access than asked, and refusing would stop every Linux run of a project whose grant is valid on macOS.

**What was rejected:** refusing the launch.

**Scope fence:** no code change.
