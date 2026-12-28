---
status: closed          # open | closed — Gate 1 sets `closed`
closed: 2026-12-28    # YYYY-MM-DD, filled in at Gate 1
adr: .planning/architecture/ADR-042-criterion-gate-and-unattended-delivery.md # path to .planning/architecture/ADR-NNN-*.md, filled in at Gate 1
---

# Problem

## What we are solving

The findings deferred after phase 59: reviews give no verdict per acceptance criterion, verification fails for reasons unrelated to the change, several paths stop an unattended run, and known gaps remain in secret handling.

## For whom

The operator who runs Shipyard on several target repositories and expects long unattended runs.

## Current pain

- A requirement lost at decomposition, or a criterion nobody checked, stays invisible through review.
- Cache-class verification commands fail on the host because the verifier denies writes inside the worktree; executors report `blocked` for sandbox limits; host verification inherits the launching session's variables.
- Delivery of phase 59 needed manual steps: a refused publish, a fix commit not pushed after a lease expiry, a projection that unchecked finished requirements, timeouts and renamed branches.
- Redaction misses some secret shapes and the kept-output store is not protected on every launch path.

## What success will be

### Must (minimum acceptable outcome)

Review:
- Code review returns `met`, `not met` or `not verifiable` with evidence for every acceptance criterion, and the host refuses a `pass` while any criterion has no verdict. `not met` blocks; `not verifiable` goes to a list for a live check.
- Criteria from the source stories reach the plans.

Verification and sandbox:
- A verification command that passes on the host and writes only its own caches or temporary files inside the worktree passes under the conveyor.
- Host verification does not inherit the launching session's variables.
- A sandbox limit of the executor does not end a ticket as `blocked` or as a false failure.

Autonomy. Delivery needs no manual git, publish or planning-state repair for any of:
- a failed base-merge repair (remote-tip base check, a claim with nothing published, the leftover `AUTO_MERGE`);
- publishing a child after its parent was merged;
- a lease that expires after the fix commit;
- the projection unchecking finished requirements and rewriting old records;
- branches of merged tickets renamed by graph validation;
- the 180 s `codex plugin list` limit and the 600 s verification limit.

Security:
- The redaction shapes and the unprotected launch paths named by the phase 59 reviews are closed.
- The Codex outbound check refuses a grant where it detects cloud-managed policy; where it cannot detect it, it warns, records the fact and the README states the limit.
- The README states the grant refusals, where raw output is kept and that it is unredacted.

Delivery: two phases ordered by priority, each with its own release.

### Nice to have (would justify a larger option only if the human asks for it)

- Removal of duplicated helpers between the two runtimes.
- Epic-wide "do not change" constraints copied into every plan.
- Flaky-test cleanups that do not stop a run.

## What is definitely out of scope

- Default widening of sandbox access, new approval prompts during a run, provider switching, automatic tuning.
- Phase size above 15 tickets: the work is split into two phases ordered by priority.
