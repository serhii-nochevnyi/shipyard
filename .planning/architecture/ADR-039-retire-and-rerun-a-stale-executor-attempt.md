---
status: proposed
---
# ADR-039 — Retire and re-run a stale, never-pushed executor attempt

- **Status:** proposed; follow-up to review finding CR-20 of epic PR #710, not yet accepted by the repository operator
- **Date:** 2026-12-18
- **Decision owner:** repository operator
- **Scope:** what the epic owner does with a settled, committed executor result whose claim-time base is no longer the live base and whose branch was never pushed
- **Supersedes:** none
- **Related:** ADR-038 (chat-independent epic delivery: the exact-base fence and the no-rebinding rule this ADR relies on; it lives on `planning/inv-024-epic-continuation` and is not yet on a pushed branch), ADR-035, ADR-025, ADR-030; PR #765 (member-scoped skip of an unverifiable publication)
- **UI design:** none

## Context

The exact-base fence in `publicationCandidate` (`epic-runtime.cjs`) only publishes a settled executor result when its sealed claim base equals the live board base. Three cases break that: a root ticket whose epic moved because a sibling merged, a stacked child whose parent branch moved, and a stacked child whose parent merged into the epic.

PR #765 stops one such member from stalling the iteration, but nothing recovers it.
- Admission still treats the ticket as having a committed result to publish: `unpublishedCommit`, `scopedFront`, and `trackerChallenge` with `PUBLICATION_REQUIRED`.
- A naive re-run would reuse the old local branch. The pinned claimed create then fails with `BASE_NOT_ANCESTOR`, because only a non-pinned create falls back.
- The ticket, its dependants and epic completion stay held until someone opens a PR by hand.
- Every executor worktree also holds untracked conveyor scratch, including the sealed role artifact. A plain `git worktree remove` refuses to delete it, and a forced removal destroys it.

## Options considered

1. **Relax the base fence.** Rejected: it would publish a result whose sealed receipt names a base the executor never ran on.
2. **Merge the live base into the branch, then publish at the new base.** Rejected for the same reason: the artifact and receipt say base X, and no executor ran on the merged tree.
3. **Retire the stale attempt and re-run on the live base.** Chosen. A fresh claim, executor run, receipt and artifact are produced at the live base. No fence is relaxed and no sealed attempt is rebound.

## Decision

- **D-1 Detection.** The epic owner retires the latest-epoch committed attempt of a member only when all of these hold:
  - the board row is `pending` with no PR and no PR binding;
  - no `publish-<attempt>` intent exists, local or shared;
  - the board's base name differs from the sealed one, or both the board base and the live origin tip differ from the sealed base OID;
  - the live origin read returns HTTP 404 for the ticket branch;
  - the attempt's worktree is on its branch and clean, ignoring conveyor scratch;
  - the archive name is free.

  Retirement runs only when the installed admission module declares `retiredAttemptVersion: 1`.
- **D-2 Journal.** Retirement is one record in `checkpoint.recovery.retired_attempts[<attempt>]`. It is written by `controller.update`, which is owner-epoch and lease fenced, with a compare-and-set on the attempt entry. The record holds the ticket, branch, worktree, head, archive name, and the sealed and live bases. The attempt keeps `status: 'settled'`. No new attempt status or effect kind is added.
- **D-3 Re-admission.** `unpublishedCommit` and the runtime's publication-source selection skip retired attempts, so the ticket becomes an ordinary execute candidate. It is then claimed at the live base.
- **D-4 Archive before the re-cut, inside the existing guarded create.**
  - When the canonical local branch is still at a retired head, `prepare` passes `--retire-head <oid>` to the pinned claimed `ticket-worktree.sh create`. That command runs under the new claim's own reservation and the git lifetime guard.
  - The create moves the stale worktree to `<worktree-root>/<ticket>.stale-<12>` and renames the branch to `archive/<ticket>-stale-<12>`. It then cuts the branch fresh from `origin/<base>`.
  - Nothing is deleted: commits, the sealed artifact and the scratch stay in the archive worktree.
- **D-5 Refusals are member-scoped.**
  - At retirement time, a dirty worktree or a taken archive name holds only that member (`stale_attempt_retirement_refused`).
  - If a retired checkout is dirtied before relaunch, the runtime skips it as a candidate, and `prepare` refuses it before any reservation.
- **D-6 Crash safety.**
  - The journal is written before any git change, and every archive step is idempotent. A crash after the worktree move, or after the branch rename, converges on the next create.
  - A second retirement pass on the same attempt keeps the first record.

## Consequences

- A stale, never-pushed member recovers without a human opening a PR. The cost is one more executor run on the live base.
- Archive branches and `.stale-*` worktrees accumulate locally. `ticket-worktree.sh gc` classifies them as `review`, never as prunable, so removing them is a human's call.
- A retirement decided from a board that is wrong about the base name re-runs a ticket whose result was still valid. The old result stays archived and is not lost.

## Residual limits

- **Pushed branches are not retired.** A stale branch that exists on origin with no PR would need a force-push to re-cut, which is forbidden. It keeps the PR #765 behaviour: the member is skipped and held, and a human resolves it.
- **The staleness test trusts one base read.** When the base name is unchanged, a board `base_oid` that lags the sealed base while the branches API returns the same lagging tip can retire a result that was still publishable. Nothing is lost (the work is archived and the ticket re-runs), but it costs one execution; an ancestry check of the sealed base against the live tip is a possible hardening.
- **Unmovable checkouts are held, not retired.** A stale worktree with initialized submodules or a lock cannot be moved by git, and a registered worktree whose directory vanished cannot be re-added until a human runs `git worktree prune`. The runtime holds only that member for these states, as it does when an archive branch already exists at the retired head.
- **A retired record stops mattering once its ticket was re-cut and an attempt at the live base exists**, so a human deleting the archive later does not hold the member.
- **A create-time refusal still escalates, but only for a race.** The runtime hold before the relaunch mirrors the create's own refusals (branch checked out and clean at the retired head, archive name and folder free), so stable states such as an amended, reset, detached or dirty retired checkout hold only that member. What remains is a change between that check and the guarded create. Example: the archived checkout is dirtied in that window. The create then fails after its reservation is linked, which is the existing failure class for any refused create and needs reconciliation.
- **CR-19 is untouched.** The native rollback deadline still cannot be renewed. This ADR neither addresses nor changes that.
