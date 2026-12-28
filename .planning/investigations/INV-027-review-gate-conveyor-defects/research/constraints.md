# INV-027 research line: constraints

- Source revision: `83e5a7e106df8b2b4fce320911b68a4e4a254510` (`git rev-parse HEAD`).
  `git diff --stat 64b036844 83e5a7e10` lists 7 files, all under the INV-027 directory, so product code equals release v1.5.0.
- Policy hash: `eea84ef773fd055915d415d2775c5043c8605111f964ea0ff8ad5ef4a55973b6`. Policy signals: `{}`.
- `$S` = `plugins/delivery-pipeline/scripts`. `$A` = `.planning/architecture`.
- Nothing was run beyond reads: no tests, no delivery, no live round, no GitHub calls.

**Evidence notation.** `path:lines` means the file was read at those lines with the Read tool, or matched with the Grep tool, in this session. Shell commands are quoted in full. "Inference" marks a conclusion that no command proves.

**Blocked commands.** Three chained Bash commands were denied because the session has no approval surface: two `sed -n` ADR excerpts, and one `ls` of tests with the CI scope action. They were not rerun. The same files were read with Read, Grep and Glob.

**Not read.** `$A` ADR-001, 002, 008, 015, 016, 019, 021, 023, 024, 025, 037 were not read, or only their headings were seen. A constraint hidden in them is not excluded.

---

## 1. Locked decisions

### 1.1 Decisions that bind, and whether INV-027 has to amend them

| Source | What binds | Items touched | Amend? | Confidence |
|---|---|---|---|---|
| ADR-004 D1 (`$A/ADR-004…:68-74`) | One ownership matcher for Gate 2 overlap, scope gate and base merge. Base merge resolves mechanically only on a certain answer. Unordered tickets with intersecting paths are an error. | base-merge-repair, publish-after-parent-merge, phase split | No | High |
| ADR-004 D2, D3, D5 (`:75-92`) | A corrupt config permits no mutation. Readiness needs positive evidence. Locks prove ownership. | autonomy items | No | High |
| ADR-013 §1-3 (`$A/ADR-013…:22-68`) | Shipyard is the execution authority and GSD files are a read model. No workflow independently edits generated execution fields. The synchronizer never commits or calls GitHub. Generated files carry a marker and fingerprint. A conflicting non-generated file is a hard error. | gsd-sync-rewrite | No, if the fix is inside the derivation | High |
| ADR-014 §4 and the 2026-10-29 amendment (`$A/ADR-014…:119-143, 203-212`) | Every routed launch is resolve, validate, launch, receipt, record. Only one policy version is active. | any new launch, retry or relaunch | No, unless the role grid changes | High |
| ADR-017 (`$A/ADR-017…:43-63`) | Gate releases on a live round. Sentinel preflight runs and commits state-sync or refuses. Branch names are stored in the graph. Ticket and PR match on exact head branch plus recorded PR number. Target PRs carry no ticket, phase, ADR or plan identifiers. | gsd-sync-rewrite, branch-rename, any new PR text | No | High |
| ADR-020 (`$A/ADR-020…:28-30, 35, 59`) | Host verification runs plan-declared, allow-listed commands as argv with timeouts and bounded output. The agent sandbox is not widened. The receipt shape does not change. The merge gate refuses a head with any commit that is not a verified receipt, journalled base merge or declared remedy commit. One scratch-file definition, no `.gitignore` or `info/exclude` writes. | verifier-writes, lease-after-commit, plan-commands | Possibly (verifier-writes) | High. See drift note U-7 |
| ADR-022 (`$A/ADR-022…:33`) | The integrator keeps judging the full combined phase diff as the architectural interaction check. | narrowing the integrator acceptance sweep | No for the sweep alone. Narrowing the diff scope would conflict | High |
| ADR-030 L-2, L-6, L-9 (`$A/ADR-030…:27-34`) | A disagreeing environment value is a named refusal. Preflight runs before any state is created. One subject identity function. Old sealed subjects still verify. | env handling, new preflights, new contracts | No | High |
| ADR-032 (`$A/ADR-032…:30-35, 37, 39-41, 67`) | Only BLOCKER findings block. Every BLOCKER cites a file, a line and a failure scenario. Finding identity is host-computed. A push re-owes the review. The guarantee is visible, not enforced against a human merge. The exit is `report` mode, with no waiver store. Final coverage includes acceptance and fails closed. | ac-verdicts, ac-across-reviews | **Yes** if `not met` blocks without a line (see T-6) | High |
| ADR-033 R-5, R-6 (`$A/ADR-033…`) | Old review contracts keep working and unknown versions are refused. `plugins/shipyard/` is excluded from every review diff. | ac-across-reviews | No | High |
| ADR-035 R-3, R-6, R-7 (`$A/ADR-035…:28, 31-32`) | Extension record is per PR, head and base. An extended round is always a delta and its findings go to a human. | ac-across-reviews | No | High |
| ADR-036 (`$A/ADR-036…`, Decision) | Fenced owner epoch per epic. A recoverable handoff is persisted before a managed merge. A successful command or stale projection alone cannot advance. An outstanding claim is reconciled before retry. | base-merge-repair, lease-after-commit, publish-after-parent-merge | No | High |
| ADR-038 (`$A/ADR-038…`, Decision) | After interruption require prior-owner and local-effect quiescence, retry only when known safe, expose uncertainty as a typed hold. Keep exact-head approvals. Enrollment stays opt-in. | lease-after-commit, autonomy items | No | High |
| ADR-039, **status `proposed`** (`$A/ADR-039…`) but implemented (`$S/epic-admission.cjs:781,1358`; `$S/ticket-worktree.sh:170-182`) | The exact-base publication fence is not relaxed and a sealed attempt is never rebound. No force push. A stale never-pushed attempt is retired and rerun. | publish-after-parent-merge | Only if the fix rebinds or relaxes the base | Medium (status unclear, U-6) |
| ADR-040 R-3, R-5, R-6, R-9 to R-13, R-20 (`$A/ADR-040…:29-46`) | The executor leaves changes uncommitted and the host commits. Only a `needs-fix` final review spends a round. Eight finals per epic, two `incomplete` per head, then a human. Three reviews judge one head. **A new module, state file, command, config key or contract that no requirement or ADR decision names is a blocker.** ADR decisions carry `R-n` labels. A fix that changes a decision goes to a human. | all review items; every new mechanism | No. The new ADR must name each mechanism | High |
| ADR-040 R-19 (`:45`) | "All reviewer reference edits ship in one release." | two-release split | Scoped to that phase. The cost it avoided still applies (T-2) | Medium |
| ADR-041 R-1 to R-5 (`$A/ADR-041…:26-30`) | Grants are opt-in per `owner/repo`, never from `default`, never for read-only roles, pinned in the allow-list digest. Outbound network stays denied. Sockets only under worktree and run directory. A Codex grant launch refuses if outbound is effectively allowed. | verifier-writes, sentinel-blind, linux-socket-grant, cloud-managed-policy | **Yes** for Linux wording if the code stays; possibly for verifier writes | High |
| ADR-041 R-6, R-7 (`:31-32`) | Failed output is kept in private host files, 1 MiB each, 14 days. It never enters the record or a public surface. Redaction covers missed shapes before any excerpt (at most 2 KiB, labelled as data). | redaction-shapes, kept-output-paths, grant-docs | No | High |
| ADR-041 R-12 (`:36`) | Public review status and comment do not name the operator. | new public review text | No | High |
| ADR-041 Out of scope (`:48-56`) | Deferred, not forbidden: plan-command preflight, launch variables reaching tests, the second Codex verification runner, flaky tests, decomposition misses, base-merge repair (former R-10). | several INV-027 items | The new ADR takes them in | High |

ADR-014's text still lists superseded model ids (`:38-52, 79-97`). The operating grid is policy `adr-014.v10` as summarised in `CLAUDE.md:91-97` (inference: ADR-014's body was not rewritten after ADR-024 and ADR-040).

### 1.2 Product constraints from PROBLEM.md (operator, confidence High)

Source: `PROBLEM.md`, sha256 `3f2218cb…01d2`, as embedded in the authenticated context packet.

- P-1 No default widening of sandbox access.
- P-2 No new approval prompts during a run.
- P-3 No provider switching and no automatic tuning.
- P-4 At most 15 tickets per phase. Two phases ordered by priority, each with its own release.
- P-5 Delivery needs no manual git, publish or planning-state repair for the six listed cases.

---

## 2. Hard technical constraints

### Review contract

- **T-1 The host derives the verdict.** `pass`, `needs-fix` or `incomplete` follows from completeness and blocking findings, and a differing claimed verdict is refused (`$S/code-review-core.cjs:408-410`). The contract id is `shipyard.phase-code-review.v1` (`:5`). Confidence High.
- **T-2 Editing `references/code-review.md` resets sealed verdicts.** The reference digest is part of the contract digest and reuse key (`$S/code-review-core.cjs:69,697`), and the sealer recomputes it (`$S/role-artifact.cjs:3013-3014, 3140-3165`). ADR-035 R-8 accepted one such reset. ADR-040 consequences (`:54`) require active runs to be finished or parked before the upgrade. Two releases that each edit the reference reset twice. Confidence High.
- **T-3 Size bounds.** Confidence High.
  - Result at most 128 KiB (`$S/code-review-core.cjs:15-16`; `$S/claude-role-host.cjs:38,1123`).
  - `evidence_markdown` at most 96 KiB (`references/code-review.md:118`).
  - Part answer at most 32 KiB (`core:13`).
  - At most 128 findings and 128 dispositions (`core:306,355,395`).
  - Review packet at most 262,144 tokens (`claude-role-host.cjs:40`; `$S/codex-code-review-context.cjs:205,209-211`).
  - Per-criterion verdicts with evidence must fit these. The criterion count of a 15-ticket phase was not measured (U-9).
- **T-4 Budgets that a new refusal can exhaust.** Lineage 32, portions 24, finals 8, incomplete-on-head 2 (`core:6-11, 480-485`). If a missing criterion verdict yields `incomplete`, two such answers stop all further review of that head. Only a part-format refusal is retried, once (`core:51-52, 261`). Confidence High.
- **T-5 Criteria must survive parts and deltas.** A part reviewer reads only its paths and the final reviewer reads part results (`references/code-review.md:182-194`). Later rounds review only the fix delta (`core:461`). Large packets omit plan bodies and the reviewer reads the file by digest (ADR-041 R-8; `$S/context-packet.cjs:493`). Confidence High.
- **T-6 `not met` cannot simply be a BLOCKER finding.** A BLOCKER without `path`, `line`, `failure_scenario` and a complete `fix_ticket` is demoted to WARNING (`core:342-343`), and ADR-032 requires the file and line. A criterion that was never implemented has no line to cite. The design needs a separate blocking channel or an amendment. Confidence High.
- **T-7 Acceptance text is parsed from two places only.** List items under `## Acceptance criteria` and in `<success_criteria>` blocks (`$S/frontmatter.cjs:330-336`). Criteria in `Goal` are not seen. Consumers: both review hosts (`claude-role-host.cjs:308-309,634`; `codex-code-review-context.cjs:176-182`) and `$S/jira-export.cjs:250,356`. `$S/phase-repair.cjs:443` writes a generic criterion into repair plans, so a stricter vacuity check must accept or change what it generates. Confidence High for the code; the last clause is inference.
- **T-8 Additive fields have precedent; unknown values are refused.** ADR-040 R-12 added a sealed finding field under the existing contract id, as phase 54 did with `review_extension`. ADR-041 R-5 added an optional record field omitted when unused. Some shapes are exact-key checked (`core:64`), and config entries with unknown fields are refused (`$S/pipeline-config.cjs:478,517`). ADR-040's "no new contract id" (`:65`) was scoped to that ADR. Confidence High.

### Verification and sandbox

- **T-9 Verification must not change what it verifies.** A command passes only when the scoped tree digest is identical before and after (`$S/host-verification.cjs:327-344`). The digest refuses any out-of-scope path reported by `git status --untracked-files=all` (`$S/delivery-commit-finalizer.cjs:99-119, 490-493`). Ignored files are outside that status, so writes to ignored paths are not detected (inference from the status flags). Any wider write access has to keep this invariant or replace it explicitly. Confidence High.
- **T-10 Current write policy.** Confidence High.
  - macOS: deny by default; allow the run temp dir, `/tmp`, `/private/tmp`; deny the worktree and git common dir; re-allow scratch; deny the denied list (`$S/command-runner.cjs:500-515`).
  - Linux: `bwrap --unshare-all`, read-only binds, writable binds for run dir and scratch (`:517-537`).
  - Scratch is only `node_modules/.vite-temp` (`host-verification.cjs:280-295`) and must be a real directory inside a read-only root and outside every denied path (`command-runner.cjs:579-585`).
  - Denied: kept output, state root, `~/.gnupg`, `~/.ssh`, `GNUPGHOME`, `SSH_AUTH_SOCK` (`host-verification.cjs:303-305`; `command-runner.cjs:568-569`).
- **T-11 The observed failures are not confined to one known directory.** The phase 59 run records a denied write below a nested package directory, a temporary directory created inside the worktree, and a test-runner cache (`docs/audits/phase59/acceptance.md:88-97, 113`). A fixed path list may not cover temporary directories (inference). Confidence High for the record.
- **T-12 CI proves only the Linux sandbox.** All jobs are `ubuntu-latest` with bubblewrap and `SHIPYARD_REQUIRE_OS_SANDBOX=1` (`.github/workflows/test.yml:39,59-75,106-121`). macOS rules need profile-text tests plus a real-host run. ADR-041 consequences say the same (`:45`). Confidence High.
- **T-13 Environment is already an allow-list in the v1.5.0 plan verifier.** `PATH`, `LANG`, `LC_ALL` for both profiles, with `HOME` and `TMPDIR` replaced in the sandbox profile (`host-verification.cjs:306,334-335`; `command-runner.cjs:570,597-601,660-666`). `PATH` is also used to resolve executables (`host-verification.cjs:265`), so it cannot just be dropped. The "inherits session variables" item therefore lies elsewhere (a candidate is the second runner at `$S/codex-delivery-host.cjs:627`), or is about `PATH` itself. Not established here (U-5). Confidence High for the allow-list.
- **T-14 Time limits.** Confidence High.
  - Default 600 s (`host-verification.cjs:12,202`).
  - Per-entry `timeout_s` 1 to 3600 (`pipeline-config.cjs:526-528`), runner ceiling 3600 s (`command-runner.cjs:626,661`).
  - Command assignment at most 16 KiB, output 1 MiB (`host-verification.cjs:11,13`).
  - This repository's `.planning/config.json` sets 600 s on entries that include `tests/unit/codex-delivery-host.test.cjs` (`:124-129, 314-317`).
- **T-15 The plugin-list limit sits inside a second limit.** Each runtime call gets 180 s (`scripts/ensure-gsd-plugin.cjs:15`). `ensure` makes at least a marketplace list and a plugin list (`:66-71`), and may add a marketplace with a git clone (up to 300 s, `:34-35`). The generated SessionStart hook that runs it has a 360 s total (`scripts/package-shipyard-codex.cjs:48-50`). Raising only the 180 s value does not fit a 200 s list in every path (inference). Confidence High for the numbers.
- **T-16 Grant security boundary.** A read grant cannot name the home directory, a whole cache root, a credential path or host-owned paths (`README.md:852-859`; ADR-041 R-3). So the conveyor cannot grant a test access to the host state directory (acceptance entry 6). Executor `allow_write` likewise refuses `~/.ssh`, `~/.gnupg` and state directories (`README.md:815-819`), and no grant reaches `gpg-agent`. Confidence High.
- **T-17 Linux socket grant: decision and code differ in wording.** ADR-041 R-4 says it "is refused with a reason". The code warns, drops the socket part and continues (`$S/executor-sandbox.cjs:240-248`). `README.md:865-868` describes the code's behaviour. Whether a printed omission counts as "refused" is a decision (U-2). Confidence High.
- **T-18 Codex outbound check fails closed.** It probes direct and proxy access and judges effective settings, including managed `requirements.network` (`$S/codex-runtime-host.cjs:1248-1249, 1310-1360`), and refuses with `SANDBOX_OUTBOUND_UNVERIFIED` (`:1383`). Whether cloud-managed policy arrives through that path is not established here (U-8). Confidence High for the code.

### State, recovery and publication

- **T-19 Ownership is fenced.** The default epic lease is 30 minutes and an expired lease refuses (`$S/run-controller.cjs:21,711`). Recovery must go through reconciliation (ADR-036, ADR-038). Confidence High.
- **T-20 A recovery path cannot use a hand commit.** The merge gate requires every commit since base to be covered (ADR-020 `:29`). An unpushed fix commit must be published by the conveyor from its receipt. Confidence High.
- **T-21 Branch names are identity.** They are stored in the graph and used with the recorded PR number for matching (ADR-017 `:49-50`). Merged-ticket records are treated as immutable by state-sync (ADR-020, state-sync bullet). A rename fix has to keep recorded names stable. Confidence High.
- **T-22 Producer changes affect open work.** ADR-041 (`:43`) and ADR-040 (`:54`) say editing review producer files or references makes sealed verdicts owed again. Confidence High.

---

## 3. Delivery constraints

- **D-1 CI gate.** `test.yml` runs on every PR and on pushes to main: 12 unit shards, a "gates and smoke" job (publish gate plus `make test-fast-rest`) and one aggregate `test-fast` result. Node is pinned to 24.15.0. Changes to development artifacts only are skipped through `.github/actions/scope/action.yml`. Whether branch protection requires `test-fast` was not checked (U-10). Confidence High.
- **D-2 Generated package.** `plugins/shipyard/` is built from `plugins/delivery-pipeline/`, `capabilities/delivery-pipeline/` and 8 listed scripts, including `ensure-gsd-plugin.cjs` (`scripts/package-shipyard-codex.cjs:9-23`). It is never hand-edited (`CLAUDE.md:78-84`). `package-build.json` and `.codex-plugin/plugin.json` hold a content digest, so **every** change to a packaged file modifies both (`:51-68`). Confidence High.
- **D-3 Staleness is enforced on the path to main.** Checks are skipped for `epic/` and `ticket/` bases (`package-shipyard-codex.cjs:71-74`; `tests/unit/marketplace-install.test.cjs:127-133`; `tests/unit/gen-codex-shipyard.test.cjs:184-188` skips `epic/` only). `CLAUDE.md:81-84` says a ticket that changes the packaged file set regenerates the mirror. Confidence High.
- **D-4 Expect a serial ticket chain.** Phase 59 plans declared the mirror files and chained tickets linearly (`grep ^depends_on:` over `59-*-PLAN.md`: 01, 02, 04 … 14 each depend on the previous one). Unordered same-phase overlap is a Gate 2 error (`$S/validate-graph.cjs:538-557`; ADR-004 D1). The link between the two is inference. Two phases of up to 15 tickets should be sized for little parallelism.
- **D-5 Digest pin.** Only `claude-dispatch-adapter.cjs` and `runtime-adapters.cjs` are pinned (`tests/unit/runtime-file-digests.json`). Change them only with `make refresh-runtime-digests` and the printed `Runtime-Digest-Refresh:` trailer (`CLAUDE.md:137-138`; `tests/unit/source-contract.test.cjs:1783-1792`). No INV-027 item names either file. The current trailer checker verifies bytes only (`README.md:574-576`), although ADR-017 `:52` speaks of a CI-verified trailer. Confidence High.
- **D-6 Comment policy.** Built-in markers are `@invariant:`, `@security:`, `@contract:` (`$S/comment-policy.cjs:13`). Repositories may add markers and docblock tags by config. Other net-new comments block publication (ADR-020, comment-marker bullet). Confidence High.
- **D-7 Tests and scripts.** A new rule comes with a focused unit or fixture test (`CLAUDE.md:86-89`). Shell scripts keep `set -euo pipefail` (`:132`). A behaviour change must work on both runtimes (`.planning/PROJECT.md:52-54`). Confidence High.
- **D-8 README contract.** Update the README when a supported flow changes (`CLAUDE.md:136`). `tests/smoke/docs-smoke.sh:15-19` fails the README on the whole words `docker`, `container`, `kubernetes`, `k8s`, `dockerfile`, `compose`, `image`, `entrypoint`, which matters for the grant-documentation item. The five commands stay documented (`:33-36`). Confidence High.
- **D-9 Release.** Plugin and capability versions move together (`.planning/PROJECT.md:55-56`; both are 1.5.0). `make release` needs the version to equal `plugin.json`, a clean tree, no existing tag and fresh live receipts for both runtimes at the exact tree (`scripts/release.sh:13-45`). Live rounds need authenticated CLIs, `gh` and `SHIPYARD_LIVE_REPO` (`README.md:580-587`). Two phases mean two of these. Confidence High.
- **D-10 Real-host acceptance.** ADR-041 R-13 froze a command list and ran it from a dogfood install; it was specific to that phase. That run left cache entries failing and the Codex executor not run for lack of a sign-in (`docs/audits/phase59/acceptance.md:3, 111-115`). Reusing the list to prove the verifier fix is the obvious check (inference). Confidence Medium.
- **D-11 Plan commands and the allow-list.** An entry matches by argv prefix, and `host` entries need exact length. A command that matches nothing is still admitted, in the `sandbox` profile with the 600 s default (`host-verification.cjs:188-203`). A new test file that needs the host profile or a longer limit needs its own entry. Confidence High.

---

## 4. Per-item constraint map and files touched

"Mirror" means the file has a generated copy under `plugins/shipyard/host/`, plus the two digest files (D-2). The file lists come from the research contract and reads above. They are not a complete change set.

| Item | Binding constraints | Likely files (mirror unless noted) |
|---|---|---|
| ac-verdicts | T-1 to T-6, T-8; ADR-032, ADR-040 R-10 | `code-review-core.cjs`, `codex-code-review-context.cjs`, `claude-role-host.cjs`, `role-artifact.cjs`, `references/code-review.md`, `references/integrator.md` |
| ac-sources | ADR-013 (REQUIREMENTS is generated), ADR-017 (no identifiers in target PRs) | `commands/decompose.md` |
| ac-vacuous | T-7 | `frontmatter.cjs`, `validate-graph.cjs`, `phase-repair.cjs` |
| ac-across-reviews | T-4, T-5; ADR-041 R-8; ADR-033 R-6 | as ac-verdicts plus `context-packet.cjs`, `phase-code-review.cjs` |
| verifier-writes | P-1, T-9 to T-12; ADR-020, ADR-041 R-2 | `command-runner.cjs`, `host-verification.cjs` |
| verifier-env | T-13 | to be located |
| executor-blocked | ADR-040 R-3, ADR-020, T-16 | `workflows/executors.mjs`, Codex delivery host |
| verification-timeout, full-suite-duration | T-14 | `host-verification.cjs` or project config (not packaged) |
| plan-commands | D-11; ADR-040 R-13 | `phase-repair.cjs`, `commands/decompose.md` |
| acceptance-entry-6 | T-16; target code is outside this repository | none required in Shipyard, unless a new grant kind is chosen (conflicts with ADR-041 R-3) |
| linux-socket-grant | T-17 | ADR text, or `executor-sandbox.cjs` |
| base-merge-repair | ADR-004 D1, ADR-036, T-20 | `base-merge.cjs` |
| publish-after-parent-merge | ADR-039, T-20 | `deliver-dispatch.cjs`, `scope-gate.cjs` |
| lease-after-commit | T-19, T-20 | `run-controller.cjs`, delivery hosts |
| gsd-sync-rewrite | ADR-013, ADR-017 preflight | `gsd-sync.cjs` |
| branch-rename | T-21 | `validate-graph.cjs` |
| comment-policy-unsaid | D-6; ADR-040 R-3 (no project history in prompts) | executor prompt sources |
| sentinel-blind | ADR-014 fixed role; ADR-041 R-1 (no grant to read-only roles); P-1 | host side of `claude-runtime-host.cjs` |
| plugin-list-timeout | T-15 | `scripts/ensure-gsd-plugin.cjs` (packaged), hook timeout in `scripts/package-shipyard-codex.cjs` |
| flaky-dispatch-boundary | Nice to have in PROBLEM unless it stops a run. It is in this repository's verification allow-list (`config.json:125`) | test only, not packaged |
| redaction-shapes | ADR-041 R-7. The redactor also formats command display (`command-runner.cjs:128,151-153`) | `command-runner.cjs` |
| kept-output-paths | ADR-041 R-6 | `claude-runtime-host.cjs`, `codex-delivery-host.cjs`, `codex-decompose-host.cjs`, `codex-agent.cjs` |
| cloud-managed-policy | T-18; ADR-041 R-3 | `codex-runtime-host.cjs` |
| grant-docs | D-8 | `README.md` (not packaged) |

---

## 5. Seeds for CONSTRAINTS

1. Name every new module, state file, command, config key and contract in the new ADR, with `R-n` labels.
2. A missing criterion verdict must not be able to use up the incomplete budget with no way out.
3. `not met` needs a blocking route that does not require a source line, or an explicit ADR-032 amendment.
4. Criterion results fit 128 KiB and survive part, final, delta and omitted-plan reviews.
5. Verification still cannot alter the tree it verifies.
6. No agent or read-only sandbox is widened by default; outbound network stays denied.
7. Recovery adds no hand commit, no force push, no rebinding of a sealed attempt and no retry of an unreconciled effect.
8. Recorded branch names and merged records stay stable.
9. Planning-state repairs happen inside `gsd-sync`, not by editing generated files.
10. Regenerate the mirror with every packaged change; plan the ticket chain for it.
11. Bundle reviewer-reference edits, or state that verdicts are owed again in each release.
12. Each release needs live receipts for both runtimes and active runs finished or parked first.

---

## 6. Uncertainties (candidates for OPEN-QUESTIONS.md)

- [ ] U-1 Does letting host verification write caches and temporary files inside the worktree count as "default widening of sandbox access" (P-1)? The Must criterion requires such commands to pass, so it is either a default rule or an opt-in. — owner: operator
- [ ] U-2 Linux socket grant: restate ADR-041 R-4 as "omitted with a warning", or make the code refuse the run? A hard refusal can stop an unattended run. — owner: operator
- [ ] U-3 Should `not met` block in `code_review: report` mode? The config allows `report` or `hold`, default `hold` (`pipeline-config.cjs:583,1179-1181`), and ADR-040 R-7 still requires a complete review in `report`. — owner: operator
- [ ] U-4 May both releases edit reviewer references, accepting two resets of sealed verdicts? — owner: operator
- [ ] U-5 Which path lets the launching session's variables reach host verification, given the allow-list in T-13? — owner: system-state research
- [ ] U-6 ADR-039 is `proposed` while its mechanism is in the code. Is it accepted and binding? — owner: operator
- [ ] U-7 ADR-020 says only allow-listed commands run; `admit` also runs unmatched commands in the sandbox profile (`host-verification.cjs:188-203`). Which decision changed this was not established. — owner: operator / system-state research
- [ ] U-8 Does cloud-managed Codex policy appear in the app-server managed requirements that the outbound check reads? — owner: system-state research, then operator on a managed account
- [ ] U-9 How many acceptance criteria does a 15-ticket phase carry, and do per-criterion verdicts fit T-3? Next check: count `planAcceptanceCriteria` over the phase 59 plans. — owner: decomposition
- [ ] U-10 Is `test-fast` a required status check on `main`? Next check: `gh api repos/{owner}/{repo}/branches/main/protection`. — owner: operator

---

## 7. Commands used

- `git rev-parse HEAD`: `83e5a7e106df8b2b4fce320911b68a4e4a254510`.
- `git diff --stat 64b036844 83e5a7e10`: 7 files, 188 insertions.
- `git diff --name-only 64b036844 83e5a7e10`: all 7 are under `.planning/investigations/INV-027-review-gate-conveyor-defects/`.
- `ls` of the plugin, `.planning`, docs and CI directories, `wc -c` of planning files, and `cat`/`grep -nE` over `$A`, to locate sources.
- Read, Grep and Glob calls at the paths and lines cited above.
