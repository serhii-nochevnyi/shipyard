# Options

Sizes are estimates of hand-written production files and tickets; the generated mirror is extra. Sources: `research/*.md` and the orchestrator checks in `RESEARCH.md`.

## Option A: Minimal

One fix per cause, no new commands, no record schema change.

- Per-repository sandbox opt-in (named cache reads, loopback listen) applied to both the executor sandbox and the host verifier, keyed by `owner/repo`, never inherited from `default`.
- Failed verification output kept in private files named by the recorded hashes; a redacted tail goes into the repair diagnostic.
- Review of a large phase: omitted plan bodies are accepted by the sealer only when the reviewer is told to read them and path and digest verify.
- Example decision ids: a mention written as code is reported as unresolved; a plain reference to a missing record still refuses.
- Base merge verifies against the remote tip, releases its claim when nothing was published, and handles a leftover `AUTO_MERGE`.
- Epic PR hint prints a command that works.
- The public review line drops the operator name (amends ADR-035 R-7, stored record unchanged).

Size: 13-16 production files, 10-12 tickets.

## Option B: Balanced

A plus: preflight of verification commands for sandbox denials, one verification runner instead of two, a message for unmatched commands, launch variables removed from the test environment, one open-repair rule, smaller confirmed long-run defects.

Size: 20-25 files, 14-15 tickets (at the cap). Adds no Must criterion.

## Option C: Full

B plus: prepared toolchain environment, model-resolved base conflicts, flaky tests, decomposition checks, release tooling.

Size: 30-45 files, 20-28 tickets. Exceeds the 15-ticket cap, so it needs two phases.

## Separate choice

Resolving declared merge conflicts in host base repair changes an accepted rule (`research/constraints.md` R-3). It is not in any level until the user asks for it.

## Sufficiency check

Minimal is sufficient: the runtime spike shows both executor sandboxes can express the opt-in on macOS (RESEARCH.md), and the host verifier probe agrees. Unix sockets are included. Acceptance in the four repositories is still to be run.
