# INV-025 — line 1: system state (research artifact)

Line: `system-state`. Subject: `INV-025-review-autonomy-models:system-state`.
Feeds: RESEARCH.md "Current system state".
Baseline: `f6adb8543a358171a50bed52aba99a8ef06a60e4` (Shipyard v1.3.0).
Policy hash (from the context packet): `b9367910886421dd43584516ce09f345afc87ba4d5c4c0830ae294ecdc62205a`.
Policy signals (DATA, preserved as given): `{}` (no signals, so the base rung applies; the caller's explicit selection was `claude-sonnet-5-5` / `xhigh`).

Paths are relative to `plugins/delivery-pipeline/` unless they start with another root
(`tests/`, `docs/`, `scripts/`, `plugins/shipyard/`, `.planning/`). Line numbers were re-read at the baseline.

## 0. Method, evidence conventions and limits

**Evidence convention.** Every finding below names the command that produced it. Most searches ran
through the Grep tool (ripgrep) and the Read tool; each is written as the equivalent reproducible
command (`rg -n '<pattern>' <path>`, `sed -n 'A,Bp' <file>`). Git, node and `wc` commands ran in the shell.
Where a finding is an inference from reading code rather than a command result, it is labelled
**[inference]** and the next check is named. Where nothing in the repository can check it, it is labelled
**[assumption]** or **[unknown]** and also appears in section 10.

**Baseline and deployment state (rule "absence is hypothesis #1").** None of the audit items says "X does
not happen in env"; each says "the code does Y today". The checks below show that the audited code is on the
integration branch and in the v1.3.0 release, so there is no unmerged-PR or undeployed-build explanation for
any item:

- `git rev-parse HEAD` → `f6adb8543a358171a50bed52aba99a8ef06a60e4`.
- `git rev-parse origin/main` → `f6adb8543a358171a50bed52aba99a8ef06a60e4` (same commit).
- `git branch --contains f6adb8543 -r` → `origin/HEAD -> origin/main`, `origin/main`.
- `git log -1` subject of HEAD: `feat(investigate): architecture levels with size estimates; release v1.3.0 (#771)`.
- `ls docs/releases | tail -3` → `v1.1.6.md v1.2.0.md v1.3.0.md`.
- `head -c 1200 plugins/shipyard/package-build.json` → `"version": "1.3.0+codex.568b921adcc33a36"` (the generated package is at 1.3.0).
- No deploy timestamp is reachable (no deployment environment exists for this repository; it is a plugin distributed through a marketplace). **[unknown]** whether a given operator has v1.3.0 installed; not needed for these items, which are about the source.

**Maps.** `ls .planning/codebase` printed nothing: there is no `/gsd-map-codebase` output, so the modules below were discovered directly.

**Limits hit in this session (reported, not worked around):**
- One compound shell command (`cd <dir> && wc -c <relative path> && ...` and one with `*.md`) was denied by the permission layer ("path computed at run time"). It was not retried. Equivalent information came from absolute-path commands and the Grep/Read tools.
- `claude --version` failed inside the sandbox (`operation not permitted: claude`). The installed Claude Code version and the model/effort support of the `5-6` ids could therefore **not** be checked. See U-1 in section 10.
- Statistics quoted by the audit (94 ticket PRs, 46 requests/32 refusals, 175 escalations, 12 escalations from one advisory, 8 integrator runs) come from a target project, not this repository. They were not re-measured. **[assumption]** until the audit owner supplies the source.
- No product code was changed and no delivery, live round or pdf-review was run. Only read-only commands and `node scripts/refresh-runtime-digests.cjs --check` and `node plugins/delivery-pipeline/scripts/model-policy-internal.cjs fingerprint` (both read-only) were executed.

## 1. Verdict table (every audit item)

| Item | Verdict | Decisive evidence (command → result) |
| --- | --- | --- |
| 6 Compaction | **Confirmed (size, position, absence of any instruction); documentation claim not checked** | `wc -c -l commands/deliver.md` → `2053 132096`; `rg -n '^## Step 0' commands/deliver.md` → `551`; `rg -n -i 'compact\|re-read' commands skills references` → no instruction about compaction; no `PreCompact`/`PostCompact` hook (`rg -n 'PreCompact\|PostCompact\|SessionStart' plugins/shipyard/hooks scripts/install-shipyard-claude-hook.sh` → only a `SessionStart` bootstrap hook that runs `ensure-gsd-core.sh`). |
| 9 Prompt debris | **Confirmed in full** (line numbers exact except where noted in 2.2) | `rg -n 'T-47-\|uncommitted\|Atomic commit' plugins/delivery-pipeline` → hits at the audit's lines; `executors.mjs:328-330` shows the two commit rules live side by side. `row.critical` has no writer (2.2). |
| 1 No ticket review | **Confirmed for Shipyard roles; bot figures unverified** | No Shipyard review role can run on a ticket-to-epic PR (`phase-code-review.cjs:96-99`, `claude-role-host.cjs:594-596`); the merge gate has no review-role term (`sentinel.cjs:2151-2242`). |
| 2 Report mode | **Confirmed** | `phase-code-review.cjs:204` → `const ok = current.mode === 'report' \|\| (...)`. Four consumers rely on `ok` (2.4). |
| 3 Rounds | **Confirmed, with a larger blast radius than the audit states** | `code-review-core.cjs:374-385,413-421` count every complete verdict; round number, delta lineage and the sealed-record checks all derive from the same `countable` list (2.5). |
| 4 Serial reviews | **Confirmed; line numbers shifted** | `deliver.md:1814-1815` and `deliver.md:2013-2014` (the audit says 2012). |
| A Portioned review | **Partly confirmed**: path-group parts already exist inside one review; no review runs during the phase | `code-review-core.cjs:140-160` `pathGroups`, `:8` `PART_BUDGET`; `claude-role-host.cjs:642`. The "tests and docs only sampled" cause is not visible in code. **[unknown]** U-6. |
| B Bot quota | **Confirmed mechanism; numbers unverified** | Bots are asked at publish (`deliver-dispatch.cjs:1562,1571-1583`), after every repair push (`claude-delivery-host.cjs:779-861,1144,1152`) and by the sentinel (`sentinel.cjs rerequestReviewOnce`). |
| C Complexity | **Confirmed** | `rg -n -i 'over-?engineer\|speculative\|simpler\|trace[sd]? to\|YAGNI' references` → only `references/inv-research.md:91` (a research role, not a review role). `commands/decompose.md:646-649` is prose only; no script checks it. |
| 5 Repairs | **Confirmed; line numbers shifted** | `deliver.md:1797-1801` and `deliver.md:1994-1996` (audit says 1797, 1995). |
| 7 Shared CI cause | **Confirmed** | `failure-signature.cjs:382` → `if (e.ticket !== ticket) continue;` in `readJournal(ticket)`. |
| 8 Epic CI | **Confirmed by code reading** | `state-sync.cjs:1074` reads checks inside the ticket-PR loop only; `epicInfo` (`:1218`) carries no checks; `deliver-dispatch.cjs:1738-1761` `aggregateReview` tests reviews only. |
| D File scope | **Confirmed mechanism** | `scope-gate.cjs:128` `outside = changed.filter(p => !covered(p))`, exit 1 with "This is a decision, not a retry" (`:155-160`); `deliver.md:1062-1063`. No extension path exists. The two incidents are not in this repository. |
| E External inputs | **Confirmed absence at Gate 2; incidents unverified** | `commands/decompose.md:651-686` asks only about risk-class pre-authorization (`delivery.preauthorized`). Nothing collects access or approvals. |
| F Run scope | **Confirmed mechanism; count unverified** | `deliver.md:1673-1676` instructs "If work must NOT be taken, park it" with `escalation-record.cjs mark`; the stop gate refuses a stop while the board lists actionable work (`deliver.md:1666-1672`). Step 1 scope selection (`deliver.md:697-721`) is a run-level choice the front does not know. |
| G Models | **Confirmed; the policy hash covers the concrete ids** | `runtime-adapters.cjs:22-26`, `auto-route.cjs:21-22`, `deliver.md:278`; 252 occurrences in 41 non-planning files (2.12). |

## 2. Per-item findings

### 2.1 Item 6 — compaction

**Today.** `commands/deliver.md` is 2053 lines and 132,096 bytes
(`wc -c -l /…/commands/deliver.md` → `2053 132096`, about 64 bytes per line). Section starts
(`rg -n '^#{1,3} ' commands/deliver.md`): preamble `17`, Principle `84`, Reviews `178`, PR sentinel `189`,
Agent models `239`, Integration model `302`, Telemetry `365`, Durable session handoff `414`, Tracker `448`,
Parallel work `477`, **Step 0 `551`**, Step 1 `697`, Step 2 `806`, Step 3 `900`, Step 4 `1082`,
Step 5 `1707`, Rules `2027`. Everything from Step 0 on is after line 326.

**The documentation claim** (a skill keeps its first 5,000 tokens after compaction, about 326 lines) is quoted
by RESEARCH-CONTRACT.md only. It was not fetched or tested. **[unknown]** whether it applies to a plugin
*command* file invoked as `/shipyard:deliver`, and whether the Codex generated skill (`plugins/shipyard/skills/shipyard-deliver`)
behaves the same. If the claim holds, Step 0 to Step 5 and the Rules are outside the retained window and the
preamble (lines 17-82, mostly the T-47 policy block, see 2.2) fills the retained window instead of the
operating steps.

**Existing mechanisms that do *not* cover it.**
- `session-handoff.cjs` (`deliver.md:414-446`) is cross-session ownership transfer; it states
  `automatic_transfer.allowed` stays false. It is not a compaction mechanism.
- The stop gate (`scripts/stop-gate.cjs`, `deliver.md:1666-1683`) refuses to *end* a run while the board lists
  actionable work; it does not re-inject prompt text.
- `rg -n 'PreCompact|PostCompact' …` found no hook. The only hook in the package is `SessionStart`
  (`plugins/shipyard/hooks/hooks.json:3`, runs `ensure-gsd-core.sh --launch-bootstrap`).

**Observed failure.** None searched, none found (the contract says none was searched).

**Consumers/tests a fix touches.** `commands/deliver.md` (production), its generated mirror
`plugins/shipyard/host/plugins/delivery-pipeline/commands/deliver.md`, and the Codex skill generated from it.
Tests that slice or search `deliver.md`: `tests/unit/deliver-builders-contract.test.cjs` (uses
`indexOf` markers such as `'**Integrator launch.**'`, `'**Manual dispatch and sealing.'`, so inserting lines
near the top does not move them), `tests/unit/source-contract.test.cjs` (10 refs), `tests/unit/judgment-contract.test.cjs` (23),
`tests/unit/gen-codex-shipyard.test.cjs` (24), `tests/smoke/codex-shipyard-smoke.sh` (16),
`tests/smoke/docs-smoke.sh`. `rg -c 'deliver\.md|SKILL\.md|integrator\.md|arch-review\.md|pr-sentinel\.md' tests`
→ 153 occurrences in 31 files. **[unknown]** whether any of them pins a line number or prompt length;
next check: `make test-fast` after the edit.

### 2.2 Item 9 — prompt debris

All paths verified with `rg -n 'T-47-|uncommitted|Atomic commit' plugins/delivery-pipeline` and `sed -n` reads.

**T-47 project history (Shipyard's own phase 47 task ids).**
- `commands/deliver.md:64-66` ("Keep the sealed T-47-05 core generation… T-47-16 generation built through the supported package builder").
- `skills/delivery-rules/SKILL.md:44-46`, `references/arch-review.md:40-42`, `references/pr-sentinel.md:39-41`: the same three lines.
- `commands/investigate.md:238-241` ("…until the complete direct ADR record/host guard is verified by T-47-06; the installed native acceptance remains T-47-08's obligation. Preserve the already accepted INV-014 research lines…").
- `commands/deliver.md:1880-1882` ("Genuine Codex and Claude acceptance are separate obligations… phase acceptance stays R8 INCOMPLETE").
  A test pins this phrase: `tests/unit/deliver-builders-contract.test.cjs:107` → `assert.match(integration, /R8 INCOMPLETE/)`. Deleting the sentence requires changing that assertion.
- A second block is duplicated with it in the same four files: "Delegated executors are already inside the
  coordinator-owned loop…" at `deliver.md:68-72`, `SKILL.md:48-52`, `arch-review.md:44-48`, `pr-sentinel.md:43-47`.
  It is the source of the "leave changes uncommitted" text (below), so it is not pure history.
- The whole "Architecture review follows the live PR target" preamble (`deliver.md:19-66`) is copied into
  `SKILL.md`, `arch-review.md` and `pr-sentinel.md`
  (`rg -l 'Architecture review follows the live PR target' tests plugins/delivery-pipeline` → those four plugin files, no test file).
- No test pins the T-47 sentences: `rg -n 'T-47-05|T-47-08|T-47-16|sealed T-47' tests` → only fixtures that use `T-47-08` as a ticket id (`tests/unit/architecture-target.test.cjs:38`) and INV-014 subject strings in `dispatch-record.test.cjs`/`run-contract.test.cjs`/`codex-arch-review-context.test.cjs`.
- A fifth copy exists and **is tracked**: `.shipyard/generated/gsd-delivery-rules/SKILL.md` (`git ls-files .shipyard` → that one file; its line 249 carries `<!-- shipyard-managed: gsd-delivery-rules -->`). It is the project-relative projection of `skills/delivery-rules/SKILL.md` that `scripts/gsd-tune.cjs:400-405` writes (`DELIVERY_RULES = '.shipyard/generated/gsd-delivery-rules'`) and `pipeline-config.cjs:36` reads (`PROJECT_DELIVERY_RULES`); tests: `tests/unit/gsd-tune.test.cjs:23-27,161`, `tests/unit/pipeline-config.test.cjs:384-386`. **[inference]** editing `SKILL.md` leaves this projection stale until `make gsd-tune-apply` regenerates it (CLAUDE.md "gsd-tune.cjs reports configuration drift and can apply safe host defaults"); next check: `make gsd-tune` after the edit and see whether it reports the projection as drifted.

**Commit-rule contradiction (confirmed, and it is wider than the audit lists).**
- "leave changes uncommitted": `SKILL.md:50`, `deliver.md:70`, `deliver.md:515-517` ("Workers edit and verify, they do not commit or push; the host validates scope and finalizes the signed commit"), `references/ci-fix.md:19`, `scripts/codex-delivery-host.cjs:2631,4170,4712,4807,5136`.
- "commit atomically": `skills/delivery-rules/SKILL.md:259` ("**Atomic commits.** In a target project use a plain Conventional Commits subject…"), `commands/deliver.md:974` ("commit atomically with the prefix `(T): ...`"), and the default `rulesHint` in `workflows/executors.mjs:213` ("commit atomically with a (T-id): prefix").
- Which one is live: `scripts/claude-delivery-host.cjs:93-94` passes `hostFinalizesCommit: true` and the hint "The trusted host stages and signs the commit after verification"; `workflows/executors.mjs:328-330` then emits "5. Do not commit." when `argv.hostFinalizesCommit` is set and "5. Commit atomically in the worktree" otherwise. `rg -n 'hostFinalizesCommit' plugins/delivery-pipeline` shows the only producer is the Claude host (`claude-delivery-host.cjs:94,122`) and the tests that set it. So the live path is "do not commit"; the "commit atomically" text is reachable only through the non-host branch and through the prose in `SKILL.md`/`deliver.md`.
  The executor result still allows `status "committed"` (`executors.mjs:333`); the word means "host-finalized".
- Test coupling: `tests/unit/claude-delivery-host.test.cjs:1471-1589` asserts a caller `deliveryRulesHint` survives; `tests/unit/deliver-dispatch.test.cjs:739,836,1775,1789` assert `prHygiene.NEUTRAL_DELIVERY_RULES_HINT` is or is not passed; `tests/unit/workflows-args.test.cjs:1442`. A change to `executors.mjs:213` or the hint text touches those.

**`row.critical` (dead graph signal, confirmed).**
- `scripts/deliver-dispatch.cjs:117` → `if (row.critical === true) signals.critical = true;`.
- Other readers: `claude-role-host.cjs:228,418`, `codex-arch-review-context.cjs:772`, `codex-code-review-context.cjs:281`.
- Writers: none. `rg -n 'critical' scripts/validate-graph.cjs scripts/plan-delivery.cjs scripts/gsd-sync.cjs scripts/frontmatter.cjs scripts/graph-dir.cjs scripts/state-sync.cjs scripts/front.cjs scripts/backlog-index.cjs` → no match; `rg -c '"critical"' .planning/graph` → no match; no template under `templates/` mentions it.
- The `critical` *policy signal* is not dead: callers pass `signals.critical` explicitly (`deliver.md:1904`), and `model-policy-internal.cjs:641-651` honors it. Only the graph-row source of it is dead. The `buildSignals` line plus the four readers are the deletable surface; `claude-role-host.cjs:228` validates `row.critical` as an optional boolean.
- Tests: `claude-role-host.test.cjs`, `codex-code-review-context.test.cjs`, `model-policy.test.cjs` use `critical`; **[unknown]** which assert a graph-row `critical: true`. Next check: `rg -n "critical: true" tests/unit`.

**Other prompt claims that are false today.**
- `references/integrator.md:3`: "Individual PRs were reviewed in isolation; you check what only the sum reveals." Ticket-to-epic PRs get no Shipyard review (2.3), so the premise is false. Test: `tests/unit/integrator-reference.test.cjs` reads the file (**[unknown]** whether it pins line 3).
- `commands/deliver.md:3` (frontmatter `description`) advertises "babysit to green (CI + CodeRabbit/Copilot re-init)", and `deliver.md:178-187` tells the orchestrator to "Review with shipyard's own roles (code-review, arch-review, integrator, review-fix)…plus GitHub's reviewers through `reviewers.cjs reinit`". Both describe the bot flow M3 removes for ticket-to-epic PRs.

### 2.3 Item 1 — no ticket review, and item B — bot quota

**What reviews a ticket PR today.**
- Shipyard roles: none.
  - `arch-review`: `commands/deliver.md:19-27` — ticket-to-epic and stacked ticket PRs report `skipped-by-target`. Code in `scripts/architecture-target.cjs` (`architectureTarget({ base, integrationBranch }).required`), used at `sentinel.cjs:2157`.
  - `code-review`: hard-limited to the integration-target epic PR. `phase-code-review.cjs:96-99` `rejectTicket` throws `CODE_REVIEW_TICKET_PR` ("this PR is a ticket PR; the phase code review applies only to the phase epic PR"); `phase-code-review.cjs:119-120` requires an integration-target PR; `claude-role-host.cjs:594-596` rejects `CODE_REVIEW_SKIPPED_BY_TARGET`.
  - `integrator`: phase level only (`deliver.md:1825-1829`).
  - `review-fix` (`references/review-fix.md`) repairs *bot* feedback; it is not a reviewer.
- Merge gate for a ticket PR (`sentinel.cjs:2148-2242`): diamond hold, `CHANGES_REQUESTED`, architecture gate only when `res.architecture.required`, checks (`ghChecks`, `:2166-2192`), bot review freshness (`reviewState.review_fresh`, `:2217-2239`), unresolved threads (`:2241`). **No term is a Shipyard review verdict**, so green CI plus resolved bot threads lands the PR.
- Review subjects are phase-bound: `target.phaseBinding({ graph, state, phase, repository, repo, branch, pr, head, base })` (`phase-code-review.cjs:149`, `claude-role-host.cjs:597`) and the sealed subject parsed with `phaseSubjectFields` (`role-artifact.cjs:3317,3336-3337`: `repository`, `tickets`, `pr`, `head`, `base`). The subject grammar has no "portion" member. **[inference]** a mid-phase portion review needs either a new subject form (excluded by PROBLEM.md out-of-scope "new contract ids") or reuse of the phase subject with partial membership. Next check: spike (S-1).

**Where Shipyard asks bots on a ticket PR (production consumers a "no bot request on ticket-to-epic PRs" change touches).**
- First request at publish: `deliver-dispatch.cjs:1562` `initializePublicationReview(...)` → `:1571-1583` runs `reviewers.cjs reinit <pr> --effect <id> --graph <dir> --ticket <T>`; legacy path `:678`; recovery paths `:1378-1389`.
- After each repair push: `claude-delivery-host.cjs:779-861` `reinitializeRepairReviewers`, and the call sites `:1144,1152`; Codex counterpart inside `codex-delivery-host.cjs`.
- By the sentinel: `sentinel.cjs` `rerequestReviewOnce` (calls at `:2211,2221`) and the front's `rerequest` action (`front.cjs`, `deliver.md:117-118,197`).
- The durable publication state machine *requires* the reviewer step to complete: `epic-runtime.cjs:1517-1519` (`reinit !== 'complete'` refuses), `run-controller.cjs:1497,2131-2149` (reservations that permit `reinit`/`request` effects), `epic-restart.cjs:763-766` (`'reviewer-reinit'` stage), `deliver-dispatch.cjs:1564-1567` (`facts.reinit = 'complete'`; `authority.settle({ ..., reviewers: true })`).
  So "do not ask bots" cannot simply remove the call: the publish ledger has a `reinit` stage that must settle, and recovery code recognizes `reviewer-reinit` as a pending stage. **[inference]** The smallest seam is inside `reviewers.cjs` `reinit`, which already has an early return that reports no requests and still completes the effect: `reviewers.cjs:789-793` → for a PR whose files are all development artifacts it returns `{ pr, coderabbit: { requested: false }, copilot: { requested: false }, lines: ['Development artifacts are excluded from review requests.'] }`, after which `:865-872` marks the effect `complete`. Extending that guard by target (base not the integration branch) would keep the ledger stage intact. Next check: read `reviewers.cjs:560-620` and the three callers' tests.
- Merge gate freshness for bots stays correct without requests: `reviewers.cjs:211-264` `reviewFreshness` returns `fresh: true` when `reviewDecision !== 'APPROVED'`; it only demands head-bound freshness when a bot has *approved*.
- Mechanics that produce the quota refusals (item B): `reviewers.cjs:115` `REVIEW_MARKER = '@coderabbitai full review'`; skip rule `:814` (`!force && lastRequest > 0 && lastBot <= lastRequest`) means a request is repeated after every bot answer *or* when the bot never answered once; the comment is posted per call (`:816`). Copilot is requested through `requestReviewer(COPILOT_BOT, true)` (`:818`).
- Tests: `tests/unit/reviewers.test.cjs`, `tests/unit/deliver-dispatch.test.cjs`, `tests/unit/claude-delivery-host.test.cjs`, `tests/unit/sentinel.test.cjs`, `tests/unit/run-controller.test.cjs`, `tests/unit/epic-restart.test.cjs`, `tests/smoke/sentinel-smoke.sh`.

**Statistics** (94 PRs: 7 bot reviews, 57 quota refusals, 24 skipped, 6 other; 46 requests then 32 refusals): not re-measured. **[assumption]**.

### 2.4 Item 2 — report mode

- `phase-code-review.cjs:201-210` `evaluateGate`: `ok = current.mode === 'report' || (state === 'current' && reuse && verdict === 'pass' && blocking_count === 0 && review_completeness === 'complete')`. In `report` the gate is `ok` for every state, including `owed`, `limit`, `unmatched` and an `incomplete` verdict. Mode default is `hold` (`pipeline-config.cjs:598`); values `report|hold` (`:1195`).
- Production consumers of `evaluateGate().ok`:
  1. `deliver-dispatch.cjs:1748` (`aggregateReview`, the epic "ready" step). Then `:1757-1759` additionally requires an authenticated `conform` architecture verdict for the exact head/base/PR, so in `report` mode the epic still needs architecture review but not code review.
  2. `deliver-dispatch.cjs:2819` (`flow.evaluateGate` inside the arch-review builder, which refuses in `hold` and not in `report`).
  3. `epic-runtime.cjs:898-916` (chat-independent epic runtime): `!phaseReview.evaluateGate(reviewed).ok` → `aggregate_code_review_unverified`.
  4. CLI `phase-code-review.cjs gate` (`:705`), used by the prelaunch gate in `deliver.md:1816-1824`.
- Other `report`-mode text: `phase-code-review.cjs:44-45,92-93,303,310,554` and `deliver.md:41-45,1800-1801,1808-1812`. These tell the operator `report` "applies to the whole project until it is set back to hold".
- Tests: `tests/unit/phase-code-review.test.cjs`, `phase-code-review-publish.test.cjs`, `code-review-foreign-contract.test.cjs`, `tests/unit/epic-runner.test.cjs`/`epic-coordinator.test.cjs` (epic readiness; **[unknown]** which exercise `report`). Next check: `rg -n "report" tests/unit/phase-code-review*.cjs tests/unit/deliver-dispatch.test.cjs`.
- Deletable: if `report` ceases to mean "nothing held", the `report` branches in `findingsComment` (`:302-310`), `refusal` (`:89-94`) and the operator-exit sentences can shrink; the config key `delivery_pipeline.code_review` (`pipeline-config.cjs:598,1195-1197`) is the compatibility surface.

### 2.5 Item 3 — round counting (M4) — what a change really touches

- `code-review-core.cjs:6-7` `ROUND_CAP = 3`, `ROUND_CEILING = 5`.
- `countableVerdicts` (`:374-385`) admits every `review_completeness === 'complete'` verdict that is a full-scope review, or a delta whose `prior_head` is already in `heads`. A `pass` and a `needs-fix` both count.
- `nextRound` (`:413-421`): `round = used + 1`; `scope = inherit ? 'delta' : 'full'` where `inherit` needs `coverageComplete(...)` over the countable verdicts; `limit` at `used >= (limit ?? ROUND_CAP)`.
- `roundLookup` (`:428-437`): reads extension records only when `countable.length >= ROUND_CAP`; `limit = min(ROUND_CEILING, ROUND_CAP + valid.length)`.
- `repairAllowed(round)` (`:445`) → `round === 1 || round === 2`.
- `lineageComplete` (`:386-393`) and `coverageComplete` (`:394-412`) walk the countable chain by `prior_head` to prove the delta reaches a complete full review.

So **one list (`countable`) is simultaneously (a) the lineage of deltas, (b) the round number, (c) the spend against the limit, and (d) the repair gate.** The decision "only `needs-fix` spends" needs spend split from lineage: if a `pass` were simply dropped from `countable`, a later delta whose `prior_head` is that pass would no longer satisfy `heads.has(verdict.prior_head)` (`:380`) and `coverageComplete` would fail, forcing a full review.
- Sealed-record checks that depend on the round number: `role-artifact.cjs:3259` (`review_round` must be 1..`ROUND_CEILING`), `:3025-3026` (carried findings need `review_round >= 2` and a predecessor), `:3050` (`original.review_round !== context.review_round - 1` → the carried predecessor must be exactly one round earlier), `:3304` (replay recursion bound: `lineage.active.size >= ROUND_CEILING` → `REVIEW_NATIVE_INVALID`).
  **[inference]** if passes stop spending and a chain of more than five verdicts is replayed, the `:3304` bound and the `:3050` "exactly one round earlier" rule are the places that would refuse. Next check: spike S-2 (`role-artifact.test.cjs`, `code-review-core.test.cjs`).
- Other consumers: `phase-code-review.cjs:130-136,144,167,175,182,227,304,539,553` (rounds_used, `repair: 'tickets'|'human'`, extend/ceiling text), `claude-role-host.cjs:621-623` (`roundLookup` → refuse `CODE_REVIEW_ROUND_LIMIT`), `codex-code-review-context.cjs:155`, `role-artifact.cjs:3259,3304`.
- Prompts that state the rule: `references/code-review.md:25-26` ("`review_round` Integer 1 through 5; a round above 3 runs only on a record an operator wrote"), `:49-55` ("Incomplete reviews never consume a round. The host owes rounds 1 to 3… Repairs are allowed after rounds 1 and 2 only"), `commands/deliver.md:38-45,1797-1815`.
- Tests: `tests/unit/code-review-core.test.cjs`, `code-review-extension-record.test.cjs`, `code-review-parts.test.cjs`, `phase-code-review.test.cjs`, `phase-code-review-publish.test.cjs`, `code-review-foreign-contract.test.cjs`, `codex-code-review-context.test.cjs`, `role-artifact.test.cjs`, `claude-role-host.test.cjs` (`rg -l 'repairAllowed|countableVerdicts|roundLookup|nextRound' tests` → 6 unit files plus `docs/audits/phase54/review-round-spikes.md`).
- Governing ADRs: ADR-032 (code review fallback) and ADR-035 (human-granted round), amended by DECISIONS.md "Only a needs-fix verdict spends…".
- How a pass burns the limit today **[inference from code + deliver.md]**: the integrator and phase arch-review run after code review; any push (including a fix for their finding) re-owes code review first (`deliver.md:1814-1815,2013-2014`), and a new head produces a new countable verdict even when it is a `pass`. Item 4 is therefore the producer of the wasted rounds that item 3 measures.

### 2.6 Item 4 — serial reviews (M5)

- `commands/deliver.md:1812-1815` ("Reviews run once on the final head: the integrator and phase architecture review are not launched until the verdict is current or the mode is `report`. Any push re-owes code review first.") and `:2011-2014` ("Any push re-owes code review first, then integration and architecture review on the final head.").
- Order is enforced by scripts, not only prose: the integrator "prelaunch gate" is `phase-code-review.cjs gate` (`deliver.md:1816-1824`); the arch-review builder refuses in `hold` mode without a current code verdict (`deliver-dispatch.cjs:2819`); `epic-branch.sh ready` → `aggregateReview` (`deliver-dispatch.cjs:1738-1761`) needs the arch verdict for the exact head.
- Each integrator outcome `needs-fix` → "fix tickets as new plans in the same phase → decompose Step 4 → next deliver" (`deliver.md:1994-1996`); that is the loop that re-runs all three reviews. The audit's "integrator 8 times / 4 times" is from a target project **[assumption]**.
- Head binding makes carry impossible by design: `deliver.md:59-61` "A moved head or base re-owes review; verdict carry is refused even for an identical tree." (ADR-033/038 head-sha binding; out of scope to weaken).
- The integrator is a *separate* sealed role with its own receipt (`role-artifact.cjs seal --role integrator`), run through `claude-role-host.cjs`/`codex-delivery-host.cjs`; the three roles do not share a head object, so "judge the same head and fix findings together" needs a new orchestration step, not a changed constant. Consumers: `deliver.md:1707-2026`, `scripts/claude-role-host.cjs` (integrator preparation `:670+`), `scripts/codex-delivery-host.cjs`, `scripts/deliver-dispatch.cjs` builders, `scripts/gate-trailer.cjs` (arch verdict status/trailer), `scripts/epic-runtime.cjs:898-916`.
- Tests: `tests/unit/deliver-builders-contract.test.cjs` (pins the Step 5 text structure, e.g. `restore < step5.indexOf('build arch-review')`), `claude-integrator-parts.test.cjs`, `codex-integrator-parts.test.cjs`, `judgment-contract.test.cjs`, `integrator-reference.test.cjs`, `trailer.test.cjs`.

### 2.7 Item A — portioned review

- Already existing: path-group parts inside one review. `code-review-core.cjs:140-160` `pathGroups(changes, budget)` groups changed paths by directory under a byte budget; `PART_BUDGET = { claude: 40000, codex: 10000 }` (`:8`); each part is its own session with its own dispatch/receipt, then a fresh final session verifies part claims and owns the verdict (`:177-250`, `deliver.md:1831-1844` for the integrator, same pattern for code review). `claude-role-host.cjs:642` builds `groups` from `changeInventory(options, worktree, range)`.
- Timing and subject: runs once, at phase end, over `deliver.md`'s Step 5, against the epic PR only (2.3). Delta rounds re-run the same machinery over `deliverBase..head` (`claude-role-host.cjs:623-624,641`).
- "Tests and docs only sampled": `references/code-review.md:3-5` scopes the role to "product code and functional tests"; the packet's change inventory comes from `changeInventory` (`claude-role-host.cjs`) and `development-artifacts.cjs` `productPathspec()` (`role-artifact.cjs:3039`). The word "sample" does not occur in the code-review prompt or core (`rg -n -i 'sampl' references/code-review.md scripts/code-review-core.cjs` → no match). **[unknown]** U-6: what made four full reviews `incomplete` (limitations naming unread tests/docs). Not visible in this repository; needs the target-project artifacts.
- Therefore "review in portions during the phase" is a *new* capability (a review role on ticket PRs or on partial membership), not a tuning of the existing partitioning. See 2.3 for the subject-grammar constraint.

### 2.8 Item C — complexity control (M8)

- Review role prompts: `references/code-review.md` (scope: "incorrect behaviour, security defects and data loss", architecture belongs to `arch-review`, `:3-6`), `references/arch-review.md` (sections: `Architecture review follows the live PR target`, `Verification contract`, `Input`, `Focused original judgment`, `Procedure`, `Output`, `Complete judgment artifact`), `references/integrator.md`. `rg -n -i 'over-?engineer|speculative|unnecessary|simpler|complexity|trace[sd]? to|YAGNI|scope creep|gold-?plat|mechanism' references` → only `references/inv-research.md:91` ("Do not add a mechanism that no Must criterion needs.", a research-role rule) and `pr-sentinel.md:125` (the word "complexity" as a signal name).
- Gate 2 text (`commands/decompose.md:646-649`): "the ADR's `Architecture level` and its estimate beside the actual ticket count and files. When the set clearly exceeds the estimate (for example more than 1.5× the tickets), say so and name the tickets that do not trace to a locked decision". Informational: `Step 4.1`'s mechanical Gate 2 passes iff `validate-graph.cjs` exits 0 (`:611-613`); no script reads the architecture level or estimate (`rg -n -i 'architecture level|architecture_level' scripts` → no match).
- Verdict vocabulary the arch-review role can emit is fixed by `gate-trailer.cjs` (`conform`, faults) and `code-review-core.cjs` (`SEVERITIES`, `VERDICTS`, rule label free text `^[a-z0-9-]{1,64}$`, `code-review.md:67-70`). A complexity finding can reuse the existing free `rule` label and WARNING/BLOCKER severities without a new contract field. **[inference]**; check by reading `normalizeResult` (`code-review-core.cjs`) in the spike if needed.
- Tests: `judgment-contract.test.cjs`, `integrator-reference.test.cjs` read the reference files (**[unknown]** exact pins).

### 2.9 Item 5 — repairs (M6)

Current paths:
- Phase code review `needs-fix`: `phase-code-review.cjs:212-220` `fixTickets` returns the BLOCKER findings' `fix_ticket {title, scope, files, depends_on}` when `repair === 'tickets'` (rounds 1-2, `repairAllowed`); `deliver.md:1797-1801` feeds them "into decompose Step 4 and the next delivery loop"; round 3-5 `repair: human` (`deliver.md:1801-1803`; `phase-code-review.cjs:214-215`).
- Integrator `needs-fix`: `deliver.md:1994-1996` → "fix tickets as new plans in the same phase (their base — the epic) → /shipyard:decompose Step 4 → the next /shipyard:deliver".
- "Decompose Step 4" is Gate 2 (`commands/decompose.md:609-691`), which ends in an `AskUserQuestion` approval (`:637-649`) and the pre-authorization question (`:651-686`). So every fix passes a human approval by construction.
- Mechanical parts that already exist and could be reused: `fix_ticket` records in the sealed finding index (`role-artifact.cjs read`), `validate-graph.cjs` (graph validation incl. file-conflict checks and the delivery verification admission, `decompose.md:615-636`), `path-owner.cjs` (the single ownership matcher: `parse`, `owns`, `GRAMMAR`), `scope-gate.cjs`, the repair roles `references/ci-fix.md` and `references/review-fix.md` with the repair rung ladder (`model-policy-internal.cjs:148-157`, `REPAIR_ROLES`).
- Deterministic check for "inside the phase's files and the ADR's decisions": the phase's files exist as the union of `files` over the phase's ticket rows (`target.phaseRows(graph, number, repo)`, used at `phase-code-review.cjs:46`); `path-owner.cjs owns(declaration, path)` answers membership exactly. **[inference]** There is no machine-readable form of "the ADR's decisions" that a script can compare a fix against: the ADRs are prose files (`ls .planning/architecture | grep -E 'ADR-0(14|21|32|33|35|36|38|39)'` → the eleven files listed in section 4). `scripts/adr-ingest.cjs` and `scripts/adr-bootstrap.cjs` exist (`Glob scripts/*`), but they were not read for this artifact, so whether they expose decision identifiers is **[unknown]**. **[unknown]** U-4: how the contract's "ADR decisions unchanged" check is meant to be decided without a model; the DECISIONS.md fence says "The deterministic check that decides this is open".
- Tests: `tests/unit/phase-code-review.test.cjs` and `codex-code-review-context.test.cjs` (`fixTickets`), `tests/unit/validate-graph-*.cjs`, `tests/smoke/graph-validator-smoke.sh`.

### 2.10 Item 7 — shared CI cause

- `failure-signature.cjs:352-365` `computeSignature(rawLog, job)` = sha256 of `error_class\ntest_id\nfile` (first 16 hex); `:369-386` `readJournal(ticket)` keeps only that ticket's events (`:382`); `computeVerdict(events, {signature, head, k})` (`:444`) yields `first|progress|repeat|repeat_exhausted|flake|flake_candidate|plan_defect` per ticket, with `flake` meaning a quarantine stands (`flake` with no later `flake_lift`) and `plan_defect` meaning `k` distinct signatures.
- Consumers: `codex-delivery-host.cjs:22,3277` (`computeVerdict` on the ticket's policy events), the `failure-signature.cjs verdict|rerun|lift` CLI, `ci-fix-context.cjs:7` (`computeSignature`), `attempt-history.cjs:39`, `escalation-record.cjs` (`mark`, `mark-plan-defect`), `log-event.cjs` (owner of the journal events).
- The journal is one file (`JOURNAL`, `failure-signature.cjs:~369`; events are ticket-keyed). A signature quarantine (`flake`) is per ticket, so the same advisory failing in 12 tickets is 12 verdict computations, 12 repairs and up to 12 escalations. No code reads a signature across tickets (`rg -n 'readJournal' scripts` → only `failure-signature.cjs` itself).
- "Not caused by the diff": the verdict enum has `flake_candidate` (same signature at the same HEAD, re-run before dispatch, `failure-signature.cjs:420-433`) and the `ci-fix` prompt exists (`references/ci-fix.md`), but **[inference, not command-checked]** nothing compares the failing check against the *base* branch or against other tickets. **[unknown]** U-5: whether a base-branch check read is already available (`ci-wait.cjs` and `check-state.cjs` were not read for this). Next check: read `check-state.cjs` and `ci-wait.cjs`.
- Tests: `tests/unit/failure-signature.test.cjs`, `escalation-record.test.cjs`, `attempt-history` tests, `tests/unit/log-event.test.cjs`, `tests/unit/ci-wait.test.cjs`, `tests/unit/repair-artifacts.test.cjs`.
- Statistics (12/12 escalations; ~17 of 175) **[assumption]**.

### 2.11 Item 8 — epic PR CI has no owner

- Per-ticket PR checks: `state-sync.cjs:1074-1096` (`ghChecks(pr.number, repo)` → `entry.checks {total, failing, pending, none_reported, unavailable, note}`) inside the loop over `tickets`. The epic is handled separately (`:1123-1228` builds `epicInfo[...] = { phase, repo, branch, base, exists, ahead, pr, landed, landed_reason, architecture, authenticated_architecture }`) — **no `checks` field**.
- The front (`front.cjs`) derives buckets from ticket entries (`:294` `ORDER = ['execute','publish','fix','finalize','merge']`); there is no bucket for an epic PR with red checks.
- `deliver-dispatch.cjs:1738-1761` `aggregateReview` verifies reviews only; the `epic-branch.sh ready` entry (`:303-304`) delegates to it. `rg -n 'statusCheck|checks|mergeStateStatus' scripts/epic-branch.sh` → no match.
- `ci-wait.cjs:1690-1703` waits on watched targets (epic binding mode polls `pollEpicTargets` and uses `reading.checks`), **[unknown]** whether the watch set includes the epic PR. Next check: read `ci-wait.cjs` `pollEpicTargets`/`epicWaitTargets` (`front.cjs:1880`).
- No incident is recorded (contract: "Code reading only, no incident").
- Tests: `tests/unit/state-sync-listing.test.cjs`, `front.test.cjs`, `epic-*.test.cjs`, `deliver-dispatch.test.cjs`, `ci-wait.test.cjs`, `tests/smoke/sentinel-smoke.sh`.

### 2.12 Item G — Claude model ids

**Active production pins** (`rg -n 'claude-(opus|sonnet)-5-5' plugins/delivery-pipeline README.md CLAUDE.md docs`):
- `scripts/runtime-adapters.cjs:22-26` — `CLAUDE_MODEL_ALIASES = { sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', fable: 'fable' }`. This is the single source for the grid's concrete ids: `model-policy-internal.cjs:20` copies it; `claude-dispatch-adapter.cjs:9,663,1063`, `claude-runtime-host.cjs:10,242,737,970`, `pipeline-config.cjs:1521`, `model-capability.cjs:39-40`, `usage-attribution.cjs:566` read it.
- `scripts/auto-route.cjs:21-22` — hook prompt text ("pin Sonnet to claude-sonnet-5-5 and Opus to claude-opus-5-5").
- `commands/deliver.md:278`.
- `README.md` (1), `CLAUDE.md` (2: the grid paragraph and the `claude-sonnet-5-5 and claude-opus-5-5` sentence), `docs/gsd_multilevel_delivery_pipeline.md` (5).
- Counts: `rg -c 'claude-(opus|sonnet)-5-5' <repo, excluding .planning docs/audits docs/releases plugins/shipyard>` → 252 occurrences in 41 files: 6 documentation/production files above plus **35 test, fixture and smoke files** (about 30 under `tests/unit`, 3 under `tests/smoke`, 2 under `tests/fixtures/captured`). The heaviest: `tests/unit/model-policy.test.cjs` (58), `dispatch-boundary.test.cjs` (38), `claude-runtime-host.test.cjs` (28), `claude-workflow-host.test.cjs` (13), `claude-role-host.test.cjs` (12), `repair-artifacts.test.cjs` (12), `source-contract.test.cjs` (11). The generated mirror carries 3 more (`plugins/shipyard/host/.../deliver.md`, `auto-route.cjs`, `runtime-adapters.cjs`). Historical records under `.planning/` and `docs/audits|releases` (144 occurrences in 77 files) are history, not active pins.
- Captured fixtures `tests/fixtures/captured/claude-statusline.jsonl` and `claude-stream-research.jsonl` contain the 5-5 id as observed runtime data; re-capturing needs `make capture-fixtures` (manual, scrubbed, `BOUNDARY=`) **[unknown]** whether a synthetic edit is acceptable.

**Policy version and hash — the model swap changes the hash even if the version string stays.**
- `model-policy-internal.cjs:26` `POLICY_VERSION = 'adr-014.v9'`; `runtime-adapters.cjs:28` `ACTIVE_POLICY_VERSION = 'adr-014.v9'`.
- `POLICY_HASH = fingerprintPolicy(POLICY)` (`:336`): sha256 of the stable-stringified `POLICY`, which includes `repair_prerequisites` and `runtime_repair_prerequisites` (`:332-333`), and those carry concrete model ids (`repairPrerequisitesFromRungs`, `:251-270`: `model: predecessorSelection.model`). The context packet's policy content shows it: `"runtime_repair_prerequisites":{"claude":{"ci-fix":{"repeat":{…"model":"claude-sonnet-5-5"…`. `node plugins/delivery-pipeline/scripts/model-policy-internal.cjs fingerprint` → `{"policy_version":"adr-014.v9","policy_hash":"b9367910886421dd43584516ce09f345afc87ba4d5c4c0830ae294ecdc62205a"}` (equals the packet hash).
  The commit message of the last grid change says "The policy fingerprint covers the version and grids but not the concrete model ids" (`git show -s 43254ef89`); at this baseline that is **not accurate for the repair-prerequisite entries**, which embed the id. **[inference]** a swap changes `POLICY_HASH`; confirm by recomputing in a spike (S-3).
- Recorded dispatches/receipts: `run-contract.cjs:161-184` `policyIdentity`: a record with `policy_version` and a different `policy_hash` than `adapters.recordedPolicyFor(version, active)` yields `POLICY_IDENTITY_CONFLICT` ("policy version and hash disagree with registered authority"), not the soft path. The soft path (`run-store.cjs:272` `RETIRED_POLICY_VERSIONS = {v6, v7, v8}`, `:460-461` skips a record whose error is `UNSUPPORTED_POLICY_VERSION` and whose version is retired; CLAUDE.md: "the run store skips it and deletes it at its next write") applies only to a *different version string*. **[inference]** an unfinished run recorded under v9/old hash would hit `POLICY_IDENTITY_CONFLICT` if the version were not bumped. Next check: S-3.
- Precedent for the swap (calibration): `43254ef89` "feat(policy): move the Codex Sol grid to gpt-6.2-sol under adr-014.v9" — 38 files, +254/−253, of which production files: `CLAUDE.md`, `README.md`, `capabilities/delivery-pipeline/capability.json`, `docs/gsd_multilevel_delivery_pipeline.md`, `commands/deliver.md`, `scripts/auto-route.cjs`, `model-policy-internal.cjs`, `pipeline-config.cjs`, `run-store.cjs`, `runtime-adapters.cjs` (10 files, ~15 lines), the rest tests (28 files, ~240 lines); the commit carries the trailer `Runtime-Digest-Refresh: plugins/delivery-pipeline/scripts/runtime-adapters.cjs`. Earlier precedent: `bf7a20bcc` (HS-25) removed the v6/v7 registry (−233 LOC, 17 files).
- Other Claude-specific model matching: `claude-runtime-host.cjs:306-310` `modelMatchesSelection(observed, expected)`: `sonnet` → regex `^claude-sonnet-\d+(?:-[A-Za-z0-9.]+)*$` (any Sonnet generation), `fable` → regex, **everything else (`opus`) → exact equality**. `runtime-adapters.cjs:51-55` `matchesModelObservation` is exact except for `fable`. So Opus 5.6 is accepted only if the runtime reports exactly `claude-opus-5-6`; Sonnet 5.6 is accepted by regex. **[unknown]** the ids the installed Claude Code reports for the 5.6 models.
- Efforts: `claude-runtime-host.cjs:243,738,970` `supportedEfforts: EFFORTS` and `if (!EFFORTS.includes(effort))` — the host checks the effort against one global list (`low|medium|high|xhigh|max`, `model-policy-internal.cjs:28`), not a per-model list; `supportedModels` is `Object.values(CLAUDE_MODEL_ALIASES)` (`:242,970`). Applied effort is proven afterwards from the session transcript (`:334-357` `RUNTIME_EVIDENCE_MISMATCH`). **[unknown]** U-1: whether `claude-sonnet-5-6` and `claude-opus-5-6` support every effort the grid uses (Sonnet low/medium/high/xhigh; Opus high). The grid pairs, from `model-policy-internal.cjs:116-158`: Sonnet at `xhigh` (research, decomposition, integrator, arch-review, code-review, ci-fix repeat, review-fix repeat, executor critical), `high` (ci-fix/review-fix base), `medium` (executor, drift-check), `low` (pr-sentinel); Opus at `high` only (research very-complex, decomposition critical, integrator critical, arch-review critical, code-review critical, ci-fix/review-fix repeat_exhausted).
- The runtime capability probe (`claude-runtime-host.cjs:195-213`) runs `claude --version` and help and records `runtime_version`; there is no minimum-version constant for Claude (the Codex path has a "compatibility palette floor" of Codex CLI 0.169.0, per the `43254ef89` message). **[unknown]** whether a Claude Code floor is needed for the 5.6 ids.
- Generated and pinned artifacts: `plugins/shipyard/host/…` (3 mirror files hold the id), `tests/unit/runtime-file-digests.json` pins `runtime-adapters.cjs` and `claude-dispatch-adapter.cjs` (`cat` → 2 files). `node scripts/refresh-runtime-digests.cjs --check` → exit 0 now; changing `runtime-adapters.cjs` makes it exit 1 until `make refresh-runtime-digests` runs and the printed `Runtime-Digest-Refresh:` trailer is added to the commit (`scripts/check-runtime-digest-trailer.cjs` enforces it; CLAUDE.md Editing rules).

## 3. How the current paths join

### 3.1 Ticket path (epic-stacked)
`state-sync.cjs` → `front.cjs` buckets (`execute|publish|fix|finalize|merge`) → main loop executes (host finalizes a signed commit) → `deliver-dispatch.cjs publish <T>` (did-work gate, `scope-gate.cjs`, `comment-policy.cjs check`, `role-artifact.cjs validate/read`, `base-merge.cjs`, PR hygiene, `pdf-review:skip` label, `publish-gate.cjs`, push, draft PR, ledger, **first `reviewers.cjs reinit`**; `deliver.md:1033-1061`) → PR sentinel owns `fix|finalize|merge` (`deliver.md:189-238`) → `sentinel.cjs merge` gate (`:2148-2242`; checks, bot reviews, threads, arch gate only for integration targets) → squash into epic. Review/repair roles: `ci-fix` and `review-fix` (Claude: `workflows/fix-round.mjs`, `claude-delivery-host.cjs`; Codex: `codex-delivery-host.cjs`) → host re-commits/pushes → `reinitializeRepairReviewers`.

### 3.2 Phase path (Step 5, `deliver.md:1707-2026`)
All tickets landed → `epic-branch.sh pr` creates the epic→default PR → **phase code review** (`phase-code-review.cjs status` → `deliver-dispatch.cjs build code-review` → host launch, parts + final → `publish` → `status`) → `gate` prelaunch → **integrator** (host-prepared, parts + final; writes `INTEGRATION.md` from `evidence_markdown`) → `gsd-sync.cjs` → restore epic worktree → **phase arch-review** (`build arch-review` → launch → `gate-trailer.cjs verify`) → `epic-branch.sh ready` (`aggregateReview`: code gate + arch `conform`) → human merges.

### 3.3 Repair loops
- Review-driven: code review `needs-fix` (rounds 1-2) → `fix-tickets` → decompose Step 4 (human Gate 2) → next deliver → new epic head → code review re-owed (counts a round).
- Integrator-driven: `needs-fix` → fix tickets → decompose Step 4 → next deliver → code review → integrator → arch (all re-owed).
- CI-driven: `fix` bucket per ticket → `ci-fix` (signature verdict per ticket) → push → `reviewers.cjs reinit`.

### 3.4 Scope paths
- Ticket scope: `scope-gate.cjs` (declared `files_modified` via `path-owner.cjs owns`, three-dot diff against the resolved base, diamond tree base via `diamond-parents.cjs scopeBase`), run at publish (`deliver-dispatch.cjs:644,1203,1271`) and after base-merge (`base-merge.cjs:879`). Plan-level: Gate 2 `validate-graph.cjs` rejects empty `files_modified` and unordered overlap. The host finalizer also checks the in-scope diff before it creates the signed commit (`deliver.md:515-517` "the host validates scope and finalizes the signed commit"; `executors.mjs:329`; the finalizer is `scripts/delivery-commit-finalizer.cjs`, called from `claude-delivery-host.cjs:12,362,658` with the plan's `files`). The finalizer's internal checks were not read; the contract lists the "post-run scope check" among the things not to weaken.
- Run scope: Step 1 (`deliver.md:697-721`) chooses tickets; for an ordinary `/shipyard:deliver` run the chosen set is not passed to the front or to `state-sync.cjs`. Scope inputs that do exist: `sentinel.cjs duty --scope a,b` (`sentinel.cjs:7,921`), the scoped views of run-control/epic-bound runs (`front.cjs:1880-1945,2221` `scope_tickets`; `stop-gate.cjs:309-341,510-566` has a scoped mode engaged only by an `epic_binding` marker, a `run_id` or `SHIPYARD_RUN_CONTROL=scoped`), and the `--parked` flags. **[inference]** the classic Step 1 scope therefore reaches the stop gate only as a list of tickets parked by hand, which is the mechanism behind item F; next check: read `stop-gate.cjs:500-570` and the `stop-gate-arm.cjs` marker writer. `state-sync.cjs --parked <ids>` is the session-level park channel that writes the board (`front.cjs:297-316` explains `front.cjs --parked` is render-only). `escalation-record.cjs mark` is the durable channel (journals and parks; lifts when the PR moves or on `clear`, `deliver.md:133-134,406-407`).

## 4. Packaging, release and rule mechanics that apply to any change here

- Source of truth: `plugins/delivery-pipeline/` (CLAUDE.md "Architecture"). `plugins/shipyard/` (176 tracked files, `git ls-files plugins/shipyard | wc -l`) is generated; its `host/plugins/delivery-pipeline/scripts` holds 127 files mirroring production scripts (`git ls-files plugins/shipyard/host/plugins/delivery-pipeline/scripts | wc -l`). `make package-shipyard-codex` regenerates it (`Makefile:6-7`). CI skips the staleness check for ticket PRs into `epic/*` but package tests compare the build with the committed mirror (CLAUDE.md line 81-84): a changed production file therefore appears twice in a diff (source + mirror) and `plugins/shipyard/package-build.json` (`version`, `digest`) and `.codex-plugin/plugin.json` change with it (seen in `81f54058a`, the round-extension ticket).
  **Counting rule used in this artifact:** "production files" means files under `plugins/delivery-pipeline/`, `scripts/`, `capabilities/` and docs that ship; generated mirror files are reported separately as ×1 per touched source file.
- Digest pin: `tests/unit/runtime-file-digests.json` pins exactly two files, `scripts/runtime-adapters.cjs` and `scripts/claude-dispatch-adapter.cjs`; `make refresh-runtime-digests` is the only way to change it (CLAUDE.md "Editing rules"; `scripts/refresh-runtime-digests.cjs` prints `Runtime-Digest-Refresh: <path>` lines that the commit must carry).
- Test entry points (CLAUDE.md "Tests"): `make test-fast` after each edit; `make test-unit`, `test-sentinel`, `test-docs`, `test-codex-shipyard`, `test-releases`; `tests/smoke/docs-smoke.sh` is the contract for documented commands; `make test-live` (one live round per runtime; needs gh auth and `SHIPYARD_LIVE_REPO`) and `make release VERSION=` ("tag once both runtimes have a fresh live receipt").
- Release: `docs/releases/v<version>.md` per release (`ls docs/releases`); `tests/smoke/release-notes-smoke.sh`, `make test-releases`.
- Codex parity: Codex artifacts are generated by `scripts/gen-codex-shipyard.cjs` from the Claude sources (CLAUDE.md "Architecture"); the Codex host scripts (`codex-delivery-host.cjs`, over 5,500 lines: `rg` hits reach line 5513; `codex-arch-review-context.cjs`, `codex-code-review-context.cjs`) consume the same `code-review-core.cjs` and `phase-code-review.cjs`, so a round-counting or report-mode change is Codex-visible even though the Codex *grid* is out of scope.
- ADRs that bind (not analysed here; constraints line owns it): `.planning/architecture/ADR-014-*` (policy, plus `-DATA-MODEL`, `-INTERFACES`, `-ROLLOUT`), `ADR-021-subscription-efficiency-per-runtime.md`, `ADR-032-code-review-fallback.md`, `ADR-033-review-input-routing.md`, `ADR-035-human-granted-review-round.md`, `ADR-036-parallel-epic-isolation.md`, `ADR-038-chat-independent-epic-delivery.md`, `ADR-039-retire-and-rerun-a-stale-executor-attempt.md` (`ls .planning/architecture | grep -E 'ADR-0(14|21|32|33|35|36|38|39)'`).

## 5. Test inventory per change area (existing coverage a fix touches)

| Area | Production files | Existing tests (unit unless noted) |
| --- | --- | --- |
| Prompt text (M1, 2.2) | `commands/deliver.md`, `commands/investigate.md`, `skills/delivery-rules/SKILL.md`, `references/{arch-review,pr-sentinel,integrator,ci-fix}.md`, `workflows/executors.mjs` | `deliver-builders-contract` (pins `R8 INCOMPLETE`, Step 5 structure), `judgment-contract`, `integrator-reference`, `source-contract`, `gen-codex-shipyard`, `files-contract`, `claude-delivery-host` (`deliveryRulesHint`), `deliver-dispatch` (hint), `workflows-args`; smoke: `docs-smoke.sh`, `codex-shipyard-smoke.sh` |
| Report mode (2.4) | `scripts/phase-code-review.cjs`, `deliver-dispatch.cjs:1738-1761,2819`, `epic-runtime.cjs:898-916` | `phase-code-review`, `phase-code-review-publish`, `code-review-foreign-contract`, `epic-*`, `deliver-dispatch` |
| Rounds (2.5) | `code-review-core.cjs`, `phase-code-review.cjs`, `role-artifact.cjs:3025-3304`, `claude-role-host.cjs:621`, `codex-code-review-context.cjs:155`, `references/code-review.md` | `code-review-core`, `code-review-extension-record`, `code-review-parts`, `phase-code-review(-publish)`, `role-artifact`, `claude-role-host`, `codex-code-review-context` |
| Bot requests (2.3) | `reviewers.cjs`, `deliver-dispatch.cjs:678,1371-1389,1562-1583`, `claude-delivery-host.cjs:779-861`, `sentinel.cjs`, `epic-runtime.cjs:1517`, `run-controller.cjs`, `epic-restart.cjs` | `reviewers`, `deliver-dispatch`, `claude-delivery-host`, `sentinel`, `run-controller`, `epic-restart`; smoke `sentinel-smoke.sh` |
| CI signature (2.10) | `failure-signature.cjs`, `codex-delivery-host.cjs:3277`, `ci-fix-context.cjs`, `escalation-record.cjs`, `attempt-history.cjs` | `failure-signature`, `escalation-record`, `log-event`, `repair-artifacts`, `ci-wait` |
| Epic CI (2.11) | `state-sync.cjs:1074,1218`, `front.cjs`, `deliver-dispatch.cjs:1738`, `ci-wait.cjs` | `state-sync-listing`, `front`, `ci-wait`, `epic-*`, `deliver-dispatch` |
| File scope (2.9/D) | `scope-gate.cjs`, `path-owner.cjs`, `diamond-parents.cjs`, `deliver-dispatch.cjs:644,1203,1271`, `base-merge.cjs:879`, `delivery-commit-finalizer.cjs` | `path-owner`, `base-merge`, `degenerate-green`, `diamond-worktree`, `deliver-dispatch`, `files-contract`; smoke `worktree-gates-smoke.sh` (14 `scope-gate` refs) |
| Gate 2 questions (E, C) | `commands/decompose.md:609-691`, `validate-graph.cjs` | `validate-graph-epic-jira`, `frontmatter`, smoke `graph-validator-smoke.sh` |
| Run scope (F) | `commands/deliver.md:130-176,1666-1683,697-721`, `stop-gate.cjs`, `state-sync.cjs --parked`, `escalation-record.cjs` | `stop-gate`, `stop-gate-arm`, `stop-gate-installed`, `front`, `escalation-record` |
| Models (G) | `runtime-adapters.cjs`, `auto-route.cjs`, `deliver.md:278`, docs, capability, `model-policy-internal.cjs:26`, `run-store.cjs:272` | `model-policy`, `dispatch-boundary`, `claude-runtime-host`, `claude-workflow-host`, `claude-role-host`, `repair-artifacts`, `source-contract`, `run-contract`, `run-store`, `pipeline-config`, `model-capability` (full list: 35 files, section 2.12); smokes `claude-runtime-smoke.sh`, `model-ladder-runtime-smoke.sh`, `claude-gsd-agent-smoke.sh` |

## 6. What can be deleted (verified candidates)

| Candidate | Where | Why it is deletable | Coupling |
| --- | --- | --- | --- |
| T-47 policy paragraph (3 lines × 4 files) | `deliver.md:64-66`, `SKILL.md:44-46`, `arch-review.md:40-42`, `pr-sentinel.md:39-41` | Project history; no test pins it | none found (`rg -n 'sealed T-47' tests` → no match) |
| Duplicated "Architecture review follows the live PR target" preamble in 3 files | `SKILL.md:~19-66`, `arch-review.md:3-54`, `pr-sentinel.md:~3-50` (the arch-review reference itself needs it) | Same text in four places | `judgment-contract`/`gen-codex` tests read these files **[unknown]** pins |
| T-47-06/T-47-08/INV-014 sentence | `investigate.md:238-241` | Project history | none found |
| `R8 INCOMPLETE` obligation | `deliver.md:1880-1882` | Project history of phase 47 | **test pin** `deliver-builders-contract.test.cjs:107` |
| `commit atomically` rules | `SKILL.md:259`, `deliver.md:974`, `executors.mjs:213,330` (non-host branch) | Live path is host-finalized | `claude-delivery-host.test.cjs`, `deliver-dispatch.test.cjs` hint assertions |
| `row.critical` graph signal | `deliver-dispatch.cjs:117`, `claude-role-host.cjs:228,418`, `codex-arch-review-context.cjs:772`, `codex-code-review-context.cjs:281` | No writer in graph tooling | tests that set `critical: true` on a row **[unknown]** |
| `report` branches (if `report` stops being "nothing held") | `phase-code-review.cjs:89-94,204-210,302-310` | Becomes unreachable semantics | config key stays for compatibility |
| `repairAllowed` / `repair: human` split by round | `code-review-core.cjs:445`, `phase-code-review.cjs:182,214-215` | If a bounded same-run repair replaces ticket fixes for in-scope findings | rounds/lineage coupling in 2.5 |
| `fix-tickets` → decompose Step 4 hop for in-scope fixes | `deliver.md:1797-1801,1994-1996`, `phase-code-review.cjs:212-220` | Replaced by same-run repair (M6) | out-of-scope fixes still need it |
| Per-class CodeRabbit/Copilot request on ticket-to-epic PRs | `deliver-dispatch.cjs:1562-1583`, `claude-delivery-host.cjs:779-861`, `sentinel.cjs rerequestReviewOnce` | M3 (no request on ticket PRs) | publish ledger `reinit` stage (2.3) |
| Registry growth precedent (not a deletion): `RETIRED_POLICY_VERSIONS` gains one entry per version bump | `run-store.cjs:272` (v6-v8 today) | `bf7a20bcc` removed the v6/v7 registry (−233 LOC) and `43254ef89` added v8 | only if a version bump is chosen |

Size anchors for later estimates (measured): `wc -l` → `deliver-dispatch.cjs` 3074, `sentinel.cjs` 2878, `front.cjs` 2276, `state-sync.cjs` 2080, `reviewers.cjs` 1104, `failure-signature.cjs` 691, `phase-code-review.cjs` 716, `code-review-core.cjs` 632, `scope-gate.cjs` 160, `escalation-record.cjs` 539; `deliver.md` 2053.

## 7. Item interactions that are facts of the current code (no recommendation)

1. Item 4 produces item 3's burned rounds: any push re-owes code review (`deliver.md:1814,2013`), and a new head makes a new countable verdict (`code-review-core.cjs:374-385`).
2. Item 2 and item 3 share one function: `evaluateGate`'s `ok` (`phase-code-review.cjs:204`) is computed from `status()`, which derives `rounds_used`/`state` from `roundLookup` (`:167`).
3. Item 5 and item 3 share `repairAllowed(round)`: whether the repair path is `tickets` or `human` is decided by the round number, which is the same counter M4 changes.
4. Item 1 (no ticket review) is the premise of item B (bot requests substitute for review) and of item 9's false `integrator.md:3` sentence; item A (portions) depends on item 1 existing as a subject type.
5. Item 7 (shared CI cause) and item 8 (epic CI) both live in `state-sync.cjs` + `front.cjs` buckets; item 7 also changes `escalation-record.cjs` counts that item F inflates.
6. Item F's escalations enter the same durable channel (`escalation-record.cjs mark`) as real blockers, so they raise the counts item 7 and item E are measured by.
7. Item G (model ids) shares one source file with the pinned digest (`runtime-adapters.cjs`) and touches ~35 tests; it has no code coupling to items 1-8 except through the policy hash, which changes the recorded-run behavior of *every* in-flight run (2.12).
8. M1 (compaction instruction) and item 9 (debris removal) edit the same first ~80 lines of `deliver.md`; removing lines 19-72 also moves Step 0 up by about 54 lines.

## 8. Known warts observed (not in the audit; evidence only)

- `deliver.md` states the same rule in prose and in code in many places (e.g. the round limit at `:38-45,1797-1815` and `references/code-review.md:25-26,49-55` and `phase-code-review.cjs:91-93,305`); a rule change has at least three text homes plus the host constant.
- `executors.mjs:213` default hint conflicts with its own `hostFinalizesCommit` branch (`:328-330`).
- The commit message of `43254ef89` misstates what the policy fingerprint covers (2.12); future model swaps should not rely on it.
- `deliver.md:2015-2023` describes the epic `ready` step (`epic-branch.sh ready` → `aggregateReview`) in terms of the architecture verdict and the code-review verdict only; CI of the epic PR is not mentioned (item 8).
- `front.cjs:297-316` documents a trap (`--parked` renders only); the same trap exists for `escalation-record.cjs mark` being used as a scope tool (F).

## 9. Spike candidates (per the contract: recommend, do not run)

- **S-1** `/gsd-spike "review subject grammar: can a code-review run bind a partial ticket membership of a phase under the existing shipyard.phase-code-review.v1 subject (phaseSubjectFields) without a new contract id?"` — validates 2.3.
- **S-2** `/gsd-spike "code-review-core.cjs: split lineage from spend — keep countableVerdicts for lineage and count only needs-fix against ROUND_CAP; run code-review-core, role-artifact and phase-code-review tests; check role-artifact.cjs:3050 and :3304 with a 6-verdict chain"` — validates 2.5.
- **S-3** `/gsd-spike "change CLAUDE_MODEL_ALIASES to the 5-6 ids with POLICY_VERSION unchanged and recompute POLICY_HASH; then with adr-014.v10 + v9 in RETIRED_POLICY_VERSIONS; run run-contract, run-store, model-policy tests on a recorded v9 dispatch"` — validates the hash/identity behaviour in 2.12.
- **S-4** `/gsd-spike "reviewers.cjs reinit: skip requests when the PR base is not the integration branch but still complete the publication effect; run reviewers, deliver-dispatch, run-controller tests"` — validates the seam in 2.3.

## 10. Unknowns, assumptions and next checks

(Each is also drafted for OPEN-QUESTIONS.md by the risks line; listed here as this line's input.)

- [ ] U-1 Does the installed Claude Code accept `claude-opus-5-6` and `claude-sonnet-5-6`, report those exact ids in the session transcript, and support every effort the grid uses (Sonnet low/medium/high/xhigh, Opus high)? `claude --version` was blocked in this sandbox. Next check: on the operator's machine run `claude --version` and one `claude -p --model claude-opus-5-6 --effort high` and `--model claude-sonnet-5-6 --effort xhigh` probe, or run the live round (`make test-live`). — owner: operator who holds Claude Code.
- [ ] U-2 Does the documented "first 5,000 tokens per skill after compaction" rule apply to a plugin command file `commands/deliver.md`, and to the Codex generated skill? Next check: Claude Code documentation lookup or a controlled compaction test. — owner: investigation owner (documentation check).
- [ ] U-3 Which tests assert prompt text that items 1, 9, M1 and M3 edit (`judgment-contract`, `integrator-reference`, `source-contract`, `gen-codex-shipyard`, `files-contract`)? Next check: `rg -n 'integrator.md|Individual PRs|Atomic|leave changes|critical: true' tests/unit` and `make test-fast` after the edit. — owner: implementer.
- [ ] U-4 What deterministic check decides "inside the phase's files and the ADR's decisions"? Files: union of the phase rows' `files` via `path-owner.cjs owns`; ADR decisions have no machine form (prose ADRs). — owner: operator (DECISIONS.md fence says open).
- [ ] U-5 Is a base-branch check read available to tell "CI failure not caused by the diff" from a diff failure (`check-state.cjs`, `ci-wait.cjs` read PR checks only so far)? Next check: read `check-state.cjs` and `ci-wait.cjs` `pollEpicTargets`. — owner: implementer.
- [ ] U-6 What made four full reviews `incomplete` on the 20k-line phase (unread tests/docs, part budget, `limitations`)? Not visible in this repository. — owner: audit owner (target-project artifacts).
- [ ] U-7 Is the epic PR in the CI watch set of `ci-wait.cjs` in epic-binding mode (`front.cjs:1880` `epicWaitTargets`)? Next check: read `epicWaitTargets` and `pollEpicTargets`. — owner: implementer.
- [ ] U-8 Do tests set a graph-row `critical: true` (deletion of `row.critical`)? Next check: `rg -n "critical: true" tests/unit`. — owner: implementer.
- [ ] U-9 Are the audit's target-project statistics (94 PRs, 46/32 requests/refusals, 175/12/17 escalations, integrator 8× and 4×, two scope incidents, ten external-input stops, ~20 run-scope escalations) reproducible? — owner: audit owner.
- [ ] U-10 Is a synthetic edit of `tests/fixtures/captured/claude-statusline.jsonl` and `claude-stream-research.jsonl` acceptable, or must they be recaptured with `make capture-fixtures`? — owner: repository maintainer.

## 11. Command log (reproducible)

Shell commands (run from the worktree root `/Volumes/KINGSTON/.wt-claude-shipyard/inv-025`):
- `git rev-parse HEAD`; `git rev-parse origin/main`; `git branch --contains f6adb8543 -r`; `git status --short`
- `wc -c -l plugins/delivery-pipeline/commands/deliver.md` → `2053 132096`
- `node plugins/delivery-pipeline/scripts/model-policy-internal.cjs fingerprint` → v9 / `b9367910…205`, exit 0
- `node scripts/refresh-runtime-digests.cjs --check` → exit 0
- `git show --stat --format='%h %s%n%b' 43254ef89`; `git log --oneline -S"adr-014.v9" -- …`; `git log -3 --format='%h %ad %s' --date=short -- plugins/delivery-pipeline/scripts/runtime-adapters.cjs`; `git show --shortstat 81f54058a`; `git show --shortstat bf7a20bcc`
- `git ls-files plugins/shipyard | wc -l` → 176; `git ls-files plugins/shipyard/host/plugins/delivery-pipeline/scripts | wc -l` → 127; `git ls-files .shipyard | wc -l` → 1
- `ls docs/releases | tail -3`; `ls .planning/architecture | grep -E 'ADR-0(14|21|32|33|35|36|38|39)'`; `ls tests/unit | grep -E '…'`; `ls tests/smoke`
- `head -c 1200 plugins/shipyard/package-build.json`; `cat tests/unit/runtime-file-digests.json`
- `wc -l` over the ten production scripts listed in section 6.

Search/read commands (Grep and Read tools; equivalent `rg`/`sed` forms): section headings of `deliver.md`; `rg -n 'T-47-|uncommitted|Atomic commit' plugins/delivery-pipeline`; `rg -n 'claude-(opus|sonnet)-5-5'` (counts per file, in and out of `.planning`, `docs/audits`, `docs/releases`, `plugins/shipyard`); `rg -n 'row\.critical|\.critical\b' scripts`; `rg -n 'hostFinalizesCommit|deliveryRulesHint'`; `rg -n 'evaluateGate|resolveCodeReviewMode' scripts`; `rg -n 'repairAllowed|countableVerdicts|roundLookup|nextRound|ROUND_CAP|ROUND_CEILING' scripts tests`; `rg -n 'reinit|rerequest|reviewers\.cjs' scripts`; `rg -n 'scope-gate'`; `rg -n 'readJournal\(|computeVerdict'`; `rg -n 'PreCompact|PostCompact|SessionStart'`; `rg -n 'RESEARCH-CONTRACT'`; plus `sed -n` reads of the files and line ranges quoted in each finding.

Not run (blocked or out of scope): `claude --version` (sandbox: `operation not permitted`), any delivery, live round, `make test-*`, pdf-review, and any network fetch of Claude Code documentation.
