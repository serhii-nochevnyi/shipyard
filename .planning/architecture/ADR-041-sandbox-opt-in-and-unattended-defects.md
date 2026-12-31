# ADR-041 — sandbox-opt-in-and-unattended-defects

- **Status:** accepted
- **Date:** 2026-12-26
- **Amended:** 2026-12-27 — R-10 deferred to a follow-up, R-11 restated to stand alone
- **Decision owner:** repository operator
- **Scope:** sandbox access for verification, kept failure output, large-phase reviews, run-stopping repair defects and the public review line
- **Supersedes:** none (amends ADR-020 and ADR-035)
- **Related:** ADR-004, ADR-020, ADR-033, ADR-035, ADR-036, ADR-038, ADR-040
- **UI design:** none
- **Architecture level:** minimal — 13–16 production files, 10–12 tickets, at most 15

## Context

INV-026 (`.planning/investigations/INV-026-conveyor-defects-sandbox/`) studied v1.4.0. Verification commands fail in the
executor sandbox and in the host verification sandbox, which have separate rules, and the records keep only output hashes.
A large phase loses its plan bodies and the review is refused after the model ran. An example decision id stops
architecture review. A base merge on a stale base sha leaves a linked claim. A runtime spike on macOS showed that both
executor sandboxes can grant named cache reads, loopback and directory-scoped unix sockets while outbound network stays
denied.

The operator chose the Minimal level.

## Decision

- R-1 Opt-in: a project grants a repository named cache reads, loopback TCP and unix sockets by an entry keyed `owner/repo`. The entry is read from the project root, is never inherited from `default` and is never given to read-only roles. When set it is part of the pinned allow-list digest, so access cannot widen between dispatch and verification; when unset it is omitted from normalized config and digests, and both sandboxes behave as before.
- R-2 Both layers: the grant applies to the Claude executor settings, the Codex permission profile and the host verification sandbox. Because the host verifier redirects `HOME`, a cache grant also sets the tool's cache environment, such as `COREPACK_HOME`, for wrapped commands as well as direct ones. This amends the no-widening rule of ADR-020 for opted-in repositories only.
- R-3 Limits: outbound network stays denied. A read entry must be a directory below a tool cache root: the home directory, `~/.cache` and other whole cache roots, and credential files or directories are refused. A Codex launch with a grant sets the network proxy feature and refuses to run when the effective sandbox allows outbound access.
- R-4 Sockets: unix sockets are granted only under the worktree and a temporary directory created for that run, which the host sets as `TMPDIR` for Codex and `CLAUDE_CODE_TMPDIR` for Claude, short enough for the socket path limit. The shared runtime temporary directory is not granted. On Linux a socket grant is refused with a reason; cache reads and loopback on Linux are accepted only with a CI fixture that proves them.
  - **Note 2026-12-31 (ADR-042 R-18):** on Linux a socket grant is refused in its sockets with a warning, not at launch. No layer is given sockets, the host warns, and a connection that needs the grant is refused in the sandbox. No test proves that refusal, and the host verification sandbox adds no socket rule, so a socket that a command creates in its own writable directories still works there.
- R-5 Loopback reach: a loopback grant may reach other local services. The verification record names the grant in an optional field that is omitted without a grant, and the README says what is reachable.
- R-6 Output: a failed verification keeps stdout and stderr in private host files referenced by the recorded hashes, at most 1 MiB each, pruned after 14 days on the next write. Output never enters the record.
- R-7 Excerpt: redaction is extended to the secret shapes it misses today, and only then does the repair executor receive a redacted excerpt of at most 2 KiB, labelled as data. Kept output is never copied to a public surface.
- R-8 Large review: a plan body left out of a code review packet stays as path and digest, the reviewer is required to read the file, and the sealer accepts the omission only when the digest verifies. A packet still over the bound after omission is refused before launch on both runtimes.
- R-9 Decision ids: in architecture review an id written as code with no record is reported as unresolved. A plain reference to a missing record still refuses.
- R-11 Epic PR: the printed command to open an epic PR is one that succeeds for that phase. Its base check accepts a reported base commit that trails the remote tip of the base branch and refuses one outside the tip's history.
- R-12 Public name: the public review status and comment no longer name the operator. The stored extension record keeps it. This amends R-7 of ADR-035.
- R-13 Acceptance: before decomposition the operator's list is frozen outside this repository with at least one cache command for each of the four repositories and one socket or listen command for each repository where that cause was observed. Before release the operator runs the list on the real host from a dogfood install with the opt-in set.

## Consequences

- An operator edits project config once per repository to get the access its tests need.
- A test under a loopback grant can reach local databases, containers and proxies.
- Producer files change, so sealed architecture verdicts of open epics are owed again after the upgrade.
- The generated Codex mirror changes with every script edit.
- Linux has no unix socket grant, and CI does not exercise the macOS rules.
- Past failure counts include ordinary test failures; no share of them is proven to be a sandbox failure.

## Out of scope

- Default widening of sandbox access for any repository.
- Preflight of plan commands, a prepared toolchain environment and model-resolved merge conflicts.
- Launch variables reaching tests, the second Codex verification runner and the two open-repair rules.
- Flaky tests, release tooling, decomposition misses and other smaller long-run defects.
- Ownership refusals when opening an epic PR for a legacy phase.
- Phase size above 15 tickets.
- Base merge repair (former R-10: remote-tip base check, settling a claim when nothing was published, the leftover `AUTO_MERGE`), deferred to a follow-up.
