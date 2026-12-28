# INV-027 research: system state

- Line: system-state
- source_revision: `83e5a7e106df8b2b4fce320911b68a4e4a254510` (`git rev-parse HEAD`)
- policy_hash: `eea84ef773fd055915d415d2775c5043c8605111f964ea0ff8ad5ef4a55973b6` (ADR-014, adr-014.v10; supplied by the caller)
- policy signals: `{}`
- Paths are relative to the repository root. `$S` = `plugins/delivery-pipeline/scripts`.

## How to read the evidence

A `file:line` citation was obtained with the Read or Grep tool on that file at `source_revision`. Commands that were executed are quoted with their result. Each verdict says how it was established:

- **code**: established by reading the code; the behaviour was not reproduced.
- **executed**: existing repository code was run on this worktree with fake or local data.
- **recorded**: taken from a repository document; not re-checked.

No unit or smoke test was run. No delivery, live round, external review or network request was made. No target repository was read. No product file was changed.

Three shell commands were refused by the session's permission layer (two early `cat`/`grep` calls with relative paths, and one `node -e` script that compared requirement ids). The first two were replaced by Read/Grep. The third was not retried; its question is answered only by counts (see gsd-sync-rewrite).

## Release and deployment state

"Is it already fixed or not deployed?" was checked first.

| Check | Result |
|---|---|
| `git rev-parse 'v1.5.0^{commit}'` | `16db2f79430b60b050d5c698f54ba6cd55d157f0` |
| `git merge-base --is-ancestor v1.5.0 origin/main` | exit 0 |
| `git diff --stat v1.5.0 HEAD -- plugins scripts tests README.md Makefile` | empty: the code at HEAD equals the released code |
| `git log --oneline v1.5.0..origin/main` | only `64b036844` (release-note correction) |
| `git diff --stat 64b036844 HEAD` | only investigation files |
| `plugins/shipyard/package-build.json` | `1.5.0+codex.cdb065e5e0c63512` |

No contract item is fixed by a change released in v1.5.0 that is missing from a deployment. Where an item is refuted or narrowed below, the protection predates or is part of v1.5.0. The plugin build installed on the operator's machine was not inspected.

`.planning/codebase/` maps were not present.

## How the affected parts work today

1. **Plans and graph.** `commands/decompose.md` writes `*-PLAN.md`; `$S/validate-graph.cjs` builds `.planning/graph/tickets.json` and `tickets.yaml` (both tracked, `git ls-files .planning/graph`). `$S/frontmatter.cjs:322-336` extracts plan sections and acceptance criteria.
2. **State.** `$S/state-sync.cjs` rebuilds `delivery-state.json` from GitHub and then runs `$S/gsd-sync.cjs` (`state-sync.cjs:561-582`).
3. **Execution.** Claude: `workflows/executors.mjs` under `$S/claude-delivery-host.cjs`. Codex: `$S/codex-delivery-host.cjs`. The host signs the commit, then runs `$S/host-verification.cjs` on top of `$S/command-runner.cjs`.
4. **Publication.** `$S/deliver-dispatch.cjs publish` runs local gates (`$S/scope-gate.cjs`, `$S/publish-gate.cjs` with `$S/comment-policy.cjs`) and `$S/base-merge.cjs`.
5. **Review.** `$S/claude-role-host.cjs` or `$S/codex-code-review-context.cjs` assemble a packet through `$S/code-review-core.cjs` and `$S/context-packet.cjs`; `$S/role-artifact.cjs` seals the result; `$S/phase-code-review.cjs` and `$S/epic-runtime.cjs` consume it.
6. **Mirror.** `plugins/shipyard/host/...` is a generated copy (`make package-shipyard-codex`). Every change below also changes the mirror and `plugins/shipyard/package-build.json`.

## Verdict summary

| Item | Verdict | Basis |
|---|---|---|
| ac-verdicts | confirmed | code |
| ac-sources | confirmed | code |
| ac-vacuous | confirmed, wider than stated | code |
| ac-across-reviews | narrowed: criteria lists survive; there are no verdicts to carry | code |
| verifier-writes | confirmed | code, recorded |
| verifier-env | largely refuted as worded; narrow leaks remain | code |
| executor-blocked | confirmed for Claude; Codex has a notice | code |
| verification-timeout | confirmed (default 600 s, per-entry override to 3600 s) | code |
| plan-commands | confirmed for `phase-repair.cjs admit`; planner part not verifiable | code |
| acceptance-entry-6 | recorded only | recorded |
| full-suite-duration | cap confirmed; duration not re-measured | code, recorded |
| linux-socket-grant | confirmed | code |
| base-merge-repair | confirmed, all three parts | code |
| publish-after-parent-merge | confirmed | code |
| lease-after-commit | mechanism confirmed; field cause is a hypothesis | code |
| gsd-sync-rewrite | confirmed; also drops requirement entries | executed, code |
| branch-rename | confirmed | code |
| comment-policy-unsaid | refuted for Claude; confirmed for Codex host prompts | code |
| sentinel-blind | confirmed for the unbound Claude guard | code |
| plugin-list-timeout | confirmed; a second caller has 30 s | code |
| flaky-dispatch-boundary | plausible, not reproduced | code |
| redaction-shapes | confirmed, with one correction on snake_case | executed |
| kept-output-paths | confirmed | code |
| cloud-managed-policy | recorded limit; external behaviour unknown | code, recorded |
| grant-docs | confirmed | code |

## Review

### ac-verdicts: confirmed (code)

- `$S/code-review-core.cjs:305-415` `normalizeResult` returns `pass`, `needs-fix` or `incomplete`, derived at `:408` from completeness and blocking findings. There is no per-criterion field.
- `assemblePacket` (`:675-696`) requires `plan_acceptance` as input (`:678`) and places it in `role_context`. `$S/context-packet.cjs:27` lists the role's required inputs.
- `references/code-review.md:105-118` (output table) and the output schema (`$S/claude-role-host.cjs:1171-1229`) have no criterion verdict. The Codex prompt (`$S/codex-code-review-context.cjs:270-286`) lists none either.
- `references/integrator.md:60` asks for an acceptance sweep in prose; its result schema (`:85-103`) has no per-criterion verdict.
- `grep -E '(?i)live.?check|not.?verifiable|per.criterion|unverifiable'` over `plugins/delivery-pipeline` finds no such concept (only unrelated uses of "unverifiable").

Consumers of the review result (where a new field or refusal would have to be honoured):
- `$S/claude-role-host.cjs:1254` (`normalizeFinal`), `:1782` (`normalizePart`); `:1242-1289` `validateResult`.
- `$S/codex-code-review-context.cjs:413,453,462`.
- `$S/role-artifact.cjs:2950-2955` (manifest fields), `:3165-3206` (replay), `:3252-3265` (lineage), `:3267-3330` `codeReviewResultData`; its verdict consistency checks at `:3280-3284` are the existing place for a refusal. Also used at `:3380, 4200, 4433`.
- `$S/phase-code-review.cjs:147-211` (`status`), `:213+` (`portionStatus`).
- `$S/epic-runtime.cjs:915` (`verdict !== 'pass' || blocking_count !== 0 || review_completeness !== 'complete'`).
- `deliver-dispatch.cjs`, `codex-delivery-host.cjs`, `codex-runtime-host.cjs`, `front.cjs`, `gate-trailer.cjs` also reference the role.

Bounds that a criterion list would meet: result 128 KiB, part 32 KiB, 128 items per part list and 128 findings (`code-review-core.cjs:13-15`).

Tests: `tests/unit/code-review-core.test.cjs`, `phase-code-review.test.cjs`, `phase-code-review-publish.test.cjs`, `claude-role-host.test.cjs`.

### ac-sources: confirmed (code)

- The plan template (`commands/decompose.md:467-490`) has Goal, Context, Scope, Out of scope, Acceptance criteria, Test strategy, Verification commands. The only trace link is frontmatter `requirements` (REQ ids).
- The builder attaches ADR, investigation, requirements and roadmap context (`decompose.md:386-401`); a PRD path exists (`:365`). No step copies source-story criteria or "do not change" constraints.
- `grep -E '(?i)user stor|source stor|stories|do not change'` over `plugins/delivery-pipeline` finds no propagation step (unrelated hits in `code-review.md:179`, `review-fix.md:62`, `code-review-core.cjs:251`, `drift-gate.mjs:49`).

Consumers of the extracted criteria (`planAcceptanceCriteria`): `claude-role-host.cjs:307-310`, `codex-code-review-context.cjs:177-182`, `context-packet.cjs:493-494`, `jira-export.cjs:356`.

### ac-vacuous: confirmed, wider than one plan (code)

- `$S/phase-repair.cjs:443` writes the same criterion into **every** repair ticket: "Every file listed in Scope is changed as the Goal describes, and no other file is changed." The reviewer's requested change goes into Goal as a block quote (`renderPlan`, `:435-446`).
- `.planning/phases/59-.../59-15-PLAN.md`: the testable requirements are in Goal; the Acceptance criteria section holds the vacuous line (`:47`). Grep for that sentence over `.planning/phases` finds `59-15-PLAN.md` and `58-31-PLAN.md`.
- `$S/context-packet.cjs:492-502` omits a plan body from an oversized code-review packet when the plan has at least one criterion. A vacuous criterion satisfies that test, so the body with the real requirements can be omitted. The reviewer is told to read omitted plans (`claude-role-host.cjs:1016-1022`).
- Census: a `node -e` call of `planAcceptanceCriteria` over `.planning/phases` (31 phases) found 5 plans with no criteria (34-01 to 34-05) and 3 with exactly one (40-25, 41-04, 59-15). Largest phase: 58, 62 plans, 285 criteria, 42,665 bytes; next: 50 (29 plans, 164 criteria, 50,949 bytes). These sizes matter for the result bounds above.
- Parser limits: `planSection` matches `##`/`###` headings and only list items (`frontmatter.cjs:322-328`).

### ac-across-reviews: narrowed (code)

- Criteria lists do survive: `claude-role-host.cjs:632-645` passes `plan_acceptance` on every launch, including delta rounds and each part; omission (`context-packet.cjs:492-502`) removes bodies, not the lists. `codex-code-review-context.cjs:177-182` does the same, and additionally embeds `content` for a plan with no criteria, which the Claude path does not.
- Requirements written outside the Acceptance section are exposed to body omission (see ac-vacuous).
- Verdicts: none exist, so nothing carries. A delta round's diff runs from `deltaBase` to head (`claude-role-host.cjs:605-606,628-629`); only findings are carried forward (`:609-615`). A per-criterion gate judged only on a delta would have no diff evidence for criteria met in earlier rounds.

## Verification and sandbox

### verifier-writes: confirmed (code, recorded)

- `$S/host-verification.cjs:280` `TOOL_SCRATCH = ['node_modules/.vite-temp']`; `:283-295` creates it only when a worktree-root `node_modules` exists. The worktree and git common dir are read-only (`:297-307`; macOS rule `command-runner.cjs:500-515`).
- `docs/audits/phase59/acceptance.md`: entries 1, 3 and 5 fail host verification on both runtimes, with and without a grant. `docs/releases/v1.5.0.md:40-41` states the limit.

Consumers of the sandbox runner: `host-verification.cjs:336` (Claude via `claude-delivery-host.cjs:737`, Codex via `codex-delivery-host.cjs`), and the legacy Codex runner `codex-delivery-host.cjs:627-632`. A command passes only if the scoped tree digest is unchanged (`host-verification.cjs:342-344`), so wider write access must keep that check meaningful.

Tests: `tests/unit/host-verification.test.cjs`, `command-runner.test.cjs`.

### verifier-env: largely refuted as worded (code)

Both verifier profiles pass only `PATH`, `LANG`, `LC_ALL` (`host-verification.cjs:306, 333-335`; `command-runner.cjs:597-600, 663-666`; `codex-delivery-host.cjs:631`). The sandbox profile sets private `HOME` and `TMPDIR`. The allow-list dates from phase 43 (`git log -S"envAllowList: ['PATH', 'LANG', 'LC_ALL']"` → `a4e226765`).

What still depends on the launching session:
1. `PATH`, `LANG`, `LC_ALL` values themselves.
2. Program resolution uses the launching `PATH` (`host-verification.cjs:264-276`).
3. `node` means the host's own `process.execPath` (`:257`).
4. For corepack pnpm, `COREPACK_HOME` is derived from the launching `COREPACK_HOME`, `XDG_CACHE_HOME` or `HOME` and passed in (`$S/verification-package-manager.cjs:58-69`).
5. The `host` profile sets neither `HOME` nor `TMPDIR` (`command-runner.cjs:663-676`), so a command can find the real account home through the OS and read its files.

The observation behind the contract item was not found: grep for `variable|environment|inherit` in `docs/audits/phase59` returns nothing. Which variable changed which result is unknown. This answers U-5 of the constraints line as far as the code allows.

### executor-blocked: confirmed for Claude (code)

- Claude prompt: `workflows/executors.mjs:333` "Run the ticket's Verification commands locally until GREEN. Run exactly those"; `:345` return `blocked` when verification cannot be made green. No notice about host-assigned commands (grep `host-assigned|assignedCommands|verificationAssignment|sandbox-profile` hits only `codex-delivery-host.cjs`).
- A `blocked` result skips host verification: `$S/claude-delivery-host.cjs:917` verifies only `committed` results (`executors.mjs:175`).
- Codex tells the executor not to run host-assigned commands (`codex-delivery-host.cjs:3991-4002`; used at `:2659, 4919, 5253`). A Codex `blocked` answer also ends without host verification (`:4049, 4145`).
- `59-15-PLAN.md:49-51` carries a manual "Executor note" that works around this per plan.

Tests: none found for a Claude host-profile notice (no such text exists).

### verification-timeout: confirmed (code)

- Default 10 minutes: `host-verification.cjs:12`, applied per command at `:201-202`. `command-runner.cjs:20-23,132` caps environment-derived and generic timeouts at 10 minutes.
- A repository entry may set `timeout_s` from 1 to 3600 (`$S/pipeline-config.cjs:515-535`). A command that matches no entry gets 600 s.

Consumers: `claude-delivery-host.cjs:737`, `codex-delivery-host.cjs:1409, 2829-2830, 4369`, `validate-graph.cjs` (`inspectPlan`).

### plan-commands: confirmed for repair tickets (code)

- `phase-repair.cjs:463-502` `planAdmissions`: verification bullets are the union of the commands of every ticket that owns one of the files (`:487`, capped at 8); test files of those commands are not added to `files_modified` (`= fix.files`). With no owner there is no verification section.
- That the planner itself omits test files or commands in ordinary plans cannot be established from code. It is an observation, not verified here.

Tests: `tests/unit/phase-repair.test.cjs`.

### acceptance-entry-6: recorded only

`docs/audits/phase59/acceptance.md:98,114`: a test reads the real host state directory and fails in the Claude executor with and without the grant; the Codex executor was not run. The test is in a target repository, outside the research boundary. Nothing in this repository can verify or change it except the executor sandbox rules.

### full-suite-duration: cap confirmed, duration not re-measured

- The 1844 s figure comes from the contract.
- The tracked `.planning/config.json:118-130` has a `host` entry that runs `codex-delivery-host.test.cjs` **together with four other suites** at `timeout_s: 600`. A grep for any `timeout_s` other than 600 returned no hit. If the 1844 s figure holds, that entry cannot pass today.
- `host` entries match only an exact argv (`host-verification.cjs:197`).

### linux-socket-grant: confirmed (code)

- ADR-041 R-4 (`:29`): "On Linux a socket grant is refused with a reason".
- `$S/executor-sandbox.cjs:240-244`: on non-macOS, non-verifier layers get no grant at all and a warning. `:245-248`: the verifier layer drops `unix_sockets` with a warning and continues. Nothing refuses.
- `README.md:865-868` and `docs/releases/v1.5.0.md:37-39` describe the code, not the decision.

Consumers: `claude-delivery-host.cjs:231`, `codex-delivery-host.cjs:4673`. Tests: `tests/unit/executor-sandbox.test.cjs`.

## Autonomy

### base-merge-repair: confirmed (code)

1. **Base check.** The expected base is the live PR `base.sha` (`$S/base-merge.cjs:580-587`), and `:706` requires the remote branch tip to equal it, otherwise "the remote base moved before repair".
2. **Claim left behind.** The claim is reserved and linked at `:621-626`, before authority and base checks. When nothing was merged the receipt records `not_applied` without `settleEffect` (`:832-838`); settlement happens only through `settleRepair` (`:784-789`) after a push (`:843, 863`).
3. **`AUTO_MERGE`.** `clean()` refuses it (`:520-526`), `requireAbsent('AUTO_MERGE')` at `:933, 1018`, checked at `:1089`. No script removes it.

ADR-041 `:56` defers this item explicitly; `.planning/REQUIREMENTS.md:248` (REQ-266).

Consumers: `deliver-dispatch.cjs:660, 1399-1409`; `claude-delivery-host.cjs:452, 691, 1049`; `codex-delivery-host.cjs:4909`; `sentinel.cjs:87, 2334`; `epic-restart.cjs:297, 985`; `dispatch-boundary.cjs:433, 594`; `gate-trailer.cjs:201-660`; `log-event.cjs`; `epic-runtime.cjs`, `epic-runner.cjs`; `references/pr-sentinel.md:289`; `workflows/fix-round.mjs:176`.

Tests: `tests/unit/base-merge.test.cjs:376-407` covers a pre-existing `MERGE_HEAD`/`AUTO_MERGE`. No test of a leftover claim after a stale base was found by the earlier investigation (INV-026 `system-state.md:187`); not re-searched exhaustively.

### publish-after-parent-merge: confirmed (code)

- `$S/deliver-dispatch.cjs:576-592` `publish` → `ticketPublication` (`:1230-1339`) or `legacyPublication` (`:1128-1228`). Local gates, including `scope-gate --base <base oid>`, run at `:1209` and `:1310`, before the base repair in `advanceTicketPublication` (`:1414-1439`).
- `$S/scope-gate.cjs:117` uses `scopeBase`; `$S/diamond-parents.cjs:167-202` returns the plain base when there is no non-primary parent (`:172`). A single-parent child of a squash-merged parent therefore diffs `base...HEAD` including the parent's files and is refused.
- The contract cites `deliver-dispatch.cjs:651`. That line is in `legacyPublishFixture` (`:619-686`), a test-only path; the production order is the one above.
- Existing fallback tests (`tests/unit/deliver-dispatch.test.cjs:2618-2647`) stub every script other than `base-merge` and `role-artifact` (`:2593`), so the real scope gate is never exercised.

Consumers of `scope-gate.cjs` behaviour include the two publication paths; tests referencing it: `deliver-dispatch`, `scope-extension`, `files-contract`, `drift-needed`, `diamond-worktree`, `stops-prompts-contract`, `tests/smoke/worktree-gates-smoke.sh`.

### lease-after-commit: mechanism confirmed, field cause is a hypothesis (code)

- Lease lifetime 30 minutes (`$S/run-controller.cjs:21`). `currentSession` refuses `LEASE_EXPIRED` (`:2213-2227`); heartbeat goes through it (`:2395-2405`), so an expired lease cannot be renewed. `assertOwner` at `:2720-2726`.
- The Claude host renews by `setInterval` every 60 s (`claude-delivery-host.cjs:1324-1327`), but verification runs through `spawnSync` (`command-runner.cjs:131-164`), which blocks the event loop and the timer.
- After a repair commit, `assertOwner` at `claude-delivery-host.cjs:1133` precedes `publishRepair` (`:831-866`, called at `:1137/1157`), so an expiry leaves the commit unpushed.
- Codex has the same shape: heartbeat `codex-delivery-host.cjs:5633-5643`, `assertOwner` `:5692`.
- **Hypothesis:** total synchronous verification above 30 minutes (three 600 s commands, or one long `timeout_s`) produced the observed failure. No run log was available. Whether any recovery path republishes the commit was not verified.

Consumers of the run controller: a grep for `run-controller\.cjs|\.assertOwner\(` finds 25 scripts under `plugins/delivery-pipeline`, including both delivery hosts, both decompose hosts, the role host, `sentinel.cjs`, `ci-wait.cjs`, `base-merge.cjs`, `deliver-dispatch.cjs`, `epic-*`, `run-waker.cjs`.

Tests: `tests/unit/run-controller.test.cjs`.

### gsd-sync-rewrite: confirmed (executed, code)

- `$S/gsd-sync.cjs:590-617`: a phase is `passed` only when every plan is merged **and** `INTEGRATION.md` passed **and** verification passed. `:687-722` regenerates `REQUIREMENTS.md` wholesale and checks a box only from that evidence (`:703-706`). Requirement text comes only from `ROADMAP.md` (`:373-408`). Hand-made ticks and entries are not preserved.
- `INTEGRATION.md` exists in 20 phase directories (Glob), while the projection counts 32 phases.
- `renderSummary` (`:859-914`) is generated for every plan when no focus phase is given (`:1232-1235`); `publishSnapshot` (`:1290-1307`) writes each differing file and removes obsolete generated ones.
- Executed: a `node -e` call of the exported `buildSnapshot` on this worktree (which has no `delivery-state.json`), comparing without writing:

  | | checked | unchecked |
  |---|---:|---:|
  | current `REQUIREMENTS.md` | 64 | 174 |
  | regenerated text | 0 | 194 |

  373 summaries generated, 282 exist, all 373 differ (the comparison includes the fingerprint line, so it does not measure how much content changes). `git ls-files '.planning/phases/*-SUMMARY.md' | wc -l` → 282.
- **Publication is refused in this exact state** (`:1292`, blocker "delivery-state.json must be an object"; `gsd-sync.cjs --check --json --graph .planning/graph` → exit 1, 439 blockers). The table shows how the text is derived, not a write that would happen here. With delivery state present, the same derivation unchecks requirements of every phase lacking integration evidence.
- **Entries would be lost.** `REQUIREMENTS.md` has 238 requirement entries; `ROADMAP.md` has 194 definition lines in the form the parser reads (Grep counts), matching the 194 regenerated. At least 44 current entries have no source. The exact ids were not listed (that command was refused).
- Tracked files are then dirty, and `$S/sentinel-preflight.cjs:181-194` refuses tracked drift (`WORKTREE_DIRTY`).

Consumers: `state-sync.cjs:561-582` (every sync unless `gsd_sync: false`); `capabilities/delivery-pipeline/capability.json:138-177` → `checks/gsd-sync-gate.cjs` (`write`/`check`); manual use in `commands/deliver.md:2048-2061`; `Makefile:91-92`; `$S/adr-bootstrap.cjs:6` (imports `marker`, `parseRoadmap`); the sentinel preflight (indirectly).

Tests: `tests/unit/gsd-sync.test.cjs`, `gsd-sync-gate.test.cjs`, `sentinel-preflight.test.cjs`.

### branch-rename: confirmed (code)

- `$S/validate-graph.cjs:61-69` (`slugify`), `:108-116` (`branchFor`), `:197`: every run recomputes each ticket's branch from title, type, Jira key and the hygiene manifest. It does not read the previous `tickets.json` (grep: only the write at `:708`).
- The only pin is a recorded `pr_branch` starting with `ticket/` (`:94-99`). `state-sync.cjs:1011` records `pr_branch` only when the PR head already differs from the graph branch, so an ordinary merged ticket has no pin.
- Triggers visible in code: adoption of the hygiene manifest (`:82`), a title or type edit, a `delivery.jira` key written back after delivery (`decompose.md:729, 841-842`), which adds a prefix under hygiene. Epic branch names also follow `epic_jira` and hygiene (`:617-635`).
- Downstream: `state-sync.cjs:845-851` then fails the landed-ticket cache test (`before.branch === ticket.branch`).

Consumers of `row.branch`/`pr_branch`: `state-sync.cjs`, `ticket-base.cjs`, `diamond-parents.cjs`, `deliver-dispatch.cjs`, `claude-role-host.cjs`, `claude-delivery-host.cjs`, `ci-wait.cjs`, `dispatch-boundary.cjs`, `epic-admission.cjs`, `epic-restart.cjs`, `epic-runtime.cjs`, `front.cjs`, `phase-code-review.cjs`, `sentinel.cjs`, `ticket-pr-match.cjs`, `architecture-target.cjs`.

Tests: `tests/smoke/graph-validator-smoke.sh:902` (legacy `ticket/` branch kept). No test of branch stability for merged tickets was found.

### comment-policy-unsaid: split (code)

- Refuted for Claude: the rule is in the executor prompt (`workflows/executors.mjs:335`) and the fix prompt (`workflows/fix-round.mjs:366`).
- Confirmed for Codex host prompts: the executor prompt (`codex-delivery-host.cjs:4917-4920`, `executorResultPrompt` `:4004-4019`) and the review-fix prompt (`:2645-2659`) do not mention comments. The executor is a dynamic role with no generated agent file (`model-policy-internal.cjs:56`, `gsd-tune.cjs:109-118`), so these prompts and the plan are what the host gives it.
- `references/ci-fix.md:106-111` and `review-fix.md:99-104` tell repair agents to run the gate but do not state the rule.
- The rule text is in `skills/delivery-rules/SKILL.md:55-64`. Whether a dispatched Codex executor loads that skill, or a target `AGENTS.md`, is unknown.

Enforcement and consumers of `comment-policy.cjs`: `publish-gate.cjs:7,112-113`, `base-merge.cjs:885`, `commands/deliver.md:1087`, the reference files above. Tests: `tests/unit/comment-policy.test.cjs`.

### sentinel-blind: confirmed for the unbound Claude guard (code)

- `deliver-dispatch.cjs:299-312` launches `claude-role-host.cjs` with `worktree: projectRoot`. For `pr-sentinel` without an epic admission, `runtimeFor` (`claude-role-host.cjs:1334-1352`) passes no spawn override and no `sandboxExtensions`.
- The resulting settings (`claude-runtime-host.cjs:812-838`): sandbox required, no `allowedDomains`, write access to the worktree only (so none to the Shipyard state directories), `blockReadsOutsideWorkingDirectories`, and `GITHUB_TOKEN`/`GH_TOKEN` removed from subprocesses (`:47-51, 832`).
- The guard's contract needs `state-sync.cjs`, `sentinel.cjs` and `gh` (`references/pr-sentinel.md:118-126`).
- Project `executor_sandbox.allowed_domains` does not reach it: that is wired only in the delivery host (`claude-delivery-host.cjs:196-211`).
- **Not affected:** the epic-bound variant only asks for `requested_duties`, which the host applies (`claude-role-host.cjs:948-955`). The Codex guard goes through `codex-delivery-host.cjs`.
- Not reproduced live.

Consumers: `deliver-dispatch.cjs:299-333`, `commands/deliver.md:1105-1155`, `references/pr-sentinel.md`. Tests: `tests/unit/claude-role-host.test.cjs` (no network assertion for the guard was found).

### plugin-list-timeout: confirmed, and a second limit exists (code)

- `scripts/ensure-gsd-plugin.cjs:14-16`: 180 s for every runtime call, including `plugin list --json` (`:23`).
- `scripts/install-shipyard-marketplace.cjs:146, 227` call `codex plugin list --json` through `capture`, limited to **30 s** (`:33-36`). The contract does not name this one.
- The "about 200 s" cold-profile figure was not measured. Whether an earlier call warms the profile enough for the 30 s calls is unknown.

Consumers of `ensure-gsd-plugin.cjs`: `bootstrap-shipyard-plugin.cjs:10`, `install-shipyard-marketplace.cjs:10, 244`, `ensure-gsd-core.sh:415`, `package-shipyard-codex.cjs:9`. Tests: `tests/unit/marketplace-install.test.cjs`, `marketplace-installer.test.cjs`, `gen-codex-shipyard.test.cjs`.

### flaky-dispatch-boundary: plausible, not reproduced (code)

`tests/unit/dispatch-boundary.test.cjs:2762-2822` ("a non-atomic reservation replacement lets more than one process win") starts 4 Node processes and gives both sides a fixed 10 s barrier (`:2778-2781, 2809-2811`). A loaded machine can exceed it. A second barrier test follows at `:2824`. The suite is also inside the `host` entries of `.planning/config.json` (`:118-130`, `:227-233`), so a timeout there fails ticket verification.

## Security

### redaction-shapes: confirmed, with a correction (executed)

`node -e` calls of `redact` and `displayCommand` from `$S/command-runner.cjs` with the fake value `FakeValue12345xyz`:

| Input shape | Result |
|---|---|
| escaped JSON `{\"password\":\"V\"}`, `{\"client_secret\": \"V\"}` | **readable** |
| `rawHeaders` pair `[ 'Authorization', 'Basic V' ]`, `["x-api-key","V"]` | **readable** |
| `--secret-key V`, `--credentials V` (also through `displayCommand`) | **readable** |
| `--secret-key=V`, `--password V` | redacted |
| `secret_key:`, `aws_access_key:`, `private_key:`, `aws_secret_access_key:`, `credentials:`, `db_passwd:`, `token_value:` | **readable** |
| `{"secret_key":"V"}`, `secret_key: "V"` | **readable** |
| `client_secret:`, `db_password:`, `CLIENT_SECRET:`, `clientSecret:`, `client_secret=`, plain `{"password":"V"}` | redacted |

So not every snake_case colon field leaks. The gap is a name that does not **end** in one of the listed words (`command-runner.cjs:105-106`), written in lower case (`ENV_FIELD` `:34` is upper case only; `CAMEL_FIELD` `:52, 68` needs camelCase). The flag gap is `SECRET_FLAG_NAME` (`:49`). Patterns: `:30-54`; order: `:100-119`.

Consumers: `redact` → `host-verification.cjs:468` (failure excerpt that reaches repair prompts and results), `command-runner.cjs:399-402, 654`; `redactArgv`/`displayCommand` → `:151-153, 272`; `diagnostic()` → `ci-wait.cjs`, `repo-remedy.cjs`, `sentinel.cjs`, `state-sync.cjs`. A grep for `REDACTED|redact…(` outside `command-runner.cjs` finds no second redactor. Kept output is stored raw by design (`host-verification.cjs:83-110, 355`).

Constraint: patterns must stay linear on large input (`command-runner.cjs:99`). Tests: `tests/unit/command-runner.test.cjs`, `host-verification.test.cjs`.

### kept-output-paths: confirmed (code)

Store: `~/.local/state/shipyard/verification-output` (`command-runner.cjs:440-443`).

| Launch path | Protection |
|---|---|
| host verifier sandbox | denied (`command-runner.cjs:567-569`) |
| Claude runtime, Bash sandbox | `denyRead`/`denyWrite` (`claude-runtime-host.cjs:818, 830`) |
| Claude runtime, Read/Edit/Write/Glob/Grep rules | **no rule** for this store (`:834-838`) |
| Codex delivery host | protected (`codex-delivery-host.cjs:4721`) |
| Codex decompose host | **not passed** (`codex-decompose-host.cjs:492-504`) |
| Codex agent launch | **not passed** (`codex-agent.cjs:247-262`) |

The Codex runtime's own defaults cover the archive authority and signer paths (`codex-runtime-host.cjs:1069-1082, 1400`), not this store. On Claude, `blockReadsOutsideWorkingDirectories` and `dontAsk` may still stop the file tools; that was not tested, so real exposure is unknown.

Consumers of the kept-output helpers: `host-verification.cjs:43, 93`, `command-runner.cjs:569`, `claude-runtime-host.cjs:14, 818`, `codex-delivery-host.cjs:28, 4721`. Tests: `tests/unit/host-verification.test.cjs:563-571`, `claude-runtime-host.test.cjs`.

### cloud-managed-policy: recorded limit, external behaviour unknown

- The outbound check (`codex-runtime-host.cjs:1532-1539`) runs direct and proxy probes under `codex sandbox --include-managed-config` (`:1247-1259`) and judges `config/read` plus `configRequirements/read` (`:1261-1296`), including `requirements.network` (`:1310-1360`). It refuses when requirements are unreadable.
- `docs/releases/v1.5.0.md:43` states cloud-managed policy is not judged. No other repository source for that statement was found.
- **U-8:** the repository cannot show whether cloud-managed policy appears in the app-server's managed requirements. This needs Codex documentation or a managed account.

Consumers: the grant launch only (`:1467-1468, 1532`); grant sources are `codex-delivery-host.cjs:4673`. Tests: `tests/unit/codex-runtime-host.test.cjs:1586-1593, 1686, 1820-1836`.

### grant-docs: confirmed (code)

- The refusal exists: `codex-runtime-host.cjs:1469-1471` ("a sandbox grant cannot be combined with automatic approval"). `approveForMe` comes from `codex-agent.cjs:261` and `codex-delivery-host.cjs:4720, 5667`.
- `README.md:825-881` documents grants. Grep for `approveForMe|verification-output|unredacted|kept output|raw output` in `README.md` returns nothing.

## Answers to the constraints line

- **U-5:** see verifier-env. Only the three variables and the four indirect paths listed there.
- **U-7:** unlisted PLAN commands have run in the sandbox profile since `28bf9d9ac` ("default PLAN commands to sandbox in rc.5.8"; `git log -S"profile: entry?.profile || 'sandbox'"`), documented in `docs/releases/v1.0.0-rc.5.8.md:7-9`. ADR-020 `:28` still says only allow-listed commands run. No ADR amending it was found by grep in `.planning/architecture`.
- **U-8:** unknown from the repository (see cloud-managed-policy).

## Defects seen beyond the contract list

1. Regeneration of `REQUIREMENTS.md` would drop at least 44 entries that `ROADMAP.md` does not define (gsd-sync-rewrite).
2. A 30 s `codex plugin list` limit in the marketplace installer (plugin-list-timeout).
3. A tracked `host` verification entry that cannot fit its 600 s limit if the 1844 s figure holds (full-suite-duration).
4. Every repair ticket carries a vacuous acceptance criterion (ac-vacuous).

## Constraints that touch the current behaviour

- ADR-041 R-4 contradicts the Linux code; `:56` defers base-merge repair; R-1 puts a grant into the pinned allow-list digest.
- ADR-020 `:28` is stale on unlisted commands (U-7).
- A new review field passes through the sealed artifact, its replay and lineage checks in `role-artifact.cjs`; artifacts sealed before an upgrade need a rule.
- The mirror under `plugins/shipyard/host/` must be regenerated.

The full constraint analysis belongs to the constraints line.

## Unknowns and next checks

| Unknown | Next check |
|---|---|
| Field cause of the lease expiry | `/gsd-spike "lease expiry under synchronous host verification over 30 minutes"`; or the failed run's controller journal |
| Real behaviour of a squash-merged parent at publish | `/gsd-spike "publish a child of a squash-merged parent through the real scope gate"` |
| Leftover claim and `AUTO_MERGE` conditions | `/gsd-spike "base moved before repair: leftover claim and AUTO_MERGE"` |
| Claude guard reachability of GitHub and state | `/gsd-spike "unbound Claude pr-sentinel: gh, state-sync and state directory access"` |
| Claude file tools on the kept-output store | `/gsd-spike "Read/Write of a path outside working directories under restricted dontAsk"` |
| Cloud-managed Codex policy visibility | operator with a managed account; Codex documentation |
| Which variable changed verification results | ask the operator for the phase 59 failing command and output |
| Which requirement ids are undefined in `ROADMAP.md` | compare the two id lists |
| Codex executor loading `delivery-rules` or `AGENTS.md` | inspect one native transcript |
| Duration of `codex-delivery-host.test.cjs` today | time one unsandboxed run |
| Installed plugin build on the operator's machine | operator check |
| Linux sandbox behaviour | not exercised here or in CI (`v1.5.0.md:37-39`) |
| Test behind acceptance entry 6 | operator; target repository is out of bounds |

## Sources

Repository files and `git` history of this repository only, as cited above. `docs/audits/phase59/acceptance.md`, `docs/releases/v1.5.0.md`, `docs/releases/v1.0.0-rc.5.8.md`, `.planning/architecture/ADR-020*`, `ADR-041*`, and `research/constraints.md` of this investigation (read only for the questions addressed to this line). No external source.
