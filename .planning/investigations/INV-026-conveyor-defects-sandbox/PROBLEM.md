---
status: closed
closed: 2026-12-26
adr: .planning/architecture/ADR-041-sandbox-opt-in-and-unattended-defects.md
---

# Problem

## What we are solving

Defects in the Shipyard conveyor that surfaced while phase 58 was delivered, and verification commands that fail inside the executor sandbox in the repositories the conveyor serves.

## For whom

The operator who runs Shipyard on several target repositories and expects long unattended runs.

## Current pain

- Verification commands fail in the sandbox for reasons unrelated to the change, and the records keep only output hashes, so the cause cannot be read from them.
- The review of a large phase refuses after the model has run, or on an example decision id in plan text.
- Some repair and merge paths stop an unattended run and need a person.
- One command publishes the operator's name in a public pull request.

## What success will be

### Must (minimum acceptable outcome)

- A verification command that passes on the host and needs only tool-cache reads or loopback listening passes under the conveyor in the four acceptance repositories, with any wider access granted by an explicit per-repository opt-in.
- A failed verification keeps its output, so the cause is readable afterwards.
- Code review and architecture review of a large phase do not fail because of packet size or an example decision id, and a refusal that is certain is raised before a model is launched.
- Defects that stop an unattended run are fixed (leftover claim after a failed repair, base merge on a stale base sha, and any others the research confirms as run-stopping).
- No command publishes the operator's name without the operator asking.

### Nice to have (would justify a larger option only if the human asks for it)

- The remaining defects in EVIDENCE.md (flaky tests, command hints, release tooling, decomposition misses).

## What is definitely out of scope

- Default widening of sandbox permissions for every repository.
- Automatic application of tuning, provider switching, or new approval prompts during a run.
- Phase size above 15 tickets.
