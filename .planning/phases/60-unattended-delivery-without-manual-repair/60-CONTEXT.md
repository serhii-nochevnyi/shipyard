# Phase 60: Unattended delivery without manual repair — Context

**Gathered:** 2026-12-28
**Status:** Ready for planning
**Source:** ADR Ingest Express Path (.planning/.adr-ingest/ADR-042-criterion-gate-and-unattended-delivery.ingest.md)
**Base:** `main` at `64b036844` (v1.5.0). Research line numbers are against it.

<domain>
## Phase boundary

Cache-class verification passes on the host, a sandbox limit does not end a ticket, and delivery needs no manual git,
publish or planning-state repair. First of the two phases of ADR-042 (R-19). Work is limited to the Shipyard plugin,
its installer, its tests and its documentation. The executor sandbox is not widened.
</domain>

<decisions>
## Locked decisions

- **D-01** (ADR-042 R-8, REQ-270): Verifier writes: the host verification sandbox may write anywhere in the worktree except Git data and installed dependencies, where only cache folders are writable. A command that changes the scoped source tree still fails. This amends ADR-020 and ADR-041 R-2 for the verification sandbox only.
- **D-02** (ADR-042 R-9, REQ-271): Verifier environment: verification keeps passing only `PATH`, `LANG`, `LC_ALL` and the sandbox and grant variables, and a test pins it.
- **D-03** (ADR-042 R-10, REQ-272): Executor limits: the executor is told which verification commands the host runs, and a sandbox denial is not a reason to report `blocked`.
- **D-04** (ADR-042 R-11, REQ-273): Time limits: the run lease is renewed or recovered by its own owner before the verification limit is raised, and the limit then covers this repository's slowest test file. A takeover by another owner still fences the previous one.
- **D-05** (ADR-042 R-12, REQ-274): Base merge: the base check expects the remote tip, a leftover `AUTO_MERGE` without a merge does not stop the run, and a claim with nothing published is settled.
- **D-06** (ADR-042 R-13, REQ-275): Publication and planning state: a child of a merged parent can be published, the projection never unchecks a finished requirement or rewrites the record of a merged plan without new facts, and graph validation keeps the branch names already recorded.
- **D-07** (ADR-042 R-14, REQ-276): Installer: the `codex plugin list` limit covers a cold profile.

## Answers to the research open questions (operator, 2026-12-28)

- **D-08** (refines D-01): the protected set is what exists at launch: the root `.git` entry, the common Git directory, existing nested `.git` entries, every `node_modules`, and a `core.hooksPath` directory inside the worktree. `.git` or `node_modules` folders a command creates itself are writable. The same on macOS and Linux.
- **D-09** (refines D-01): the cache folders are `.cache`, `.vite` and `.vite-temp` directly under any `node_modules`.
- **D-10** (refines D-04): the verification limit is 3600 s, both as the default for every project and in this repository's entries that need it; a ticket may edit `.planning/config.json` for them.
- **D-11** (refines D-06): preflight tolerance for projection drift is added only if the reproduction shows that a run still stops after the projection fix.
- **D-12** (refines D-07): `codex plugin list` gets 300 s in both installer scripts and the hook total rises to 600 s.

- **D-13** (refines D-05): the plans settle a never-dispatched repair claim also after a lost epic coordinator: restart accepts positive evidence that nothing was published, without operator-supplied receipts.
- **D-14** (refines D-09): a cache folder that does not yet exist in a nested `node_modules` may stay unwritable; existing ones are writable. The limit is stated in the README.

- **D-15** (narrows D-08, D-09, D-06): accepted limits, stated in the README and release notes: on Linux a protected `node_modules` symlink can be replaced while a command runs; a `node_modules` link leading outside the worktree gets no writable cache folder; 60-10 still holds publication when the parent branch moved between launch and sealing, or when publication is recovered from an earlier owner epoch.
- **D-16**: the agent merges every ticket of this phase itself after review and fixes. Every checkpoint in the plans is `merge` (never `review`); the orchestrator records the operator pre-authorization.

- **D-17** (narrows D-01, D-06): accepted limits, stated in the README and release notes: when a `.git` entry or a hooks directory inside the worktree is a symlink (or the hooks path passes through one), verification keeps the worktree read-only as in 1.5.0; a child that merged a newer epic commit, or whose parent was rewritten after the child was cut, may still hold publication on a conflict.

- **D-18** (narrows D-08): a `.git` entry that already exists inside a re-allowed cache folder stays writable during verification; the limit is stated in the README.
- **D-19** (widens D-08, operator decision 2026-12-29): the protected set also holds `.claude`, `.codex`, `.venv` and `vendor` folders, so a verification command cannot change ignored files that later run outside the sandbox. The root `.claude` and `.codex` are protected even when absent at launch.
- **D-20** (narrows D-06, operator decision 2026-12-30): the Jira key segment of a recorded branch name follows the current key while the ticket or epic has no branch or PR; everything else in a recorded name stays.

## Planning mode

- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: about 12 work tickets and one release ticket.
  At most 15 tickets. A plan that no decision needs is out of scope.
- Add a dependency only when the child needs the parent's code or edits the same file.
- D-04 orders two changes: lease renewal or recovery comes before the verification limit is raised.
- The verifier write change (D-01) must first prove that the worktree `.git` pointer cannot be replaced, and trace any
  host step that reads files from the worktree after verification (`RISKS.md`).
- The causes of the lease expiry and of the unchecked requirements are inferred: reproduce each before changing it.
- The release ticket bumps the version, regenerates `plugins/shipyard/` and writes `docs/releases`. It does not tag.
- A change to packaged plugin files is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`; list those
  mirror files in the plan that changes their source.
- Verification commands name the existing test files that pin the changed behaviour, including exact deny lists and
  launch argument tests. A command that needs the host sandbox or runs longer than 600 s must say so in the plan.
- Plans name no target repository, user or machine path.
</decisions>

<canonical_refs>
## Canonical references

- `.planning/architecture/ADR-042-criterion-gate-and-unattended-delivery.md`
- `.planning/investigations/INV-027-review-gate-conveyor-defects/RESEARCH.md` and `research/`
- `.planning/investigations/INV-027-review-gate-conveyor-defects/DECISIONS.md`, `RISKS.md`
- `CLAUDE.md`
</canonical_refs>

<deferred>
## Out of scope

- The review criterion gate, source criteria, secrets and README items (ADR-042 R-1 to R-7 and R-15 to R-18): next phase.
- Verification in a disposable copy and asynchronous verification.
- Removing the second Codex verification runner or duplicated helpers.
- Network access for the sentinel role, and default widening of the executor sandbox.
- Flaky tests that do not stop a run.
</deferred>
