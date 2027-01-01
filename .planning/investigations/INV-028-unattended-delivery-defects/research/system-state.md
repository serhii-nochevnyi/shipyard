# INV-028 research, line "system-state": how the affected system works today

- Source revision: `55d8c89ae6b2ceb4a125ef4be81d67a7ccd35531` (`git rev-parse HEAD`)
- Context packet policy hash: `adb3729614ef4bc6774ac9e895b7a394501f915494a253e81c6dcd4e74d510a2`
- Selection resolved by the caller: `claude-sonnet-5-6/xhigh`. Policy signals: `{}`
- Scope: this repository only. No delivery, live round or external review was run. No product file was changed (`git status --short` lists only the untracked investigation directory).
- Short paths: `S/` = `plugins/delivery-pipeline/scripts/`, `C/` = `plugins/delivery-pipeline/commands/`, `T/` = `tests/unit/`.
- No map under `.planning/codebase/` was used; none was observed.

**How to read a verdict.** CONFIRMED means the code at this revision produces the behaviour, established by reading it (Read/Grep). It was not executed unless a test run is named. PARTLY means part of the claim holds. NOT BORNE OUT means the code does not show it. DELIVERED means already fixed. UNVERIFIED means no code evidence either way.

## 0. Bottom line

| Verdict | Items |
|---|---|
| CONFIRMED | A1, A2, A3, A4, A5, B1 (Codex only), B2, C2, C4, D1, F1, H1, H2, I1, I2, I3, I4, I6, I7, J1, J3, K1, M1 |
| PARTLY | C1, C3, C5, E1, G1, H3, H4, K2, K3, M2 |
| DELIVERED | I5, I8 |
| NOT BORNE OUT | I9 (as silent truncation) |
| UNVERIFIED | H5, J2, L1, L2 |

Two points that change the problem statement:

1. **I8, a Must criterion, is already fixed.** The publish test passes (132/132).
2. **I9 is different from the report.** ci-fix gets the whole log. A Codex job log over 256 KiB is *refused*, which is a run stopper.

## 1. How the affected system works today

**Delivery path**

1. Gate 2: `S/validate-graph.cjs` writes `.planning/graph/tickets.json` and `tickets.yaml`. It asks `S/host-verification.cjs` `inspectPlan` about verification commands.
2. Executor or fix round: `S/claude-delivery-host.cjs` (with `plugins/delivery-pipeline/workflows/executors.mjs`, `fix-round.mjs`) or `S/codex-delivery-host.cjs`. The role child is started by `S/claude-runtime-host.cjs` or `S/codex-runtime-host.cjs`.
3. Host verification: `S/host-verification.cjs` runs each PLAN command under profile `host` or `sandbox` (`S/command-runner.cjs`).
4. Commit: `S/delivery-commit-finalizer.cjs` computes the scoped tree and signs.
5. Seal: `S/role-artifact.cjs` binds head, head tree, base, base commit, base tree and policy hash.
6. Publish: `S/deliver-dispatch.cjs` re-validates the manifest, runs `S/comment-policy.cjs check`, pushes and opens the PR.
7. Guard: `S/sentinel.cjs` hands out duties. Base repair goes through `S/base-merge.cjs` under claims kept by `S/run-controller.cjs`.
8. Reviews: `S/claude-role-host.cjs` or `S/codex-code-review-context.cjs`, normalized by `S/code-review-core.cjs`, published by `S/phase-code-review.cjs`.
9. Projection: `S/state-sync.cjs` and `S/gsd-sync.cjs`.

**Planning path:** `C/decompose.md` drives `S/claude-decompose-host.cjs` or `S/codex-decompose-host.cjs`; the checker answer is parsed by `S/checker-result.cjs`.

**Install path:** `scripts/ensure-gsd-core.sh` → `scripts/install-shipyard-marketplace.cjs` → `scripts/bootstrap-shipyard-plugin.cjs`.

**Tests:** `T/*.test.cjs` (run by `tests/unit/run.sh`, CI `.github/workflows/test.yml:75`), `tests/smoke/`, `tests/live/`.

**Generated mirrors:** `plugins/shipyard/host/**` copies the source tree, and `plugins/shipyard/package-build.json` digests it (`scripts/package-shipyard-codex.cjs:51-68`).

## 2. Items

### A. Sealed result bound to one head

**A1 — CONFIRMED.**
- `S/role-artifact.cjs:685-715` compares head, head_tree, base, base_commit and base_tree, and fails `STALE_ARTIFACT` ("artifact <field> does not match the live authenticated identity").
- `S/deliver-dispatch.cjs:1064-1077` validates when the current head equals `initial_head`, which is read at publication time (`:1248`, `:1377`, `:1391`). After an amend the manifest head differs.
- `C/deliver.md:1087-1090` tells the operator to apply `comment-policy.cjs clean`, amend and rerun `publish`.
- `S/refusal-hints.cjs` has no `STALE_ARTIFACT` entry (Grep: no match), so the default hint says "a reason this map does not name" (`:11-14`, `:205-208`).
- No re-seal command exists: the role-artifact CLI offers `prepare|seal|validate|read` (`:5149-5238`), and sealing needs the boundary receipt (`:616-683`).
- Consumers: publish (`S/deliver-dispatch.cjs:1220-1426`), `S/epic-runtime.cjs:1358`, `S/claude-delivery-host.cjs:933-938`, `S/codex-delivery-host.cjs:4132-4233`.

**A2 — CONFIRMED, with two refusal codes.**
- Legacy publish sets `artifact_base_oid` to the *current* parent head (`S/deliver-dispatch.cjs:1248`). The sealed base_commit is the old parent head, so validation fails `STALE_ARTIFACT` (`S/role-artifact.cjs:706`).
- The only rebinding (`:1286-1298`) applies after the parent merged.
- The scoped path fails `BASE_MOVED` instead (`S/deliver-dispatch.cjs:909-976`, fail at `:973`).
- The merged-parent case was fixed by T-60-10 (`4859e4c32`). The open-parent case was not.

**A3 — CONFIRMED by reading; the exact scenario was not reproduced.**
- Codex ci-fix rechecks the subject after the fixer ran (`S/codex-delivery-host.cjs:3479`, `:4219`, `:4566`, `:5188`). `S/ci-fix-context.cjs:231-244` refuses when `baseRefOid` or the base ref moved.
- Review repair refuses a changed base (`S/codex-delivery-host.cjs:3464`, `:4493`; `S/claude-role-host.cjs:1622`).
- Claude repair rejects a moved base before dispatch (`S/claude-delivery-host.cjs:1095-1098`).
- The remedy for `REPAIR_SUBJECT_CHANGED` is to start a fresh round (`S/refusal-hints.cjs:193-196`), so the fixer's work is not reused.

**A4 — CONFIRMED by reading.**
- `sentinel act base-merge` runs `repairChild` (`S/sentinel.cjs:2368-2400`): `reconcile` first, `merge` only after two specific errors or `not_applied`.
- With a pending conflict resolved in the worktree, `reconcile` takes the not-applied branch (`S/base-merge.cjs:1221-1233`) and calls `clean()` (`:869-874`), which fails "tracked repair worktree is dirty". `repairChild` does not match that error.
- The resume branch exists (`S/base-merge.cjs:1265`, `:1359-1378`) but only stage `merge` reaches it.
- Raw push: the live head is then "outside the reserved repair" (`:1218`), the claim is judged "may have been published" (`:483-498`), and while it is unsettled the base ref is refused to others (`:176-184`). This blocks dependents.
- Generated conflicts: `scripts/package-shipyard-codex.cjs:51-68` writes a content digest into `plugin.json` and `package-build.json`, so two branches that touch packaged sources conflict on those lines. Declared files stay real conflicts (`S/base-merge.cjs:1582-1588`).

**A5 — CONFIRMED.** Claude repair finalization passes `verificationEvidenceDigest` but no `expectedTree` (`S/claude-delivery-host.cjs:830-848`). The executor path passes it (`:949-969`), and so does Codex (`S/codex-delivery-host.cjs:1021`). The finalizer checks the tree only when it is defined (`S/delivery-commit-finalizer.cjs:319-320`).

### B. Comment policy

**B1 — CONFIRMED for Codex, refuted for Claude.**
- Claude executors and fixers get the rule (`plugins/delivery-pipeline/workflows/executors.mjs:351`, `fix-round.mjs:382`).
- The Codex executor is a dynamic role with no reference file (`S/model-policy-internal.cjs:62`, `:285`; no `references/executor.md`). Its prompt is built at `S/deliver-dispatch.cjs:217-231` plus `S/codex-delivery-host.cjs:4952-4956`. Grep for comment-policy wording finds no prompt text there.
- `skills/delivery-rules/SKILL.md:55-61` states the rule and is installed as a skill. Whether the Codex executor loads it is **unknown**.
- Publish then enforces it (`S/deliver-dispatch.cjs:652`, `:1263-1264`, `:1365-1366`).

**B2 — CONFIRMED by reading.** `.sh/.bash/.zsh` use the `hash` language (`S/comment-policy.cjs:28`). `scanText` (`:179-319`) tracks quotes and block comments only. Grep for heredoc handling finds none, so a `# Heading` line in a heredoc body is read as a comment (`:225-243`). A throwaway probe would prove it: `/gsd-spike "comment-policy on a shell heredoc containing a Markdown heading"`.

### C. Verification and sandbox

**C1 — PARTLY.**
- Confirmed: `admit` matches when the *configured* argv is a prefix of the command, and `host` also needs equal length. Anything else gets `profile: 'sandbox'` (`S/host-verification.cjs:189-206`). So a shortened or unrecognized command is sandboxed without a warning. `inspectPlan` (`:230-255`), used by Gate 2 (`S/validate-graph.cjs:39`, `:458-463`), reports only unrunnable, invalid profile, no commands or hold.
- Output: the refusal carries argv and outcome only (`S/host-verification.cjs:787-801`). A 2048-byte excerpt goes to the single retry prompt (`:748-776`; `S/claude-delivery-host.cjs:176`; `S/codex-delivery-host.cjs:4240-4257`). The caller's refusal shows no output.

**C2 — CONFIRMED.** `restoreScopedSource` restores declared files only (`S/host-verification.cjs:539-563`). An out-of-scope, non-ignored file remains, and `scopedTree` then fails `out-of-scope paths:` (`S/delivery-commit-finalizer.cjs:476-504`), reported as "scoped tree unavailable before verification" (`S/host-verification.cjs:613-617`). The sandbox allows worktree writes (`S/command-runner.cjs:616-622`).

**C3 — PARTLY (partly addressed by opt-in).**
- Per-repository `sandbox_grants` offers `cache_read`, `loopback` and `unix_sockets`, with no default (`S/executor-sandbox.cjs:221-258`; `S/command-runner.cjs:591-604`).
- Signing is withheld by design (`S/claude-delivery-host.cjs:152-156`; `S/codex-runtime-host.cjs:1504-1508`; `S/host-verification.cjs:582-589`).
- Host state directory: `S/run-store.cjs:714` uses `os.userInfo().homedir`, so overriding `HOME` does not isolate a test. Observed here: a generator test failed `EPERM ... lstat ~/.local/state/shipyard/delivery-effects/effects.json`.
- `docs/audits/phase59/acceptance.md:84-115` records open failures. It predates T-60-05/06 (writable worktree) and was not rerun.

**C4 — CONFIRMED outside host verification.**
- Host verification passes only `PATH`, `LANG`, `LC_ALL` (`S/host-verification.cjs:589`, `:627`; `S/command-runner.cjs:805-829`).
- Claude role children inherit the whole environment minus OpenAI and Codex keys (`S/claude-runtime-host.cjs:93-97`, `:873-874`). Codex removes model, thread, API-key and signing variables only (`S/codex-runtime-host.cjs:1487-1508`).
- `tests/unit/run.sh:10` unsets four variables. No `SHIPYARD_*` one is unset, although `C/deliver.md:1121-1122` sets `SHIPYARD_GRAPH_DIR` and `S/graph-dir.cjs:161` honours it.

**C5 — PARTLY.** Repair plans copy every verification bullet of every owner plan (`S/phase-repair.cjs:496`, rendered `:444-455`). The missed tests, mirrors and ordering are a planning-quality observation; no code gate checks them.

### D. Provider errors

**D1 — CONFIRMED.**
- `turn.failed` and `error` records end in `fail('RUNTIME_EVIDENCE_INVALID', failure)` (`S/codex-runtime-host.cjs:275-283`). No capacity or transient classification exists (Grep for capacity, overloaded, rate limit, 429, 529, transient finds only lease code).
- The host retries only verification and a repair live lookup (`S/codex-delivery-host.cjs:5274-5276`, `:1550-1566`).
- `tests/live/live-round.sh` (about `:189-259`) builds a fresh research request with no `sealedLines`, although the host accepts them (`S/codex-delivery-host.cjs:1127-1185`).
- The "seven times" count is external evidence, not checked.
- Consumers of the runtime host: delivery, decompose and planning-context hosts.

### E. Planning gate

**E1 — PARTLY (gate confirmed, tool denial unverified).**
- The verdicts are `pass|issues_found|blocked`. `pass` may carry info findings only, and `issues_found` needs just one finding of any level (`S/checker-result.cjs:11`, `:39`, `:46-47`, `:78`).
- `C/decompose.md:306-315`, `:508-532` advances only on `pass`, allows three revisions, then blocks for a person.
- Consumers: `S/claude-decompose-host.cjs:480-482`, `:643-645`; `S/codex-decompose-host.cjs:813`.
- GSD tool denial: the launch blocks reads outside the working directory (`S/claude-runtime-host.cjs:836`), which would plausibly hide tools installed elsewhere. Not executed.

### F. Second repository

**F1 — CONFIRMED.** The launch is `--restricted ... --setting-sources ''` with `cwd` = worktree, `blockReadsOutsideWorkingDirectories: true`, and `allowRead` from `cacheRead` grants only; no `--add-dir` (`S/claude-runtime-host.cjs:830-872`). Grep for `delivery.repo`, `repo`, `repository_root`, `repo-resolve` in the two decompose hosts and `S/codex-planning-context-host.cjs` finds nothing.

### G. Sentinel

**G1 — PARTLY.**
- Confirmed structurally: `pr-sentinel` uses the default runtime with no allowed domain and the outside-read block (`S/claude-role-host.cjs:1379-1397`; `S/claude-runtime-host.cjs:36-37`, `:830-872`). Delivery falls back to duty passes (`C/deliver.md:1124`, `:1174-1182`, `:1219`). `.planning/architecture/ADR-042*` line 57 leaves sentinel network out of scope.
- Detached Bash denial: not tested for the sentinel. This research worker saw the same class of denial (section 7), which supports the mechanism.

### H. Planning state

**H1 — CONFIRMED.**
- `parseRoadmap` takes requirements only from `- **ID** — description` list items (`S/gsd-sync.cjs:373-408`, pattern at `:384`). Rows are updated only for those ids (`:758-772`, `:808-864`).
- `.planning/ROADMAP.md` has no such item for REQ-230 to REQ-299 (Grep `^\s*-\s+\*\*REQ-(2[3-9]\d)\*\*`: no match); they appear only in phase `**Requirements**:` lines (`:1019`, `:1055`, `:1081`).
- `.planning/REQUIREMENTS.md:485-506` and `:527-537` are all `Pending`. Commit `4d75085e7` changed only the fingerprint and counts there.
- Also observed: phase 58 verification is `human_needed`. The phase 61 VERIFICATION.md says `INTEGRATION.md` is missing, although it is tracked with "Verdict: passed", so that projection is stale or ran without it.

**H2 — CONFIRMED.** The blocker "`<ticket>`: delivery-state.json has no observation" (`S/gsd-sync.cjs:640-641`) reads an untracked runtime file.

**H3 — PARTLY (partly delivered).** T-60-11 (`b1bf2392c`) lets the preflight accept unstaged generated `.planning/` files (`S/sentinel-preflight.cjs:189-223`). Staged, added or deleted tracked changes are still refused. `--check` exits 1 on blockers or drift (`S/gsd-sync.cjs:1500-1506`).

**H4 — PARTLY.** An invalid graph exits 1 before `tickets.json` is written (`S/validate-graph.cjs:747-752`, write at `:876`), so the old file stays. Whether consumers detect that it is stale was **not checked**.

**H5 — UNVERIFIED.** `S/stop-gate.cjs` reads `delivery-front.json` with staleness rules (`:22`, `:79-140`, `:557-619`). No failing path was found or reproduced.

### I. Review results

**I1 — CONFIRMED.** `fitFindings` returns everything when no *new* unmet criterion exists (`S/code-review-core.cjs:277-285`). The caller passes only `new` ones (`:530`), so carried ones never displace warnings. Over 128 findings fails `INVALID_RESULT` (`:532`).

**I2 — CONFIRMED.** `warnings_dropped` appears only at `S/code-review-core.cjs:552` (Grep over the plugin: one hit).

**I3 — CONFIRMED.** Code review is refused `CODE_REVIEW_SKIPPED_BY_TARGET` when the base is not the integration branch (`S/claude-role-host.cjs:604-608`). `acceptanceSweep` returns `cross-ticket` from config and `criterion_gate` alone, with no target check (`:571-575`, used `:809-811`). The Codex integrator path was not checked separately.

**I4 — CONFIRMED.** A carried criterion finding stays blocking when nothing was judged (`S/code-review-core.cjs:516-517`), the override does not apply (`:546-549`), and a claimed `pass` fails `JUDGMENT_OUTCOME_MISMATCH`. The same probe is in `.planning/phases/61-*/INTEGRATION.md:67-74`.

**I5 — DELIVERED.** The packet omits plan bodies (`S/context-packet.cjs:492-501`) and the sealer verifies the omitted references (`S/role-artifact.cjs:3021-3030`, `:3157-3161`), added by T-59-05 (`f5072eb67`). `node --test tests/unit/role-artifact-omitted-plans.test.cjs`: 23 pass, 0 fail.

**I6 — CONFIRMED for prose.** `S/codex-arch-review-context.cjs:749-765` requires every `ADR-NNN` in plan text to resolve, except ids inside code spans or fences (`:645` onward). The Claude focused path reuses the module (`S/claude-role-host.cjs:1308`).

**I7 — CONFIRMED (cosmetic).** The title is `oneLine(text, 200)` (`S/code-review-core.cjs:257-268`). `.planning/phases/61-*/INTEGRATION.md:76-77` records the title `- beta holds`.

**I8 — DELIVERED.** `extensionLine` omits the operator (`S/phase-code-review.cjs:319-326`), and status and comment use it (`:328-351`, `:442`, `:754-755`). Fixed by T-59-01 (`f3d3d39cd`), in tags v1.5.0 to v1.7.0 (`git tag --contains`). `node --test tests/unit/phase-code-review-publish.test.cjs`: 132 pass, 0 fail; `:486` asserts the name is absent. The name is still in `extend` stdout and the private record (`:689-690`). `ADR-035` R-7 (line 32) still shows `<operator>` and is stale.

**I9 — NOT BORNE OUT as silent truncation.**
- Claude: the whole failure file (bound 8 MiB, `S/ci-fix-context.cjs:23`) is passed (`S/claude-delivery-host.cjs:1110-1111`; `fix-round.mjs:301`).
- Codex: the whole job log goes into the prompt (`S/codex-delivery-host.cjs:4853-4859`). Over 256 KiB it is **refused**, not cut (`S/ci-fix-context.cjs:12`, `:59-74`, `:137`).
- The shared-cause path keeps the last 200,000 characters for signing only (`S/phase-repair.cjs:48`, `:651`).
- `INV-026-conveyor-defects-sandbox/research/system-state.md:227` reached the same result. The original observation is needed.

### J. Shared CI hold and cascade

**J1 — CONFIRMED in three of four parts.**
- Liveness window: repair is admitted and counted (`S/phase-repair.cjs:846-862`), but `repairIsLive` needs a board row (`S/parent-moving.cjs:158-165`). Until a state-sync adds one, `cause` answers `no_live_repair` (`S/failure-signature.cjs:798-805`) and the failure takes the fixer ladder.
- Second rule: `open()` in `S/phase-repair.cjs:786-791` counts a repair with no board row, or a parked one, as open. `repairIsLive` counts neither. A parked repair therefore stays `repair_in_flight` there.
- Hint without `--graph`: **not borne out** for printed hints (`S/state-sync.cjs:1952` includes it, since v1.2.0). Only the usage comment `S/epic-branch.sh:10` omits it.
- Owner binding: `pr` fails `EPIC_OWNER_REQUIRED` (`S/deliver-dispatch.cjs:1959-1962`) when an epic record, owner, restart or protection exists (`:1722-1727`). A legacy phase with none passes; one with a leftover record has no binding to give.

**J2 — UNVERIFIED (mechanisms found).** The cascade judges success by the `gh pr edit` exit alone and does not re-read the base (`S/sentinel.cjs:2267-2282`), unlike `legacyRetarget` (`:1081-1084`). A protected child also lands in the same `FAILED` line (`:2275-2277`, printed `:2703`). Which one produced the report is unknown.

**J3 — CONFIRMED.** The Claude host requires a clean tree and rejects any unresolved or contested result (`S/claude-delivery-host.cjs:449-475`). The fixer is told not to merge (`fix-round.mjs:293`). A conflict resolved by hand leaves the tree dirty, so the host cannot resume it. The Codex `base_refresh` outcome (`S/codex-delivery-host.cjs:3411`) sends the work to the A4 path.

### K. Install and release

**K1 — CONFIRMED.** `scripts/bootstrap-shipyard-plugin.cjs:90-94` takes a `mkdir` lock with no owner record. The `finally` removes it by path even if the isolation check throws (`:156-158`). A killed setup leaves it, as `docs/releases/v1.6.0.md:105-109` documents. T-60-16 removed the age-based takeover.

**K2 — PARTLY.** When the registered source differs, the installer runs `marketplace remove` and then `marketplace add <source>` with no check that `source` lies inside the registered checkout (`scripts/install-shipyard-marketplace.cjs:149-162` Codex, `:203-208` Claude). That the external CLI deletes its checkout on `remove` is an **assumption**; it was not run. Consumers: `Makefile:10-25`, `README.md:84`, `:165`, `CLAUDE.md:24`.

**K3 — PARTLY.** `T/claude-pair-receipts.test.cjs:282-291` validates `docs/audits/phase58/release-evidence.json` against the active `POLICY_VERSION`, so a bump fails until `tests/smoke/claude-pair-receipts.cjs --live` records it (compare `e1d170a3d` then `a32e50922`). "Only CI says so" is not exact: the local unit suite fails too. No earlier gate was found.

### L. Tests

**L1 — UNVERIFIED.** No repeated runs were made. Likely locations, matched by test name only:

| Reported flake | Candidate |
|---|---|
| installed-epic offline resume | `T/phase57-installed-epic.test.cjs` |
| capacity lease concurrency | `T/capacity-lease.test.cjs:376` |
| concurrent review extend | `T/phase-code-review.test.cjs:685` |
| publish subprocess death | `T/deliver-dispatch.test.cjs:3380` |
| session-handoff race | `T/session-handoff.test.cjs:650` |
| planning-writer lease race | `T/planning-writer-lease.test.cjs:316` |
| dispatch-boundary guard removal | `T/dispatch-boundary.test.cjs` (case not identified) |

**L2 — UNVERIFIED (not reproducible from this sandbox).**
- `node tests/unit/dispatch-boundary.test.cjs`: 65 pass, 52 fail. The errors read were mostly `EPERM lstat <main checkout>/.planning/graph/tickets.json`; the cause of each was not checked. Run from a linked worktree, the tests reach the main checkout.
- `node tests/unit/gen-codex-shipyard.test.cjs`: 93 pass, 9 fail: 8 `mktemp` denials under `/var/folders`, 1 read of the real state directory (C3).
- These counts are sandbox effects and are **not** the reported five and two.
- The `codex`-on-`PATH` mechanism is real by reading: the test uses the first `codex` found (`T/gen-codex-shipyard.test.cjs:1083-1086`).
- Hypothesis for "fails locally, passes in CI": the real state directory, the real `codex` and the main-checkout graph differ from a CI runner.

### M. Hygiene

**M1 — CONFIRMED.**
- Ancestry helpers differ: `S/base-merge.cjs:121-131` returns false when GitHub cannot be read; `S/deliver-dispatch.cjs:885-898` throws except on HTTP 404.
- The never-dispatched *test* is a predicate written in several scripts, with a looser check in admission (`.planning/phases/60-*/INTEGRATION.md:124`; its line numbers were not re-read).
- `recovery.unpublished_repairs` is written at `S/base-merge.cjs:510`; the only reader found is `T/base-merge.test.cjs:2033`.
- Both runtimes define their own helpers, for example `sandboxGrant` (`S/claude-delivery-host.cjs:224`, `S/codex-delivery-host.cjs:4701`). No full duplicate inventory was made.

**M2 — PARTLY.** Grep of `C/decompose.md` for constraint, inherit and every-plan wording finds no rule that copies an epic-wide constraint into each plan. "Do not change behaviour" wording appears 8 times in 7 plan or summary files across five phases. Specific omissions were not checked.

## 3. Items that share a root cause

| # | Root cause | Items |
|---|---|---|
| R1 | A sealed or prepared subject names one exact head and base, with no rebind or re-seal step | A1, A2, A3 |
| R2 | Base repair assumes a clean merge done by the host; the resume branch is not reachable from any caller | A4, J3 |
| R3 | Command admission falls back to `sandbox` silently and says little on failure | C1 (also affects C3, C5) |
| R4 | Test and role environments are not isolated from the operator's session | C4, C3 (state directory), L2 |
| R5 | A raw exit or error is taken as the verdict, with no transient, informational or live-state class | D1, E1, J2 |
| R6 | A restricted launch has one read root, no network and no approval surface | F1, G1, E1 (tools) |
| R7 | Two predicates answer one question | J1, M1 |
| R8 | Carried criterion findings are handled unlike new ones | I1, I4 |
| R9 | The projection reads one requirement syntax and untracked runtime state | H1, H2, H3 |

A5, B1, B2, C2, H4, I2, I3, I6, I7, K1, K2, K3 and M2 stand alone.

## 4. Recorded as already delivered

- T-60-01 to T-60-16 and T-61-01 to T-61-16 are in the history of the base commit (`git log v1.4.0..55d8c89ae`). This confirms merge, not behaviour, for ADR-042 R-1 to R-18.
- Marketplace mtime flake: `adfaaef1c` (#900) is present.
- PR 764 (unrecorded-provenance launch race): **not located** by commit-message search. Next check: read PR 764 on GitHub.
- Residues found next to delivered work (not reopenings): C2, K1, H3, A2 (open parent).

## 5. Constraints a change must respect (seen in this line)

- A source change under `plugins/delivery-pipeline/` must regenerate `plugins/shipyard/host/**` and `package-build.json`.
- `tests/unit/runtime-file-digests.json` pins runtime files.
- A policy-version change needs new Claude pair receipts (K3).
- ADR-042 keeps sentinel network access and default sandbox widening out of scope (G1, C3).
- PROBLEM.md forbids weakening a gate. I4 and E1 changes must be checked against that.

## 6. Unknowns and next checks

| Unknown | Next check |
|---|---|
| A3, A4 end to end | `/gsd-spike "base moves during a fix round; resolved conflict then sentinel base-merge"` in a scratch repository |
| B2 | the heredoc spike above |
| B1: does the Codex executor load `delivery-rules`? | read one executor transcript |
| E1 and G1 denials | the refusal lines from the observed run, or a spike of a restricted launch |
| H4 consumers | read graph loading in `S/state-sync.cjs` and `S/front.cjs` for a freshness check |
| H5, J2, I9 | the original report lines |
| K2 | run `marketplace remove` against a disposable runtime home |
| L1, L2 | run the named files repeatedly on the operator host and in a clean clone, outside a sandbox |

## 7. Commands run and limits

**Tools:** Read, Grep and Glob for code; `git rev-parse`, `git log`, `git show --stat`, `git tag --contains`, `git status` for history.

**Tests** (environment isolated under the session temp directory: `HOME`, `TMPDIR`, `XDG_STATE_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GIT_CONFIG_GLOBAL`):

| Command | Result |
|---|---|
| `node --test tests/unit/role-artifact-omitted-plans.test.cjs` | 23 pass, 0 fail |
| `node --test tests/unit/phase-code-review-publish.test.cjs` | 132 pass, 0 fail |
| `node tests/unit/gen-codex-shipyard.test.cjs` | 93 pass, 9 fail (sandbox, see L2) |
| `node tests/unit/dispatch-boundary.test.cjs` | 65 pass, 52 fail (sandbox, see L2) |

**Denied commands** (no approval surface; not retried):

- a compound `cat` of investigation files with a computed path (files read with Read instead where needed);
- an `ls` of the temp directory (not needed);
- a `git clone` into the temp directory, meant to reproduce L2 outside the linked worktree. L2 stays unverified because of this.

**External claims:** none. All sources are files and history of this repository.
