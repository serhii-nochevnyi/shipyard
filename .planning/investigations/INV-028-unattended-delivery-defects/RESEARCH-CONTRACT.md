# Research contract

Base: commit `55d8c89ae` (v1.7.0). Paths are relative to the repository root; scripts live in `plugins/delivery-pipeline/scripts/`, commands in `plugins/delivery-pipeline/commands/`.
Research is read-only: run no delivery, no live round and no external review.

## Items and evidence

Each item was observed during delivery or release; none is proven by code yet unless it says so. Reject an item when the code does not bear it out.

### A. A sealed result is bound to one head and has no resume path
- **A1** An amend or a comment cleanup after sealing gives `STALE_ARTIFACT`; the comment-policy repair described in `commands/deliver.md` cannot work, and the refusal hint names no cause.
- **A2** Publish refuses `STALE_ARTIFACT` after review fixes on the parent ticket.
- **A3** A fix round discards its work when the base changes.
- **A4** `sentinel.cjs act --action base-merge` cannot resume a resolved conflict; a raw push then orphans the base-repair claim and blocks Git for dependents. Children of a squash-merged parent conflict on generated `package-build.json` and `plugin.json`.
- **A5** Claude repair signing may lack `expectedTree` (unverified).

### B. Comment policy
- **B1** The executor is not told the comment policy, and publish refuses its comments.
- **B2** The policy reads a Markdown heading inside a shell heredoc as a shell comment.

### C. Verification and sandbox
- **C1** Gate 2 admits a verification command that is a subset of a configured host argv; it silently gets the sandbox profile and fails after the executor run. An unrecognized command also runs sandboxed silently, and failing host verification output is not shown.
- **C2** A sandboxed command can leave a file outside the declared scope; later verification refuses (`command-runner.cjs`, `host-verification.cjs`).
- **C3** In target repositories the executor or verifier cannot read package-manager caches outside the worktree, cannot listen on local ports or pipes, and cannot reach the signing agent; a test that reads the host state directory fails. `docs/audits/phase59/acceptance.md` records part of this.
- **C4** Graph-directory, runtime-session, Git-config and signing variables of the launching session reach tests outside host verification.
- **C5** Plans miss dependent tests, generated mirrors, shared-file ordering and needed verification commands; repair admission copies unrelated commands.

### D. Transient provider errors
- **D1** A Codex "Selected model is at capacity" surfaces as `RUNTIME_EVIDENCE_INVALID` and fails the line with no retry; `tests/live/live-round.sh` reuses no sealed research line. Observed seven times in a row on 2026-12-31.

### E. Planning gate
- **E1** Decomposition accepts only a checker `pass`, while the GSD plan checker returns `issues_found` for informational findings alone, so a clean plan needs a person. GSD tools the checker needs are denied or not found in the host sandbox.

### F. Multi-repository phases
- **F1** `gsd-phase-researcher`, `gsd-planner` and `gsd-plan-checker` can read only the launch repository: `claude-runtime-host.cjs` launches with `--restricted --setting-sources ''` and no second read root; `claude-decompose-host.cjs`, `codex-decompose-host.cjs` and `codex-planning-context-host.cjs` handle no `delivery.repo`. Required: read-only access at a pinned ref, the SHA recorded, a missing declaration reported before any launch.

### G. Roles that cannot do their job
- **G1** The `pr-sentinel` role cannot reach GitHub or the state directories from its sandbox, and a detached sentinel is denied Bash; delivery then runs duty passes in the main loop. ADR-042 left sentinel network access out of scope.

### H. Planning state
- **H1** Requirements stay `Pending` after their phase verification passed.
- **H2** A manual `gsd-sync.cjs` in a fresh worktree refuses with "no observation" until an unscoped state-sync has run.
- **H3** `gsd-sync.cjs` dirties tracked `.planning/` and the sentinel preflight then refuses; `--check` is blocked or stale in worktrees.
- **H4** A stale graph is used when the new one is invalid.
- **H5** The stop gate may read a stale delivery snapshot (never reproduced).

### I. Review results
- **I1** From round 2 on, carried unmet criteria never displace model warnings, so more than 128 findings refuse the whole answer (`code-review-core.cjs`).
- **I2** The sealed `warnings_dropped` count is shown nowhere.
- **I3** An epic pull request that does not target the integration branch gets no code review, yet its integrator still narrows to the cross-ticket sweep (`claude-role-host.cjs`).
- **I4** A review portion with a carried criterion blocker and a claimed `pass` is refused `JUDGMENT_OUTCOME_MISMATCH`.
- **I5** A review packet over the token ceiling omits plan bodies and the sealer refuses after the model ran.
- **I6** An example decision-record id in plan text is read as a required record and stops arch-review.
- **I7** The fallback fix-ticket title keeps the list marker.
- **I8** `phase-code-review.cjs extend` publishes the operator's Git name in the public pull request status and comment.
- **I9** CI failure text given to ci-fix is truncated.

### J. Shared CI hold and cascade
- **J1** A liveness window after repair admission, a second "open repair" rule in `phase-repair.cjs`, an `epic-branch.sh pr` hint without `--graph`, and `pr` needing an owner binding a legacy phase lacks.
- **J2** Cascade retarget reports a false `FAILED`.
- **J3** Host base repair cannot resolve a real conflict.

### K. Install and release tooling
- **K1** An install lock is removed by path after an isolation refusal, and a setup killed midway leaves `install.lock` behind.
- **K2** `ensure-gsd-core.sh --launch-marketplace` with `--source` set to the marketplace root deletes its own source.
- **K3** A model-grid change requires the Claude pair evidence to be recorded again, and only CI says so.

### L. Tests
- **L1** Flaky: installed-epic offline resume, capacity lease concurrency, concurrent review extend, publish subprocess death, session-handoff race, planning-writer lease race, dispatch-boundary guard removal.
- **L2** Five cases in `dispatch-boundary.test.cjs` and two in `gen-codex-shipyard.test.cjs` fail locally on the unchanged release tree and pass on CI; a `codex` on `PATH` breaks a generator test.

### M. Hygiene
- **M1** Duplicated helpers between the two runtimes, two ancestor helpers with different error policy, a copied never-dispatched test, `recovery.unpublished_repairs` written and never read.
- **M2** "Do not change behaviour" constraints are not copied into every plan of an epic.

### Recorded as already delivered (confirm briefly, reopen only with evidence)
Per-criterion review verdicts and Gate 2 criteria rules (ADR-042 R-1 to R-7); verifier writes, verification environment, executor told the host commands, lease and time limits, base-merge check and empty claim, publication after parent merge, projection rewrites and branch names, plugin-list time limit (R-8 to R-14); redaction, kept output denial, cloud-managed policy, README and Linux socket wording (R-15 to R-18); the marketplace mtime flake (pull request 900); unrecorded-provenance launch race (pull request 764).

## Questions per line

- **system-state:** Confirm or refute every item against the code with `file:line`, and name its consumers. State which items share one root cause.
- **alternatives:** For each confirmed item the smallest change that fixes it, preferring deletion; one change that closes several items is preferred to one per item. Then what a larger option would add.
- **constraints:** The ADRs, gates and tests each change must keep or amend, and the generated or pinned files it touches.
- **risks:** How each change can fail in a long unattended run or weaken a gate.

## Boundaries

- Only this repository is read. Behaviour seen in target repositories is evidence as described above; no target repository is named or opened.
- Open for the operator: the Must split, the architecture level, group G (give the role access or remove the path), and whether Nice-to-have items are fixed or closed.
