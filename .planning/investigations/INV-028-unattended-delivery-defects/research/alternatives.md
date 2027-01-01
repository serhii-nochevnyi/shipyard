# INV-028, research line 2: alternatives and prior art (OPTIONS.md draft)

## 0. Inputs, method, limits

- Revision: `55d8c89ae6b2ceb4a125ef4be81d67a7ccd35531` (`git rev-parse HEAD`). `git status --short` shows only the untracked investigation directory.
- Problem: `PROBLEM.md`, sha256 `c323803a22e44719b67b40b13f9aef8538f5cf5297f4bfeb534362e93dc7790b` (`shasum -a 256 .planning/investigations/INV-028-unattended-delivery-defects/PROBLEM.md`, matches the packet).
- Policy hash in the packet: `adb3729614ef4bc6774ac9e895b7a394501f915494a253e81c6dcd4e74d510a2`. Runtime selection resolved by the caller: `claude-sonnet-5-6/xhigh`. Policy signals: `{}`.
- Method: static reading only (Read, Grep, Glob, read-only git). No test, delivery, live round or external review was run. Nothing below is verified by execution.
- One `wc -l` over a glob was denied by the permission layer (path computed at run time). Line counts came from a Grep count instead; nothing else depended on it.
- No `.planning/codebase/` map exists (`ls .planning/codebase`: no such directory).
- Line 1 (system-state) owns the full confirm/refute. The status column here is only as deep as needed to size a fix.
- Paths: `S/` = `plugins/delivery-pipeline/scripts/`, `C/` = `plugins/delivery-pipeline/commands/`.
- Line estimates are hand-written production lines added. They exclude tests and the generated mirror under `plugins/shipyard/` (`scripts/package-shipyard-codex.cjs:19-23` copies `plugins/delivery-pipeline` into it, so every change there appears twice in the diff). All estimates are **assumptions**.

## 1. Results that change the scope before any option is chosen

| Item | Finding | Evidence |
|---|---|---|
| I8 | **Not borne out: already fixed in v1.7.0.** The public status and comment are built by `extensionLine`, which omits the operator name. Commit `f3d3d39cd` (T-59-01, #849) removed it. The only "extended by <operator>" string left (`S/phase-code-review.cjs:683`) feeds a hygiene screen and is not published. That screen can still refuse `extend` because of the Git user name (dead check, deletable). | E1 |
| B1 | **Refuted for the Claude Workflow executor**, confirmed for the Codex host prompt. `workflows/executors.mjs:351` states the policy. `S/deliver-dispatch.cjs:226-227` and `S/codex-delivery-host.cjs:4040-4056, 4953-4956` do not. Whether the `delivery-rules` skill text reaches a Codex executor session is unverified. | E2 |
| C3 (worktree cache writes) | The `phase59/acceptance.md` failures for writes inside the worktree (entries 1, 3, 5) were addressed by T-60-06 (`0fd98dc80`, #875, REQ-270). Not rerun here. | E3 |
| H3 (preflight refusal) | Partly delivered: `S/sentinel-preflight.cjs:189-212` tolerates intact generated drift (added by T-60-11, `b1bf2392c`). The `--check` in a worktree part was not examined. | E4 |
| J1 (hint without `--graph`) | Not borne out by search: the one generator of this hint (`S/state-sync.cjs:1952`) includes `--graph`. A hint built differently would be missed. | E5 |
| I9 | No truncating consumer located. Codex passes the full job log (`S/codex-delivery-host.cjs:4858`) and refuses above 256 KiB (`S/ci-fix-context.cjs:12,137`). The only tail cut found is `S/phase-repair.cjs:48,651` (last 200000 characters), used to open fix tickets. | E6 |

## 2. Shared root causes (one change, several items)

| Root | Items | Mechanism | Evidence |
|---|---|---|---|
| R1 Sealed result bound to an exact head and base | A1, A2, A3, A5, B1 (effect) | Checks that can change the head run after sealing. Repair artifacts already accept an advanced base (`baseAdvanced`), executor artifacts do not. | E7-E10 |
| R2 Base-merge conflict state | A4, J3 | `sentinel.cjs act --action base-merge` runs `reconcile` first, which requires a clean tree, so a recorded conflict never reaches the existing resolve path. | E11 |
| R3 Profile chosen by argv prefix, silent sandbox default | C1, part of C3 | `admit()` falls back to `sandbox`. | E12 |
| R4 Requirement rows come only from ROADMAP bullets | H1 | REQ rows that exist only in `REQUIREMENTS.md` are never recomputed. | E13 |
| R5 "No criterion judged in this portion" treated as "no criterion findings" | I1, I4 | Carried criterion blockers are ignored by the displacement and override rules. | E14 |

## 3. Smallest fix per item

Class: **M** = required by a Must criterion. **N** = only needs a recorded outcome under the Must split as worded.

| ID | Status from this line | Smallest fix (deletion preferred) | Prod lines (+/-) | Class | Larger alternative adds |
|---|---|---|---|---|---|
| A1 | Confirmed (E7) | In both hosts run the existing `comment-policy clean --apply` **before** verification and signing, so verified bytes are clean; delete the amend-and-republish instruction (`C/deliver.md:1087-1090`). Caveat: `git diff <base>` omits untracked files (`S/comment-policy.cjs:485-491`), so the pass needs the new files marked intent-to-add in a private index (`S/delivery-commit-finalizer.cjs:287-293` already builds one). Manual findings still refuse. | +25..50 / -4 | M | A reseal command for any later head change |
| A2 | Mechanism inferred (E8, E9); exact publish path of the observed refusal unverified | Apply the existing `baseAdvanced` ancestor rule (`S/role-artifact.cjs:4733-4739, 4875-4877`) to executor artifacts on `epic/` and `ticket/` bases. A rewritten parent stays refused. Trade-off: the PR is published against a parent head that verification did not run on; CI and base-merge then cover it. | +8..20 | M | Re-run verification on the new base and reseal |
| A3 | Partly confirmed: `S/claude-delivery-host.cjs:1095-1098` refuses a moved base; the point that discards work *after* a fix round was not located | Send an ancestor base advance into the existing `reconcileRepairBase` branch (`:1078-1094`) instead of rejecting; same rule as A2. | +5..30 | M | As A2 |
| A4 resume | Confirmed (E11) | In the reconcile stage, a recorded conflict with `MERGE_HEAD` falls through to the existing resolve path (`S/base-merge.cjs:1265, 1359-1378`). With resume working, the raw push that orphans the claim is not needed. | +6..16 | M | Automatic resolver role (J3) |
| A4 generated files | Conflict rule confirmed (`S/base-merge.cjs:1582-1594`: declared file = real conflict); plans do declare the mirrors (E15) | Take the base edition for paths Git marks `linguist-generated` (`git check-attr`); add `.gitattributes` naming `package-build.json` and the mirror `plugin.json`. Package freshness is not checked on `epic/` and `ticket/` bases (`scripts/package-shipyard-codex.cjs:71-74`). Who regenerates before epic-to-main is an open question. | +8..15, +2 | M | Stop committing the content digest (installer change) |
| A5 | Confirmed (E10) | Pass `expectedTree` in `finalizedRepair`, computed like the executor path (`S/claude-delivery-host.cjs:949,960`). | +2..3 | M | none |
| B1 | Codex only (E2) | Add the sentence from `executors.mjs:351` to `executorResultPrompt`. Largely moot once A1 cleans before signing. | +1..3 | M | One shared prompt fragment for both runtimes |
| B2 | Confirmed: `scanText` has no heredoc state and `.sh` is the `hash` language (E16) | Skip heredoc bodies for shell files. Deleting `#` checking for `.sh` would be smaller but passes less than stated. | +12..25 | M | A real shell lexer |
| C1 subset/superset argv | Confirmed (E12) | A command that is a proper prefix or extension of a `host` entry is `not_allowed`, so Gate 2 (`inspectPlan`) and `assignPlan` refuse it before the executor. | +6..12 | M | Pre-run probe (below) |
| C1 unrecognized command | Confirmed (E12) | Gate 2 warning when an allow-list exists and no entry matches. Refusing would need every command listed (operator choice). | +6..12 | M | Refuse instead of warn |
| C1 output not shown | Confirmed: `failureReason` prints argv and summary only (E17) | Append the existing redacted `failureExcerpt` to the terminal refusal. | +8..15 | N | none |
| C2 | Confirmed: restore handles only paths inside `files_modified` (E18) | Also move aside (`moveAside`) untracked out-of-scope files that appeared during a sandboxed command. Never delete. | +8..15 | N (outside Must wording, but stops a run) | Verify in a throwaway copy of the worktree |
| C3 | Mechanism exists: `sandbox_grants` (`cache_read`, `loopback`, `unix_sockets`, `S/executor-sandbox.cjs:11-15,136-200`) and the `host` profile | **Close with reason:** declare the need by grant or `host` profile; signing agent and host state directory stay denied by design (`S/host-verification.cjs:582-590`). One README/`decompose.md` sentence. | 0 code, +3..5 doc | M (see sufficiency) | Pre-run probe |
| C4 | Confirmed for Claude: `claudeEnvironment` passes all of `process.env` except two provider keys (E19). Codex already deletes signing variables (`S/codex-runtime-host.cjs:1498-1508`) | Delete a closed list (graph dir, epic/session, `GIT_CONFIG_*`, signing) from executor and repair children only. | +6..12 | N | One shared scrub list for both runtimes |
| C5 copied commands | Confirmed: union of all owners' commands (`S/phase-repair.cjs:489,496`) | **Close with reason:** this over-verifies. Any narrower selection is a heuristic that can pass less than stated. A copied command that cannot run is caught by C1 at admission. | 0 | N | Relevance heuristic |
| C5 plan gaps | Not examined | Close, or add checklist lines to the decompose prompt. | 0..8 doc | N | Gate 2 dependency and mirror checks |
| D1 | Confirmed: no transient class; a failed line returns at once (E20). The exact stream shape of the capacity event is unverified | New code `PROVIDER_CAPACITY`; retry the **same** selection at most twice with a delay, only when no turn completed and the worktree is unchanged. No provider switching. `live-round.sh` reuse: close (the host already accepts sealed siblings, `S/codex-delivery-host.cjs:1183`). | +25..50 | M | Persisted backoff through `run-controller` retry; same class for Claude |
| E1 | Confirmed (E21) | Normalize `issues_found` whose findings are all `info` to `pass`, keeping the reported word. `pass` already permits `info`. GSD tools denial: close unless line 1 reproduces it. | +3..6 | M | Severity thresholds in config (not needed) |
| F1 | Confirmed: no second read root in the four hosts (E22) | Resolve a declared repo with `repo-resolve.cjs`, pin its SHA, materialize a snapshot, and grant it read-only with the existing `additionalDirectories` + Edit/Write deny + `denyWrite` pattern (`S/claude-role-host.cjs:1359-1377`). Record the SHA; refuse before launch if a declared repo cannot resolve. Detecting an **undeclared** repo is an open question. | +90..180, 1 declaration key | M | First-class multi-repo read set for all roles |
| G1 | Sentinel sandbox block **not reproduced** by earlier research (E23); the fallback duty pass is documented (`C/deliver.md:209-216`) | Remove the path from the instructions: stop launching the detached Claude guard, make the duty pass the path. Delivery then needs no manual repair, at the cost of main-loop context. | +8 / -40 doc | M | (i) delete the dead guard code; (ii) host gathers PR/check observations (INV-027 AU8, +30..80, does not cover pushes or merges); (iii) opt-in network grant (operator decision; default widening is out of scope, ADR-042 "Out of scope") |
| H1 | Confirmed (E13) | Build rows from ROADMAP bullets **plus** rows already in the owned `REQUIREMENTS.md`; status from the phase mapping. | +8..15 | N | One canonical requirement source |
| H2 | Refusal confirmed (`S/gsd-sync.cjs:640-646`) | Refusal names the command to run (`state-sync.cjs`). | +2 | N | gsd-sync runs the observation itself |
| H4 | Confirmed: invalid graph exits before the write, old `tickets.json` stays (E24) | Leave an invalid marker on failure; `state-sync` refuses while it is newer. Effect on consumers not traced. | +8..15 | N | Source digests in the graph |
| H5 | Never reproduced | Close. | 0 | N | none |
| I1 | Confirmed (E14) | Delete the `!unmet.length \|\|` early return in `fitFindings`. | +1 / -1 | N | none |
| I2 | Confirmed: written at `S/code-review-core.cjs:552`, read nowhere | Print it in the review comment. Deleting the field is smaller but hides the drop. | +2..3 | N | none |
| I3 | Confirmed: `acceptanceSweep` ignores the epic PR target (E25) | Narrow only when the target requires code review. | +4..8 | M | Review non-integration epic PRs too |
| I4 | Confirmed (E14) | Count carried criterion findings in `overridden`. | +1..3 | N | none |
| I5 | Not examined beyond `verifyOmittedPlanReference` (`S/role-artifact.cjs:3025,3158`) | Refuse before launch with the sealer's own condition; needs line 1. | +8..15 | N | Split the packet |
| I6 | Confirmed: any `ADR-ddd` in plan prose outside a code span is required (`S/codex-arch-review-context.cjs:753-763`) | Refusal says to wrap an example id in backticks; same check at Gate 2 so it fails before the run. | +3..10 | N | Require ids only from a declared field |
| I7 | Confirmed: entries keep the marker (`S/frontmatter.cjs:311-317`) and become the title (`S/code-review-core.cjs:259,268`) | Strip the marker for the title only. | +1 | N | none |
| J1 (other three) | Not examined | Close pending line 1. | 0 | N | One "open repair" rule |
| J2 | Mechanism confirmed: `ok` is the exit of `gh pr edit`, no re-read (`S/sentinel.cjs:2276-2281`) | On a failed edit re-read the base; equal to destination = ok. | +4..8 | N | none |
| J3 | Confirmed by design: real conflicts are left in progress (`S/base-merge.cjs:1596-1618`) | Close: needs judgement; A4 resume removes the manual Git part after resolution. | 0 | N | Conflict-resolution role |
| K1 | Confirmed: `rmdirSync(lock)` runs even after the isolation check throws; no dead-owner recovery (`scripts/bootstrap-shipyard-plugin.cjs:90-94,156-159`) | Record the owner pid in the lock, reclaim when dead; skip removal after a refusal. | +8..15 | N | Shared lock helper (`S/lock.cjs`) |
| K2 | Inferred: the installer removes the registered marketplace before adding the source (`scripts/install-shipyard-marketplace.cjs:152-155,205-207`) | Refuse when `--source` resolves inside the registered marketplace root, before `remove`. | +4..8 | N | none |
| K3 | Evidence test exists (`tests/unit/claude-pair-receipts.test.cjs:13`) | Close: intended gate. Optionally name the recorder command in the failure message. | 0..3 | N | Local pre-push check |
| L1 | Not reproduced here | Close as Nice-to-have, or fix per test. | 0 | N | Deterministic clocks and fixtures |
| L2 | Not reproduced. A `codex` on `PATH` changes the branch taken (`tests/unit/gen-codex-shipyard.test.cjs:1083-1087`) | Close; recheck after C4 (shared cause is an **assumption**). | 0 | N | Hermetic `PATH` in the runner |
| M1 | `recovery.unpublished_repairs` written at `S/base-merge.cjs:505-513`, read only by `tests/unit/base-merge.test.cjs:2033` | Delete the unread record (keep the kept ref). Helper duplication: close. | -5..10 | N | Dedupe the two runtimes |
| M2 | Not examined | One rule line in `decompose.md`, or close. | 0..2 doc | N | Gate 2 check |

## 4. The ladder

"Do nothing / close everything as documented" is not a level: it fails Must 1 (A1, A5, E1 are confirmed code paths that still need a person).

### Option A: Minimal

All class **M** rows: A1-A5, B1, B2, C1 (argv and warning), C3 (close with reason), D1, E1, F1, G1 (remove the path in instructions), I3. I8 is recorded as already delivered. Every class **N** row is closed with the reason in section 3.

- Production files: about 15-17 (`claude-delivery-host`, `codex-delivery-host`, `role-artifact`, `base-merge`, `comment-policy`, `host-verification`, `validate-graph`, `codex-runtime-host`, `checker-result`, the three decompose/planning hosts, `claude-role-host`, `deliver.md`, `decompose.md`, README, `.gitattributes`), plus generated mirrors.
- Lines: +225..450, -45..60.
- New: 1 error code, 1 repository declaration key, 1 recorded SHA field, use of one Git attribute. No new command, schema or approval prompt.
- Tickets: 10-12.

Calibration: phases 59, 60, 61 added 1351, 1723 and 644 lines in 13, 15 and 12 commits over `scripts/`, `commands/`, `workflows/` and root `scripts/`, with 14, 16 and 16 distinct ticket IDs (E26). That is 54-115 lines per commit, so 10-12 tickets could reach 540-1400 lines at the historical rate. The range above is the low, reuse-heavy case; treat the upper historical figure as the planning risk.

### Option B: Balanced

A, plus turn the small confirmed class **N** defects into fixes: C1 output, C2, C4, H1, H2, H4, I1, I2, I4, I5, I6, I7, the dead screen left by I8, J2, K1, K2, M1, M2. Plus one new mechanism, the **pre-run probe**: run the PLAN's sandbox-profile commands against the unchanged base with the same runner (`host-verification.run`) before launching the executor, and refuse or ask for re-profiling on environment denials only.

- Production files: A + 7-9.
- Lines: A + 130..260 (probe 40..100 of that), -20..30. Total +355..710.
- New: probe refusal code, invalid-graph marker.
- Tickets: 16-20 total, likely two phases (ADR-042 R-19 used one release per phase).
- Marginal value: the probe narrows the Must 2 gap. Everything else moves items from "closed" to "fixed" and adds **no Must criterion**.
- Reachable later from A without rework: yes, all items are independent additions.
- Probe caveat: a command for a test that does not exist yet fails on the base for a legitimate reason, so only recognised denial signatures may refuse. This is a heuristic. Spike first: `/gsd-spike "pre-executor sandbox probe: can denial signatures be told apart from expected red tests"`.

### Option C: Full

B, plus structural work:
- reseal: a command that re-verifies and reseals a result on a new head or base (covers head changes nobody has foreseen);
- group G decided structurally: delete the detached guard, or give it an opt-in host-mediated GitHub and state path;
- a base-conflict resolution role (J3);
- one "open repair" rule and legacy owner binding (J1);
- flaky test hardening and runtime helper dedupe (L1, L2, M1).

- Production files: B + 8-15.
- Lines: B + 600..1400; if the guard is deleted, also a large removal (rough guess -300..900, not measured).
- New: 1-2 commands, reseal schema, possibly a role and a grant key. A new role or a model-policy change forces the Claude pair evidence to be recorded again (K3).
- Tickets: 26-34 total.
- Marginal value: **no new Must criterion**. Reseal makes Must 1 robust against unforeseen causes; the rest is Nice-to-have.
- Reachable later from B: yes. Reseal reuses A2's ancestor rule.

## 5. Comparison

| | A: Minimal | B: Balanced | C: Full |
|---|---|---|---|
| Production files (estimate, excl. mirrors) | 15-17 | 22-26 | 30-41 |
| Lines added / removed (estimate) | 225-450 / 45-60 (historical-rate ceiling about 1400 added) | 355-710 / 65-90 | 955-2110 / 65-1000 |
| New state, contracts, commands, keys | 1 code, 1 key, 1 field | + 1 code, 1 marker | + 1-2 commands, 1 schema, maybe a role |
| Tickets (estimate) | 10-12 | 16-20 | 26-34 |
| Must 1 (no manual repair, A/D/E/G) | met by design | met | met, more robust |
| Must 2 (refused before executor) | **partly** (argv and config cases) | narrowed, not closed | same as B |
| Must 3 (second repo) | met if the declaration form is settled | same | same |
| Must 4 (I3, I8) | met (I8 already) | met | met |
| Must 5 (every item has an outcome) | met, many "closed" | met, mostly "fixed" | met, nearly all "fixed" |
| Adds over previous level | n/a | probe (partial Must 2); about 17 defect fixes (no Must) | no Must; resilience and hygiene |
| Upgrade to next level without rework | yes | yes | n/a |
| Main risks | A2 publishes on an unverified newer base; G1 spends main-loop context; D1 retry on a misclassified error | probe false refusals stop unattended runs | wider change surface in receipt and authority code; new role evidence |
| Forecloses | nothing | nothing | deleting the guard forecloses a detached sentinel without reimplementation |

## 6. Sufficiency check (fact, not a recommendation)

**Minimal is sufficient: no, not as Must 2 is literally worded.** Failing criterion: "A command that the change cannot satisfy in the sandbox is refused or re-profiled before the executor runs". Evidence: admission decides only from PLAN argv and the allow-list (`S/host-verification.cjs:189-205`) and grants are declared configuration (`S/executor-sandbox.cjs:11-15`), so a command with an undeclared cache, port or socket need is found only by running it (`docs/audits/phase59/acceptance.md:94-98`). No level here guarantees it; B narrows it. If the operator words Must 2 as "decidable from the plan and the project configuration", Minimal meets all five Musts by design.

The "met by design" entries are conditional on four unverified points: where A3 discards work, the D1 capacity event shape, the F1 declaration form, and that the G1 duty pass needs no manual step.

**Gap in the proposed Must split (for the operator).** Must 1 names groups A, D, E and G only. C2, H2, H4, J1 and J3 can also leave a run needing a manual repair, and A would close them.

## 7. Prior art and buy-versus-build

- `baseAdvanced` for repair artifacts (`S/role-artifact.cjs:4875-4877`): the existing precedent for A2/A3.
- `omittedPlanAccess` (`S/claude-role-host.cjs:1359-1377`): existing read-only extra directory, the precedent for F1. Claude only; the Codex read scope for a path outside the working directory was not verified. Spike: `/gsd-spike "read-only second checkout in decompose hosts on Claude and Codex"`.
- `sandbox_grants` and `host` profile (ADR-041): the existing route for C3.
- INV-027 AU8 (`.planning/investigations/INV-027-review-gate-conveyor-defects/RESEARCH.md:550`): host-gathered observations for the sentinel; network grant rejected there as default widening.
- INV-026 D12 listed the detached-sentinel denial, cascade false "FAILED", ci-fix truncation and gsd-sync check (`.planning/investigations/INV-026-conveyor-defects-sandbox/RESEARCH-CONTRACT.md:21`), so G1, J2, I9 and H3 are carry-overs.
- Git's `linguist-generated` attribute as the generated-file declaration instead of a new config key.
- No external product or library was researched; no external claim is made beyond standard Git behaviour.

## 8. Constraints that apply to every option

- Each change under `plugins/delivery-pipeline/` needs the package regenerated (`make package-shipyard-codex`, `Makefile:6-7`). Source: file. Confidence: high.
- No default sandbox widening, no new approval prompt, no provider switching, no gate weakening (`PROBLEM.md`, out of scope). Confidence: high.
- Added comments are limited to one-line markers and directives (`S/comment-policy.cjs`, `workflows/executors.mjs:351`). Confidence: high.
- A2 changes what a gate accepts, and G1 changes a documented flow; both probably need an ADR amendment (ADR-042 puts sentinel network out of scope). Which ADR text governs A2 was not checked (**unknown**; line 3).

## 9. Unknowns for OPEN-QUESTIONS.md

- [ ] Is Must 2 "decidable from plan and configuration", or must undeclared runtime needs be caught too (that selects the probe)? Owner: operator
- [ ] Should C2, H2, H4, J1 and J3 be inside Must 1? Owner: operator
- [ ] G: remove the detached guard from the flow, delete its code, or give it an opt-in GitHub and state path? Owner: operator
- [ ] Is it acceptable to publish an executor result whose sealed base is an ancestor of the advanced parent head, without re-running verification? Owner: operator
- [ ] Where is a second repository declared before decomposition, and what counts as a "missing declaration"? Owner: operator, then decomposition
- [ ] Which exact command and publish path produced the A2 and A3 failures? Owner: line 1 / operator logs
- [ ] What does the capacity failure look like in the Codex stream and exit status (needed for a fixture)? Owner: operator logs
- [ ] Who regenerates the package mirror before an epic merges to main if base-merge takes the base edition? Owner: release owner
- [ ] Does `permissions.additionalDirectories` work in the decompose hosts, and can a Codex read-only role read the snapshot? Owner: spike

## 10. Evidence index

Each entry is the exact read or search made, then what it showed. "Read a:x-y" is the Read tool on those lines; "Grep p in f" is the ripgrep tool.

- E1: `Grep 'extended by|\.operator\b|...operator...' in plugins/delivery-pipeline`; `Grep 'extensionLine|extension\.|current\.extension|\.extension\b' in S/`; `Read S/phase-code-review.cjs:316-335, 668-706`; `git show f3d3d39cd -- plugins/delivery-pipeline/scripts/phase-code-review.cjs | grep -nE '^[-+].*(operator|extended)'` shows `extended by ${operator}` replaced by `extended at`; publication uses at `:335`, `:442`.
- E2: `Grep 'comment.{0,20}polic|added code comments|...' -i` over plugin, generator, capabilities; `Read S/deliver-dispatch.cjs:150-231`; `Read S/codex-delivery-host.cjs:4025-4056, 4910-4975`.
- E3: `Grep 'cache|listen|socket|signing|phase59|sandbox' in docs/audits/phase59/acceptance.md` (lines 88-113); `git log --format='%h %s' -E --grep='T-60-(01|11)'` listing `0fd98dc80 T-60-06`; `Grep 'REQ-270' .planning/REQUIREMENTS.md`.
- E4: `Read S/sentinel-preflight.cjs:185-223`; `git log --format='%h %ad %s' -S'function projectionDrift' -- .../sentinel-preflight.cjs` = `b1bf2392c`.
- E5: `Grep 'epic-branch[^\n]{0,30}\bpr\b' in plugins/delivery-pipeline`.
- E6: `Grep 'LIMITS|...' in S/ci-fix-context.cjs`; `Read :128-149, 218-250`; `Grep 'GH_LOG_KEEP =' S/phase-repair.cjs` = 200000; `Read S/phase-repair.cjs:636-652`; `Grep 'failureLog' in plugins/delivery-pipeline`.
- E7: `Read S/role-artifact.cjs:690-756` (manifest `head` must equal the live head, else `STALE_ARTIFACT`); `Read C/deliver.md:1040-1100` (amend then republish).
- E8: `Read S/role-artifact.cjs:774-809, 2445-2488, 4795-4900`; `Grep 'function baseAdvanced' -A24`.
- E9: `Read S/deliver-dispatch.cjs:1230-1315, 1340-1409`.
- E10: `Read S/claude-delivery-host.cjs:842-845, 949-969`; `Grep 'function finalizedRepair|finalizeCommit \|\||scopedTree' -A8` (lines 830-849 pass no `expectedTree`); `Grep 'expectedTree' S/`.
- E11: `Read S/sentinel.cjs:2368-2400, 2492-2555`; `Read S/base-merge.cjs:580-636, 1181-1379`; `Grep 'const clean =' -A12` (`:869-874`).
- E12: `Read S/host-verification.cjs:150-289`.
- E13: `Read S/gsd-sync.cjs:372-419, 758-772, 835-864`; `Grep '\*\*REQ-(257|270|235|98|204)\*\*' .planning/{ROADMAP,REQUIREMENTS}.md` (ROADMAP holds only REQ-98 of these); `REQUIREMENTS.md:507` shows REQ-257 `Phase 59 | Pending` while the phase 59 VERIFICATION frontmatter says `status: passed`.
- E14: `Read S/code-review-core.cjs:250-285, 488-552`.
- E15: `Grep -c '"plugins/shipyard/...' .planning/graph/tickets.json` = 240 matching lines.
- E16: `Grep 'heredoc|<<|SPECS = |...' S/comment-policy.cjs` (lines 28-43, no heredoc); `Read :150-300`.
- E17: `Read S/host-verification.cjs:748-852`; `Grep 'excerpt|VERIFICATION_FAILED' in the delivery hosts`.
- E18: `Read S/host-verification.cjs:538-563, 592-659`.
- E19: `Read S/claude-runtime-host.cjs:38-97`; `:755, 873-874`.
- E20: `Read S/codex-runtime-host.cjs:253-289`; `:1757-1762` (non-zero exit = `RUNTIME_UNAVAILABLE`); `Read S/codex-delivery-host.cjs:1177-1250`; `Grep 'usage limit|capacity|rate_limit' -i` in the runtime and delivery hosts (only scheduler capacity found).
- E21: `Read S/checker-result.cjs:20-51`; `Grep 'verdict|...' ` showing `:78` and `S/codex-planning-context-host.cjs:207` require `pass`.
- E22: `Grep 'delivery\.repo|add-dir|--add-dir|additionalDirectories|read_roots|repository_root' in the three decompose/planning hosts and claude-runtime-host`: no matches; `Read S/claude-runtime-host.cjs:812-868`.
- E23: `Grep 'sentinel.*(denied|sandbox|network)|detached sentinel' .planning/investigations/INV-02{6,7}` (INV-026 `system-state.md:225` "exact case unconfirmed"; INV-027 `research/alternatives.md:50` "not reproduced").
- E24: `Read S/validate-graph.cjs:740-753` (exit 1 before the write at `:876`).
- E25: `Read S/claude-role-host.cjs:570-611`; `Grep 'acceptance_sweep|acceptanceSweep' S/`.
- E26: `git log --no-merges --format='@%h' --numstat -E --grep="T-$p-[0-9]+" -- plugins/delivery-pipeline/{scripts,commands,workflows} scripts | awk ...` for p = 59, 60, 61; distinct IDs by `git log --no-merges --format='%s' --grep="T-$p-[0-9]+" -E | grep -oE "T-$p-[0-9]+" | sort -u | wc -l`.
