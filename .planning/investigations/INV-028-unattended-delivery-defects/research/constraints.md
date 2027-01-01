# INV-028 research line: constraints

- Source revision: `55d8c89ae6b2ceb4a125ef4be81d67a7ccd35531` (v1.7.0). Check: `git log --oneline -3`, `git status --porcelain` (only the INV-028 directory is untracked).
- Policy hash: `adb3729614ef4bc6774ac9e895b7a394501f915494a253e81c6dcd4e74d510a2` (context packet). Selection: claude-sonnet-5-6/xhigh. Policy signals: `{}`.
- Reference digests match the packet: `shasum -a 256` on PROBLEM.md (`c323803a…`), RESEARCH-CONTRACT.md (`8471c6b4…`), DECISIONS.md (`03aae742…`).
- Read-only run. No unit or smoke suite, live round or external review was executed. Test names below show what exists, not that it passes.
- Evidence ids `E…` are listed in section 6 with the command that checked each.
- Path shorthand: `S/` = `plugins/delivery-pipeline/scripts/`, `C/` = `plugins/delivery-pipeline/commands/`, `T/` = `tests/unit/`, `A/` = `.planning/architecture/`.
- Confidence: **high** = read in code, ADR or test this run; **medium** = read, but the effect on the item is inferred; **low** = assumption.

## 1. What limits the design most

1. **Group A fixes run into accepted head-binding decisions.** ADR-039 rejected both "relax the base fence" and "merge the live base, then publish". ADR-032 says a review verdict is never carried across a moved head. ADR-040 puts any weakening of head binding, receipts, scope check or comment policy out of scope. ADR-020 refuses a head with commits the conveyor does not cover. A fix must produce fresh evidence on the new head, or prove identity as ADR-020 already does for a base merge (`git patch-id --stable` or identical blobs), or amend an ADR. (E10, E11, E12)
2. **A new module, state file, command, config key or contract that no requirement or ADR decision names is a review BLOCKER** (ADR-040 R-10). Each new mechanism must be written into the INV-028 ADR. (E12)
3. **A D1 retry must be a new dispatch of the same selection.** A reserved dispatch id cannot be replayed (`DUPLICATE_DISPATCH_ID`), and ADR-014 forbids fallback. PROBLEM.md excludes provider switching. (E20)
4. **F1 and G1 are access changes.** ADR-041 R-1 never gives the sandbox grant to read-only roles; ADR-020 and ADR-042 leave wider agent sandboxes and sentinel network access out of scope. Each needs an explicit ADR decision. (E13, E14, E23)
5. **Almost any script or command edit regenerates the Codex mirror, and some re-owe sealed verdicts.** (E5, E6, E7)
6. **I8 as worded does not hold** for the public status and comment at this revision (ADR-041 R-12 is delivered). A smaller residue exists. (E28)

## 2. Cross-cutting constraints

### 2.1 Technical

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

### 2.2 Product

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

### 2.3 Delivery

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

## 3. Constraints per item

"Keep" = must still hold. "Amend" = the fix contradicts it and needs a decision. Generated or pinned: **M** mirror (T-2..T-4), **V** producer pins (T-5, T-6), **R** review contract digest (T-7), **P** digest pin (T-8). Every change to a shared script, command or reference carries **M**.

### A. Sealed result bound to one head

| Item | Keep | Amend if | Tests | Gen/pinned |
|---|---|---|---|---|
| A1 amend or comment cleanup gives `STALE_ARTIFACT` | ADR-020 merge-gate coverage of every commit; `artifact head/head_tree` equality (`S/role-artifact.cjs:700-716`); D-4, D-7 (E10) | a changed head is accepted without fresh verification, or the carry rule is widened from base merge to amend | `role-artifact`, `deliver-dispatch`, `trailer`, `comment-policy` | M, V (`role-artifact`) |
| A2 publish refuses after review fixes on parent | ADR-039 base fence; in the claimless parent-fallback path, `S/deliver-dispatch.cjs:1285-1296` accepts a differing sealed base only when it is proven part of the merged parent or when a conflict in the child's own changes is left to a person; ADR-042 R-13 | an unproven sealed base is accepted | `deliver-dispatch`, `diamond-readiness` | M |
| A3 fix round discards work on base change | ADR-039 D-4 "nothing is deleted"; ADR-032 no verdict across a moved head | a result from base X is published at base Y without rerun | `codex-delivery-host`, `claude-delivery-host`, `repair-artifacts`, `repair-work-context` | M, V |
| A4 no resume of a resolved conflict; orphan claim | ADR-042 R-12 (base check, claim with nothing published is settled); ADR-004; `base-merge` is a journalled link of the ADR-020 chain | a human-resolved merge commit becomes a covered link (a new link type, so an ADR-020 amendment). A model-resolved conflict was out of scope in ADR-041 | `base-merge`, `sentinel`, `sentinel-preflight`, `sentinel-smoke.sh` | M |
| A4b conflict on generated files | T-3, T-4 | `package-build.json`/`plugin.json` are regenerated by the merge step, or the digest leaves the committed mirror (the digest is a `@contract`: fresh Codex cache version per change) | `marketplace-install`, `marketplace-installer`, `independent-epic-package`, `gen-codex-shipyard`, `base-merge` | M |
| A5 Claude repair signing lacks `expectedTree` | **Borne out**: executor path passes `expectedTree` (`S/claude-delivery-host.cjs:949-961`), repair path `finalizedRepair` (`:828-848`) does not; finalizer compares only when given (`S/delivery-commit-finalizer.cjs:319-320`); ADR-020 "finalizes only on pass" (E17) | none; the fix tightens | `claude-delivery-host`, `delivery-commit-finalizer` | M |

### B. Comment policy

| Item | Keep | Tests | Gen/pinned |
|---|---|---|---|
| B1 executor not told | ADR-040 forbids weakening the policy; state the rule, do not relax the gate. Claude prompts mention comments (`workflows/executors.mjs:351`, `fix-round.mjs:382`); no matching phrase in `S/codex-delivery-host.cjs`. Whether the generated Codex executor agent loads `delivery-rules/SKILL.md` was not checked (E18). | `codex-delivery-host`, `workflows-args`, `gen-codex-shipyard` | M, V |
| B2 Markdown heading in a heredoc read as comment | Parsing fix only; net-new free comments still block (ADR-020); target-repo marker list unchanged. No heredoc case exists in `T/comment-policy.test.cjs` (E18). | `comment-policy`, `publish-gate`, `pre-push-gate` | M |

### C. Verification and sandbox

| Item | Keep | Amend if | Tests | Gen/pinned |
|---|---|---|---|---|
| C1 subset or unknown command runs sandboxed silently | **Borne out**: an entry must be a prefix of the command, a host entry must match exactly, otherwise `profile: 'sandbox'` (`S/host-verification.cjs:191-203`). ADR-020 "only commands that match a project allow-list" (E16) | refusing unmatched commands changes admission for every target that relies on the sandbox default, and ADR-041 put "preflight of plan commands" out of scope. PROBLEM Must asks to refuse or re-profile before the executor | `host-verification`, `pipeline-config`, `graph-validator-smoke.sh` (via `inspectPlan` in `validate-graph.cjs:39`), `phase-repair` | M |
| C2 sandboxed command leaves a file out of scope | ADR-042 R-8 tree check; conveyor scratch has one exported definition (ADR-020); no `.gitignore` or `info/exclude` writes | the check ignores new files, which weakens it | `command-runner`, `host-verification`, `scope-extension` | M |
| C3 caches, ports, sockets, signing agent, host state dir | T-13; ADR-040 R-16 records name and presence, never a value; kept output and archive authority stay denied (ADR-042 R-15) | signing-agent or state-dir access (no decision permits it); any default grant | `executor-sandbox`, `claude-runtime-host`, `codex-runtime-host`, `host-verification` | M, V |
| C4 launch variables reach tests | T-12; `tests/unit/run.sh` already unsets four runtime variables | none; narrowing only | `launch-environment`, `test-hermeticity`, `host-verification` | M |
| C5 plan misses | D-9; ADR-040 R-13 limits added files to three, unowned and unprotected | a new planner or gate mechanism not named in an ADR (R-10) | `validate-graph` smoke, `phase-repair`, `plan-delivery` | M |

### D. Transient provider errors

- D1. Keep T-9, `DUPLICATE_DISPATCH_ID` (`S/dispatch-boundary.cjs:2705-2718`), PROBLEM "no provider switching". A retry is bounded, uses the same model and effort, a new dispatch id and its own receipt, and keeps the failed attempt on record. Today any `turn.failed`/`error` record becomes `RUNTIME_EVIDENCE_INVALID` with the provider text (`S/codex-runtime-host.cjs:276-283`), and CI repair treats that code as `rejected` (`S/codex-delivery-host.cjs:5127-5129`); a separate transient class must keep the fail-closed rejection for real evidence faults. ADR-014 has no retry rule, so the retry bound is a new decision. Reusing a sealed research line in `tests/live/live-round.sh` must not weaken D-12 (receipts bound to version and tree). Tests: `codex-runtime-host` (several cases expect `RUNTIME_EVIDENCE_INVALID`), `claude-runtime-host`, `dispatch-boundary`, `claude-investigation-host`, `investigation-research`, `release-gate`. Gen/pinned: M, V (`codex-runtime-host`, `dispatch-boundary`). (E20, E21) Confidence: high.

### E. Planning gate

- E1. Keep: ADR-040 no weakening of the plan checker; `blocker` and `warning` findings stop. `parseCheckerResult` already lets `pass` carry `info` findings only (`S/checker-result.cjs:46`), and accepts `issues_found` with info only (`:47`). `commands/decompose.md:310-315` and `S/codex-planning-context-host.cjs:206-208` require `pass`; revision cycles are capped at 3 (`decompose.md:528`). Treating info-only `issues_found` as pass, or telling the checker to answer `pass`, stays inside the parser's definition; accepting `warning` would not. The sealed record keeps `original_output` and `verdict`, so a normalised status must not rewrite what the checker said. GSD tool denial in the host sandbox is not verified here. Tests: `claude-decompose-host`, `codex-decompose-host`, `codex-planning-context-host`, `checker-binding-handoff`, `decompose-dispatch-wait-contract`, `planning-result-sealer`. Gen/pinned: M. (E22) Confidence: high.

### F. Multi-repository phases

- F1. Keep: `--restricted`, `--setting-sources ''`, `--strict-mcp-config`, `--permission-prompts none` (`S/claude-runtime-host.cjs:857-866`); `blockReadsOutsideWorkingDirectories`; no new prompt during a run. Precedent for a second read root: `omittedPlanAccess` adds `permissions.additionalDirectories` and denies Edit, Write and sandbox writes there (`S/claude-role-host.cjs:1358-1372`). `delivery.repo` is an `owner/name` slug that needs a local checkout (`S/validate-graph.cjs:245,286`; ADR-010). Cross-repository safeguards are not weakened (ADR-036). Needs an ADR decision: read-only access at a pinned ref, recorded SHA, refusal before launch on a missing declaration, and where the declaration lives at research time (before any PLAN has `delivery.repo`). Codex parity is required (T-1). Tests: `claude-decompose-host`, `codex-decompose-host`, `codex-planning-context-host`, `claude-runtime-host`, `repo-resolve`, `subject-contract`. Gen/pinned: M, V (`claude-runtime-host`). (E23) Confidence: high (code), medium (design limits).

### G. Sentinel role

- G1. ADR-042 lists "Network access for the sentinel role, and any default widening of the executor sandbox" as out of scope. Giving access amends it and touches P-1; removing the path keeps it. Keep: ADR-038 exact-head verification before merge or repair; guard authority and receipts; `deliver.md` states the sentinel loop is the contract in `references/pr-sentinel.md` and merges run in the main loop. If "remove the path" means removing the role itself, its rows leave both ADR-014 grids, which changes the policy version and hash (T-9, inferred), and the `sonnet-low` pair in the Claude pair receipts uses that role. The INV-027 risk note prefers host-collected data over network access for a role that reads PR text. Tests: `sentinel`, `sentinel-preflight`, `model-policy`, `claude-pair-receipts`, `claude-role-host`, `deliver-dispatch`, `sentinel-smoke.sh`. Gen/pinned: M, V. (E14, E24) Confidence: high for the decisions; the denial itself is system-state's to verify.

### H. Planning state

| Item | Keep | Tests | Gen/pinned |
|---|---|---|---|
| H1 requirements stay `Pending` | ADR-013: statuses derive from phase evidence; ADR-042 R-13 and the invariant "never loses a checked box or a Complete status" (`S/gsd-sync.cjs:834`). the row builder yields `Pending` only when no phase evidence maps to the requirement (`:769`), so check the phase mapping first (E25) | `planning-artifacts` and whichever cover `gsd-sync` (confirm), `validate-graph` smoke | M |
| H2 fresh worktree "no observation" | ADR-013 local-only synchronizer; it makes no GitHub call, so it cannot create an observation itself | `state-sync-listing`, `sentinel-preflight` | M |
| H3 sync dirties `.planning/`, preflight refuses | ADR-013: never commits. Preflight already tolerates unstaged drift equal to the sync's own output (`S/sentinel-preflight.cjs:189-222`), so reproduce before changing; anything unproven still refuses (E26) | `sentinel-preflight` | M |
| H4 stale graph used when new one is invalid | ADR-004 D2; `plan:post` gate fails closed on an invalid graph (`CLAUDE.md`) | `graph-validator-smoke.sh`, `plan-delivery` | M, capability copy |
| H5 stale stop-gate snapshot | D-14: never reproduced, so reproduce first; the stop gate must not become easier to pass | `stop-gate`, `stop-gate-installed`, `claude-hook-smoke.sh` | M |

### I. Review results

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

### J. Shared CI hold and cascade

| Item | Keep | Amend if | Tests |
|---|---|---|---|
| J1 liveness window, two "open repair" rules, hint without `--graph`, legacy owner binding | ADR-040 R-14, R-15 (one repair per shared cause, within `max_attempts`); ADR-041 R-11 (printed epic-PR command succeeds); ADR-036/038 owner lease fencing | legacy phases publish without an owner binding (weakens ADR-036); the two-rules and legacy-ownership points were deferred, not rejected, by ADR-041 | `phase-repair`, `epic-coordinator`, `epic-admission`, `refusal-hints`, `front` |
| J2 cascade retarget false `FAILED` | ADR-004: report success only from positive live evidence | none | `sentinel`, `sentinel-smoke.sh`, `review-cascade-contract` |
| J3 host base repair cannot resolve a real conflict | ADR-041 out of scope "model-resolved merge conflicts"; ADR-039/020 as in A4; a person resolves and the conveyor must then adopt the result | host or model resolves conflicts (new decision) | `base-merge`, `sentinel` |

All J rows: M.

### K. Install and release tooling

| Item | Keep | Tests | Gen/pinned |
|---|---|---|---|
| K1 `install.lock` removed by path or left behind | Lock ownership is proven, not assumed (`T/lock.test.cjs`); installers write only to selected runtime homes (`CLAUDE.md`) | `marketplace-installer` (host profile), `marketplace-install`, `lock` | M (`scripts/ensure-gsd-core.sh` is packaged) |
| K2 `--launch-marketplace` with `--source` = marketplace root deletes it | Argument shape is validated at `scripts/ensure-gsd-core.sh:325`; README guarded command is pinned by `docs-smoke.sh` | `marketplace-installer`, `docs-smoke.sh` | M |
| K3 model-grid change needs pair evidence, "only CI says so" | ADR-040 R-21: live dispatches, not generatable offline. `T/claude-pair-receipts.test.cjs:283-291` checks `docs/audits/phase58/release-evidence.json` against the current policy and runs in `make test-unit`, so it is visible locally through `test-fast`; it is not in the host verification list (D-8). "Only CI says so" is accurate for a conveyor run whose plans omit it (E29) | `claude-pair-receipts`, `release-gate` | evidence file, P if `runtime-adapters.cjs` changes |

Note: K1, K2 causes were not traced here.

### L. Tests

- L1 flaky, L2 local-only failures. Keep: no skip or loosened assertion that hides a behaviour (P-2); unit files run in isolated HOME/TMP/XDG/Git config with 4 workers and private process groups (`tests/unit/run.sh`); `test-hermeticity` pins that; no literal `/tmp` in unit tests. `run.sh` does not sanitise `PATH`, so a `codex` on `PATH` can reach the generator test (inferred). ADR-041/042 left flaky tests that do not stop a run out of scope; PROBLEM.md lists them as Nice to have, but several L1 names cover publish, leases and locks, which a delivery run executes. Confidence: medium.

### M. Hygiene

- M1. ADR-042 excluded removing duplicated helpers and the second Codex verification runner from **that** phase; it is not a standing ban. Keep T-1, T-5: moving a helper into a new module needs an ADR name (ADR-040 R-10) and changes producer source lists. `checkpoint.recovery.unpublished_repairs` has one writer (`S/base-merge.cjs:510`), no production reader, and one assertion (`T/base-merge.test.cjs:2033`) that must change with it. (E30)
- M2. ADR-040 R-1..R-22 and ADR-042 R-5, R-6 govern plan content; "copy constraints into every plan" is a decomposer or Gate 2 rule. Gate 2 tightening applies only to phases with no delivered ticket (ADR-042 R-7 pattern). Confidence: medium.

### Recorded as already delivered

Not re-verified item by item here (system-state line owns it). Spot checks agree for ADR-042 R-9 (env test, E15) and R-13 (requirements invariant, E25), and for ADR-041 R-12 (public name, E28).

## 4. Seeds for CONSTRAINTS

1. Fresh evidence or a proven identical patch for every new head; no relaxed head, base, receipt, scope, plan-digest or comment gate.
2. Every new mechanism is named by the INV-028 ADR (ADR-040 R-10).
3. ADR amendments that are candidates, each an operator choice: ADR-020 (covered-commit chain, for A1/A4), ADR-014 or a new rule (D1 retry bound), ADR-041/042 (F1 read root, C1 refusal, G1 sentinel, I6).
4. Both runtimes, regenerated mirror, no hand edits under `plugins/shipyard`.
5. Tickets that touch producer files are batched into as few releases as possible; open epics finish or park before upgrading (T-5..T-7, D-13).
6. Tickets in this repository name verification commands that match `.planning/config.json` exactly, or accept the sandbox profile knowingly (D-8).
7. The installed plugin delivers these fixes: run-stopping defects stay live until the first release is installed (D-11).
8. Group A/C/D/E/G items are reproduced by a test before being changed where the cause is inferred (D-14).

## 5. Uncertainties

- [ ] May A1/A4 extend the covered-commit chain (amend, human-resolved merge), or must they rerun verification and reseal? — owner: repository operator
- [ ] Should C1 refuse an unmatched plan command, or re-profile it, given targets that rely on the sandbox default? — owner: repository operator
- [ ] G1: grant access (amends ADR-042 out of scope) or remove the role path (changes the ADR-014 grid and pair receipts)? — owner: repository operator
- [ ] D1: how many retries, and which provider errors count as transient on each runtime? — owner: repository operator; next check: capture the native error record for a capacity failure
- [ ] F1: where is the second repository declared before PLAN files exist? — owner: repository operator
- [ ] I8: close as delivered, or also remove the leftover pre-check and keep the name from the reviewer? — owner: repository operator
- [ ] Which unit files cover `gsd-sync.cjs`, cascade retarget and the install lock? — owner: system-state line; next check: search `tests/unit` and `tests/smoke` for the script names
- [ ] Do the sealed code-review verdicts also go stale when a T-6 source file changes, or only in-flight launches? — owner: system-state line; next check: read `role-artifact.cjs` consumers of `preflightPins` and `sourceFiles`
- [ ] Is `tag.gpgsign` relied on for the "signed tag" in `PROJECT.md`? — owner: repository operator

Not verified and labelled as assumption: whether E1's GSD tool denial, group G's sandbox denial, L1/L2 failures and K1/K2 behaviour occur as described.

## 6. Command-backed evidence

`Grep(p, path)` and `Read(file)` are the search and file tools; paths are repository-relative. All exit statuses were success unless stated. Two shell commands were refused by the session permission layer (glob or computed paths); their content was read with `Grep`/`Read` instead, so nothing above depends on them.

| Id | Command | Output used |
|---|---|---|
| E1 | `cat CLAUDE.md`; `cat Makefile`; `ls tests/*`; `Read(.planning/PROJECT.md, .planning/config.json)` | host flow, make targets, test names, constraints, allow-list |
| E2 | `Read(.github/workflows/test.yml, .github/actions/scope/action.yml)`; `cat S/development-artifacts.cjs \| head -80` | 12 shards, gates job, scope rule |
| E3 | `sed -n 1,80p scripts/release.sh`; `grep -n '"version"' …plugin.json …capability.json` | live receipt check, `git tag -a`, versions 1.7.0 |
| E4 | `node scripts/refresh-runtime-digests.cjs --check; echo $?`; `node --version`; `cat tests/unit/runtime-file-digests.json` | exit 0; v24.21.0; two pinned files |
| E5 | `sed -n 40,70p scripts/package-shipyard-codex.cjs`; `git ls-files plugins/shipyard \| wc -l`; `sed -n 100,140p T/marketplace-install.test.cjs` | digest over all files; 178; skip for epic/ticket refs |
| E6 | `sed -n 568,585p S/codex-arch-review-context.cjs`; `sed -n 1700,1712p S/role-artifact.cjs`; `sed -n 18,32p S/codex-code-review-context.cjs` | producer lists and refusal |
| E7 | `Grep("contract_digest|references/code-review", S/)`; `cat A/ADR-042-*.md` | `role-artifact.cjs:3036-3037`; consequence text |
| E8 | `git ls-files tests/unit \| sed -n '88,240p'` | test file names (220 files total) |
| E9 | `Grep("PHASE_TICKET|MAX_TICKETS|at most 15", plugins/delivery-pipeline)` | no matches |
| E10 | `sed -n 700,830p S/role-artifact.cjs`; `sed -n 1180,1320p S/deliver-dispatch.cjs`; `Grep("STALE_ARTIFACT", plugins/delivery-pipeline)` | identity equality checks; sealed-base binding at 1285-1296 |
| E11 | `Read(A/ADR-039-*.md, A/ADR-032-*.md, A/ADR-020-*.md)` | rejected options; head binding; coverage rule |
| E12 | `Read(A/ADR-040-*.md)` | R-3, R-10, R-13..R-16, out of scope |
| E13 | `cat A/ADR-041-*.md` | R-1..R-12, out of scope |
| E14 | `cat A/ADR-042-*.md` | R-1..R-19, out of scope (sentinel network) |
| E15 | `Grep("PATH, LANG", T/host-verification.test.cjs)` | tests at 1389 and 1402 |
| E16 | `sed -n 180,252p S/host-verification.cjs`; `Grep("claude-pair-receipts|comment-policy\.test|…", .planning/config.json)` | admission logic; only `codex-code-review-context` of the searched names is listed |
| E17 | `sed -n 820,850p` and `938,975p S/claude-delivery-host.cjs`; `sed -n 314,325p S/delivery-commit-finalizer.cjs` | A5 |
| E18 | `Grep("comment rule|comment policy|code comments…", workflows, hosts, references)`; `Grep("heredoc", T/comment-policy.test.cjs)` | three workflow matches; 0 heredoc |
| E20 | `Grep("DUPLICATE_DISPATCH|…", S/dispatch-boundary.cjs …)`; `Read(A/ADR-014-*.md, offset 110)` | refusals at 2705-2718; boundary and amendments |
| E21 | `sed -n 250,290p S/codex-runtime-host.cjs`; `sed -n 5110,5145p S/codex-delivery-host.cjs`; `Grep("retry|RUNTIME_EVIDENCE_INVALID", T/codex-runtime-host.test.cjs)` | error mapping |
| E22 | `sed -n 1,90p S/checker-result.cjs`; `Read(C/decompose.md, 300-320)`; `Grep("verdict", S/codex-planning-context-host.cjs …)` | parser and gate |
| E23 | `sed -n 800,900p S/claude-runtime-host.cjs`; `sed -n 1355,1385p S/claude-role-host.cjs`; `Grep("delivery\.repo|…", S/)` | launch flags; second-root precedent |
| E24 | `Grep("sentinel", C/deliver.md)`; `Grep("network access|pr-sentinel", INV-027 files)` | `deliver.md:1180,1639`; `RISKS.md:197` |
| E25 | `sed -n 755,775p` and `815,840p S/gsd-sync.cjs`; `Read(A/ADR-013-*.md)` | status rule and invariant |
| E26 | `Read(S/sentinel-preflight.cjs, 188-267)` | drift tolerance |
| E27 | `sed -n 270,290p` and `525,556p S/code-review-core.cjs` | cap and verdict rule |
| E28 | `sed -n 315,335p`, `425,450p`, `670,695p S/phase-code-review.cjs`; `git log -S"the operator name never reaches a public surface" …`; `git tag --contains <that commit>`; `Grep("extended at", T/phase-code-review*)` | name omitted; `f3d3d39cd`; v1.5.0, v1.6.0, v1.7.0 |
| E29 | `Grep("EVIDENCE", T/claude-pair-receipts.test.cjs)` | validation at 283-291 |
| E30 | `Grep("unpublished_repairs", plugins/delivery-pipeline and tests)` | one write, one test assertion |
