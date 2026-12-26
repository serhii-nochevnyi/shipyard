# INV-025 — Line "alternatives": architecture ladder and prior art

- Investigation: `INV-025-review-autonomy-models`
- Source revision: `f6adb8543a358171a50bed52aba99a8ef06a60e4` (v1.3.0). Checked by `git rev-parse HEAD` in `/Volumes/KINGSTON/.wt-claude-shipyard/inv-025`.
- Policy hash (from the packet): `b9367910886421dd43584516ce09f345afc87ba4d5c4c0830ae294ecdc62205a`, version `adr-014.v9`.
- Policy signals for this dispatch (preserved as DATA): `{}`.
- Runtime selection (resolved by the caller): `claude-sonnet-5-5` / `xhigh`.
- Paths are relative to `plugins/delivery-pipeline/` unless they start with another root.
- This file contains no recommendation. The sufficiency checks in section 8 are evidence, not a choice.

## 0. How to read this file

- `[Vnn]` points to the verification log in section 12 (exact tool call, path, result).
- Tags: **VERIFIED** = read in code or measured by a command in this session; **INFERRED** = follows from code I read but I did not execute it; **ASSUMPTION** = sizing guess; **UNKNOWN** = not checkable here, with the next check named.
- Limits of this session: read-only research. I ran no delivery, no live round, no test suite, no model call and no network call. Three Bash calls were denied by the sandbox (compound command, and `head` on a computed path) [V34]; no claim depends on them. External claims in `RESEARCH-CONTRACT.md` (audit numbers on a target project, Claude Code compaction documentation) were not re-checked and are labelled so.

## 1. Evidence status of the audit items that drive the sizing

| Item | Status | Evidence |
| --- | --- | --- |
| 6 Compaction | Claim about Claude Code docs: UNKNOWN. `deliver.md` size: VERIFIED (132,096 bytes, 2053 lines; `## Step 0` at line 551). No instruction about compaction exists in any plugin file | [V02][V32][V36] |
| 9 Debris | VERIFIED. Four near-identical preamble copies carry the T-47-05/08/16 paragraph; `investigate.md:239-241` and `deliver.md:1880-1882` carry project history. Commit rule contradicts in 3 places, not 2 | [V16][V17][V18] |
| 9 `row.critical` | VERIFIED. No graph row has it (`tickets.json` 0 hits; `validate-graph.cjs` 0 hits). It is read at 5 sites in 4 scripts | [V19] |
| 1 No ticket review | Code side VERIFIED: ticket→epic PRs get no architecture or phase code review; merge gate needs CI, threads, no CHANGES_REQUESTED. The counts 94/7/57/24/6 are audit data from another project: UNKNOWN here | [V22][V23] |
| 2 Report mode | VERIFIED at `scripts/phase-code-review.cjs:204`. Consumed by `scripts/deliver-dispatch.cjs:1748-1757` | [V20] |
| 3 Rounds | VERIFIED, with a larger surface than the audit says: `review_round` is also a sealed-schema ordinal checked against `ROUND_CEILING` | [V21] |
| 4 Serial reviews | VERIFIED at the prompt level (`deliver.md:1797-1815,1816-1824,2012-2014`) and in one predicate (`evaluateGate`) | [V20][V24] |
| A Portioned review | Existing partitioning is by path group at review time, sequential, on the whole diff (`code-review-core.cjs:140-165,219-235`). The 20k-line incident is audit data: UNKNOWN here | [V21][V28] |
| B Bot quota | Mechanism VERIFIED: every bot request goes through `reviewers.cjs reinit` (publish, repair push, sentinel `rerequest`). Counts 46/32: UNKNOWN here | [V22] |
| C Complexity | VERIFIED: no review reference names over-engineering; finding `rule` is a free label | [V28] |
| 5 Repairs | VERIFIED at prompt level (`deliver.md:1797-1801,1995-1996`); Gate 2 includes a human approval (`decompose.md:637-649`) | [V24][V29] |
| 7 Shared CI cause | VERIFIED: `scripts/failure-signature.cjs:382` filters the journal per ticket. 12/175 numbers: UNKNOWN here | [V26] |
| 8 Epic CI | VERIFIED by code reading: `epic_pr` record has no checks (`scripts/state-sync.cjs:1241-1248`); aggregate readiness never reads checks (no `statusCheckRollup`/`ghChecks`/`check-state` in `deliver-dispatch.cjs`) | [V26] |
| D File scope | VERIFIED: five call sites enforce `files_modified`; no extension channel exists | [V27] |
| E External inputs | Only the Gate 2 pre-authorization question exists as precedent (`decompose.md:651-686`). Incident counts: UNKNOWN here | [V29] |
| F Run scope | No code path writes a "not in this run" escalation (Grep found none). Probable cause is orchestrator behaviour from `deliver.md:153-176`: INFERRED, not provable from code | [V35] |
| G Models | VERIFIED. Active pins in 3 production files; version in 2 files; recorded-run handling in `run-store.cjs` and `run-contract.cjs` | [V03][V04][V05][V07][V08] |

Items that might be rejected on evidence: **6** (no observed failure, docs claim unverified; the fix costs about 5 lines) and **F** (no code path to fix; prompt-only). All others hold.

## 2. Existing seams and prior art that options can reuse

| Seam / precedent | Where | Why it matters |
| --- | --- | --- |
| Model grid move with version bump and retired-version drop | commit `43254ef89` (38 files, +254/−253; about 13 changed production lines in 7 files); `scripts/run-store.cjs:272,460-461` | Exact template for M2 [V10] |
| Single-active-policy deletion | commit `bf7a20bcc` (17 files, +130/−370; production 4 files +24/−40) | Precedent that deletion phases are small [V11] |
| Round-extension feature | commits `T-54-*`: 16 tickets, production +369/−122 in 12 files, tests +2266/−361 in 17 files | Calibration for code-review round changes [V12] |
| Delta lineage of phase code review | `scripts/code-review-core.cjs:374-421` (`countableVerdicts`, `nextRound`, `coverageComplete`) | A full review followed by delta reviews already proves coverage of `merge_base..head`; this is the natural "portion" mechanism [V21] |
| Draft epic PR exists once the epic has commits | `scripts/epic-branch.sh:10` | In-phase reviews have a PR to target [V24] |
| `prepareCodeReview` accepts any OPEN PR (draft allowed) on the epic branch; no all-tickets-merged rule in lines 582-640 | `scripts/claude-role-host.cjs:582-640` | Interim reviews look feasible on the Claude host (Codex host not checked: UNKNOWN) [V25] |
| Sentinel, state-sync and front never consult phase code review | Grep over the three files: one hit, a role-weight map at `front.cjs:1320` | An in-phase review cannot block the ticket stack by construction [V23] |
| Early-return precedent in `reviewers.cjs reinit` | `scripts/reviewers.cjs:789-793` (development-artifact-only PRs) returns `requested:false`, which is recorded as complete (`:866-871`) | A skip for ticket→epic PRs follows an existing shape [V22] |
| Gate 2 overlap check | `scripts/validate-graph.cjs:468+` using `path-owner.cjs` `mayIntersect` | Reusable "conflict-free" test for a file-list extension [V27] |
| Gate 2 pre-authorization question | `commands/decompose.md:651-686` | Precedent for collecting external inputs at Gate 2 [V29] |
| Free-label finding `rule` | `scripts/code-review-core.cjs:294-296` | Adding a review rule needs no code [V28] |
| Prompt-only template precedent | `templates/inv/*.md`; `RESEARCH-CONTRACT.md` is already a required source (`scripts/deliver-dispatch.cjs:56`) | Nice-to-have template is additive [V31] |

Prior art outside the repository: none consulted. No network access was used.

## 3. Smallest change per Must criterion (the "floor")

Numbers are production lines (scripts + prompts) excluding the generated mirror under `plugins/shipyard/host/`, tests and README/CLAUDE/docs. Mirror and tests are counted in section 5. All line numbers are ASSUMPTIONS unless a calibration is named.

### M1 Prompts (items 6, 9)
- **C1**: one paragraph (about 5 lines) near the top of `commands/deliver.md` telling the orchestrator to re-read its current `## Step N` section after compaction (find it with the board output and `Grep '^## Step'`). Delete the T-47 paragraph in 4 files (`deliver.md:64-66`, `skills/delivery-rules/SKILL.md:44-46`, `references/arch-review.md:40-42`, `references/pr-sentinel.md:39-41`), rewrite `commands/investigate.md:239-241`, delete `deliver.md:1880-1882`. Replace the commit rule in `SKILL.md:259-261`, `deliver.md:974-975` and the string `NEUTRAL_DELIVERY_RULES_HINT` (`scripts/pr-hygiene.cjs:207-208`) with the true rule: the executor leaves changes uncommitted; the trusted host stages, signs and commits (`claude-delivery-host.cjs:93-94` `hostFinalizesCommit: true`; `delivery-commit-finalizer.cjs:35-54` builds the subject from the ticket title). Remove `critical: true or` from the four table cells `decompose.md:194,195,202,203`.
- Size: 7 production files, about +10/−25 lines; no new state. No test pins the T-47 paragraph (Grep over `tests`, `scripts`, `capabilities`, `*.json` found only a ticket id in `tests/unit/architecture-target.test.cjs:38`) [V17]. The hint constant is compared to itself in tests (`tests/unit/deliver-dispatch.test.cjs:836,1775`) so rewording it is safe [V18].
- Not required by M1: removing the 5 `row.critical` reads (they are code, not prompts). Candidate deletion for a larger level.

### M2 Models (item G)
- **C2**: `scripts/runtime-adapters.cjs:23-24` ids; `scripts/auto-route.cjs:21-22` prompt text; `commands/deliver.md:278`; policy version `scripts/model-policy-internal.cjs:26` and `scripts/runtime-adapters.cjs:28` to `adr-014.v10`; add `adr-014.v9` to `RETIRED_POLICY_VERSIONS` (`scripts/run-store.cjs:272`); refresh the digest pin with `make refresh-runtime-digests` (pin covers `runtime-adapters.cjs` and `claude-dispatch-adapter.cjs`) and add the printed trailer; regenerate the mirror; update `CLAUDE.md:91,102-107`, `README.md`, `docs/gsd_multilevel_delivery_pipeline.md`.
- Why a version bump is in the floor (INFERRED from code, not executed): `POLICY_HASH` already changes with the Claude ids because `runtime_repair_prerequisites` embeds `model` (`model-policy-internal.cjs:251-278,317-336`). `recordedPolicyFor` accepts a recorded run only when its version equals the active version and its hash equals the active hash (`run-contract.cjs:178-182`). A stored v9 run with a 5-5 id would then fail with `POLICY_IDENTITY_CONFLICT`, not `UNSUPPORTED_POLICY_VERSION`, and `normalizeStore` drops only the latter (`run-store.cjs:460-461`), so one old record would stop every store read. Commit `43254ef89` states the same failure for v8. Spike S1 confirms.
- Size: 5 production source files, about +10/−10 lines; 3 doc files about +8/−8; 1 digest pin; no Claude min-CLI palette exists (the `min_cli` palette is Codex-only, `pipeline-config.cjs:169-201`), so no `capability.json` change is needed for Claude [V37]. Tests: about 38 test/fixture files carry the ids (Grep: `claude-(opus|sonnet)-5-5` 346 occurrences in 74 files including planning docs); calibration `43254ef89` touched 31 test files for about 230 changed lines.
- UNKNOWN: which efforts the 5-6 ids accept on the installed Claude Code (decision says efforts stay unless unsupported). Owner: constraints line.

### M3 Review coverage (items 1, 2, A, B)
- **C3 report gate**: in `phase-code-review.cjs:204`, `report` mode stays non-holding but `ok` needs `state === 'current' && reuse && review_completeness === 'complete'` (any verdict). About +4/−2 lines. Existing tests assert the "nothing is held in report mode" strings (`tests/unit/phase-code-review.test.cjs:427,517-530`) and need an update. Design question: a `limit` state in report mode can no longer become ready (section 10, Q3).
- **C4 bots**: in `reviewers.cjs` `reinit`, return `{coderabbit:{requested:false}, copilot:{requested:false}}` when the live PR base is not the integration branch (same shape as `:789-793`); in `sentinel.cjs:1754-1767` do not choose `rerequest` for a ticket→epic PR, because `rerequestReviewOnce` treats "no reviewer confirmed" as an error (`sentinel.cjs:884`) and the PR would block. About +20 lines in 2-3 scripts and about +8/−3 prompt lines (`deliver.md:187`, `pr-sentinel.md`). Open: what a bot-only CHANGES_REQUESTED on a ticket→epic PR does afterwards (Q4).
- **C5 portions (prompt-triggered)**: a paragraph in `deliver.md` Steps 3-4: after every K merges into the epic (or when merged product lines exceed one review budget, `PART_BUDGET` in `code-review-core.cjs:8`), run `phase-code-review.cjs status` and, if `owed`, `build code-review` and launch it in the background. Reuses the delta lineage; no ticket merge depends on it. About +12 prompt lines. This is **prompt-enforced**: no script asserts that a portion ran. The hard guard is C3 (no ready epic without a complete review of its head).
- **C6 no false claims**: `references/integrator.md:3` ("Individual PRs were reviewed in isolation") and `:44-47` ("each reviewed in isolation") state a review that mostly did not run. Rewrite 2 spots; sweep other prompts for the same claim (not done exhaustively: Grep for `reviewed` in `commands` and `references` is the next check). About +3/−3 lines.
- Alternative granularity (not a level): review every merge delta (one portion per ticket) instead of every K merges. Deterministic trigger, but N reviews per phase.

### M4 Review rounds (item 3)
- **C7**: count only `needs-fix` verdicts toward the limit while keeping `pass` verdicts in the lineage. Needed edits: `code-review-core.cjs:415,430,434` (limit comparisons use a spent count), `:51,55` and `role-artifact.cjs:3259-3264` (the ordinal `review_round` is checked against `ROUND_CEILING` and decides whether an extension record is required), `role-artifact.cjs:3050` (carried-finding authentication requires `original.review_round === context.review_round - 1`, which a pass in between breaks), `phase-code-review.cjs:175,182` (`rounds_used`, `repairAllowed(round)`), prompt text `references/code-review.md:25-26,51-55`, `deliver.md:40-45,1797-1810`. Consumers of the round symbols: 5 scripts (36 occurrences), 10 test files (73 occurrences) [V21].
- Fork (section 10, Q1): keep `review_round` as the lineage ordinal and raise/redefine the ceiling, or redefine it as "needs-fix count + 1". The second needs the `:3050` change; the first needs a separate total-verdict bound. This is the numeric decision the scope fence leaves open.
- Size: 5 production files, about +40/−25 lines. Calibration: `T-54-04` (+19), `T-54-06` (+9), `T-54-08` (+15) script lines each; phase 54 total production +369/−122.

### M5 One batch (item 4)
- **C8**: give `evaluateGate` a `judged` option (current and complete, any verdict) used by the arch-review builder (`deliver-dispatch.cjs:2818-2821`) and by a `gate --judged` flag for the integrator prelaunch gate (`deliver.md:1816-1824`). Keep the strict form for readiness (`deliver-dispatch.cjs:1748-1757`, `epic-runtime.cjs:898-916`, `gate-trailer.cjs:566-568`). Rewrite Step 5 so code review, integrator and arch-review all run on one head, their findings are merged into one fix set, and one push follows. The three roles take no input from each other other than that gate (Grep of the hosts) [V20][V25].
- Size: 3 production files; scripts about +9/−2; Step 5 prose about +8/−18 (net deletion).

### M6 Small fixes (item 5)
- **C9**: `phase-code-review.cjs fix-tickets` (`:212-220`) adds `within_scope` per fix ticket: every `fix_ticket.files` path is owned (`path-owner.cjs` `owns`) by a file declaration of some ticket of the phase, and none is under `.planning/architecture/`. The orchestrator creates the plan for an in-scope fix, runs `validate-graph.cjs` (the mechanical part of Gate 2) and continues without the human approval in `decompose.md:637-649`; out-of-scope fixes still go to the human. The same classifier is used for integrator `needs-fix` and arch-review findings. Share it in `architecture-target.cjs`.
- The "ADR's decisions" fence is not machine-decidable today: ADR decisions are free-text bullets (`templates/adr/ADR.md:16-18`; `adr-ingest.cjs:60-130`). In this floor a decision-changing repair is caught only by the existing mandatory arch-review on the repaired head (verdict `violation` or `adr-outdated`), after the repair has merged into the epic. See section 8.
- Rejected alternative: a repair role pushing straight to the epic branch. It contradicts `deliver.md:2041-2042` ("Never commit directly into … the epic; the epic moves only by ticket-PR merges").
- Size: 4 production files, about +30 script lines, +12/−6 prompt lines.
- Loop bound: only code review has a round counter (`ROUND_CAP` appears only in code-review files). Integrator and arch-review repairs have none. Not required by M6's wording; a risk (risks line).

### M7 Fewer needless stops (items 7, D, E, F, 8)
- **C10 shared CI cause (7)**: a cross-ticket lookup in `failure-signature.cjs` (the journal reader is filtered at `:382`): when a ticket's signature equals the signature of another ticket that has a running or recent ci-fix attempt, the new ticket waits ("shared cause with T-x") instead of dispatching its own repair or escalating. One repair, one possible escalation, other tickets wait. Do not add a signature state: `SIGNATURE_STATES` (`model-policy-internal.cjs:29-36`) is policy surface. About +55 script lines in 2-3 files, +5 prompt lines.
- **C11 file-list extension (D)**: a `scope-gate.cjs --extend-check` mode that prints `extendable` when the outside paths are few (limit K, a number for the human to choose) and none is under protected globs, and `validate-graph.cjs`'s overlap rule (extracted as a function) finds no dependency-unordered ticket that may intersect them. The orchestrator widens `files_modified` in the PLAN frontmatter and re-runs Gate 2, whose own mechanical check is the independent approver. No new state. No existing channel carries an extension: `publicationScopePins` returns inherited-base pins only (`deliver-dispatch.cjs:854-862`). About +55 script lines, +8 prompt lines. UNKNOWN: whether the host accepts a PLAN edit mid-ticket under its plan-digest binding (`claude-delivery-host.cjs:681-688` checks `planSha256`); spike S3.
- **C12 external inputs at Gate 2 (E)**: a question block in `decompose.md` Step 4 next to the pre-authorization question; the answer is recorded in the plan body and `human_checkpoint: merge` ("the mode for external-dependency holds", `decompose.md:662`) with no new frontmatter key. About +14 prompt lines.
- **C13 run scope is a filter (F)**: reword `deliver.md:130-136,153-176` and Step 1: a ticket outside this run's scope is neither parked nor escalated; pass `--scope`. About +5/−4 prompt lines.
- **C14 epic CI owner (8)**: record checks of the epic PR in `epic_pr` (reuse `ghChecks` + `classify`, `state-sync.cjs:1074-1096`); `aggregateReview` (`deliver-dispatch.cjs:1738-1761`) refuses ready while the epic PR is failing, pending or unreadable; a red epic CI enters the same same-run repair route as C9 (owner = that route). About +36 script lines in 3 files, +5 prompt lines. This also gives C10 a baseline: a signature that is red on the epic head is not diff-caused.

### M8 Complexity control (item C)
- **C15**: one rule in `references/arch-review.md` (the role that holds the ADR decisions in its packet) and `references/integrator.md` (cross-ticket duplicates and dead seams are already its procedure step 1): flag any new module, state file, contract, command or config key that no Must criterion or locked decision names, with rule label `untraced-mechanism`. Free label, so no code. About +18 prompt lines. Whether such a finding can block is a design choice (WARNING by default).

## 4. Calibration data (commands in the log)

| Change | Files | Lines | Source |
| --- | --- | --- | --- |
| Codex Sol grid move + version bump (`43254ef89`) | 38 total; production source 7 | +254/−253 total; about 13 changed production lines | [V10] |
| Single active policy, deletion (`bf7a20bcc`) | 17 | +130/−370; production 4 files +24/−40; tests +61/−281 | [V11] |
| Phase 54 round extension (16 `T-54-*` commits) | prod 12, tests 17 | prod +369/−122; tests +2266/−361 (ratio 6.1) | [V12] |
| Epic 56 (`ed49707a0`) | prod 18, tests 12 | prod +2411/−333; tests +2446/−40 | [V13] |
| Epic 57 (`647044785`) | prod 35, tests 26 | prod +4385/−196; tests +6324/−41 | [V13] |
| Phase 52 (`0878fb861`) | prod 30, tests 87 | prod +6959/−404; tests +17674/−853 | [V13] |

"prod" means `plugins/delivery-pipeline/` only (commands, references, skills, scripts, templates). The generated mirror under `plugins/shipyard/host/` doubles every touched production file (see `bf7a20bcc`: every changed script appears twice); `plugins/shipyard/package-build.json` and `.codex-plugin/plugin.json` change too [V15].

## 5. The ladder

Level 0 is listed separately. Minimal is a real baseline: it meets the Must wording (section 8).

### Level 0 — Do nothing / buy not build
- Meets none of M1-M8. M2 fails on evidence: `runtime-adapters.cjs:23-24` still pins `claude-sonnet-5-5`/`claude-opus-5-5`.
- Buy: not applicable. The loop is host-internal; the bots are already "bought" and are what M3 removes from ticket PRs.
- Size: 0 files, 0 lines, 0 tickets.

### Minimal — "floors" (C1-C15)
Smallest change per criterion, reusing existing modules and state. Where a decision is computed from state, one predicate or field is added to an existing script; otherwise the change is prompt text. No new script, no new durable file, no new config key, no new contract id.

| Metric | Estimate (ASSUMPTION unless calibrated) |
| --- | --- |
| Production files (unique) | 24-27 (8-9 prompt files, 16-17 scripts) |
| Production lines | +300 to +540 added (about +170-375 scripts, +95-160 prompts), −80 to −140 removed |
| Generated mirror | same number of files again, plus `package-build.json` and `.codex-plugin/plugin.json` |
| Docs (README, CLAUDE.md, gsd doc) | 3 files, about +8/−8 |
| Tests | 45-55 files touched; +1,000 to +1,800 / −300 to −500 lines (M2 is mechanical: about 38 files) |
| New durable state | 0 files; 1 new field (`epic_pr.checks` in `delivery-state.json`) |
| New CLI surface | 2 flags (`gate --judged`, `scope-gate --extend-check`), 1 output field (`fix-tickets.within_scope`); 0 new scripts, 0 new verbs |
| New config keys | 0 (numbers K for extension, portion trigger, shared-cause window are constants chosen by the human) |
| New contract ids / schemas | 0; model-policy version `adr-014.v9` → `adr-014.v10` (allowed by PROBLEM.md) |
| Tickets | 13-18 (calibration: phase 54 produced 16 tickets for +369 production lines) |

What the new pieces replace: `gate --judged` narrows an existing predicate and lets Step 5 lose its serial prose (about −18 lines); `within_scope` replaces the "every fix goes through decompose Step 4" prose; the epic-checks field replaces an unowned state.

### Balanced — Minimal + computed duties and one repair module
Adds three things, each replacing prompt prose by a script (the repository's own rule, `CLAUDE.md:86-89`: scripts own decisions that can be computed, each with a test):
- **B1** `portion_owed` in `phase-code-review.cjs status` plus a non-blocking front duty `portion-review` (front/sentinel). Replaces C5's prompt trigger. About +65/−12.
- **B2** `phase-repair.cjs` (new script, 2-3 verbs): collects fix-ticket findings from code review, integrator and arch-review for one head (M5 batch), classifies `within_scope` (moves C9's classifier out of `phase-code-review.cjs`), and takes epic-CI failures (C14) and shared-cause failures (C10) as inputs; keeps a per-phase repair counter. Replaces the three prompt repair paths in Step 5 (about −45) and the classifier (about −20). About +250-400 / −50-90.
- **B3** circuit breaker for free `pass` verdicts: a cap on total complete verdicts per PR (about +6 lines in `code-review-core.cjs`). No Must names it; it answers the risk of unbounded `pass` loops (risks line).

| Metric | Estimate (ASSUMPTION) |
| --- | --- |
| Production files (unique) | 26-30 (Minimal's set + `phase-repair.cjs` + 0-2 more) |
| Production lines | +600 to +1,000 / −140 to −250 (increment over Minimal: about +300-470 / −60-110) |
| Tests | increment +600 to +1,000 lines |
| New durable state | 1 repair counter (in `delivery-state.json` or the graph dir) plus Minimal's field |
| New CLI surface | 1 new script (`phase-repair.cjs`), 1 front duty kind, 1 status field; 0-1 config key (portion threshold) if not a constant |
| Tickets | 21-30 |

### Full — Balanced + structural enforcement and deletion pass
- **F1** pre-push decision fence: ADR decisions get ids or file scopes, and `fix_ticket` carries `decisions: []` validated against them. Touches ADR template, `adr-ingest.cjs`, `code-review-core.cjs`, `role-artifact.cjs`, both hosts, three references. A required sealed field changes `contractDigest` (`code-review-core.cjs:60`) and most likely needs a new `CONTRACT_ID` (`:5`); PROBLEM.md puts new contract ids out of scope, so F1 needs an explicit human exception. About +150-250 / −10-20.
- **F2** cross-ticket CI-cause record with epic baseline (new durable file `ci-causes.json`, TTL), replacing C10's journal lookup. About +100-160 / −30.
- **F3** durable scope-extension ledger honoured by `delivery-commit-finalizer.cjs` (4 sites), `scope-gate.cjs` and `base-merge.cjs`, so no executor re-run and no PLAN edit. New durable file. About +120-200 / −30.
- **F4** deletion pass (Nice-to-have 1): dedupe the architecture-review preamble (4 copies: `deliver.md:19-72`, `SKILL.md:8-52`, `arch-review.md:3-48`, `pr-sentinel.md:3-59`; about 100-130 lines removable from the two copies whose role does not need it, to be confirmed by the system-state line) and drop the 5 `row.critical` reads (about −8 lines, tests −20). About −110 to −150.
- **F5** `templates/inv/RESEARCH-CONTRACT.md` and a 2-line change in `commands/investigate.md` near `:89` (Nice-to-have 2). About +35 lines, 2 mirror files.

| Metric | Estimate (ASSUMPTION) |
| --- | --- |
| Production files (unique) | 33-40 |
| Production lines | +970 to +1,650 / −310 to −550 |
| Tests | increment +900 to +1,500 over Balanced; F1 rewrites sealed-artifact fixtures |
| New durable state | 3 records (repair counter, `ci-causes.json`, `scope-extensions.json`) plus Minimal's field |
| New CLI surface | `phase-repair.cjs` plus 1-2 helper verbs |
| New contract / schema | 1 sealed-schema field (F1), likely a contract version change (out of scope unless excepted) |
| Tickets | 33-50 |

## 6. Comparative table

| | Level 0 | Minimal | Balanced | Full |
| --- | --- | --- | --- | --- |
| Meets M1 | no | yes | yes | yes |
| Meets M2 | no | yes | yes | yes |
| Meets M3 | no | yes; portion trigger is prompt-enforced | yes; portion trigger computed | yes |
| Meets M4 | no | yes (fork Q1 open) | yes + total-verdict bound | yes + bound |
| Meets M5 | no | yes (gate option + prose) | yes (one module) | yes |
| Meets M6 | no | yes for files; decision fence only post-push (arch-review) | same | pre-push decision fence (needs contract change) |
| Meets M7 | no | yes; 3 of 5 parts rely on existing gates or prompts | yes; routed through one module | yes; durable records |
| Meets M8 | no | yes (prompt) | yes | yes |
| Production files | 0 | 24-27 | 26-30 | 33-40 |
| Production lines +/− | 0 | +300-540 / −80-140 | +600-1,000 / −140-250 | +970-1,650 / −310-550 |
| Net production lines | 0 | +160 to +460 | +350 to +860 | +420 to +1,340 |
| New durable state | 0 | 1 field | 1 counter + field | 3 records + field |
| New scripts / verbs / flags | 0 | 0 / 0 / 2 | 1 / 2-3 / 3 | 1-2 / 3-5 / 3 |
| New config keys | 0 | 0 | 0-1 | 0-1 |
| New contract ids | 0 | 0 | 0 | 1 likely (excluded by PROBLEM.md) |
| Policy version bump | no | v10 | v10 | v10 |
| Tickets | 0 | 13-18 | 21-30 | 33-50 |
| Net-negative lines (Nice-to-have 1) | n/a | no | no | no (deletion pool about 120-160 vs additions ≥970) |
| RESEARCH-CONTRACT template (Nice-to-have 2) | no | attachable (+1 ticket) | attachable | included |

## 7. Marginal value and reachability

| Step | Must criterion added | What it adds instead | Reachable later without rework? |
| --- | --- | --- | --- |
| Level 0 → Minimal | all of M1-M8 | n/a | n/a |
| Minimal → Balanced | **none.** Minimal meets the wording | Script enforcement of prompt-enforced clauses (M3 portions, M5/M6/M7 routing); loop bounds that no Must names (B3, repair counter) = risk reduction | Yes, additive. B1 deletes C5's prompt paragraph; B2 moves C9's classifier (about 20 lines and its tests move) |
| Balanced → Full | M6 "ADR's decisions" fence, **only if** the Must is read as pre-push; otherwise none | F2/F3 robustness; F4/F5 are Nice-to-have only | F2/F3 additive (replace C10/C11 routes, about 50 lines). F1 is not: it changes sealed schemas, fixtures and the contract digest |

## 8. Sufficiency check (fact, not a choice)

Minimal meets every Must criterion as worded in PROBLEM.md, with these stated limits:
1. **M3 "in portions during the phase"**: enforced by prompt only (C5). The deterministic guarantee is C3: an epic cannot be ready without a complete review of its head. A skipped portion costs final-review size (item A) but not correctness.
2. **M6 "inside the phase's files and the ADR's decisions"**: Minimal checks the files deterministically. It cannot check the decisions before the repair exists, because ADR decisions are free text (`templates/adr/ADR.md:16-18`). A decision-changing repair merges into the epic and is caught by arch-review on the final head (existing mandatory gate) or by the human epic merge. If the Must means detection before the repair is created, **Minimal fails that clause**; evidence: no script reads decision text, and `adr-ingest.cjs` yields bullets without ids.
3. **M7 parts C12, C13, M1 compaction clause**: prompt-only. C12/C13 cannot be shown to prevent stops except by a future run. The incident counts (≥10 tickets, about 20 escalations) are audit data.
4. **M4**: meets the wording only after the semantic choice in Q1; the `review_round` ceiling check would otherwise still cap total verdicts at 5 (`role-artifact.cjs:3259`).
5. **M2**: sufficient on the ids; effort support of the 5-6 models on the installed Claude Code is UNKNOWN (Q12).

## 9. Which items make others unnecessary or cheaper

- Item 8 (epic CI state) gives item 7 its deterministic baseline; item 7's repair target often lies outside any ticket's files, so it also needs item D or the M6 route.
- The M6 route (C9) is reused by item 8 (epic CI repair), item 7 (out-of-scope shared fix) and M5 (batch). Building it once serves five items.
- Not asking bots on ticket PRs (B) removes the quota-refusal stream by itself; it adds no review. Real ticket-level review stays out of scope (PROBLEM.md).
- In-phase portions shrink the final review, which reduces item A's `incomplete` outcomes; M4 does not affect `incomplete` (it never consumed a round, `references/code-review.md:51-52`).
- Items F, C, E, 6 and 9 need no code.
- Item 9's `row.critical` removal and the preamble dedupe make no Must easier; they are the only deletion candidates found.

## 10. Design forks the options depend on (human decisions)

- **Q1 (M4)**: is `review_round` the lineage ordinal (needs a total bound or a higher ceiling) or "needs-fix count + 1" (needs the `role-artifact.cjs:3050` change)? Both are single-ticket size; they differ in sealed-schema meaning.
- **Q2 (M4)**: the numeric cap on total complete verdicts per PR, if any.
- **Q3 (M3)**: report mode at `limit` cannot become ready after C3. Allow `extend`, or treat report as "review once more"?
- **Q4 (M3)**: bot-only CHANGES_REQUESTED on a ticket→epic PR after bots are no longer asked: wait for a human, ignore, or dismiss?
- **Q5 (M3)**: portion trigger: every merge, every K merges, or by line budget.
- **Q6 (M6)**: is post-push detection by arch-review enough for the ADR fence?
- **Q7 (M7)**: K (paths), the protected globs and the shared-cause window.
- **Q8 (M7e)**: who repairs a red epic CI: a phase-level fix ticket, or a pseudo-ticket row for the epic?

## 11. Open questions, assumptions, unknowns (drafts for OPEN-QUESTIONS.md)

- [ ] Which `review_round` semantic and which total-verdict cap for M4 (Q1, Q2)? — owner: human (operator)
- [ ] What happens in `report` mode when the round limit is reached (Q3)? — owner: human
- [ ] What happens to a bot-only CHANGES_REQUESTED on a ticket→epic PR once bots are not asked (Q4)? — owner: human
- [ ] Portion trigger and thresholds (Q5)? — owner: human
- [ ] Is detection of a decision-changing repair by arch-review after the repair merged acceptable for M6 (Q6)? — owner: human
- [ ] Values of K, protected globs and shared-cause window (Q7)? — owner: human
- [ ] Who repairs a red epic PR CI (Q8)? — owner: human
- [ ] Does the Claude Code compaction documentation (a skill keeps its first 5,000 tokens) apply to plugin commands such as `deliver.md`, and was a post-compaction failure ever observed? — owner: human (audit author)
- [ ] Do `claude-sonnet-5-6` and `claude-opus-5-6` accept the efforts the grid assigns (sonnet xhigh/high/medium/low, opus high) on the installed Claude Code? — owner: constraints line
- [ ] Is a bump to `adr-014.v10` plus a retired `adr-014.v9` required for a stored v9 run, as code reading predicts? — owner: constraints line (spike S1)
- [ ] Keep or re-capture `tests/fixtures/captured/claude-statusline.jsonl` and `claude-stream-research.jsonl` (3 occurrences each of the 5-5 ids)? — owner: human
- [ ] Does the Codex code-review host (`codex-code-review-context.cjs`) accept an interim review on a partly merged epic? — owner: system-state line (spike S2)
- [ ] Does the host accept a mid-ticket PLAN `files_modified` edit under its plan-digest binding (`planSha256`)? — owner: system-state line (spike S3)
- [ ] Do `source-contract.test.cjs`, `judgment-contract.test.cjs` or the reference-content fixtures pin reference digests such that editing `references/*.md` forces fixture updates? — owner: system-state line (run `make test-fast` after an edit; not run here)
- [ ] The audit numbers (94 ticket PRs, 46 requests, 12/175 escalations, 20k-line phase) come from a target project outside this repository; confirm them or accept them as given. — owner: human (audit author)
- [ ] Is there a deletion pool large enough to make the phase net-negative (Nice-to-have 1)? The largest found is about 120-160 lines. — owner: system-state line
- [ ] Does any prompt other than `integrator.md:3,44-47` claim a review that did not run? Exhaustive sweep not done. — owner: system-state line
- [ ] Is the ADR decision structure (ids / file scopes) acceptable as a template change if F1 is ever wanted? — owner: human

Spike recommendations (not run; throwaway code is out of scope for this line):
- `/gsd-spike "stored adr-014.v9 run with a 5-5 id under a v10 palette: does the run store throw or drop?"` (S1)
- `/gsd-spike "interim delta code review on a draft epic PR with partial ticket membership, Claude and Codex hosts"` (S2)
- `/gsd-spike "mid-ticket PLAN files_modified widening accepted by claude-delivery-host plan-digest binding"` (S3)
- `/gsd-spike "reviewers.cjs reinit early return for non-integration base is recorded as review.complete in the publish flow"` (S4)

## 12. Verification log

Tool calls are named with their arguments. Working directory for all: `/Volumes/KINGSTON/.wt-claude-shipyard/inv-025`.

- **V01** `git rev-parse HEAD && git status --short` → `f6adb8543a358171a50bed52aba99a8ef06a60e4`; `?? .planning/investigations/INV-025-review-autonomy-models/`.
- **V02** `wc -l plugins/delivery-pipeline/commands/{deliver,decompose,investigate}.md` → 2053, 829, 308 lines.
- **V03** Grep `claude-(opus|sonnet)-5-5` (count, excluding `.planning/investigations`) → 346 occurrences in 74 files; Grep `(opus|sonnet)-5-5|Opus 5\.5|Sonnet 5\.5` → 380 in 79 files. Active-code hits: `plugins/delivery-pipeline/scripts/{auto-route,runtime-adapters}.cjs`, `commands/deliver.md`, their mirror copies, `tests/**` (about 38 files), `CLAUDE.md` (2), `README.md` (1), `docs/gsd_multilevel_delivery_pipeline.md` (5).
- **V04** Grep `(opus|sonnet)-5-5` in `plugins/delivery-pipeline` → `commands/deliver.md:278`, `scripts/auto-route.cjs:21-22`, `scripts/runtime-adapters.cjs:23-24`.
- **V05** Grep `adr-014\.v9` (count) → 21 occurrences in 11 files incl. `model-policy-internal.cjs:26`, `runtime-adapters.cjs:28`, `CLAUDE.md`, tests (`model-policy` 6, `run-contract` 4, `marketplace-install` 2).
- **V06** Read `scripts/runtime-adapters.cjs:1-90` → `recordedPolicyFor` (`:31-40`) accepts only `ACTIVE_POLICY_VERSION`; `recordedPalette` (`:42-44`).
- **V07** Read `scripts/run-store.cjs:272` and `:449-466` → `RETIRED_POLICY_VERSIONS = {v6, v7, v8}`; a record is dropped only when `error.code === 'UNSUPPORTED_POLICY_VERSION'` and the version is retired.
- **V08** Read `scripts/run-contract.cjs:161-193` → version → `UNSUPPORTED_POLICY_VERSION`; hash mismatch → `POLICY_IDENTITY_CONFLICT`; model not in the version's palette → `UNSUPPORTED_MODEL`.
- **V09** Read `scripts/model-policy-internal.cjs:225-336` → `runtime_repair_prerequisites` carries `model`; `POLICY_HASH = sha256(stableStringify(POLICY))`; the packet's policy JSON shows `"model":"claude-sonnet-5-5"` in `runtime_repair_prerequisites.claude`.
- **V10** `git log --oneline -n 12 -- plugins/delivery-pipeline/scripts/runtime-adapters.cjs`; `git show --stat --format='%h %s%n%b' 43254ef89` → 38 files, 254 insertions, 253 deletions; body: "The policy fingerprint covers the version and grids but not the concrete model ids, so the version moves … The run store now drops retired v8 runs"; `git show 43254ef89 -- capabilities/delivery-pipeline/capability.json plugins/delivery-pipeline/scripts/{pipeline-config,run-store,model-policy-internal}.cjs | grep -E '^[+-][^+-]'` → version const, 4 Codex palette lines, retired set.
- **V11** `git show --stat --format='%h %s' bf7a20bcc` → 17 files, +130/−370.
- **V12** `git log --no-merges --grep='^T-54-' --format='%h' | wc -l` → 16; numstat awk over `plugins/delivery-pipeline commands skills references` (excluding `plugins/shipyard`) → add 369, del 122, 12 files; over `tests` → add 2266, del 361, 17 files.
- **V13** `git show --shortstat` and `--numstat -- plugins/delivery-pipeline` / `-- tests` for `647044785`, `ed49707a0`, `0878fb861`, `bf7a20bcc` → values in section 4.
- **V14** Read `tests/unit/runtime-file-digests.json` → 2 pinned files; Read `scripts/refresh-runtime-digests.cjs`; Read `tests/unit/source-contract.test.cjs:1783-1799` (asserts `CLAUDE_MODEL_ALIASES` equals the 5-5 ids).
- **V15** Read `CLAUDE.md` → `:76-84` (generated mirror; `host/` never edited by hand), `:91,102-107` (ids; "earlier policy versions are not recognized … the run store skips it and deletes it at its next write"), `:137-138` (digest pin rule); Read `plugins/shipyard/package-build.json` → version and digest fields.
- **V16** Grep `T-47-\d\d` in `plugins/delivery-pipeline` → `deliver.md:64,66`, `investigate.md:239-240`, `arch-review.md:40,42`, `pr-sentinel.md:39,41`, `SKILL.md:44,46`.
- **V17** Grep over `tests`, `scripts`, `capabilities`, `plugins/shipyard`, `*.json` for the T-47 paragraph and "leave changes uncommitted" → only mirror copies and `tests/unit/architecture-target.test.cjs:38` (`ticket/T-47-08`, a ticket id).
- **V18** Grep `Atomic commits|uncommitted` → `SKILL.md:50,259`, `deliver.md:70`; Read `deliver.md:962-990` (`:974-975` "commit atomically with the prefix"); Grep `commit` in `scripts/claude-delivery-host.cjs` → `:93-94` `hostFinalizesCommit: true`; Grep in `scripts/delivery-commit-finalizer.cjs` → `:35-54` subject from the ticket title; Grep `NEUTRAL_DELIVERY_RULES_HINT` → `pr-hygiene.cjs:207-208`, `deliver-dispatch.cjs:206`, tests compare it to the constant.
- **V19** `grep -c '"critical"' .planning/graph/tickets.json` → 0; `grep -rn "critical" scripts/validate-graph.cjs | wc -l` → 0; `grep -rln "\.critical" plugins/delivery-pipeline/scripts` → 5 files (4 read `row.critical`: `claude-role-host.cjs:228,418`, `codex-arch-review-context.cjs:772`, `codex-code-review-context.cjs:281`, `deliver-dispatch.cjs:117`; `model-policy-internal.cjs` reads `signals.critical`); Grep `\bcritical\b` in `commands` → `decompose.md` 8, `deliver.md` 13.
- **V20** Read `scripts/phase-code-review.cjs` (all 716 lines): `:201-210` `evaluateGate`, `:212-220` `fixTickets`; Read `scripts/deliver-dispatch.cjs:1738-1761` (`aggregateReview`), `:2797-2822` (arch-review builder gate); Grep `evaluateGate|verifyCodeReview|phase-code-review` in `scripts` → consumers `deliver-dispatch.cjs:1748,2819`, `epic-runtime.cjs:916`, `gate-trailer.cjs:566`.
- **V21** Read `scripts/code-review-core.cjs:6-7,40-60,136-176,219-240,262-300,360-445`; Read `scripts/role-artifact.cjs:3015-3065,3250-3275`; Grep `countableVerdicts|roundLookup|repairAllowed|ROUND_CAP|ROUND_CEILING|nextRound` over `plugins/delivery-pipeline` → 36 occurrences in 5 scripts; over `tests` → 73 in 10 files.
- **V22** Read `scripts/sentinel.cjs:764-891,1735-1795,2120-2260`; Read `scripts/reviewers.cjs:25-84,150-265,770-889`; Read `scripts/deliver-dispatch.cjs:1540-1583`; Grep `rerequest|reinit` in `deliver.md`, `pr-sentinel.md`, `reviewers.cjs`, `claude-delivery-host.cjs`, `deliver-dispatch.cjs` (166 hits in 16 files overall).
- **V23** Grep `phase-code-review|evaluateGate|code_review|codeReview|code-review` over `sentinel.cjs`, `front.cjs`, `state-sync.cjs` → one hit, `front.cjs:1320`.
- **V24** Read `commands/deliver.md:1-135,178-239,302-322,1680-1706,1707-2060`; Read `scripts/epic-branch.sh` header (`pr` = "open the draft epic->base PR once the epic has commits"); Grep `epic-branch\.sh pr` in `deliver.md`.
- **V25** Read `scripts/claude-role-host.cjs:540-640`; Grep `merged|status !==` in the same file (merged-PR requirements are at `:681-760`, integrator side); Read `scripts/architecture-target.cjs:40-71` (`phaseBinding` subject includes `tickets=<membership digest>`).
- **V26** Read `scripts/failure-signature.cjs:340-430`; Read `scripts/state-sync.cjs:1055-1100,1215-1260`; Grep `statusCheckRollup|ghChecks|check-state` in `deliver-dispatch.cjs` → no match.
- **V27** Read `scripts/scope-gate.cjs` (all 160 lines); Grep `scope-gate` in `plugins/delivery-pipeline` → `deliver-dispatch.cjs:644,1203,1271`, `base-merge.cjs:879`; Grep `outside` in `delivery-commit-finalizer.cjs` → `:265,298,455,493`; Read `deliver-dispatch.cjs:846-862` (`publicationScopePins`); Grep exports of `path-owner.cjs` → `parse, owns, mayIntersect, literalPrefix, isGlob, segMatch, GRAMMAR`; Grep `mayIntersect|ancestors` in `validate-graph.cjs` → overlap section from `:468`; Grep over `tests` → 7 files reference `scope-gate`, 37 reference `files_modified`/finalizer.
- **V28** Read `references/code-review.md` (237 lines); Read `references/arch-review.md:1-130`; Read `references/integrator.md:1-70`; Grep `over-engineer|overengineer|complexity|speculative|YAGNI|no requirement|trace` in `references` → only `pr-sentinel.md:125` (`complexity` signal); Read `code-review-core.cjs:290-300` (`rule` is a free kebab label).
- **V29** Read `commands/decompose.md:605-700` (Gate 2, approval summary `:637-649`, pre-authorization `:651-686`); Grep headings and `Gate 2` in `decompose.md`.
- **V30** Read `templates/adr/ADR.md` (Decision = free-text bullets); Read `scripts/adr-ingest.cjs:60-130`.
- **V31** Glob `plugins/delivery-pipeline/templates/**/*` → `adr/ADR.md`, `inv/{DECISIONS,OPEN-QUESTIONS,OPTIONS,PROBLEM,RESEARCH,RISKS}.md` (no `RESEARCH-CONTRACT.md`); Grep `RESEARCH-CONTRACT` in plugin, tests, scripts → `deliver-dispatch.cjs:56,2494`, `investigate.md:99`.
- **V32** `wc -c` → `deliver.md` 132,096; `decompose.md` 51,378; `code-review.md` 14,930; `arch-review.md` 12,675; `integrator.md` 9,046; `pr-sentinel.md` 45,598; `SKILL.md` 18,577. Preamble ranges from Read/Grep headings: `deliver.md:19-72`, `SKILL.md:8-52`, `arch-review.md:3-48`, `pr-sentinel.md:3-59`.
- **V33** `wc -l tests/unit/{phase-code-review,code-review-core,codex-code-review-context,role-artifact,model-policy,dispatch-boundary,claude-runtime-host}.test.cjs` → 1452, 610, 1807, 2669, 932, 4338, 878; `grep -rlE` counts over `tests`: `scope-gate` 7, `failure-signature` 10, `reviewers\.cjs|reinit` 20, `delivery-commit-finalizer|files_modified` 37.
- **V34** Three Bash calls were denied by the sandbox with "requires approval": a compound `ls`, a `head` on a computed path, and a compound `awk`/`grep`. Not retried; equivalent facts came from Read/Grep.
- **V35** Grep `not in this run|not in the run|outside (this|the) run|not in scope|not selected` in `plugins/delivery-pipeline` → no escalation text; only unrelated hits (`FOREIGN_EDIT` messages in decompose hosts). Read `deliver.md:128-177` (park/escalation prose).
- **V36** Grep `compact|compaction|PreCompact|re-read` in `plugins` (excluding mirror) → no compaction instruction anywhere (hits are unrelated uses of "compact"/"re-read").
- **V37** Grep `min_cli|claude-(sonnet|opus)|fable` in `scripts/pipeline-config.cjs` → `min_cli` only in the Codex palette (`:169-248`); Claude keys are tiers (`:38`) and `fable` config; Grep `min_cli|effort` in `scripts/model-capability.cjs` → support is read from a host snapshot (`supported_efforts`), not a static table.
