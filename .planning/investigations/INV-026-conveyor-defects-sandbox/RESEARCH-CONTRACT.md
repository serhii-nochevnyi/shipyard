# Research contract

Base: `origin/main` at `468adb688` (v1.4.0). Paths are relative to the repository root; `S/` means `plugins/delivery-pipeline/scripts/`.
Research is read-only: run no delivery, no live round and no external review.

## Items and evidence

Unless a line is given, the claim comes from delivery notes and is unverified.

- **D1 sandbox access:** verification fails on unreadable tool caches, blocked listen or bind, and writes outside the run directory. Evidence: `.planning/investigations/INV-026-conveyor-defects-sandbox/EVIDENCE.md`, `S/command-runner.cjs:365-470`, `S/verification-package-manager.cjs:30-70`.
- **D2 output lost:** failed verification keeps only hashes (`S/host-verification.cjs:278`, `S/codex-delivery-host.cjs:680`).
- **D3 silent admission:** an unrecognized verification command runs in the sandbox with no message (`S/host-verification.cjs:120-170`); the default timeout is 10 minutes (`S/host-verification.cjs:131`).
- **D4 environment leak:** launch variables (`SHIPYARD_GRAPH_DIR`, `CLAUDE*`, `GIT_CONFIG_*`, signing) reach tests; Shipyard tests read operator state and the live `.planning`.
- **D5 packet overflow:** a code review packet over the bound omits plan bodies and the sealer refuses after the model ran (`S/claude-role-host.cjs:40`).
- **D6 example ids:** a decision id written as an example in plan text is treated as a required record (`S/codex-arch-review-context.cjs:690-700`).
- **D7 name published:** extending a review round writes the operator name into the public PR (`S/phase-code-review.cjs:283` and `:595`).
- **D8 base merge and claims:** base merge uses the pull request's stale base sha; a failed base repair leaves a linked claim; host base repair cannot resolve real conflicts (`S/base-merge.cjs`).
- **D9 CI-hold remainder:** liveness window after a shared repair is admitted (`S/parent-moving.cjs:158`); a second open-repair rule (`S/phase-repair.cjs`). Tickets 58-60 to 58-62 already changed this area; report only what is still open.
- **D10 epic PR command:** `epic-branch.sh pr` needs an owner binding a legacy phase lacks, its hint omits the graph, and publish requires an unmoved base.
- **D11 graph state:** a stale graph is used when the new one is invalid; `validate-graph.cjs` exits 1 on a clean checkout of the base because of contested paths between old phases (observed during this intake).
- **D12 long-run limits:** 30-minute run lease; stale `AUTO_MERGE`; detached sentinel denied a shell command; false "FAILED" on cascade retarget; ci-fix failure text truncated; gsd-sync check blocked or stale in worktrees.
- **D13 tests and decomposition:** flaky lease and timing tests; a gen-codex test fails when `codex` is on `PATH`; decomposition misses dependent tests, mirrors and shared-file ordering.
- **D14 release tooling:** Codex `plugin list` 180 s timeout on a cold profile; `scripts/ensure-gsd-core.sh --launch-marketplace --source <marketplace root>` removes its own source.

## Questions per line

- **system-state:** Confirm, refute or narrow D1 to D14 against the code with a path and line, and name every consumer. For each confirmed item say whether it stops an unattended run.
- **alternatives:** The smallest change that meets each Must criterion in PROBLEM.md, then larger ones; prefer deletion and one shared fix per cause. For D1 and D3 compare a prepared executor environment, a preflight that runs the plan's verification commands on unchanged code in the same sandbox, and an explicit per-repository opt-in for named cache reads and loopback listening.
- **constraints:** Rules and accepted ADRs that bind or must be amended (sandbox admission and host profile, receipts, comment policy, runtime-file digest pin, generated Codex mirror), and the pinned or generated files each change touches.
- **risks:** How each option can fail in a long unattended run, what an opt-in could expose, and what a retained output could leak.

## Boundaries

Read only the repository and the files in this investigation directory. The target repositories are not available to research; EVIDENCE.md is their record. Keep target repositories under the labels used there. The user has decided: wider sandbox access only by per-repository opt-in; the phase holds at most 15 tickets; Must items are those listed in PROBLEM.md.
