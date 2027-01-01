# Research

Synthesis of the four sealed research lines over commit `55d8c89ae` (v1.7.0). The full text, the command-backed evidence and the evidence index are in `research/system-state.md`, `research/alternatives.md`, `research/constraints.md` and `research/risks.md`.

## Current system state

- 40 items checked. Most causes were read in code, not executed; each verdict says which.
- Already delivered: I5 and I8. Not borne out as worded: I9 (it is a refusal above 256 KiB, not silent truncation).
- ADR-039, which rejects publishing on an unverified base, has status `proposed`. The rule that a gate is never weakened stands on its own in `PROBLEM.md`.

### D1 note

`parseCodexJsonl` in `plugins/delivery-pipeline/scripts/codex-runtime-host.cjs` keeps the message of any `error` record and fails `RUNTIME_EVIDENCE_INVALID` with it only after a `turn.completed` with usage was seen; without one it fails `RUNTIME_EVIDENCE_MISSING`, and a non-zero exit fails `RUNTIME_UNAVAILABLE`. The captured refusals of 2026-12-31 carry `RUNTIME_EVIDENCE_INVALID` with `Reconnecting... N/5 (Selected model is at capacity...)`. So the process exited 0 and the turn completed; the host rejected it because of a recovered reconnect notice. The raw streams were not retained, so record order is an inference that the first ticket confirms with a fixture. The smallest fix is to treat an `error` record followed by `turn.completed` as recovered, keeping `turn.failed` fatal; no retry is needed for this failure.

## Ledger

Outcome of every item at each level.

| Item | Status at `55d8c89ae` | Minimal | Balanced | Full |
|---|---|---|---|---|
| A1 amend or comment cleanup stales the sealed result | confirmed | fix, after B2 | fix | fix + general reseal |
| A2 publish refuses after parent review fixes | confirmed | fix: fresh verification on the new base | fix | fix |
| A3 fix round discards work on base change | confirmed by reading, not reproduced | fix, same rule as A2 | fix | fix |
| A4 resolved conflict cannot resume; generated-file conflicts | confirmed | fix | fix | fix |
| A5 repair signing lacks `expectedTree` | confirmed | fix | fix | fix |
| B1 executor not told the comment policy | confirmed, Codex only | fix | fix | fix |
| B2 heredoc heading read as a comment | confirmed by reading | fix, first | fix | fix |
| C1 command silently sandboxed; output not shown | partly | fix: admission and failure output | fix | fix |
| C2 out-of-scope file left by verification | confirmed | fix: move aside | fix | fix |
| C3 caches, ports, signing agent, host state | partly: grants and `host` profile exist | close: declare a grant or `host` profile; signing agent and host state stay denied by design | close | close |
| C4 session variables reach tests | confirmed for Claude role children | close: does not stop a run | fix | fix |
| C5 plan gaps and unrelated copied commands | partly | close: copying over-verifies, never under-verifies | close | close |
| D1 capacity error fails the line | confirmed; cause narrower than reported (see D1 note) | fix | fix | fix |
| E1 `issues_found` with info only | partly: gate confirmed, tool denial unverified | fix | fix | fix |
| F1 no read access to a second repository | confirmed | fix | fix | fix |
| G1 detached sentinel cannot work | partly: structure confirmed, denial not reproduced | fix: opt-in GitHub grant, no launch without it (see DECISIONS.md) | fix | decide structurally |
| H1 requirements stay `Pending` | confirmed | close: projection only, does not stop a run | fix | fix |
| H2 `gsd-sync` refuses in a fresh worktree | confirmed | close: manual command, not a run step | fix | fix |
| H3 sync dirties `.planning/` | partly delivered | close: observed kind is tolerated | close | close |
| H4 old graph kept when the new one is invalid | partly: consumers not traced | close: an invalid graph already stops the cold start of delivery | fix | fix |
| H5 stale stop-gate snapshot | unverified | close: never reproduced | close | close |
| I1 over 128 findings refuses the answer | confirmed | fix | fix | fix |
| I2 `warnings_dropped` not shown | confirmed | close: cosmetic | fix | fix |
| I3 integrator narrows without code review | confirmed | fix | fix | fix |
| I4 carried blocker plus claimed `pass` refused | confirmed | fix | fix | fix |
| I5 packet omits plan bodies | delivered (T-59-05; 23 tests pass) | close: delivered | close | close |
| I6 example decision id stops arch-review | confirmed for plain prose | fix: refuse at Gate 2 with the backtick remedy | fix | fix |
| I7 list marker in a fix-ticket title | confirmed, cosmetic | close: cosmetic | fix | fix |
| I8 operator name published | delivered (T-59-01; 132 tests pass; absent from comments of the last 12 PRs into main) | close: delivered | close | close |
| I9 CI log over 256 KiB refused on Codex | not silent truncation; refusal confirmed | fix: bounded redacted tail | fix | fix |
| J1 liveness window, two open-repair rules, owner binding | three of four parts confirmed; hint part not borne out | fix | fix | fix + one rule |
| J2 cascade false `FAILED` | unverified; mechanism found | close: not reproduced | fix: re-read the base | fix |
| J3 host cannot resolve a real conflict | confirmed, by design | close: a person resolves, A4 adopts it | close | add a resolver role |
| K1 install lock left or removed | confirmed | close: install time, not a run | fix | fix |
| K2 `--source` at marketplace root deletes itself | partly; CLI behaviour inferred | close: not reproduced | fix: guard before remove | fix |
| K3 grid change needs new pair evidence | partly: local unit suite also fails | close: intended gate | close | close |
| L1 flaky tests | unverified | close: nice to have | close | fix |
| L2 local-only failures | unverified | close: recheck after C4 | close | fix |
| M1 duplicated helpers, unread field | confirmed | close: hygiene | fix the unread record | dedupe |
| M2 constraints not copied into plans | partly | close: planning rule, not a run stop | fix: one rule line | fix |

### 1. How the affected system works today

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

### 2. Items

#### A. Sealed result bound to one head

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

#### B. Comment policy

**B1 — CONFIRMED for Codex, refuted for Claude.**
- Claude executors and fixers get the rule (`plugins/delivery-pipeline/workflows/executors.mjs:351`, `fix-round.mjs:382`).
- The Codex executor is a dynamic role with no reference file (`S/model-policy-internal.cjs:62`, `:285`; no `references/executor.md`). Its prompt is built at `S/deliver-dispatch.cjs:217-231` plus `S/codex-delivery-host.cjs:4952-4956`. Grep for comment-policy wording finds no prompt text there.
- `skills/delivery-rules/SKILL.md:55-61` states the rule and is installed as a skill. Whether the Codex executor loads it is **unknown**.
- Publish then enforces it (`S/deliver-dispatch.cjs:652`, `:1263-1264`, `:1365-1366`).

**B2 — CONFIRMED by reading.** `.sh/.bash/.zsh` use the `hash` language (`S/comment-policy.cjs:28`). `scanText` (`:179-319`) tracks quotes and block comments only. Grep for heredoc handling finds none, so a `# Heading` line in a heredoc body is read as a comment (`:225-243`). A throwaway probe would prove it: `/gsd-spike "comment-policy on a shell heredoc containing a Markdown heading"`.

#### C. Verification and sandbox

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

#### D. Provider errors

**D1 — CONFIRMED.**
- `turn.failed` and `error` records end in `fail('RUNTIME_EVIDENCE_INVALID', failure)` (`S/codex-runtime-host.cjs:275-283`). No capacity or transient classification exists (Grep for capacity, overloaded, rate limit, 429, 529, transient finds only lease code).
- The host retries only verification and a repair live lookup (`S/codex-delivery-host.cjs:5274-5276`, `:1550-1566`).
- `tests/live/live-round.sh` (about `:189-259`) builds a fresh research request with no `sealedLines`, although the host accepts them (`S/codex-delivery-host.cjs:1127-1185`).
- The "seven times" count is external evidence, not checked.
- Consumers of the runtime host: delivery, decompose and planning-context hosts.

#### E. Planning gate

**E1 — PARTLY (gate confirmed, tool denial unverified).**
- The verdicts are `pass|issues_found|blocked`. `pass` may carry info findings only, and `issues_found` needs just one finding of any level (`S/checker-result.cjs:11`, `:39`, `:46-47`, `:78`).
- `C/decompose.md:306-315`, `:508-532` advances only on `pass`, allows three revisions, then blocks for a person.
- Consumers: `S/claude-decompose-host.cjs:480-482`, `:643-645`; `S/codex-decompose-host.cjs:813`.
- GSD tool denial: the launch blocks reads outside the working directory (`S/claude-runtime-host.cjs:836`), which would plausibly hide tools installed elsewhere. Not executed.

#### F. Second repository

**F1 — CONFIRMED.** The launch is `--restricted ... --setting-sources ''` with `cwd` = worktree, `blockReadsOutsideWorkingDirectories: true`, and `allowRead` from `cacheRead` grants only; no `--add-dir` (`S/claude-runtime-host.cjs:830-872`). Grep for `delivery.repo`, `repo`, `repository_root`, `repo-resolve` in the two decompose hosts and `S/codex-planning-context-host.cjs` finds nothing.

#### G. Sentinel

**G1 — PARTLY.**
- Confirmed structurally: `pr-sentinel` uses the default runtime with no allowed domain and the outside-read block (`S/claude-role-host.cjs:1379-1397`; `S/claude-runtime-host.cjs:36-37`, `:830-872`). Delivery falls back to duty passes (`C/deliver.md:1124`, `:1174-1182`, `:1219`). `.planning/architecture/ADR-042*` line 57 leaves sentinel network out of scope.
- Detached Bash denial: not tested for the sentinel. This research worker saw the same class of denial (section 7), which supports the mechanism.

#### H. Planning state

**H1 — CONFIRMED.**
- `parseRoadmap` takes requirements only from `- **ID** — description` list items (`S/gsd-sync.cjs:373-408`, pattern at `:384`). Rows are updated only for those ids (`:758-772`, `:808-864`).
- `.planning/ROADMAP.md` has no such item for REQ-230 to REQ-299 (Grep `^\s*-\s+\*\*REQ-(2[3-9]\d)\*\*`: no match); they appear only in phase `**Requirements**:` lines (`:1019`, `:1055`, `:1081`).
- `.planning/REQUIREMENTS.md:485-506` and `:527-537` are all `Pending`. Commit `4d75085e7` changed only the fingerprint and counts there.
- Also observed: phase 58 verification is `human_needed`. The phase 61 VERIFICATION.md says `INTEGRATION.md` is missing, although it is tracked with "Verdict: passed", so that projection is stale or ran without it.

**H2 — CONFIRMED.** The blocker "`<ticket>`: delivery-state.json has no observation" (`S/gsd-sync.cjs:640-641`) reads an untracked runtime file.

**H3 — PARTLY (partly delivered).** T-60-11 (`b1bf2392c`) lets the preflight accept unstaged generated `.planning/` files (`S/sentinel-preflight.cjs:189-223`). Staged, added or deleted tracked changes are still refused. `--check` exits 1 on blockers or drift (`S/gsd-sync.cjs:1500-1506`).

**H4 — PARTLY.** An invalid graph exits 1 before `tickets.json` is written (`S/validate-graph.cjs:747-752`, write at `:876`), so the old file stays. Whether consumers detect that it is stale was **not checked**.

**H5 — UNVERIFIED.** `S/stop-gate.cjs` reads `delivery-front.json` with staleness rules (`:22`, `:79-140`, `:557-619`). No failing path was found or reproduced.

#### I. Review results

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

#### J. Shared CI hold and cascade

**J1 — CONFIRMED in three of four parts.**
- Liveness window: repair is admitted and counted (`S/phase-repair.cjs:846-862`), but `repairIsLive` needs a board row (`S/parent-moving.cjs:158-165`). Until a state-sync adds one, `cause` answers `no_live_repair` (`S/failure-signature.cjs:798-805`) and the failure takes the fixer ladder.
- Second rule: `open()` in `S/phase-repair.cjs:786-791` counts a repair with no board row, or a parked one, as open. `repairIsLive` counts neither. A parked repair therefore stays `repair_in_flight` there.
- Hint without `--graph`: **not borne out** for printed hints (`S/state-sync.cjs:1952` includes it, since v1.2.0). Only the usage comment `S/epic-branch.sh:10` omits it.
- Owner binding: `pr` fails `EPIC_OWNER_REQUIRED` (`S/deliver-dispatch.cjs:1959-1962`) when an epic record, owner, restart or protection exists (`:1722-1727`). A legacy phase with none passes; one with a leftover record has no binding to give.

**J2 — UNVERIFIED (mechanisms found).** The cascade judges success by the `gh pr edit` exit alone and does not re-read the base (`S/sentinel.cjs:2267-2282`), unlike `legacyRetarget` (`:1081-1084`). A protected child also lands in the same `FAILED` line (`:2275-2277`, printed `:2703`). Which one produced the report is unknown.

**J3 — CONFIRMED.** The Claude host requires a clean tree and rejects any unresolved or contested result (`S/claude-delivery-host.cjs:449-475`). The fixer is told not to merge (`fix-round.mjs:293`). A conflict resolved by hand leaves the tree dirty, so the host cannot resume it. The Codex `base_refresh` outcome (`S/codex-delivery-host.cjs:3411`) sends the work to the A4 path.

#### K. Install and release

**K1 — CONFIRMED.** `scripts/bootstrap-shipyard-plugin.cjs:90-94` takes a `mkdir` lock with no owner record. The `finally` removes it by path even if the isolation check throws (`:156-158`). A killed setup leaves it, as `docs/releases/v1.6.0.md:105-109` documents. T-60-16 removed the age-based takeover.

**K2 — PARTLY.** When the registered source differs, the installer runs `marketplace remove` and then `marketplace add <source>` with no check that `source` lies inside the registered checkout (`scripts/install-shipyard-marketplace.cjs:149-162` Codex, `:203-208` Claude). That the external CLI deletes its checkout on `remove` is an **assumption**; it was not run. Consumers: `Makefile:10-25`, `README.md:84`, `:165`, `CLAUDE.md:24`.

**K3 — PARTLY.** `T/claude-pair-receipts.test.cjs:282-291` validates `docs/audits/phase58/release-evidence.json` against the active `POLICY_VERSION`, so a bump fails until `tests/smoke/claude-pair-receipts.cjs --live` records it (compare `e1d170a3d` then `a32e50922`). "Only CI says so" is not exact: the local unit suite fails too. No earlier gate was found.

#### L. Tests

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

#### M. Hygiene

**M1 — CONFIRMED.**
- Ancestry helpers differ: `S/base-merge.cjs:121-131` returns false when GitHub cannot be read; `S/deliver-dispatch.cjs:885-898` throws except on HTTP 404.
- The never-dispatched *test* is a predicate written in several scripts, with a looser check in admission (`.planning/phases/60-*/INTEGRATION.md:124`; its line numbers were not re-read).
- `recovery.unpublished_repairs` is written at `S/base-merge.cjs:510`; the only reader found is `T/base-merge.test.cjs:2033`.
- Both runtimes define their own helpers, for example `sandboxGrant` (`S/claude-delivery-host.cjs:224`, `S/codex-delivery-host.cjs:4701`). No full duplicate inventory was made.

**M2 — PARTLY.** Grep of `C/decompose.md` for constraint, inherit and every-plan wording finds no rule that copies an epic-wide constraint into each plan. "Do not change behaviour" wording appears 8 times in 7 plan or summary files across five phases. Specific omissions were not checked.

### 3. Items that share a root cause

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

### 4. Recorded as already delivered

- T-60-01 to T-60-16 and T-61-01 to T-61-16 are in the history of the base commit (`git log v1.4.0..55d8c89ae`). This confirms merge, not behaviour, for ADR-042 R-1 to R-18.
- Marketplace mtime flake: `adfaaef1c` (#900) is present.
- PR 764 (unrecorded-provenance launch race): **not located** by commit-message search. Next check: read PR 764 on GitHub.
- Residues found next to delivered work (not reopenings): C2, K1, H3, A2 (open parent).

### 5. Constraints a change must respect (seen in this line)

- A source change under `plugins/delivery-pipeline/` must regenerate `plugins/shipyard/host/**` and `package-build.json`.
- `tests/unit/runtime-file-digests.json` pins runtime files.
- A policy-version change needs new Claude pair receipts (K3).
- ADR-042 keeps sentinel network access and default sandbox widening out of scope (G1, C3).
- PROBLEM.md forbids weakening a gate. I4 and E1 changes must be checked against that.

### 6. Unknowns and next checks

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

## Constraints

### 1. What limits the design most

1. **Group A fixes run into accepted head-binding decisions.** ADR-039 rejected both "relax the base fence" and "merge the live base, then publish". ADR-032 says a review verdict is never carried across a moved head. ADR-040 puts any weakening of head binding, receipts, scope check or comment policy out of scope. ADR-020 refuses a head with commits the conveyor does not cover. A fix must produce fresh evidence on the new head, or prove identity as ADR-020 already does for a base merge (`git patch-id --stable` or identical blobs), or amend an ADR. (E10, E11, E12)
2. **A new module, state file, command, config key or contract that no requirement or ADR decision names is a review BLOCKER** (ADR-040 R-10). Each new mechanism must be written into the INV-028 ADR. (E12)
3. **A D1 retry must be a new dispatch of the same selection.** A reserved dispatch id cannot be replayed (`DUPLICATE_DISPATCH_ID`), and ADR-014 forbids fallback. PROBLEM.md excludes provider switching. (E20)
4. **F1 and G1 are access changes.** ADR-041 R-1 never gives the sandbox grant to read-only roles; ADR-020 and ADR-042 leave wider agent sandboxes and sentinel network access out of scope. Each needs an explicit ADR decision. (E13, E14, E23)
5. **Almost any script or command edit regenerates the Codex mirror, and some re-owe sealed verdicts.** (E5, E6, E7)
6. **I8 as worded does not hold** for the public status and comment at this revision (ADR-041 R-12 is delivered). A smaller residue exists. (E28)

### 2. Cross-cutting constraints

#### 2.1 Technical

| Id | Constraint | Source | Confidence |
|---|---|---|---|
| T-1 | A behaviour change reaches Claude Code and Codex CLI. It must not assume Claude-only features. | `.planning/PROJECT.md:52-53` | high |
| T-2 | `plugins/shipyard/**` is generated (178 tracked files). Edit the source, then `make package-shipyard-codex`. Never edit `host/` by hand. | `CLAUDE.md`; E5 | high |
| T-3 | `package-build.json` and `.codex-plugin/plugin.json` carry a digest of every packaged file, so two tickets that change any packaged file conflict on both. | `scripts/package-shipyard-codex.cjs:51-68`; E5 | high |
| T-4 | Mirror staleness is skipped for `epic/*` and `ticket/*` refs and enforced for `main` and an empty ref. A ticket that changes the packaged file set still regenerates it. | `T/marketplace-install.test.cjs:105-143`, `T/gen-codex-shipyard.test.cjs:184-189`, `CLAUDE.md` | high |
| T-5 | Sealed focused architecture verdicts pin 11 producer files: `claude-role-host`, `claude-runtime-host`, `claude-dispatch-adapter`, `claude-reference-content`, `context-packet`, `codex-arch-review-context`, `role-artifact`, `model-policy`, `model-policy-internal`, `architecture-target`, `dispatch-boundary`. Any byte change refuses the old verdict (`focused producer source changed`). | `S/codex-arch-review-context.cjs:568-573`, `S/role-artifact.cjs:1701-1709`; E6 | high |
| T-6 | Codex code review pins 17 source files at launch, including `codex-delivery-host`, `codex-runtime-host`, `code-review-core`, `dispatch-record`, `development-artifacts`, `lock`, `frontmatter`, `adr-ingest`. | `S/codex-code-review-context.cjs:22-26`; E6 | high (list), medium (effect on sealed results) |
| T-7 | Editing `references/code-review.md` changes the review contract digest, so sealed review verdicts of open epics are owed again, once per release. | ADR-042 Consequences; `S/role-artifact.cjs:3036-3037`; E7 | high |
| T-8 | Two files are digest-pinned: `claude-dispatch-adapter.cjs`, `runtime-adapters.cjs`. Change the pin only with `make refresh-runtime-digests` and its trailer. The pin is clean now. | `T/runtime-file-digests.json`; `CLAUDE.md`; E4 | high |
| T-9 | Every routed launch passes resolve → validate → launch → receipt. Unknown selection, missing receipt or inherited selection refuses. One active policy version (`adr-014.v11`). | ADR-014 §4 and amendments of 2026-10-29 and 2026-12-31 | high |
| T-10 | Persisted records keep old behaviour: the ADR-042 review and Gate 2 rules apply only to phases with no delivered ticket. New optional record fields are omitted when unused (pattern of ADR-041 R-1, R-5). | ADR-042 R-7; ADR-041 R-1, R-5 | high |
| T-11 | The verification sandbox may write in the worktree except Git data and installed dependencies (caches only); a command that changes the scoped source tree fails. | ADR-042 R-8; `S/host-verification.cjs:638` | high |
| T-12 | Verification receives only `PATH`, `LANG`, `LC_ALL` plus sandbox and grant variables, pinned by test. C3/C4 must not pass more of the launching environment without amending R-9. | ADR-042 R-9; `T/host-verification.test.cjs:1389-1422`; E15 | high |
| T-13 | Sandbox access opens only by a per-`owner/repo` project grant (cache reads, loopback, unix sockets). Outbound network stays denied. Home, whole cache roots and credential paths are refused. No signing-agent grant exists in this decision. Linux gives no socket grant. | ADR-041 R-1..R-4 | high |
| T-14 | No mutation without positive evidence: a corrupt config refuses, and `unknown` integration state parks dependents. | ADR-004 D2, D3 | high |
| T-15 | Deterministic-layer scripts contain no NUL byte; unit tests pin source shapes. | `T/source-contract.test.cjs` | high |
| T-16 | CI runs Node 24.15.0; local here is v24.21.0. No `package.json`, no npm install. | `.github/workflows/test.yml:14-16,50-53`; E4 | high |

#### 2.2 Product

| Id | Constraint | Source | Confidence |
|---|---|---|---|
| P-1 | No default widening of sandbox access, no new approval prompt during a run, no provider switching, no automatic tuning. | PROBLEM.md "out of scope" | high |
| P-2 | A gate is never weakened to make a check pass, never passes less than it states, never publishes operator identity. | PROBLEM.md Must and out of scope; ADR-041 R-12 | high |
| P-3 | The human merges the epic into the default branch; no automatic merge there. | ADR-040 out of scope; ADR-038 (handoff) | high |
| P-4 | Review mode `code_review: hold|report` keeps its meaning. The criterion gate holds only in `hold`; under `direct-to-main` there is no gate and the integrator keeps the full sweep. | ADR-042 R-4 | high |
| P-5 | New config keys are registered in `pipeline-config.cjs`, keyed by `owner/repo`; bad shapes warn and fall back; `delivery_pipeline.*` wins. | ADR-020 Consequences | high |
| P-6 | Default activation of the detached epic coordinator is out of scope; it stays behind enrollment. | ADR-038 | high |
| P-7 | Pushed branches are never force-pushed to recover them. | ADR-039 "Residual limits" (ADR status is *proposed*) | medium |
| P-8 | Text written to a target repository carries no ticket, ADR or plan ids and no `.planning` paths. | ADR-032; `S/pr-hygiene.cjs` | high |

#### 2.3 Delivery

| Id | Constraint | Source | Confidence |
|---|---|---|---|
| D-1 | CI on every PR: 12 unit shards, then publish gate plus `make test-fast-rest`; `test-fast` is the single result. `SHIPYARD_REQUIRE_OS_SANDBOX=1` with bubblewrap. macOS sandbox rules are not exercised in CI. Product steps are skipped for development-artifact-only changes. | `.github/workflows/test.yml`; `S/development-artifacts.cjs`; E2 | high |
| D-2 | `make test-codex-shipyard` and `make test-releases` need the network and are not in CI. | `test.yml:10-12`; `Makefile` | high |
| D-3 | A new test file is picked up by the shard splitter with default weight 5; the weight table may name only existing files. | `T/shard-files.cjs`; `T/unit-shard.test.cjs:37-42` | high |
| D-4 | Added source comments must be one-line `@invariant`, `@security` or `@contract` markers or required directives; history words are rejected. Enforced in CI and at publish. | `skills/delivery-rules/SKILL.md:55-61`; `test.yml:99-104`; `S/comment-policy.cjs` | high |
| D-5 | Every new rule gets a focused unit or fixture test; keep the plugin canonical; update README when a supported command or install flow changes (`docs-smoke.sh` greps it). | `CLAUDE.md`; `tests/smoke/docs-smoke.sh` | high |
| D-6 | Command and reference prose is pinned by contract tests (`deliver-builders-contract`, `stops-prompts-contract`, `commit-rule-contract`, `review-cascade-contract`, `decompose-dispatch-wait-contract`, `decision-reference-contract`, `complexity-rule-contract`, `repair-prompts-contract`, `integrator-reference`, `prompt-hygiene`, `command-script-references`). Prompts carry no Shipyard project history (ADR-040 R-3). | `T/` listing (E8); ADR-040 R-3 | high (files exist), medium (which one breaks) |
| D-7 | The executor leaves changes uncommitted and the host commits and signs, adding `Shipyard-Verification-Evidence`. | ADR-040 R-3; `S/delivery-commit-finalizer.cjs:319-325` | high |
| D-8 | Host verification runs a plan command under the profile of a matching allow-list entry. This repository's list is in `.planning/config.json`. It does not include the `claude-pair-receipts`, `comment-policy`, `sentinel-preflight`, `phase-repair`, `executor-sandbox` or `command-runner` tests. | `S/host-verification.cjs:187-205`; E16 | high |
| D-9 | Gate 2: each phase requirement is in a plan, plan criteria cite requirement ids, and a plan with no listed criterion is refused. A repair plan states a checkable criterion. | ADR-042 R-5, R-6 | high |
| D-10 | Delivery sizing precedent: phases of at most 15 tickets, each phase with its own release, run-stopping items first. | ADR-042 R-19; ADR-041 header. No code limit found (E9). | medium |
| D-11 | The running conveyor is the installed plugin cache, not the working tree. A fix to a delivery script does not protect the run that delivers it until a release and plugin update. | `.planning/PROJECT.md:44-46` | high |
| D-12 | Release: bump `plugin.json` and `capability.json` together (both 1.7.0), release notes in `docs/releases/`, fresh passing live receipts for both runtimes at the release tree, tag, `gh release create`. `PROJECT.md` says "signed tag"; `release.sh` runs `git tag -a`. | `.planning/PROJECT.md:55-58`; `scripts/release.sh`; E3 | high |
| D-13 | Active runs finish or park before an upgrade that changes the policy or reviewer prompts. | ADR-040 Consequences | high |
| D-14 | A cause that is only inferred is reproduced before it is changed (precedent from ADR-042). | ADR-042 Consequences | medium |

### 3. Constraints per item

"Keep" = must still hold. "Amend" = the fix contradicts it and needs a decision. Generated or pinned: **M** mirror (T-2..T-4), **V** producer pins (T-5, T-6), **R** review contract digest (T-7), **P** digest pin (T-8). Every change to a shared script, command or reference carries **M**.

#### A. Sealed result bound to one head

| Item | Keep | Amend if | Tests | Gen/pinned |
|---|---|---|---|---|
| A1 amend or comment cleanup gives `STALE_ARTIFACT` | ADR-020 merge-gate coverage of every commit; `artifact head/head_tree` equality (`S/role-artifact.cjs:700-716`); D-4, D-7 (E10) | a changed head is accepted without fresh verification, or the carry rule is widened from base merge to amend | `role-artifact`, `deliver-dispatch`, `trailer`, `comment-policy` | M, V (`role-artifact`) |
| A2 publish refuses after review fixes on parent | ADR-039 base fence; in the claimless parent-fallback path, `S/deliver-dispatch.cjs:1285-1296` accepts a differing sealed base only when it is proven part of the merged parent or when a conflict in the child's own changes is left to a person; ADR-042 R-13 | an unproven sealed base is accepted | `deliver-dispatch`, `diamond-readiness` | M |
| A3 fix round discards work on base change | ADR-039 D-4 "nothing is deleted"; ADR-032 no verdict across a moved head | a result from base X is published at base Y without rerun | `codex-delivery-host`, `claude-delivery-host`, `repair-artifacts`, `repair-work-context` | M, V |
| A4 no resume of a resolved conflict; orphan claim | ADR-042 R-12 (base check, claim with nothing published is settled); ADR-004; `base-merge` is a journalled link of the ADR-020 chain | a human-resolved merge commit becomes a covered link (a new link type, so an ADR-020 amendment). A model-resolved conflict was out of scope in ADR-041 | `base-merge`, `sentinel`, `sentinel-preflight`, `sentinel-smoke.sh` | M |
| A4b conflict on generated files | T-3, T-4 | `package-build.json`/`plugin.json` are regenerated by the merge step, or the digest leaves the committed mirror (the digest is a `@contract`: fresh Codex cache version per change) | `marketplace-install`, `marketplace-installer`, `independent-epic-package`, `gen-codex-shipyard`, `base-merge` | M |
| A5 Claude repair signing lacks `expectedTree` | **Borne out**: executor path passes `expectedTree` (`S/claude-delivery-host.cjs:949-961`), repair path `finalizedRepair` (`:828-848`) does not; finalizer compares only when given (`S/delivery-commit-finalizer.cjs:319-320`); ADR-020 "finalizes only on pass" (E17) | none; the fix tightens | `claude-delivery-host`, `delivery-commit-finalizer` | M |

#### B. Comment policy

| Item | Keep | Tests | Gen/pinned |
|---|---|---|---|
| B1 executor not told | ADR-040 forbids weakening the policy; state the rule, do not relax the gate. Claude prompts mention comments (`workflows/executors.mjs:351`, `fix-round.mjs:382`); no matching phrase in `S/codex-delivery-host.cjs`. Whether the generated Codex executor agent loads `delivery-rules/SKILL.md` was not checked (E18). | `codex-delivery-host`, `workflows-args`, `gen-codex-shipyard` | M, V |
| B2 Markdown heading in a heredoc read as comment | Parsing fix only; net-new free comments still block (ADR-020); target-repo marker list unchanged. No heredoc case exists in `T/comment-policy.test.cjs` (E18). | `comment-policy`, `publish-gate`, `pre-push-gate` | M |

#### C. Verification and sandbox

| Item | Keep | Amend if | Tests | Gen/pinned |
|---|---|---|---|---|
| C1 subset or unknown command runs sandboxed silently | **Borne out**: an entry must be a prefix of the command, a host entry must match exactly, otherwise `profile: 'sandbox'` (`S/host-verification.cjs:191-203`). ADR-020 "only commands that match a project allow-list" (E16) | refusing unmatched commands changes admission for every target that relies on the sandbox default, and ADR-041 put "preflight of plan commands" out of scope. PROBLEM Must asks to refuse or re-profile before the executor | `host-verification`, `pipeline-config`, `graph-validator-smoke.sh` (via `inspectPlan` in `validate-graph.cjs:39`), `phase-repair` | M |
| C2 sandboxed command leaves a file out of scope | ADR-042 R-8 tree check; conveyor scratch has one exported definition (ADR-020); no `.gitignore` or `info/exclude` writes | the check ignores new files, which weakens it | `command-runner`, `host-verification`, `scope-extension` | M |
| C3 caches, ports, sockets, signing agent, host state dir | T-13; ADR-040 R-16 records name and presence, never a value; kept output and archive authority stay denied (ADR-042 R-15) | signing-agent or state-dir access (no decision permits it); any default grant | `executor-sandbox`, `claude-runtime-host`, `codex-runtime-host`, `host-verification` | M, V |
| C4 launch variables reach tests | T-12; `tests/unit/run.sh` already unsets four runtime variables | none; narrowing only | `launch-environment`, `test-hermeticity`, `host-verification` | M |
| C5 plan misses | D-9; ADR-040 R-13 limits added files to three, unowned and unprotected | a new planner or gate mechanism not named in an ADR (R-10) | `validate-graph` smoke, `phase-repair`, `plan-delivery` | M |

#### D. Transient provider errors

- D1. Keep T-9, `DUPLICATE_DISPATCH_ID` (`S/dispatch-boundary.cjs:2705-2718`), PROBLEM "no provider switching". A retry is bounded, uses the same model and effort, a new dispatch id and its own receipt, and keeps the failed attempt on record. Today any `turn.failed`/`error` record becomes `RUNTIME_EVIDENCE_INVALID` with the provider text (`S/codex-runtime-host.cjs:276-283`), and CI repair treats that code as `rejected` (`S/codex-delivery-host.cjs:5127-5129`); a separate transient class must keep the fail-closed rejection for real evidence faults. ADR-014 has no retry rule, so the retry bound is a new decision. Reusing a sealed research line in `tests/live/live-round.sh` must not weaken D-12 (receipts bound to version and tree). Tests: `codex-runtime-host` (several cases expect `RUNTIME_EVIDENCE_INVALID`), `claude-runtime-host`, `dispatch-boundary`, `claude-investigation-host`, `investigation-research`, `release-gate`. Gen/pinned: M, V (`codex-runtime-host`, `dispatch-boundary`). (E20, E21) Confidence: high.

#### E. Planning gate

- E1. Keep: ADR-040 no weakening of the plan checker; `blocker` and `warning` findings stop. `parseCheckerResult` already lets `pass` carry `info` findings only (`S/checker-result.cjs:46`), and accepts `issues_found` with info only (`:47`). `commands/decompose.md:310-315` and `S/codex-planning-context-host.cjs:206-208` require `pass`; revision cycles are capped at 3 (`decompose.md:528`). Treating info-only `issues_found` as pass, or telling the checker to answer `pass`, stays inside the parser's definition; accepting `warning` would not. The sealed record keeps `original_output` and `verdict`, so a normalised status must not rewrite what the checker said. GSD tool denial in the host sandbox is not verified here. Tests: `claude-decompose-host`, `codex-decompose-host`, `codex-planning-context-host`, `checker-binding-handoff`, `decompose-dispatch-wait-contract`, `planning-result-sealer`. Gen/pinned: M. (E22) Confidence: high.

#### F. Multi-repository phases

- F1. Keep: `--restricted`, `--setting-sources ''`, `--strict-mcp-config`, `--permission-prompts none` (`S/claude-runtime-host.cjs:857-866`); `blockReadsOutsideWorkingDirectories`; no new prompt during a run. Precedent for a second read root: `omittedPlanAccess` adds `permissions.additionalDirectories` and denies Edit, Write and sandbox writes there (`S/claude-role-host.cjs:1358-1372`). `delivery.repo` is an `owner/name` slug that needs a local checkout (`S/validate-graph.cjs:245,286`; ADR-010). Cross-repository safeguards are not weakened (ADR-036). Needs an ADR decision: read-only access at a pinned ref, recorded SHA, refusal before launch on a missing declaration, and where the declaration lives at research time (before any PLAN has `delivery.repo`). Codex parity is required (T-1). Tests: `claude-decompose-host`, `codex-decompose-host`, `codex-planning-context-host`, `claude-runtime-host`, `repo-resolve`, `subject-contract`. Gen/pinned: M, V (`claude-runtime-host`). (E23) Confidence: high (code), medium (design limits).

#### G. Sentinel role

- G1. ADR-042 lists "Network access for the sentinel role, and any default widening of the executor sandbox" as out of scope. Giving access amends it and touches P-1; removing the path keeps it. Keep: ADR-038 exact-head verification before merge or repair; guard authority and receipts; `deliver.md` states the sentinel loop is the contract in `references/pr-sentinel.md` and merges run in the main loop. If "remove the path" means removing the role itself, its rows leave both ADR-014 grids, which changes the policy version and hash (T-9, inferred), and the `sonnet-low` pair in the Claude pair receipts uses that role. The INV-027 risk note prefers host-collected data over network access for a role that reads PR text. Tests: `sentinel`, `sentinel-preflight`, `model-policy`, `claude-pair-receipts`, `claude-role-host`, `deliver-dispatch`, `sentinel-smoke.sh`. Gen/pinned: M, V. (E14, E24) Confidence: high for the decisions; the denial itself is system-state's to verify.

#### H. Planning state

| Item | Keep | Tests | Gen/pinned |
|---|---|---|---|
| H1 requirements stay `Pending` | ADR-013: statuses derive from phase evidence; ADR-042 R-13 and the invariant "never loses a checked box or a Complete status" (`S/gsd-sync.cjs:834`). the row builder yields `Pending` only when no phase evidence maps to the requirement (`:769`), so check the phase mapping first (E25) | `planning-artifacts` and whichever cover `gsd-sync` (confirm), `validate-graph` smoke | M |
| H2 fresh worktree "no observation" | ADR-013 local-only synchronizer; it makes no GitHub call, so it cannot create an observation itself | `state-sync-listing`, `sentinel-preflight` | M |
| H3 sync dirties `.planning/`, preflight refuses | ADR-013: never commits. Preflight already tolerates unstaged drift equal to the sync's own output (`S/sentinel-preflight.cjs:189-222`), so reproduce before changing; anything unproven still refuses (E26) | `sentinel-preflight` | M |
| H4 stale graph used when new one is invalid | ADR-004 D2; `plan:post` gate fails closed on an invalid graph (`CLAUDE.md`) | `graph-validator-smoke.sh`, `plan-delivery` | M, capability copy |
| H5 stale stop-gate snapshot | D-14: never reproduced, so reproduce first; the stop gate must not become easier to pass | `stop-gate`, `stop-gate-installed`, `claude-hook-smoke.sh` | M |

#### I. Review results

| Item | Keep / limit | Tests | Gen/pinned |
|---|---|---|---|
| I1 128-finding cap | only unmet criteria classified `new` are passed to `fitFindings`; it displaces unsuppressed warnings only and keeps one blocking finding (`S/code-review-core.cjs:276-285,527-532`); ADR-042 R-1, R-2; the 128 bound also applies in `role-artifact.cjs` and the reference (E27) | `code-review-core`, `judgment-artifacts` | M, V |
| I2 `warnings_dropped` shown nowhere | Display only; public text follows P-8 | `phase-code-review-publish`, `code-review-core` | M |
| I3 epic PR not targeting integration gets no review but integrator narrows | ADR-042 R-4 and PROBLEM "never passes less than it states": `acceptanceSweep` narrows on config and `criterion_gate` alone (`S/claude-role-host.cjs:571-576`) while review is skipped by target (`:604-608`). Fix by widening the sweep, not by weakening. Codex path not checked | `claude-role-host`, `claude-integrator-parts`, `codex-integrator-parts`, `architecture-target` | M, V, R only if the reference changes |
| I4 `JUDGMENT_OUTCOME_MISMATCH` on carried criterion blocker with claimed pass | Host must still never accept `pass` without all verdicts (ADR-042 R-1); the override rule is `code-review-core.cjs:547-549` | `code-review-core`, `code-review-parts` | M, V |
| I5 packet over ceiling omits plan bodies | ADR-041 R-8: omission accepted only with verified digest; over bound after omission is refused **before** launch on both runtimes | `role-artifact-omitted-plans`, `claude-role-host`, `codex-code-review-context` | M, V |
| I6 example decision id blocks arch-review | ADR-041 R-9: an id written as code is reported unresolved; a plain reference to a missing record still refuses. So plain-text examples refuse **by decision**; changing that amends R-9 | `codex-arch-review-context`, `claude-role-host`, `adr-ingest` | M, V |
| I7 fallback fix-ticket title keeps list marker | Cosmetic; a change to sealed title text can change identities (identity is host-computed, ADR-032) | `code-review-core`, `phase-repair` | M, V |
| I8 operator name public | **Not borne out for status and comment**: `extensionLine` omits it (`S/phase-code-review.cjs:319-326`, header at `:440-442`), delivered by commit `f3d3d39cd`, in tags v1.5.0 to v1.7.0 (E28). Residue: the hygiene pre-check at `:682-686` still builds a line with the name and can refuse `extend` for text never published; `extend` prints it locally (`:689-690`); the reviewer receives it in `review_extension` (`references/code-review.md:33`), and whether it can echo into posted finding text is **unverified** | `phase-code-review-publish`, `phase-code-review` | M; R only if the reference changes |
| I9 CI failure text truncated | ADR-041 R-6, R-7: bounded excerpt, redacted, labelled as data, raw output never copied to a public surface | `repair-feedback-budgets`, `repair-work-context` | M |

Related: ADR-035 and ADR-040 R-5, R-6, R-20 fix round limits (3, up to 5 extended, 8 complete finals, 32 lineage). No item may change them without an amendment.

#### J. Shared CI hold and cascade

| Item | Keep | Amend if | Tests |
|---|---|---|---|
| J1 liveness window, two "open repair" rules, hint without `--graph`, legacy owner binding | ADR-040 R-14, R-15 (one repair per shared cause, within `max_attempts`); ADR-041 R-11 (printed epic-PR command succeeds); ADR-036/038 owner lease fencing | legacy phases publish without an owner binding (weakens ADR-036); the two-rules and legacy-ownership points were deferred, not rejected, by ADR-041 | `phase-repair`, `epic-coordinator`, `epic-admission`, `refusal-hints`, `front` |
| J2 cascade retarget false `FAILED` | ADR-004: report success only from positive live evidence | none | `sentinel`, `sentinel-smoke.sh`, `review-cascade-contract` |
| J3 host base repair cannot resolve a real conflict | ADR-041 out of scope "model-resolved merge conflicts"; ADR-039/020 as in A4; a person resolves and the conveyor must then adopt the result | host or model resolves conflicts (new decision) | `base-merge`, `sentinel` |

All J rows: M.

#### K. Install and release tooling

| Item | Keep | Tests | Gen/pinned |
|---|---|---|---|
| K1 `install.lock` removed by path or left behind | Lock ownership is proven, not assumed (`T/lock.test.cjs`); installers write only to selected runtime homes (`CLAUDE.md`) | `marketplace-installer` (host profile), `marketplace-install`, `lock` | M (`scripts/ensure-gsd-core.sh` is packaged) |
| K2 `--launch-marketplace` with `--source` = marketplace root deletes it | Argument shape is validated at `scripts/ensure-gsd-core.sh:325`; README guarded command is pinned by `docs-smoke.sh` | `marketplace-installer`, `docs-smoke.sh` | M |
| K3 model-grid change needs pair evidence, "only CI says so" | ADR-040 R-21: live dispatches, not generatable offline. `T/claude-pair-receipts.test.cjs:283-291` checks `docs/audits/phase58/release-evidence.json` against the current policy and runs in `make test-unit`, so it is visible locally through `test-fast`; it is not in the host verification list (D-8). "Only CI says so" is accurate for a conveyor run whose plans omit it (E29) | `claude-pair-receipts`, `release-gate` | evidence file, P if `runtime-adapters.cjs` changes |

Note: K1, K2 causes were not traced here.

#### L. Tests

- L1 flaky, L2 local-only failures. Keep: no skip or loosened assertion that hides a behaviour (P-2); unit files run in isolated HOME/TMP/XDG/Git config with 4 workers and private process groups (`tests/unit/run.sh`); `test-hermeticity` pins that; no literal `/tmp` in unit tests. `run.sh` does not sanitise `PATH`, so a `codex` on `PATH` can reach the generator test (inferred). ADR-041/042 left flaky tests that do not stop a run out of scope; PROBLEM.md lists them as Nice to have, but several L1 names cover publish, leases and locks, which a delivery run executes. Confidence: medium.

#### M. Hygiene

- M1. ADR-042 excluded removing duplicated helpers and the second Codex verification runner from **that** phase; it is not a standing ban. Keep T-1, T-5: moving a helper into a new module needs an ADR name (ADR-040 R-10) and changes producer source lists. `checkpoint.recovery.unpublished_repairs` has one writer (`S/base-merge.cjs:510`), no production reader, and one assertion (`T/base-merge.test.cjs:2033`) that must change with it. (E30)
- M2. ADR-040 R-1..R-22 and ADR-042 R-5, R-6 govern plan content; "copy constraints into every plan" is a decomposer or Gate 2 rule. Gate 2 tightening applies only to phases with no delivered ticket (ADR-042 R-7 pattern). Confidence: medium.

#### Recorded as already delivered

Not re-verified item by item here (system-state line owns it). Spot checks agree for ADR-042 R-9 (env test, E15) and R-13 (requirements invariant, E25), and for ADR-041 R-12 (public name, E28).

### 4. Seeds for CONSTRAINTS

1. Fresh evidence or a proven identical patch for every new head; no relaxed head, base, receipt, scope, plan-digest or comment gate.
2. Every new mechanism is named by the INV-028 ADR (ADR-040 R-10).
3. ADR amendments that are candidates, each an operator choice: ADR-020 (covered-commit chain, for A1/A4), ADR-014 or a new rule (D1 retry bound), ADR-041/042 (F1 read root, C1 refusal, G1 sentinel, I6).
4. Both runtimes, regenerated mirror, no hand edits under `plugins/shipyard`.
5. Tickets that touch producer files are batched into as few releases as possible; open epics finish or park before upgrading (T-5..T-7, D-13).
6. Tickets in this repository name verification commands that match `.planning/config.json` exactly, or accept the sandbox profile knowingly (D-8).
7. The installed plugin delivers these fixes: run-stopping defects stay live until the first release is installed (D-11).
8. Group A/C/D/E/G items are reproduced by a test before being changed where the cause is inferred (D-14).

### 5. Uncertainties

- May A1/A4 extend the covered-commit chain (amend, human-resolved merge), or must they rerun verification and reseal? — owner: repository operator
- Should C1 refuse an unmatched plan command, or re-profile it, given targets that rely on the sandbox default? — owner: repository operator
- G1: grant access (amends ADR-042 out of scope) or remove the role path (changes the ADR-014 grid and pair receipts)? — owner: repository operator
- D1: how many retries, and which provider errors count as transient on each runtime? — owner: repository operator; next check: capture the native error record for a capacity failure
- F1: where is the second repository declared before PLAN files exist? — owner: repository operator
- I8: close as delivered, or also remove the leftover pre-check and keep the name from the reviewer? — owner: repository operator
- Which unit files cover `gsd-sync.cjs`, cascade retarget and the install lock? — owner: system-state line; next check: search `tests/unit` and `tests/smoke` for the script names
- Do the sealed code-review verdicts also go stale when a T-6 source file changes, or only in-flight launches? — owner: system-state line; next check: read `role-artifact.cjs` consumers of `preflightPins` and `sourceFiles`
- Is `tag.gpgsign` relied on for the "signed tag" in `PROJECT.md`? — owner: repository operator

Not verified and labelled as assumption: whether E1's GSD tool denial, group G's sandbox denial, L1/L2 failures and K1/K2 behaviour occur as described.

## Unknowns

- Where exactly a fix round loses work after a base change (A3).
- Record order in the capacity stream (D1).
- Which plan-checker tools are denied in the host sandbox (E1).
- Whether a read root outside the worktree works and stays read-only on both runtimes (F1).
- Heredoc deletion by `comment-policy.cjs clean` (B2), marketplace removal (K2), cascade `FAILED` (J2), stop-gate snapshot (H5), flaky and local-only tests (L1, L2).
