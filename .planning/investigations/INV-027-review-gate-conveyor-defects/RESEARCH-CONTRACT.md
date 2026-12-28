# Research contract

Base: `origin/main` at `64b036844` (release v1.5.0). Paths are relative to the repository root. `$S` is `plugins/delivery-pipeline/scripts`.
Research is read-only: run no delivery, no live round and no external review.

## Items and evidence

Review:
- **ac-verdicts**: code review receives `plan_acceptance` but returns only a verdict and findings, so no criterion needs a verdict and the integrator sweep is prose only. `$S/code-review-core.cjs:678`, `$S/context-packet.cjs:27`, `plugins/delivery-pipeline/references/integrator.md:60`.
- **ac-sources**: acceptance criteria and "do not change" constraints reach plans only as the planner wrote them; decomposition keeps no link to the source story. `plugins/delivery-pipeline/commands/decompose.md`.
- **ac-vacuous**: a plan's `Acceptance criteria` section can be vacuous while the real criteria sit in `Goal`, so a per-criterion gate would pass it unchecked. `.planning/phases/59-sandbox-opt-in-and-unattended-delivery-defects/59-15-PLAN.md`.
- **ac-across-reviews**: final reviews can be delta reviews and large packets omit plan bodies, so criterion verdicts and criteria text must survive both. `$S/code-review-core.cjs`, `$S/phase-code-review.cjs`.

Verification and sandbox:
- **verifier-writes**: the verification sandbox allows writes inside the worktree only below `node_modules/.vite-temp`, so cache-class commands fail. `$S/host-verification.cjs:280`, `docs/audits/phase59/acceptance.md`.
- **verifier-env**: host verification inherits the launching session's variables, which changes test results. `$S/host-verification.cjs`, `$S/command-runner.cjs`.
- **executor-blocked**: an executor reports `blocked` when a command of the `host` profile cannot run in its own sandbox; `gpg-agent` is unreachable there. `plugins/delivery-pipeline/workflows/executors.mjs`.
- **verification-timeout**: verification is capped at ten minutes unless an entry sets its own limit. `$S/host-verification.cjs:12`, `$S/command-runner.cjs:20`.
- **plan-commands**: generated plans miss test files and verification commands that the change needs, and `phase-repair.cjs admit` copies unrelated commands. `$S/phase-repair.cjs`, `.planning/phases/59-sandbox-opt-in-and-unattended-delivery-defects/59-15-PLAN.md`.
- **acceptance-entry-6**: a test in one target repository reads the real host state directory, which the executor sandbox denies. `docs/audits/phase59/acceptance.md`.
- **full-suite-duration**: `tests/unit/codex-delivery-host.test.cjs` alone ran about 1844 s unsandboxed in phase 59, above the 600 s cap; the raised limit was a local override that is gone. `$S/host-verification.cjs:12`.
- **linux-socket-grant**: the decision says a Linux socket grant is refused, the code only warns. `.planning/architecture/ADR-041-sandbox-opt-in-and-unattended-defects.md`, `$S/executor-sandbox.cjs:242`.

Autonomy:
- **base-merge-repair**: the deferred repair: remote-tip base check, settling a claim when nothing was published, leftover `AUTO_MERGE`. `$S/base-merge.cjs:227`, `.planning/architecture/ADR-041-sandbox-opt-in-and-unattended-defects.md:56`.
- **publish-after-parent-merge**: publish runs the scope gate before the base merge, so a child whose parent was squash-merged is refused. `$S/deliver-dispatch.cjs:651`, `$S/scope-gate.cjs`.
- **lease-after-commit**: a fix round ended with `LEASE_EXPIRED` after committing, leaving the commit unpushed. `$S/run-controller.cjs:2221`.
- **gsd-sync-rewrite**: the projection unchecks finished requirements and rewrites old summaries, and dirties tracked files that the sentinel preflight refuses. `$S/gsd-sync.cjs`.
- **branch-rename**: graph validation renames the branches of merged tickets between runs. `$S/validate-graph.cjs:61`.
- **comment-policy-unsaid**: the executor is not told the comment rule that publish enforces. `$S/comment-policy.cjs`.
- **sentinel-blind**: the Claude `pr-sentinel` role cannot reach GitHub or the state directories from its sandbox. `$S/claude-runtime-host.cjs`.
- **plugin-list-timeout**: the installer gives `codex plugin list` 180 s; a cold profile needs about 200 s. `scripts/ensure-gsd-plugin.cjs:15`.
- **flaky-dispatch-boundary**: a guard-removal barrier test times out under load. `tests/unit/dispatch-boundary.test.cjs`.

Security:
- **redaction-shapes**: secrets in escaped JSON and `rawHeaders` pairs, `--secret-key`, `--credentials` and snake_case colon fields stay readable. `$S/command-runner.cjs:45`, `:49`, `:53`.
- **kept-output-paths**: the Claude launch has no Read/Edit/Write tool rule for the kept-output store, and the Codex decompose and agent launches do not protect it. `$S/claude-runtime-host.cjs:818`, `$S/codex-delivery-host.cjs:4721`, `$S/codex-decompose-host.cjs`, `$S/codex-agent.cjs`.
- **cloud-managed-policy**: the outbound check of a Codex grant does not judge cloud-managed policy. `$S/codex-runtime-host.cjs:1310`.
- **grant-docs**: the README does not mention the `approveForMe` refusal, or where raw output is kept and that it is unredacted. `README.md`.

## Questions per line

- **system-state:** Confirm or refute every item above against the code; say which are already fixed in v1.5.0 and name every consumer of each.
- **alternatives:** For each confirmed item, the smallest change that meets the Must criterion, then larger ones; prefer deletion. Evaluate whether the integrator keeps its acceptance sweep only for criteria that span several tickets. Say for the Linux socket grant whether to amend the decision or the code. Propose a split into two phases of at most 15 tickets, ordered by what stops unattended runs and what risks a wrong `pass`.
- **constraints:** The locked decisions that bind or must be amended (ADR-014, ADR-020, ADR-035, ADR-040, ADR-041 and others that apply), and the generated or pinned files a change touches.
- **risks:** How each option can fail in a long unattended run, including a per-criterion gate that can never be satisfied and a wider verifier write access that lets a command change what it verifies.

## Boundaries

The research reads this repository only. Target repositories are not read; what was observed in them is recorded in `docs/audits/phase59/acceptance.md`, which names no repository. Choosing the architecture level and the content of each phase is left to the user.
