# INV-027 research line: alternatives (OPTIONS.md draft)

## 0. Provenance and method

- Source revision: `83e5a7e106df8b2b4fce320911b68a4e4a254510` (`git rev-parse HEAD`). It is the INV opening commit on top of `64b036844` (`git log --oneline -3`).
- Policy hash: `eea84ef773fd055915d415d2775c5043c8605111f964ea0ff8ad5ef4a55973b6` (context packet). Selection: `claude-sonnet-5-6/xhigh`. Policy signals: `{}`.
- Inputs: `PROBLEM.md` (sha256 `3f2218cb…1101d2`), `RESEARCH-CONTRACT.md` (`82f650cd…175bc`), `DECISIONS.md` (`03aae742…68b3d`, no decision recorded), checked with `shasum -a 256`. No backlog item selected. `.planning/graph/tickets.json` was not read.
- Method: static reading only. No test, delivery, live round or external review was run. No external source was fetched (the research contract limits the research to this repository).
- Two shell `grep` calls were denied by the session's read block; the same searches were repeated with the search tool. Nothing was skipped because of this.
- `$S` = `plugins/delivery-pipeline/scripts`. Evidence ids `[En]` are in section 9.
- "Confirmed (read)" means the mechanism is visible in code. It does not mean the failure was reproduced.
- All size figures are estimates (assumption), except the phase 59 calibration.

## 1. Sufficiency check (fact, not a choice)

The Minimal level in section 4 covers every "Must" bullet in PROBLEM.md on paper. Four conditions are open. If one fails, the named Must is not met.

| Condition | Must at stake | Evidence |
|-----------|---------------|----------|
| C1. Allowing the verifier to write inside the worktree is not "default widening of sandbox access", which PROBLEM.md puts out of scope. Otherwise Minimal needs variant VS1-b or VS1-c. | Verification: cache and temporary writes pass | PROBLEM.md "out of scope"; [E8] |
| C2. A "source story" is a requirement already held in this repository (ROADMAP/REQUIREMENTS). If it is an external PRD or tracker story, the source text must first be brought in. | Review: criteria from source stories reach the plans | [E6] |
| C3. The Codex cloud-managed policy question has an answer, or the human accepts refusing every Codex grant. | Security: cloud-managed policy | [E24] |
| C4. The per-criterion gate lives in phase code review, which needs an epic. Under `integration_mode: direct-to-main` there is no epic, so the gate does not exist there. | Review: verdict for every criterion | [E5] |

No level has been run or reproduced, so "meets" is a design claim.

## 2. State of each contract item

| Item | State | Required by a Must? | Evidence |
|------|-------|---------------------|----------|
| ac-verdicts | Confirmed (read): neither the part schema nor the result normalizer knows criteria; the integrator sweep is prose | Yes | [E1][E2] |
| ac-sources | Confirmed (read): Gate 2 only requires a non-empty `requirements[]` | Yes | [E6] |
| ac-vacuous | Confirmed, and the origin is a generator: `phase-repair.cjs` writes the boilerplate criterion | Yes (gate would pass it) | [E3] |
| ac-across-reviews | Partly: listed criteria travel in `role_context.plan_acceptance` and survive omitted plan bodies; later finals are delta reviews | Yes (design constraint of the gate) | [E4] |
| verifier-writes | Confirmed: only `node_modules/.vite-temp` is writable | Yes | [E7][E8] |
| verifier-env | **Mostly refuted**: both verifier runners pass only `PATH`, `LANG`, `LC_ALL` (plus sandbox `HOME`/`TMPDIR`, grant and package-manager variables) | Already met, except that `PATH` is inherited | [E9] |
| executor-blocked | Confirmed (read) for the Claude executor; the Codex host already sends a host-assignment block | Yes | [E10] |
| verification-timeout | Confirmed default 600 s; a per-entry `timeout_s` up to 3600 already exists | Yes | [E11] |
| full-suite-duration | Not re-measured (1844 s comes from the contract); this repository's entries set 600 | Yes (same bullet) | [E11] |
| plan-commands | `admit` copying all owners' commands is confirmed; "plans miss test files" not checked | **No** | [E3] |
| acceptance-entry-6 | Recorded in the audit, not re-run | Yes (executor sandbox limit) | [E12] |
| linux-socket-grant | Confirmed: warns and drops the socket part | No | [E13] |
| base-merge-repair | `AUTO_MERGE` guards and `live.base.sha` confirmed; claim release not traced by this line | Yes | [E14] |
| publish-after-parent-merge | Confirmed (read) on the no-claim publish path only | Yes | [E15] |
| lease-after-commit | Mechanism consistent with the code (inference), not reproduced | Yes | [E16] |
| gsd-sync-rewrite | Confirmed mechanism; which input flipped the observed boxes is unknown | Yes | [E17] |
| branch-rename | Confirmed (read) | Yes | [E18] |
| plugin-list-timeout | Confirmed 180 s; the 200 s cold start is from the contract | Yes | [E19] |
| comment-policy-unsaid | **Refuted for the Claude executor and fix round**; the Codex executor prompt built by the scripts has no rule | No | [E20] |
| sentinel-blind | Consistent with the settings (no default network domain, reads blocked outside working directories); not reproduced | **No** | [E21] |
| flaky-dispatch-boundary | Barrier test exists; flakiness not reproduced | Nice to have (but the file is in a host-profile command here) | [E22] |
| redaction-shapes | Confirmed by reading the patterns (not executed) | Yes | [E23] |
| kept-output-paths | Confirmed | Yes | [E25] |
| cloud-managed-policy | Code reads `configRequirements/read`; whether a cloud layer is in it is unknown | Yes | [E24] |
| grant-docs | Confirmed: README omits both statements | Yes | [E26] |

## 3. Per item: smallest change, then larger ones

Line figures are production lines, without tests and without the generated Codex mirror.

### 3.1 Review

**RV1 — verdict per criterion (ac-verdicts, ac-across-reviews)**

- Smallest:
  - The final reviewer returns `criteria: [{ticket, index, verdict: met|not_met|not_verifiable, evidence, finding?}]`.
  - `code-review-core.cjs` requires exactly one entry for each criterion of each **merged** ticket. A missing entry is refused. `not_met` forces `needs-fix`. `not_verifiable` is sealed into a live-check list.
  - `role-artifact.cjs` replay must receive the same criteria, or sealed results no longer compare equal [E2].
  - **Every final review, delta included, judges every criterion.** No carry-forward state. Criteria come from `plan_acceptance`, so omitted plan bodies do not matter [E4].
  - Repair reuses the existing path: each `not_met` names a BLOCKER finding with a fix ticket. A wrong `not_met` is then answerable through the existing disagreement file.
- Design traps:
  - The packet lists **all** phase rows, merged or not [E4]. A gate that applies to portion reviews can never be satisfied.
  - A BLOCKER without path and line is demoted to WARNING [E2]. A missing implementation has no obvious line, so `not_met` must block on its own, not only through the finding.
  - Part reviewers see only their paths, so only the final reviewer can return criterion verdicts.
- Size: 5–7 files (`code-review-core`, `claude-role-host`, `codex-code-review-context`, `role-artifact`, `phase-code-review`, `references/code-review.md`, `references/integrator.md`), +120 to +220. One new result field and one sealed list. Three tickets.
- Larger (Balanced): carry `met` verdicts forward for tickets the delta did not touch (+40 to +90, new sealed carry state). It saves reviewer output only and adds no Must.
- Deletion: once RV1 ships, the Codex-only fallback that inlines a plan body when it lists no criteria becomes dead if RV2 refuses such plans [E4].

**Integrator acceptance sweep (asked by the contract)**

- Keep it only for behaviour that spans several tickets; drop the per-ticket sweep **for epic phases**. Phase code review reads the whole epic diff at the final head, so the per-ticket sweep repeats it [E1].
- **Keep the full sweep for `direct-to-main`.** There is no epic and no phase code review there [E5].
- Nothing marks a criterion as cross-ticket today, and the integrator result has no per-criterion field. So this is a wording change in `integrator.md` step 3 (±4 lines). A marker plus host enforcement would be a new mechanism with no Must.
- Full deletion of step 3 is possible only if `direct-to-main` is declared unsupported for the gate.

**RV2 — vacuous criteria**

- Smallest: (a) `phase-repair.cjs` `renderPlan` stops writing the "as the Goal describes" line [E3]; (b) Gate 2 refuses a plan with no listed criterion; (c) the review reference says that a criterion deferring to the Goal is judged against each statement of the Goal. 2–3 files, +10 to +35, one ticket.
- Constraint: `phase-repair.cjs` marks reviewer text as never able to open a criterion (`@security`) [E3]. So (a) cannot paste the finding text. It can use a fixed sentence about the quoted failure, or the sanitized title if the human accepts that exception.
- Limit: the host cannot detect a vague but listed criterion. Only the reviewer can.
- Trap: as in RV3, the new Gate 2 refusal must skip phases with delivered tickets.
- Larger: pass each plan's Goal inside `plan_acceptance` (+5 to +15, both hosts).

**RV3 — criteria from source stories (ac-sources)**

- Smallest (under condition C2): Gate 2 refuses a phase where a requirement named on the ROADMAP phase `**Requirements**` line is in no plan, or where a plan's criteria do not cite each of its requirement ids. `parsePhaseRequirements` already exists [E6]. `decompose.md` tells the planner to carry the source criteria and "do not change" constraints. 2–3 files, +30 to +70, one ticket.
- Trap: `validate-graph.cjs` reads every plan on each run [E18]. The new rule must apply only to phases with no delivered ticket, or old plans stop delivery.
- Limit: an id citation proves a link, not that the meaning survived.
- Balanced: source criteria stored as sub-items of a requirement and copied verbatim into plans by script (+60 to +120, new input format). This also serves the Nice-to-have "constraints copied into every plan".
- Full: story → criterion → plan → verdict manifest (new schema and state).

### 3.2 Verification and sandbox

**VS1 — cache and temporary writes (verifier-writes)**

The three observed causes are a write below a nested package directory, a temporary directory created inside the worktree, and a runner cache inside the worktree [E12]. A longer list of fixed directories cannot cover the second one.

| Variant | What changes | Size | Trade-off |
|---------|--------------|------|-----------|
| VS1-a (smallest) | Worktree writable in the verification profile; `.git` and `node_modules` stay denied except cache subfolders at any depth; the existing before/after scoped-tree check rejects source changes. `TOOL_SCRATCH` and `toolScratchPaths` are deleted | +25 to +70 / −15; 2 files; 2 tickets (Linux has no path patterns in bwrap) | The tree check does not see ignored files [E8], so a command can change an ignored build output that a later command reads. Leftover non-ignored temporary files still fail, as they would dirty the tree |
| VS1-b | Same as VS1-a but behind a new field in `sandbox_grants` | +15 more; 1 new config key | No default widening; the Must holds only for opted-in repositories |
| VS1-c | Run verification in a disposable clone or overlay of the worktree; the real worktree stays read-only | +60 to +150; 2–3 files; 2–3 tickets | No widening of the real worktree. Cost of cloning dependency trees; absolute paths and symlinks point back to the original; Linux overlay support is unknown |
| Configure only | `profile: "host"` for the command (exists) | 0 | A `host` entry matches only the exact argv [E11], so each new plan command needs an entry; runs unsandboxed. Not sufficient |

VS1-a or VS1-c also amend the earlier rule that the verifier does not widen without opt-in (ADR-041 R-2 says it amends ADR-020 for opted-in repositories only) [E27].

**VS2 — verifier environment.** Smallest: no production change; add a test that pins the child environment (inside a VS1 ticket). `PATH` must stay inherited or toolchains disappear. If the Must refers to another variable or another process, name it first (open question).

**VS3 — executor reports `blocked` (executor-blocked, acceptance-entry-6)**

- Smallest: the Claude host passes the `host`-profile commands (from the existing `assignPlan`) to the executor prompt, and the prompt says that a sandbox denial is not a reason for `blocked`: report `committed`, name the unrun command, host verification decides. 2 files (`claude-delivery-host.cjs`, `workflows/executors.mjs`), +15 to +30, one ticket. The hand-written "Executor note" in 59-15 is this rule written by hand [E3].
- Deletion-leaning form: move the Codex assignment block into `host-verification.cjs` and use it for both runtimes (same ticket, fewer copies).
- Larger (not required): run sandbox-profile commands only on the host and remove executor verification. It loses the executor's fix loop.
- Rejected: widen the executor sandbox (out of scope).

**VS4 — 600 s limit (verification-timeout, full-suite-duration)**

- Smallest: raise `DEFAULT_TIMEOUT_MS` (1 line) so that unmatched plan commands in target repositories are covered, and set `timeout_s: 3600` on this repository's entries that include the slow file (config only). One ticket, **after AU3**.
- Trap: verification uses a synchronous spawn, so lease heartbeats cannot run meanwhile, and the lease lasts 30 minutes [E16]. A higher limit without AU3 turns a timeout into `LEASE_EXPIRED`.
- Configure only (0 code): `timeout_s` per entry. It works for known commands; the run still stops once for every unlisted slow command.
- Balanced: split the 7389-line `codex-delivery-host.test.cjs` (test only); asynchronous verification runner (+60 to +120).
- Deletion: the legacy Codex runner with its own 600 s constant is reachable only by embedders [E28]; removing it is −60 to −100 lines and is Nice to have (duplication).

**plan-commands (no Must).** Smallest if wanted: copy only the owner commands that name a file of the fix (+15 to +40). Existing escape for missing files: `scope-gate.cjs extend` [E15].

**Linux socket grant (asked by the contract): amend the decision, not the code.** The code drops the socket part, prints the reason and continues [E13]; README already says no layer gets sockets on Linux [E26]. Refusing the whole launch would newly stop every Linux run of a project whose grant is valid on macOS. Cost: one sentence in an ADR amendment. ADR-041 R-4 reads "refused with a reason", so state that "refused" means the socket access, not the run.

### 3.3 Autonomy

| Id | Smallest change | Size / tickets | Larger or deletion |
|----|-----------------|----------------|--------------------|
| AU1 base-merge | Expect the remote tip and accept a PR base sha that is its ancestor; drop `AUTO_MERGE` from the guards when `MERGE_HEAD` is absent (a deletion); settle the claim when nothing was published | `base-merge.cjs` (+ maybe `run-controller.cjs`), +25 to +60 / −5; 2 tickets, serialized | Full: one publication and repair path instead of several (large, not sized) |
| AU2 publish after parent merge | On the no-claim path, do not run the pre-reservation scope gate against the moved base when `fallback` is set (skip it, or measure against the artifact base); the gate after the base merge stays [E15] | `deliver-dispatch.cjs`, +3 to +10; 1 ticket | Delete the `legacyPublishFixture` path, reached only with an injected runner and no `origin` remote (−60 to −70; needs test rework) |
| AU3 lease | Let the same owner, lease id and epoch renew an expired but unclaimed lease in `heartbeat()`, and renew around the host commit/verify/push steps. Takeover changes lease id and epoch, so fencing stays [E16] | `run-controller.cjs` + 1–2 hosts, +5 to +20; 1 ticket | Asynchronous verification (+60 to +120). A longer TTL only moves the limit |
| AU4 projection | Never turn `[x]` back to `[ ]`; do not rewrite the summary of a merged plan whose delivery facts did not change; preflight tolerates drift in marker-owned projection files | `gsd-sync.cjs`, `sentinel-preflight.cjs`, +20 to +60; 2 tickets | Deletion: stop projecting REQUIREMENTS and SUMMARY files (−150 to −250); amends ADR-013. Existing command `planning-untrack` removes tracked planning files, which is a repository policy change, not a fix |
| AU5 branch rename | Keep the branch already in the previous `tickets.json` unless the plan sets `delivery.branch`; same for epic branch names | `validate-graph.cjs`, +10 to +20; 1 ticket | Write `delivery.branch` into plans once (writes plans). Side effect of the smallest form: a title edit no longer renames a pending branch |
| AU6 plugin list | Raise 180000 in `scripts/ensure-gsd-plugin.cjs:15` | +1 / −1; 1 ticket (can join the release ticket) | Environment override (not needed) |
| AU7 comment rule (no Must) | Add the rule to the Codex executor result prompt | +1 to +3 | One shared prompt constant for both runtimes |
| AU8 sentinel (no Must) | The host gathers PR and check observations and passes them in the packet (the packet already requires them) [E21] | +30 to +80 | Grant network to the role: rejected (default widening) |
| AU9 flaky test (Nice) | Make the barrier deadline load-tolerant | tests only | — |

### 3.4 Security

**SE1 redaction shapes.** Smallest: add `secret-key` and `credential(s)` to the flag list; accept `_` in the colon-field pattern; match `["Authorization","…"]` pairs; handle backslash-escaped quotes. One file, +10 to +30, one ticket. Keep the linear-time invariant stated in the file [E23]. Balanced: replace the pattern chain with one key/value tokenizer (+80 / −60). Deletion: removing the repair excerpt drops one consumer of `redact`, but diagnostics and displayed commands still use it, so it does not close the shapes.

**SE2 kept-output paths.** Smallest, and partly a deletion: add `keptOutputDenyPath()` to `hostProtectedPaths` in `codex-runtime-host.cjs` (this covers delivery, decompose and agent launches), delete the copy in `codex-delivery-host.cjs`, and add the path to the Claude `permissions.deny` globs. 3 files, +3 / −1, one ticket. Tests with exact denied-path lists change [E25].

**SE3 cloud-managed policy.** First run the spike in section 8. Then one of:
(a) the requirements answer already includes it: 0 lines plus a test;
(b) it does not, but the condition is detectable: refuse the grant there (+10 to +40);
(c) not detectable: refuse every Codex grant (+3, the Must allows it), which removes the Codex half of ADR-041 R-2 and can stop runs that depend on a cache grant.

**SE4 grant documentation.** README: the `approveForMe` refusal; raw output under `~/.local/state/shipyard/verification-output`, unredacted, pruned after 14 days. +8 to +20, one ticket.

## 4. The ladder

### Level 1 — Minimal

RV1, RV2, RV3, VS1 (a, b or c by condition C1), VS2 (test only), VS3, VS4, AU1–AU6, SE1–SE4, the ADR wording for Linux.

- Production files: 23–25 (plus the generated mirror and `package-build.json`).
- Lines: +290 to +700 / −25 to −70 (VS1-c raises the top by about 100).
- New contracts: one code-review result field and one sealed live-check list. New state files: 0. New commands: 0. New config keys: 0 (1 with VS1-b). New schemas: 0 if the fields are added to the current contract; a contract version bump if old sealed results must be told apart (open question).
- Tickets: 21 work tickets + 2 release tickets (range 19–25). Two phases.
- Meets: all Must bullets, under C1–C4.

### Level 2 — Balanced

Minimal plus: criterion carry-forward; scripted copy of source criteria and constraints; disposable-copy verification; asynchronous verification; one shared assignment block and removal of the legacy Codex runner; plan-command filtering; Codex comment rule; sentinel observations from the host; redaction tokenizer; flaky-test cleanup.

- Production files: 30–36 in total. Lines: +700 to +1400 / −200 to −450 in total.
- New contracts or formats: 2–3. Tickets: 30–36, so it does **not** fit two phases of 15.
- Must criteria added over Minimal: **none**. It adds Nice-to-have (duplicated helpers, epic-wide constraints, flaky tests) and robustness for unattended runs.
- Reachable later without rework: yes, all items are additive, except that VS1-a would be replaced by the disposable copy (rework of about 25–70 lines).

### Level 3 — Full

Balanced plus: traceability manifest from story to verdict; one verification runner and one publication/repair path for both runtimes; overlay or clone verification on both platforms with preflight of plan commands in the executor sandbox; removal or redesign of the planning projection.

- Production files: 40–55. Lines: +1800 to +3500 / −500 to −1200. New schemas 1–2, new state 1. Tickets: 40–55, three to four phases.
- Must criteria added over Balanced: **none**.
- Reachable later without rework: yes from Balanced; some Minimal patches to the publish and repair paths would be replaced.

### Listed separately: do nothing / buy not build

- No external product in scope replaces these scripts (assumption; no market search was made).
- Existing settings and commands cover parts only: `timeout_s` (known slow commands), `profile: "host"` (exact commands), `sandbox_grants` (caches, loopback, sockets), `planning-untrack`, `scope-gate extend`, `phase-code-review.cjs extend`.
- Doing nothing fails every review Must, the cache Must, most delivery bullets and all security bullets.

## 5. Comparative table

| | Do nothing / configure | Minimal | Balanced | Full |
|---|---|---|---|---|
| Production files | 0 | 23–25 | 30–36 | 40–55 |
| Lines (+ / −) | 0 | +290–700 / −25–70 | +700–1400 / −200–450 | +1800–3500 / −500–1200 |
| New contracts / schemas | 0 | 1–2 fields | 2–3 | 1–2 schemas + fields |
| New config keys / commands | 0 / 0 | 0–1 / 0 | 1–2 / 0 | 2+ / 0–1 |
| Tickets | 0 | 19–25 | 30–36 | 40–55 |
| Phases of ≤15 | 0 | 2 | 3 | 3–4 |
| Must bullets met | 600 s only, partly | all, under C1–C4 | same as Minimal | same as Minimal |
| Main risk | runs keep stopping; silent `pass` | gate that cannot be satisfied; ignored-file writes | scope beyond the two-phase limit | large change to publish and repair paths |

Calibration: phase 59 (15 tickets) changed 18 files in `plugins/delivery-pipeline`, +1335 / −157, with +4138 test lines [E29]. That is about 90 production and 275 test lines per ticket. Expect roughly +900 to +2000 test lines for Minimal (assumption).

## 6. Proposed split of Minimal into two phases

Order used: what stops unattended runs first, then what can give a wrong `pass`. The two sets barely share logic, so the human can swap them if a wrong `pass` ranks higher.

**Phase A — unattended runs (12 work + 1 release = 13; own release)**

1. VS1 verifier writes, macOS (with the VS2 pinning test)
2. VS1 verifier writes, Linux
3. VS3 executor host-command assignment and sandbox-denial rule
4. AU3 lease renewal
5. VS4 default limit and config timeouts (depends on 4)
6. AU1 remote-tip base and `AUTO_MERGE`
7. AU1 claim settlement (depends on 6)
8. AU2 publish gate order
9. AU4 projection keeps finished records
10. AU4 preflight tolerates owned projection drift
11. AU5 keep branch names
12. AU6 plugin-list limit
13. Release: mirror, acceptance rerun of the frozen list, version

Two free slots could take AU7 and AU9 (no Must requires them).

**Phase B — wrong `pass` and secrets (9 work + 1 release = 10; own release)**

1. RV1 criteria contract and host gate
2. RV1 both hosts and sealed replay (depends on 1)
3. RV1 live-check list and integrator wording
4. RV2 vacuous criteria
5. RV3 source criteria reach plans
6. SE1 redaction shapes
7. SE2 kept-output paths
8. SE3 cloud-managed policy (after the spike)
9. SE4 README and ADR wording
10. Release

Delivery note: every script edit also regenerates the Codex mirror and `package-build.json` [E3], so tickets overlap on those files and serialize.

## 7. Constraints and failure notes that shape the options

- Changing producer scripts or the review reference changes what sealed verdicts are bound to. ADR-041 records that the sealed architecture verdicts of open epics are owed again after such an upgrade [E27]. Whether code-review verdicts are also owed again after RV1 is an inference from the reference digest entering the contract digest, not tested.
- A per-criterion gate can stop a run for good in three ways: unmerged tickets' criteria, a criterion only a live system can show (must map to `not_verifiable`), and a repeated wrong `not_met` that uses up review rounds.
- `not_verifiable` can become an escape for hard criteria. The live-check list needs a stated owner and place.
- Wider verifier writes let a command change ignored inputs of later commands (VS1-a).

## 8. Unknowns and spikes

- [ ] Is write access inside the worktree for verification a "default widening"? — owner: repository operator
- [ ] What is a "source story": ROADMAP requirements, a PRD, or a tracker story? — owner: repository operator
- [ ] Do any target repositories use `direct-to-main`? — owner: repository operator
- [ ] Which inherited variable or process did the verifier-env Must observe? Code passes only `PATH`, `LANG`, `LC_ALL`. — owner: operator who saw it
- [ ] Where does the live-check list go (sealed result only, evidence file, epic PR)? — owner: repository operator
- [ ] May a criterion block without a citable line, and must old sealed results without criteria stay countable? — owner: ADR decision owner
- [ ] Which input made the projection uncheck finished requirements in the observed run? — owner: system-state line or the operator's run record
- [ ] Does the Codex executor receive the delivery rules (comment policy)? — owner: system-state line
- `/gsd-spike "Do codex app-server configRequirements/read and codex sandbox --include-managed-config include cloud-managed requirements, and can cloud management be detected?"`
- `/gsd-spike "Run the three failing cache entries with a writable worktree (deny .git and node_modules except caches) on macOS and bwrap"`
- `/gsd-spike "Publish a child of a squash-merged parent through the no-claim path"`
- `/gsd-spike "Expire a run lease during a long synchronous verification and check what is discarded"`

## 9. Command-backed evidence

Commands are tool calls made from the repository root. "Read f:a-b" and "Grep 'p' f" name the file and lines or pattern.

- [E1] Grep `plan_acceptance|acceptance|criteria` over `$S`; Read `references/code-review.md` (lines 3-5 whole epic diff; input row `plan_acceptance`; output table has no criteria field); Read `references/integrator.md` (step 3 "Acceptance sweep" at line 60; outcome schema has no criterion field).
- [E2] Read `$S/code-review-core.cjs:19-24` (part schema), `:305-415` (normalizer; verdict at 408-410; BLOCKER demotion at 342-344), `:274-304`; Read `$S/role-artifact.cjs:3183-3201` (replays `normalizeFinal` and compares with the sealed result); Read `$S/claude-role-host.cjs:1242-1260`; Grep `normalizeFinal(` shows `$S/codex-code-review-context.cjs:462`.
- [E3] Read `$S/phase-repair.cjs:426-446` (`@security` block-quote rule; criterion at 443) and `:487` (commands of all owners); Read `.planning/phases/59-sandbox-opt-in-and-unattended-delivery-defects/59-15-PLAN.md` (lines 45-51: one boilerplate criterion, executor note; files include the mirror and `package-build.json`).
- [E4] Read `$S/claude-role-host.cjs:603-647` (`round.deltaBase`; `planAcceptance` built from all `rows`); Read `$S/codex-code-review-context.cjs:176-182` (inlines content only when no criteria); Grep `omitted|plan_acceptance` `$S/context-packet.cjs` (492-498); Read `$S/frontmatter.cjs:322-336` (list items only); Read `$S/code-review-core.cjs:469-472` and `$S/architecture-target.cjs:63` (ticket set carries every phase row with its status).
- [E5] Grep `direct-to-main` in `$S` and `commands/deliver.md`: line 2107 "In direct-to-main there is no epic"; `$S/pipeline-config.cjs:570` default `epic-stacked`; Read `$S/claude-role-host.cjs:563-580` (code review binds an epic branch).
- [E6] Grep in `$S/validate-graph.cjs` (352-356: non-empty `requirements[]` only); Grep `parsePhaseRequirements` `$S/gsd-sync.cjs` (410-418); Read `commands/decompose.md:355-530`.
- [E7] Read `$S/host-verification.cjs:272-307` (`TOOL_SCRATCH` at 280, worktree in `readOnlyPaths`); Grep `function darwinProfile` `$S/command-runner.cjs` (500).
- [E8] Read `$S/delivery-commit-finalizer.cjs:99-120, 476-504` (tree built from `git status --untracked-files=all`, so ignored files are not seen); Read `$S/host-verification.cjs:309-360` (pass needs equal tree before and after).
- [E9] Read `$S/host-verification.cjs:306, 335`; `$S/command-runner.cjs` (sandbox env from allowlist at 570; host runner at 663); Read `$S/codex-delivery-host.cjs:618-636`; Grep `env|HOME` `$S/verification-package-manager.cjs`. INV-026 `research/risks.md:153` states the same.
- [E10] Read `$S/../workflows/executors.mjs:314-346` (line 333 "Run the ticket's Verification commands locally until GREEN", no `host` profile mention); Read `$S/codex-delivery-host.cjs:3991-4002`; Grep `assignPlan` over `$S` (no Claude host caller).
- [E11] Read `$S/host-verification.cjs:12, 184-205` (default; `host` entry needs equal argv length); Grep `timeout_s` `$S/pipeline-config.cjs` (515-535, 1–3600); Grep `timeout_s` `.planning/config.json` (entries set 600; line 124 includes `codex-delivery-host.test.cjs`); `wc -l tests/unit/codex-delivery-host.test.cjs` → 7389.
- [E12] `cat docs/audits/phase59/acceptance.md` (results rows 1, 3, 5, 6 and "Open failures").
- [E13] Grep `linux|Linux` `$S/executor-sandbox.cjs` (238-249); Read ADR-041 R-4.
- [E14] Read `$S/base-merge.cjs:520-526` (`AUTO_MERGE` in `clean()`), `:780-867`; Grep shows `:581`, `:587` (`live.base.sha`), `:706` (remote tip must equal), `:933`, `:1018` (`requireAbsent('AUTO_MERGE')`); ADR-041 line 56.
- [E15] Read `$S/deliver-dispatch.cjs:576-592` (path selection), `:619-662` (fixture path), `:1184-1227` (no-claim path: `runLocalGates()` at 1219 against current `baseOid`), `:1275-1311` (claim path measures `attempt.base.oid`), `:1395-1450` (repair at 1427, gates again at 1450); Grep `extend` `$S/scope-gate.cjs`.
- [E16] Read `$S/run-controller.cjs:2213-2227` (owner refused after expiry), `:2395-2405` (heartbeat uses the same check); line 21 TTL 30 min; Grep `epoch + 1` (takeover paths 1059, 2326, 2653); Grep `heartbeat` `$S/claude-delivery-host.cjs` (1323-1335: interval; a heartbeat error discards the result); Grep `spawnSync` `$S/command-runner.cjs` (138).
- [E17] Read `$S/gsd-sync.cjs:590-617, 687-719, 1228-1244` (checkbox from current phase evidence only; summaries re-rendered); Read `$S/sentinel-preflight.cjs:181-193`.
- [E18] Read `$S/validate-graph.cjs:84-116, 152-204, 630-640` (branch computed; legacy override only from `delivery-state.json`); Grep `tickets\.json` shows only the write at 708; `git check-ignore -v .planning/graph/delivery-state.json` → ignored by `.gitignore:11`.
- [E19] Grep `timeout` `scripts/ensure-gsd-plugin.cjs` (line 15: 180000).
- [E20] `grep -n "Do not add explanatory" …` → `workflows/executors.mjs:335`, `workflows/fix-round.mjs:366`, none in `$S/codex-delivery-host.cjs`; Read `$S/deliver-dispatch.cjs:217-231`; Grep `skills/delivery-rules/SKILL.md:57-59`.
- [E21] Read `$S/claude-runtime-host.cjs:812-837`; Grep `pr-sentinel` `$S/context-packet.cjs:31`.
- [E22] Grep `barrier` `tests/unit/dispatch-boundary.test.cjs` (2764-2832); `.planning/config.json:125`.
- [E23] Read and Grep `$S/command-runner.cjs` (patterns at 34-52: upper-case-only colon field, camel field without `_`, flag list without `secret-key`/`credential`; header patterns need `:` or `=`).
- [E24] Read `$S/codex-runtime-host.cjs:1261-1360` (requirements read and judged); Grep `include-managed-config` (1248).
- [E25] Grep `additionalProtectedPaths|keptOutputDenyPath` over `$S` (only `codex-delivery-host.cjs:4721` passes it; `codex-runtime-host.cjs:1400` builds the protected list); Grep `createCodexRuntimeHost` (`codex-decompose-host.cjs:492`, `codex-agent.cjs:247`); Read `$S/claude-runtime-host.cjs:818-837`; 59-15 plan line 41.
- [E26] Read `README.md:826-881`; Grep `approveForMe|verification-output|unredacted` `README.md` (no hit for these three); the refusal is at `$S/codex-runtime-host.cjs:1471`.
- [E27] Read `.planning/architecture/ADR-041-sandbox-opt-in-and-unattended-defects.md` (R-2, Consequences).
- [E28] Read `$S/codex-delivery-host.cjs:565-716`; line 66 constant; `README.md:876-881`.
- [E29] `git diff --shortstat 46c9d85a2^ 46c9d85a2 -- plugins/delivery-pipeline scripts Makefile .github` → 18 files, +1335 / −157; `-- tests` → +4138 / −58; `-- plugins/shipyard` → +1338 / −160.
