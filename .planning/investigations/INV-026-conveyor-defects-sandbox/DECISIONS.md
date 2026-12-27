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

## Build the Minimal level

**Why:** it meets every Must criterion by design; the larger levels add none.
**What was rejected:** Balanced (14-15 tickets, early detection and hygiene only) and Full (two phases).
**Scope fence:** no preflight, no prepared toolchain environment, no model-resolved conflicts.
**Architecture level:** minimal
**Why not smaller:** n/a

## One per-repository opt-in grants named cache reads, loopback TCP and unix sockets under the run directory

**Why:** the first Must; the sampled listen failures in two repositories are sockets or pipes, so TCP alone would not meet acceptance.
**What was rejected:** TCP loopback only; widening by default.
**Scope fence:** keyed by `owner/repo`, never inherited from `default`; outbound network stays denied; credential paths are refused.

## Loopback access under the opt-in may reach other local services

**Why:** the sandbox cannot separate a connection to the test's own server from any other localhost connection, and tests need both listen and connect.
**What was rejected:** no loopback, which leaves such tests on the unsandboxed host profile.
**Scope fence:** only opted-in repositories; recorded in the verification record and documented.

## Failed output is kept privately and a short redacted excerpt reaches the repair executor

**Why:** the second Must; the one repair attempt is otherwise blind.
**What was rejected:** operator-only access.
**Scope fence:** excerpt at most 2 KiB, labelled as data, never copied to a public surface.

## Declared merge conflicts stay with a person

**Why:** an accepted safety rule, not a defect.
**What was rejected:** model-resolved conflicts in host base repair.
**Scope fence:** the stale base sha and the leftover claim are still fixed.

## A large review keeps omitted plan files as path and digest that the reviewer must read

**Why:** the third Must, with a small change.
**What was rejected:** partitioned review portions.
**Scope fence:** the host verifies each digest; this is not a partial review.

## A decision id written as code is a mention; a plain reference to a missing record still refuses

**Why:** the third Must without dropping the fail-closed check.
**What was rejected:** never refusing on unresolved ids.
**Scope fence:** architecture review selection only; code review already reports unresolved ids.

## Socket grants are refused on Linux

**Why:** Claude can only open every unix socket there, including the Docker socket.
**What was rejected:** granting all sockets for equal behaviour.
**Scope fence:** macOS keeps the directory-scoped grant; cache reads and loopback still apply on Linux.

## Retained output is kept for 14 days, at most 1 MiB per file

**Why:** the second Must without unbounded growth.
**What was rejected:** no pruning.
**Scope fence:** pruning happens on the next write; no daemon or command.

## Sockets are granted under a per-run temporary directory

**Why:** the shared runtime temporary directory is used by other sessions.
**What was rejected:** granting the shared directory.
**Scope fence:** the host sets the runtime's temporary directory only when a grant is set.
