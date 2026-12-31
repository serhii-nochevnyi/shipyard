# Phase 61 integration evidence

**Verdict: passed.** There are no blocking findings, four informational observations and one note on verification limits.

- Head `4675468059b3ea8dae06419b097367e510c6c0ae`, tree `f82a94c4605500ab3372e17cbd8fe6a4dd86a4fb`
- Base `origin/main` at `ca9e0c2a1d5cd30f4a75ba16783eebdb7092892a`, tree `9ffa8d3d080170091e2c9a31725b41b7c3adf642`
- Checked with `git rev-parse HEAD <head>^{tree} <base>^{tree} origin/main` and `git merge-base`. All values match the packet. `git status --short` was empty at the start and at the end of the review.

The packet has no `acceptance_sweep` field, so the full sweep applied. All production diffs were read with `git diff <base>...<head> -- <path>`.

## 1. Cross-ticket coherence

| Seam | Result | Evidence |
|---|---|---|
| Gate 2 value to review hosts (T-61-02, T-61-07) | Coherent. Gate 2 writes `epics.<phase>.criterion_gate`. One shared `criterionGateContext` reads it for both runtimes, only for a fully merged ticket set and only when the value is `true`. | `validate-graph.cjs:659`; `claude-role-host.cjs:564-569`; `codex-code-review-context.cjs:179` |
| Live result to replay (T-61-04, T-61-05, T-61-07) | Coherent by reading. Both hosts and replay spread `core.criterionOptions(...)` from the sealed role context into the same `normalizeFinal`. | `claude-role-host.cjs:1297-1301`; `codex-code-review-context.cjs:466-470`; `role-artifact.cjs:3206-3207` |
| Carried-line mapping | Coherent. The Claude host leaves criterion plan files out of its mapping diff. The Codex host and replay use the product paths only. | `claude-role-host.cjs:641-646`; `role-artifact.cjs` `authenticateCarriedCodeReviewFindings` |
| Maximum of 400 | One constant, `CRITERIA_MAX`, is used by Gate 2, the normalizer, the sealer, the prompts and the comment. | `validate-graph.cjs:713`; `code-review-core.cjs`; `role-artifact.cjs:2902` |
| Unmet criterion to repair to Gate 2 (T-61-01, T-61-03, T-61-04, T-61-06) | Coherent. The host finding carries a complete fix ticket. The repair plan writes one criterion that cites every requirement id, which the Gate 2 citation rule needs. | `code-review-core.cjs:265`; `phase-repair.cjs:428`; `validate-graph.cjs:706` |
| Report mode, then hold | Coherent. A complete report-mode review with open criteria is not current in hold mode, so a review is owed. The existing round logic supports a delta round on the same head. | `phase-code-review.cjs:155`, `:214-220`; `code-review-core.cjs` `nextRound` |
| Enrolled Codex epic path | `epic-runtime.cjs` is not in the change list. `reviewAggregate` needs `pass`, zero blocking and a complete review, which report-mode criteria do not change. | `epic-runtime.cjs:896-920` |
| Review gate to integrator sweep (T-61-08) | Coherent. `cross-ticket` needs a valid config, `epic-stacked` and `criterion_gate: true`; anything else is `full`. | `claude-role-host.cjs:572-576`; `references/integrator.md` step 3 |
| Kept output denial (T-61-10, T-61-11) | Coherent. Claude tool rules, the Claude sandbox and the single Codex launcher all use `keptOutputDenyPath`. Duplicate paths are normalized. | `claude-runtime-host.cjs:818-838`; `codex-runtime-host.cjs:1418` |
| Cloud policy evidence (T-61-12) | The launcher writes `cloud_policy` only with a grant. The adapter accepts only `not-detectable`, and only with a grant. | `codex-runtime-host.cjs:1333`, `:1531`; `codex-dispatch-adapter.cjs:159-162` |
| Installed gate copies | Gate 2 now loads `code-review-core.cjs` and `gsd-sync.cjs`. The Codex installer copies every `scripts/*.cjs` file next to the validator, and the header of the Claude capability installer says it stages the whole script set. | `scripts/install-shipyard-codex.sh` capability staging; `scripts/install-shipyard-capability.sh:9-15` |

No contradictory pattern or dead seam was found.

## 2. Architecture conformance

- ADR-042 R-1 to R-4: the verdict words, the hold and report split, the live-check listing and the reach of the gate match the code above.
- R-5 to R-7: Gate 2 refuses missing criteria, uncited requirements and ROADMAP requirements in no plan. It does so only for phases whose value is `true` (`validate-graph.cjs:702`, `:706`, `:738`).
- R-15 to R-18: redaction, denial, cloud policy, README text and the dated ADR-041 note are present. The original R-4 line is unchanged; the diff only adds a line.

## 3. Acceptance sweep

| Ticket | Result | Basis |
|---|---|---|
| T-61-01 | Met | `criterionOf` and `oneLine` read; repair tests pass |
| T-61-02 | Met | Stamp order, commit notice, maximum and warning read; Gate 2 unit tests pass |
| T-61-03 | Met | Three refusals, token match and planner wording read; Gate 2 and repair tests pass |
| T-61-04 | Met | Normalizer read in full; core and part tests pass. See I2 and I3 |
| T-61-05 | Met by reading | Replay, projections, shape checks and reference text read. The sealer test file did not finish cleanly here in two runs (I5) |
| T-61-06 | Met | Status, comment and gate code read; the selected publication, status and aggregate cases pass |
| T-61-07 | Met | Packet, schema, prompt and validation read on both runtimes; host criterion cases pass |
| T-61-08 | Met | Field, reference and protocol document read; both integrator test files pass |
| T-61-09 | Met | Patterns read; redaction tests pass, including timing; ten listed shapes and four keep cases probed directly |
| T-61-10 | Met | Five tool rules added and the sandbox rules kept; the Claude runtime host test file passed |
| T-61-11 | Met by reading | Default protected path and new cases read. The test file had 123 passes and 1 failure here (I5) |
| T-61-12 | Met by reading | Refusal, warning, evidence and adapter rule read; the audit file has the required facts and no machine path or account |
| T-61-13 | Met | README states the four refusals, kept output and the policy limit; ADR note present |
| T-61-14 | Met, except green CI, which is unconfirmed | Manifests report 1.7.0; `git tag -l 'v1.7*'` returned nothing; notes read in full. See I1 and I5 |
| T-61-15 | Met | Fixture and live-prompt changes are under `tests/`; `bash -n tests/live/live-round.sh` passes |
| T-61-16 | Met | `docs/releases/v1.7.0.md:77-83` has the enrolled-path, push and `extend` statements, and the Report mode item is limited to reviews run in report mode |

Packaged copies: every file under `plugins/shipyard/host/plugins/delivery-pipeline` and `plugins/shipyard/host/capabilities` was compared by Git blob id with its source at the head. No difference was found.

## 4. Untraced mechanisms

New fields, constants and options (`criterion_gate`, `criteria_at`, `code_review_mode`, `criteria`, `criteria_gaps`, `warnings_dropped`, `acceptance_sweep`, `cloud_policy`, `writeWarning`) are each named by a requirement, an ADR decision or a ticket contract. No untraced module, state file, command or config key was found.

## 5. Findings

### I1: release note on disagreements (informational, T-61-14)
`docs/releases/v1.7.0.md:71-72` tells the operator to push so that a new review is owed. `currentCodeReviewVerdict` compares the digest of the disagreement file with the sealed one (`role-artifact.cjs:3543`, `:3625`). A new or changed file therefore already makes the verdict non-current at the same head. `tests/unit/phase-code-review.test.cjs:1457-1478` covers this. The documented push still works.

### I2: portion review with a carried criterion finding (informational, T-61-04)
A read-only probe of `normalizeFinal` without the gate carried one unmet criterion finding:

- verdict omitted: `needs-fix`, 1 blocking
- claimed `needs-fix`: accepted
- claimed `pass`, with or without a `resolved` disposition: refused, `JUDGMENT_OUTCOME_MISMATCH`

The verdict field is optional, and portions only add coverage before the final review. The worst result is a lost portion launch. A later change could extend the override to carried criterion findings, or state the rule for ungated inputs in the reference.

### I3: list marker in fallback titles (informational, T-61-04)
The probe produced the title `- beta holds`. This is cosmetic.

### I4: test change outside the ticket contracts (informational)
`tests/unit/marketplace-install.test.cjs:180` rounds a timestamp before comparing it. No product effect.

### I5: verification limits (note)
See the next section.

## 6. Commands run

### Passed
- `node --test` on `code-review-core`, `frontmatter`, `command-runner`, `code-review-parts`: 176 tests, 163 passed, 0 failed, 13 skipped. The skipped ones need a real OS sandbox, which cannot be nested here.
- `node --test` on `gate2-inputs-contract`, `phase-repair`, `judgment-contract`, `integrator-reference`, `release-metadata`: 197 passed.
- `node --test` on `claude-integrator-parts`, `codex-integrator-parts`: 56 passed.
- Criterion and disagreement cases of `phase-code-review-publish` and `phase-code-review`: 15 passed.
- Criterion cases of `codex-code-review-context`: 13 passed. The combined run with `claude-role-host` and `role-artifact` had 27 passes, and its one failure was the `role-artifact` file.
- Aggregate cases of `epic-coordinator`: 16 passed.
- `host-verification`, `pdf-review-prompt-contract`, `check-state`, `launch-environment`: 96 passed, 2 skipped.
- `node scripts/refresh-runtime-digests.cjs --check .`: exit 0.

In the groups that had a file-level failure, only the files listed below failed. The others passed: `marketplace-install`, `claude-runtime-host`, `gsd-sync-gate`, `rc55-exact-plan-paths`, `validate-graph-epic-jira`, `independent-phase-graph`, `complexity-rule-contract`, `decision-reference-contract`, `review-cascade-contract`, `commit-rule-contract`, `prompt-hygiene`, `pr-hygiene` and `adr-bootstrap`.

### Checks that did not finish cleanly
- `role-artifact`: the file failed in two runs, after about 1068 s and 980 s, with the same output. It shows EPERM on the main checkout's `tickets.json` and on the host state directory. The failing cases are not listed, so that every failure has this cause is an assumption.
- `codex-dispatch-adapter`: the file failed, with EPERM on the main checkout's `tickets.json`. The result of its two new cases was not confirmed separately.
- `codex-runtime-host`: 123 passed, 1 failed: `launchAgent sends dynamic selection through the adapter boundary`. The phase does not change that test. The cause was not established.
- `gsd-sync`: the file failed; one case was refused `mkdir` for a `home` directory in the worktree. Whether other cases failed was not established.
- `source-contract`: the file failed and the failing case was not identified. The release notes report one sandbox-denied case in the same test.
- `tests/smoke/docs-smoke.sh` and `tests/smoke/graph-validator-smoke.sh`: could not complete because the sandbox denies temporary files for here-documents. Nine of the README statements that the docs smoke test asserts were checked directly and are present.
- Reading the saved failure details and the GitHub check results needed an approval that was not available. CI at this head is therefore **unknown**. Next check: confirm that `test-fast` is green at `4675468059b3ea8dae06419b097367e510c6c0ae` before merge.

No live Claude Code or Codex round and no Linux run was made.