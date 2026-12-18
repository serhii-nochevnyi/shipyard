# ADR-036 — Independent epic delivery and verified post-merge handoff

- **Status:** accepted
- **Date:** 2026-12-13
- **Decision owner:** Repository operator
- **Scope:** Delivery of concurrent epics and the transition between tickets
- **Supersedes:** ADR-004 D3 only for inter-phase scheduling prerequisites in migrated scopes
- **Related:** ADR-004 D4/D5, INV-022
- **UI design:** none

## Context

The operator reported state distortion as one ticket merges and delivery starts another. [INV-022](../investigations/INV-022-parallel-epic-isolation/RESEARCH.md) found shared scheduling state and a gap between eligibility reads and launch. The [pilot](../investigations/INV-022-parallel-epic-isolation/PILOT.md) documents the source paths, failure windows and mandatory tests. No production root cause has been reproduced. Acceptance of the architecture is conditional on enforcing the handoff defined below before deployment.

## Decision

- Keep the existing merge policy. The later merger refreshes against the current integration branch, resolves conflicts and revalidates the combined head.
- Make phases independently schedulable. Investigate may report evidence of impact in other phases. Exclude foreign-phase ordering edges from execution, graph ordering, wait targets and scope expansion. Preserve within-phase dependencies, actual test requirements and positive evidence for destructive actions.
- Retain shared project facts and use the existing run-store mechanisms for isolated epic scheduling. Bind one active controller to repository, canonical graph and phase with a fenced owner epoch. Derive the same scoped view for dispatch, wait, sentinel and stop. Keep ticket identities, remote mutation deduplication and shared capacity authoritative.
- Persist a recoverable handoff before a managed merge. Confirm the remote PR, expected source and target, actual landing commit and affected child bases. Reconcile external and uncertain outcomes. A successful command or stale projection alone cannot advance the epic.
- Recompute the scoped front from consistent published facts and fresh tracker evidence. Validate ownership, membership, base, relevant revision, parks and capacity at atomic claim. Reconcile an outstanding claim before retry. Invalidate stale work before execution. Allow unrelated epic updates to proceed without forcing a restart.
- Migrate active epics on controlled restart after draining old writers and reconciling existing effects. Preserve prior checkpoints and verify ownership before restoring temporary parks. Roll back under the same drain and reconciliation rule.

## Consequences

- Exercise every post-merge interleaving in PILOT.md before enabling concurrent delivery. Verify both tracked and ignored planning layouts, including recovery from a crash between a remote effect and its local record.
- Protect both shared Git lock callers against slow live holders and stale release. Keep network activity outside state locks. Track polling deadlines through child processes. Measure idle polling, GSD rebuilds and telemetry independently of merge correctness. Never skip reconciliation at a merge boundary to optimize idle polling.
- If the required API is missing, the affected build or test may fail. Report that concrete failure and let independent work continue.

## Out of scope

- Global merge queues, new coordination services, forced phase order and automatic rewrites of live plans.
- Weakening review, cleanup, remote action or cross-repository safeguards.
- Implementation, deployment or changes to running consumer sessions during investigation.
