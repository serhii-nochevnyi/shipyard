# ADR-038 — Deliver an epic independently of the chat

- **Status:** accepted
- **Date:** 2026-12-15
- **Decision owner:** Shipyard operator
- **Scope:** Phase 57, Codex-first continuation of explicitly enrolled epics
- **Supersedes:** none
- **Related:** ADR-015, ADR-036, ADR-037, INV-024
- **UI design:** none

## Context

The Codex host detaches ticket execution and records authenticated completion. The interactive caller still drives publication, CI, merge and successor admission. The wake CLI reports readiness without a launcher. INV-024 reproduced a gap where failure after transition and claim left a running state with no successor. The Phase 55 controller and existing publication and merge effects supply the scoped state and authority for continuation.

## Decision

- Give each explicitly enrolled Codex epic one detached deterministic Shipyard coordinator keyed by repository, canonical graph and phase. Use the existing owner lease, scoped worktrees, shared capacity, typed role admission and effect records. Provide start or attach, status, and explicit reconciled resume. A duplicate start observes the existing owner. The chat can close independently of the coordinator on an available host.
- Drive the existing delivery entry points from a bounded iteration. Reconcile unfinished dispatch and remote effects, refresh authoritative scoped observations, select the next eligible action and wait for a scoped change or due observation. Verify authenticated native results and exact current head before publication, repair, merge or successor admission. Keep model work within existing native role selection. Preserve exact-head approvals, CI, review, branch protection and the aggregate merge handoff where required.
- Treat a wake as a hint and a claim as a reservation. Bind dispatch IDs to the canonical epic and action. After interruption, require prior-owner and local-effect quiescence, then reuse a positively confirmed dispatch or effect, retry only after it is known safe, and expose uncertainty as a typed hold. Surface waiting, human action, retry exhaustion and verified completion distinctly. Record completion only when scoped work and required integration are verified.
- Keep epics independent and leave overlap resolution with the later merger, including combined-head revalidation. Inspect overlap with Phases 55 and 56 during planning and merge, and add no foreign-phase scheduling edge. Leave existing tracker policy in force and hold affected admission if required fresh noninteractive read evidence is unavailable.
- Use tests for deterministic action selection, missed wakes, process death and lost remote acknowledgements in disposable worktrees. Exercise the generated and installed entry points with an explicitly enrolled Codex pilot, including chat closure mid-executor and mid-CI. Check scoped publication, authorized merge, successor start and the observable integration handoff. Demonstrate two related epics in both merge orders and explicit restart after coordinator death. Keep default behavior behind enrollment and preserve the existing keys and approvals.

## Consequences

- The delivery loop can advance beyond a chat boundary using existing state, approvals and role hosts. Its coverage is constrained by actual effects and configured noninteractive authority.
- Compatible Phase 55 surfaces can be reused as they land. A planned seam requires integration verification before a live pilot can use it.
- A dead coordinator can be explicitly restarted after verification. An available host, trusted signer and configured provider and remote access remain required.

## Out of scope

- Default production activation, supervisor installation, automatic relaunch after process or host reboot, and switching to another execution host.
- A new cross-epic merge queue, a new database or coordination service, model policy changes, tracker write behavior and changes to integration approvals.
