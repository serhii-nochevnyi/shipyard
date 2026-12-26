# INV-025 — research line `risks` (risks and unknowns)

Line id: `risks`. Source revision: `f6adb8543a358171a50bed52aba99a8ef06a60e4` (v1.3.0, `origin/main`).
Policy hash (from the authenticated packet): `b9367910886421dd43584516ce09f345afc87ba4d5c4c0830ae294ecdc62205a`,
policy version `adr-014.v9`. Exact policy signals for this dispatch (preserved as DATA): `{}`.
Selection resolved by the caller: `claude-sonnet-5-5` / `xhigh`.

Paths are relative to `plugins/delivery-pipeline/` unless they start with another root (`.planning/`, `tests/`,
`plugins/shipyard/`, `docs/`, `CLAUDE.md`, `Makefile`).

This file is the complete finding for the line. It holds: (1) how to read the evidence, (2) the
verification ledger of audit items that matter for risk, (3) the risk register (draft for `RISKS.md`),
(4) the interaction matrix, (5) the open-question list (draft for `OPEN-QUESTIONS.md`), (6) spikes to
recommend, (7) limits of this research, (8) the command log. No architecture level is recommended; options
belong to the human.

---

## 1. Evidence conventions

- `[C#]` points to a command in section 8 (the exact command, the path read and the relevant output).
- Labels: **Confirmed** = a command in section 8 showed it. **Refuted** = a command contradicted it.
  **Unverifiable** = it needs data this research cannot reach (target-project GitHub history, a live
  Claude Code). **Assumption** = reasoning not backed by a command; each one names the next check.
- Research stayed read-only: the only file written is this one. No delivery, no live round, no pdf-review.
- Four Bash calls were refused by the session (no approval surface): a compound command that used `cd` to
  a path outside the starting directory (twice), a compound command that mixed `cd` with `grep`, and a
  `node` invocation. Details and consequences are in section 7. The refusals changed the method (absolute
  paths with the Read/Grep tools, relative paths in Bash) but not the conclusions, except where a risk
  below says "not executed".

---

## 2. Verification ledger: audit items as they touch risk

| Item | Audit claim | Result | Evidence |
|---|---|---|---|
| 6 | `deliver.md` is 132 KB / 2053 lines; Step 0 at line 551 | **Confirmed** (132096 bytes, 2053 lines, `## Step 0` at 551) | [C2][C28] |
| 6 | a skill keeps its first ~5,000 tokens after compaction (~326 lines) | Arithmetic **confirmed** (first 326 lines = 19,926 bytes ≈ 5k tokens at ~4 bytes/token); the Claude Code behaviour itself is **Unverifiable** here (external documentation, not read) | [C28] |
| 6 | no observed failure was searched for | **Confirmed absent**: no `PreCompact`/`PostCompact` hook exists in the package; the only hook is `SessionStart` → `ensure-gsd-core.sh` | [C28] |
| 6 | the review/finalize logic sits outside the retained head | **Confirmed**: Step 4 (babysit) starts at 1082, Step 5 (completion, phase review, integrator, arch-review) at 1707 | [C28] |
| 9 | T-47-05/08/16 debris in `deliver.md:64`, `SKILL.md:44`, `arch-review.md:40`, `pr-sentinel.md:39`, `investigate.md:239`, `deliver.md:1882` | **Confirmed** (5 files hold the T-47 ids; `deliver.md:1882` holds "R8 INCOMPLETE") | [C31][C32] |
| 9 | "leave changes uncommitted" (`SKILL.md:50`, `deliver.md:70`) vs "Atomic commits" (`SKILL.md:259`, `deliver.md:974`) | **Confirmed** at `deliver.md:70`, `SKILL.md:50`, `SKILL.md:259`; the executor-contract instruction to "commit atomically with the prefix `(T): ...`" is in `deliver.md` 970-976 | [C27b][C28b] |
| 9 | `deliver-dispatch.cjs:117` reads `row.critical`, which `validate-graph.cjs` never writes | **Confirmed** for the reader (`deliver-dispatch.cjs:117`) and for `validate-graph.cjs` (zero `critical` matches). Other writers were not enumerated: 20 hits in 7 scripts, none a graph-row writer on inspection of file names | [C28c] |
| 1 | `integrator.md:3` claims individual PRs were reviewed | **Confirmed** text ("Individual PRs were reviewed in isolation") | [C31b] |
| 1 | 94 ticket PRs: 7 bot reviews, 57 quota refusals… | **Unverifiable** (target-project GitHub data, no credentials in the sandbox) | §7 |
| 1 | merge gate at `sentinel.cjs:2157-2242` takes no review stance beyond `reviewDecision`, threads, freshness | **Confirmed**: `CHANGES_REQUESTED` block, `unresolved > 0` block, freshness only when `reviewDecision === 'APPROVED'` | [C29] |
| 2 | `phase-code-review.cjs:204` returns ok for any state in `report`; `deliver-dispatch.cjs:1757` relies on it | **Confirmed** (`ok = current.mode === 'report' \|\| …` at :204; `aggregateReview` calls `evaluateGate` at `deliver-dispatch.cjs:1747-1748` and also `epic-runtime.cjs:916`) | [C5][C9b] |
| 3 | `code-review-core.cjs:374,413` count every complete verdict | **Confirmed** (`countableVerdicts` :374, `nextRound` :413; `ROUND_CAP = 3` :6, `ROUND_CEILING = 5` :7) | [C3][C4] |
| 4 | any push re-owes code review → integration → architecture, in turn | **Confirmed** text (`deliver.md:1814`, `:2013`); ADR-032 states the serial order was chosen "so fixes never re-owe an integrator or an architecture verdict" | [C32][C33] |
| A | portioned review | Existing partition code is `pathGroups`/`runParts`/`settleParts` in `code-review-core.cjs`; coverage-chain proof is `coverageComplete` (:394-411) | [C4][C4b][C36] |
| B | bot quota refusals on ticket PRs | **Unverifiable** (GitHub data) | §7 |
| C | no review prompt names over-engineering; arch level informational at Gate 2 (`decompose.md:646`) | **Confirmed** the Gate-2 text at `commands/decompose.md:640-650` ("When the set clearly exceeds the estimate… so the user can cut them") | [C33b] |
| 5 | every fix goes through decompose Step 4 and a human | **Confirmed** text (`deliver.md:1797-1799`, `:1995-1996`); Step 4 of `decompose.md` is "Gate 2", a mechanical check plus human approval of the ticket set | [C32][C33b] |
| 7 | `failure-signature.cjs:382` filters by ticket | **Confirmed** (`if (e.ticket !== ticket) continue;` at :382, inside `readJournal` :369) | [C11] |
| 7 | 12 escalations on 12 tickets; ~17/175 not caused by the diff | **Unverifiable** (target-project data) | §7 |
| 8 | `state-sync.cjs:1074` reads checks of ticket PRs; `deliver-dispatch.cjs:1738-1761` checks reviews only; no incident | **Confirmed by two negative greps**: `epic-branch.sh` holds no check/status-rollup reader and `state-sync.cjs` has no aggregate-PR check read. Code reading only; no incident exists | [C30] |
| D | `scope-gate.cjs` stops on any path outside `files_modified` | **Confirmed** (exit 1 with "This is a decision, not a retry"); six more consumers of the same matcher exist (see R4) | [C12][C13] |
| E, F | external inputs; run-scope escalations | **Unverifiable** (counts come from target projects). Code facts: `stop-gate.cjs:240` blocks on "run scope is pending"; Step 5 finalizes only when all phase tickets flowed into the epic (`deliver.md:1707-1740`), so a scope *filter* does not change the integrator trigger | [C28d][C32b] |
| G | active 5-5 pins in `runtime-adapters.cjs:23-24`, `auto-route.cjs:21-22`, `deliver.md:278`, docs, ~40 test files | **Confirmed and refined**: also `plugins/shipyard/host/plugins/delivery-pipeline/` (generated copies of `deliver.md`, `auto-route.cjs`, `runtime-adapters.cjs`), 35 test/fixture files (239 hits), 396 hits in 118 files repo-wide (includes history); policy version at `model-policy-internal.cjs:26` and `runtime-adapters.cjs:28` | [C15][C21][C22] |

Audit items rejected or weakened by evidence: none rejected. Item 6 is weakened: the Claude Code claim is external
and unverified, and no observed failure exists (the audit already says so).

---

## 3. Risk register (draft for `RISKS.md`)

Severity follows the RISKS.md format (`low|medium|high`). "Must" names the PROBLEM.md criteria at stake.
Mitigations are candidates for the plan, not decisions; the one that needs an owner is also in section 5.

### R1 — Unbounded review loops once `pass` is free — severity: high — Must: M4, M6

How it fails: today the only bound on repeated code reviews is the count of complete verdicts
(`countableVerdicts` :374-384, `nextRound` :413-415, limit 3, ceiling 5 with operator records)
[C4]. `incomplete` verdicts already consume nothing (`references/code-review.md:51`: "Incomplete reviews never consume a round")
[C27c], so the audit's four `incomplete` runs in a row were already unbounded. If a `pass` also stops
spending, the only completed verdict that spends is `needs-fix`. A phase can then loop
`pass → push → pass → push…`; every push re-owes a review (head-bound, `deliver.md:1814`, `:2013`) [C32]. The
pushes come from base merges, CI repairs on the epic PR (item 8 gives that PR an owner, adding a pusher),
M6's own repairs and humans. Nothing in code counts pushes or total reviews per phase.
Evidence the count is not the only coupling — see R2.
Mitigations: a hard ceiling on total complete reviews per phase (any verdict) separate from the
repair limit; a ceiling on consecutive free reviews; a ceiling on `incomplete` retries per head; a visible
stop with the existing named exits. Open question OQ-2/OQ-3.

### R2 — "Only needs-fix spends a round" cannot be done by changing `countable` alone — severity: high — Must: M4

The round is one integer used in four independent checks that must stay consistent:
1. seal validation requires `1 <= review_round <= ROUND_CEILING` (`role-artifact.cjs:3259`) and calls
   `validateReviewExtension(result.review_extension, result.review_round)` (:3264) [C7];
2. delta lineage requires the predecessor's `review_round === context.review_round - 1` (:3050) [C9];
3. the replay-lineage depth bound refuses at `lineage.active.size >= ROUND_CEILING` (:3304) [C8];
4. `repairAllowed(round)` is `round === 1 || round === 2` (`code-review-core.cjs:445`) and is read at
   `phase-code-review.cjs:182` [C6].
If passes stop incrementing the number, two sealed complete verdicts carry the same round and check 2
fails closed (REVIEW_NATIVE_INVALID); if the number still counts every complete verdict, a sixth complete
verdict (for example pass, pass, needs-fix, pass, needs-fix, pass) is refused at seal by check 1 and by
check 3 on replay. Either way every later delta review would fail closed or fall back to a full review of a
large diff (the cost M4 wants to avoid). `repairAllowed` additionally keys *autonomous repair* to round
numbers 1-2, so M6 and M4 share the same integer.
Round arithmetic is consumed at three call sites (`phase-code-review.cjs:167`, `claude-role-host.cjs:621`,
`codex-code-review-context.cjs:155`) and pinned by seven test files [C6b][C27d].
Mitigations: define the new rule on a second derived number (spent rounds) and keep `review_round`
a monotone sequence number for lineage; or raise the ceilings consistently; run a spike before the plan
(section 6, S2). Note: ADR-035 R-5 already states that seal, normalization and replay depth must use the
same absolute ceiling, so any new rule amends ADR-035, not only ADR-032.

### R3 — M6 removes the only human bound on integrator and architecture-review repairs — severity: high — Must: M6

How it fails: ticket-level repair has a backstop, `max_attempts` (default 5, `pipeline-config.cjs:608`,
`deliver.md:1523`: "THE ATTEMPT BACKSTOP STAYS") [C10b]. Phase-level repair has none: a `needs-fix` from the
integrator or arch-review becomes "fix tickets as new plans in the same phase → decompose Step 4 → the next
deliver" (`deliver.md:1994-1996`) [C32]; the human at Step 4 is the only bound. No round counter exists for those
roles: a grep for round/attempt counters outside the code-review files found none; the audit saw the
integrator run 8 times in one phase [C7][C10]. With M6 the loop
`integrator needs-fix → auto fix ticket → merge → new head → code review → integrator …` can repeat with no stop,
and M5 (one batch) multiplies the cost per cycle (R9).
Limit of this check: grep patterns could miss a counter with another name (assumption; next check: read
`role-artifact.cjs` integrator/arch-review sealing for a per-subject cycle count when planning).
Mitigations: one per-phase repair budget covering all review roles (not only code review), stored in the
existing journal; an ADR decision that the budget exhausts to the human; keep the "inside the phase's files
and ADR decisions" predicate (R4/OQ-5) as a precondition for each cycle.

### R4 — A self-approved scope extension voids the parallel-safety guarantee — severity: high — Must: M7 (and M6)

How it fails: `files_modified` is what makes "dependency-unordered tickets never collide" checkable
(`scope-gate.cjs` header comment, `validate-graph.cjs:243-248`) [C12][C14]. The gate says an out-of-scope edit "is a decision,
not a retry" because the edit may belong to another ticket (`scope-gate.cjs:25-28,155-160`) [C36]. If the executor (or the
orchestrator acting for it) decides that its own extension is "narrow and conflict-free", the check is
self-grading. A ticket running in parallel can own the same path under a glob, or gain the path later through
a base merge; the collision then shows as a conflict or a silently dropped change (the exact outcome the header
of `scope-gate.cjs` describes).
Seven consumers decide ownership with the one matcher `path-owner.cjs`: `scope-gate.cjs:98`, `base-merge.cjs:383,1121`,
`sentinel.cjs:314,382,400,510,519,627`, `gate-trailer.cjs:822-843`, `delivery-commit-finalizer.cjs:215`,
`run-reachability.cjs:172-187`, and `validate-graph.cjs` (overlap via `mayIntersect`) [C13]. An extension honoured by
`scope-gate` alone is discarded later by `base-merge` (audit F01 in `scope-gate.cjs:77-82` is the same defect class),
so a ticket would pass the gate and lose the edit at merge.
Mitigations: the extension is decided by a deterministic host check against the declared files of every
other open or unordered ticket of the phase (not by the executor), recorded as a durable record read by all
seven consumers through one function, bounded in size, journalled, and shown at the next Gate 2 or run summary.
Anything that intersects another ticket's declaration, a glob, a protected path or an ADR-owned file still stops.
OQ-6, OQ-7.

### R5 — The extension record can invalidate plan and graph digests — severity: medium — Must: M6, M7

How it fails: dispatch contexts bind `plan_sha256` and the graph digest: `ci-fix-context.cjs:209-210` refuses
"PLAN changed" when the plan bytes differ and `:243` rechecks the graph file digest; `codex-delivery-host.cjs:676`
binds `plan_sha256`/`graph_sha256` into the dispatch [C14]. If the extension is written into the plan file or
`tickets.json` (the obvious place), every in-flight dispatch bound to the old digest is refused and every
escalation record that binds the plan hash (`escalation-record.cjs` plan-defect expiry) lifts. PROBLEM.md puts
"weakening ADR and plan digests" out of scope.
Mitigations: keep the extension outside the digested bytes (a side record keyed by ticket, plan digest and base),
so digests stay exact; test that an extension never changes either digest.

### R6 — Portioned review misses cross-ticket defects, and portion results may not count toward the final coverage proof — severity: medium — Must: M3

How it fails: a portion reviews one ticket's slice at one head, so interaction defects between tickets
(contract drift between two tickets that each pass) appear only when the whole epic is read. Today that role is
the integrator's ("the epic diff against the default branch", `deliver.md:1825-1826`) and the full code review,
and the audit shows the full review still found blockers in three of four `incomplete` runs.
Reuse of portion results by the final review is blocked by the coverage rule: `coverageComplete`/`prove`
(`code-review-core.cjs:394-411`) accepts only a `full` review whose `coverage_range.from === merge_base` or a
`delta` whose `from === prior_head` and whose chain reaches such a root [C4b]. A review of a path group at an
older head is neither, so "the final review reuses portion results" needs a new proof object, while PROBLEM.md
forbids new contract ids. `CONTRACT_ID = 'shipyard.phase-code-review.v1'` is the only code-review contract
(`code-review-core.cjs:5`).
Mitigations: keep portions advisory (they raise findings early and fix tickets); the final complete review
still judges the head in full; if reuse is wanted, express a portion as the existing `delta` shape
(consecutive epic heads), which the coverage chain already proves; record that a portion never produces `pass`
authority. OQ-14, OQ-15.

### R7 — Requiring a complete review in `report` mode removes the documented valve — severity: medium — Must: M3

How it fails: `report` is the stated exit at `limit` and at `incomplete` in at least five places: the refusal text
(`phase-code-review.cjs:89-94`), ADR-032 ("the hold has one defined exit … report"), ADR-035 R-14/R-15
("the human … switches to `report`"), `deliver.md:1802-1810`, and `references/code-review.md` [C5][C33]. `evaluateGate`
returns `ok` for any state in report (:204) and `deliver-dispatch.cjs:1747-1748`/`epic-runtime.cjs:916` accept that.
If report must now see a complete review before the epic becomes ready, the exit no longer exits: after the
extension ceiling of 5 and with an `incomplete` that will not complete, a phase has no conveyor path to ready.
Nothing stops the human merging by hand (ADR-032: "A human can still merge without it"), so the failure is a
stuck unattended run and an operator who now edits `config.json` for nothing, not a data loss.
Mitigations: decide explicitly what the operator exit is (for example, a recorded human waiver bound to the
head, exactly like an extension record) and update all five texts and `epic-branch.sh ready` together; add a test
that no refusal message names an exit that no longer works. OQ-13.

### R8 — A wrongly shared CI cause hides a real defect, or the naive fix breaks the single-ticket window — severity: medium — Must: M7

How it fails (two ways):
1. Weak proof. The signature is `sha256(error_class\ntest_id\nfile)[:16]` (`computeSignature`, `failure-signature.cjs:352-372`) [C11][C36]. Two
   tickets that touch one module and fail the same test with different root causes get the same signature; treating
   "same signature on N tickets" as "shared CI cause" parks real defects behind one repair, or sends one fixer to
   a failure that each diff caused.
2. Loosening the filter. `readJournal` drops other tickets' events at :382, and `isGreen` (:410) treats a `merge` event as
   proof of green; the code comment says the filter exists "so a neighbour's merge cannot reset this ticket's window". Removing
   or widening the filter for the shared-cause case would let a neighbour's merge reset `repeat`/`plan_defect` state, and
   `distinct >= k` (:444-) would count signatures across tickets and park a healthy ticket as `plan_defect`.
There is a third structural problem: where does the single repair land? `deliver.md:2041` says "Never commit directly into the
default branch/epic (only via a ticket PR into the base)". One repair for a shared cause (a lockfile, a CI config) is
either a new ticket PR into the epic followed by base merges into N tickets, or N identical edits outside each
ticket's `files_modified` (R4). A concurrent N-way dispatch also races: nothing serializes N sentinel ticks reading
the same failure.
Mitigations: shared-cause evidence must be independent of the ticket diff: the same check failing on the epic head
or base commit, or the same signature on ≥2 tickets whose diffs do not intersect the failing file, and journalled as
a separate event; keep `readJournal` per ticket and add a distinct read; one owner lock per cause; the repair is a
tracked ticket into the epic. OQ-16, OQ-17.

### R9 — One batch means stale verdicts, wasted parallel spend and head livelock — severity: medium — Must: M5

How it fails:
- Verdicts are head-bound and a carry is refused even for an identical tree (`SKILL.md` 36-44 text: "A moved head or base
  re-owes review; verdict carry is refused even for an identical tree"; `deliver.md:2013`) [C31c][C32]. A batch fix pushes
  one commit, so all three verdicts (code, integration, architecture) are stale together by design, which is correct;
  the risk is the fix itself: it lands unreviewed until the next batch, so a regression introduced by the batch is
  found one cycle later, and with R3 that cycle has no bound.
- ADR-032 chose the serial order deliberately: "the conveyor launches neither [integrator nor arch-review] … until the code-review
  verdict for that exact head exists with no BLOCKER … so fixes never re-owe an integrator or an architecture verdict"
  (`ADR-032:29`) [C33]. Running the three in parallel on one head reverses that sentence, so M5 needs an ADR-032
  amendment, and every `needs-fix` from any one reviewer now discards the other two reviews' spend (the integrator already
  ran 8 times in one phase, per the audit).
- Head livelock: the integrator launch rechecks head, tree, default base and membership before every session and before sealing, and
  refuses `STALE_CONTEXT` on any change (`deliver.md:1870-1872`) [C32]. Three parallel reviews of a large epic take
  longer than one, and a moving default branch (base merge into the epic) moves the head mid-flight, so on a busy
  repository the batch may never complete.
Mitigations: freeze the epic base for the review window (no base merge while the batch runs, then one merge after),
state the head in each review request and refuse results for another head (the code already does), keep the
serial order as a fallback when the batch is stale twice, and review the batch fix itself as the next batch's delta.

### R10 — Every reviewer-prompt edit resets verdict history for unfinished phases — severity: medium — Must: M4, M8

How it fails: sealed code-review verdicts are validated against the current reference bytes:
`role-artifact.cjs:3136-3141` compares `contractDigest(referenceDigest)` and for Claude re-reads
`loadClaudeReferenceContent('code-review')`; the arch-review focused path refuses "focused role instructions changed"
(:1699-1700) [C9][C9c]. M4 (rounds) and M8 (over-engineering lookout in review roles) must edit `references/code-review.md`,
`references/arch-review.md` and probably `references/integrator.md`. ADR-035 R-8 accepted this reset once, for that release
("verdicts sealed before the reference edit stop counting once, on upgrade") [C33]. For INV-025 the reset is larger: it
also invalidates a current `conform` for an epic head that is about to merge, so a ready phase turns "owed" on upgrade, and a
round history that sealed under three rounds restarts at zero (a free extra bound, but at the cost of a full review of
a large diff).
Mitigations: land all reviewer-prompt edits in one release and say so in the release notes; do not edit the reviewer
references a second time in the same phase; add an upgrade test that a verdict sealed under the old reference is
reported as "owed", not as an exception. OQ-12.

### R11 — Model swap: version/hash identity, a silently dropped run store, and a Codex side effect — severity: high — Must: M2

Facts [C15][C16][C17][C18][C19][C20][C27]:
- The policy hash is `sha256(stableStringify(POLICY))` (`model-policy-internal.cjs:313-315`, `POLICY_HASH` :336). `POLICY` embeds
  `runtime_repair_prerequisites` (:333), built from the palette (`selectionFor(runtime, predecessor)` :255-268), and the authenticated
  packet shows `"model":"claude-sonnet-5-5"` inside `runtime_repair_prerequisites.claude`. So new Claude ids change the hash. (Computed by reading;
  the `fingerprint` command was not run, §7.) The commit message of the Codex precedent (`43254ef89`) said the hash then did not cover model
  ids; that is no longer true.
- Two constants must move together: `POLICY_VERSION` (`model-policy-internal.cjs:26`) and `ACTIVE_POLICY_VERSION`
  (`runtime-adapters.cjs:28`). `recordedPolicyFor` returns a palette only if the recorded version equals the active version and
  the active identity (`runtime-adapters.cjs:31-43`), and `policyIdentity` refuses `UNSUPPORTED_POLICY_VERSION` or
  `POLICY_IDENTITY_CONFLICT` otherwise (`run-contract.cjs:178-183`) [C18].
- Keeping `adr-014.v9` with new ids is not safe: old records carry the old hash, `hash !== registered.policy_hash` throws
  `POLICY_IDENTITY_CONFLICT`, and `normalizeStore` drops only `UNSUPPORTED_POLICY_VERSION` records of versions in
  `RETIRED_POLICY_VERSIONS` (`run-store.cjs:272,449-462`); everything else rethrows, so the first old record would
  stop every read of the store. The precedent commit says exactly this about v8 ("without that, the first v8 record would stop every read of the store").
- Bumping to `adr-014.v10` requires adding `adr-014.v9` to `RETIRED_POLICY_VERSIONS` (precedent: `run-store.cjs` in `43254ef89`).
  `CLAUDE.md:105-108` documents the consequence: "earlier policy versions are not recognized. A live gate refuses a record that
  names one (rerun the work), the run store skips it and deletes it at its next write". So every unfinished run under v9 loses its
  stored dispatch records on first write after upgrade, for **both runtimes**: the version is global, so Codex records are also
  retired although the Codex grid is out of scope. `codex-delivery-host.cjs:510-514` fails with "rerun under <version>".
- Generated Codex agents carry `# shipyard-policy-version`/hash comments (`gsd-tune.cjs:244`, `dispatch-boundary.cjs:2248`
  `STALE_GENERATED_AGENT`), so the package must be regenerated.
- Footprint of the nearest precedent: `43254ef89` (a one-vendor swap under a version bump) touched 38 files, 254 insertions / 253 deletions,
  including 22 test files, `run-store.cjs`, `pipeline-config.cjs`, README, CLAUDE.md, `docs/`, and a digest refresh [C20]. Current counts for the
  Claude ids: 35 test/fixture files with 239 occurrences, plus 6 files that pin the literal `adr-014.v9` string [C21][C22].
- Unknown, with a next check: what happens to an in-flight epic whose run records are dropped (the board and PRs are reconstructed from
  GitHub, but dispatch receipts for open repair chains are not). Spike S3.
Mitigations: bump the version and extend the retired set in the same ticket; announce "rerun the work" in the release notes and the
`doctor`/launch refusal text; pick a release moment with no active epic or drain runs first; verify store read with a v9 record in a unit test.
OQ-8.

### R12 — Observed-model matching is exact; 5-6 behaviour on the installed Claude Code is unproven — severity: high — Must: M2

How it fails: `matchesModelObservation` accepts a Claude observation only by exact string equality with the applied id (except Fable)
(`runtime-adapters.cjs:51-55`); `dispatch-boundary.cjs:2482` refuses `NONCOMPLIANT_RECEIPT` otherwise; `claude-dispatch-adapter.cjs:477` does the same
[C25]. Captured fixtures show both a plain id (`claude-opus-5-5` in `claude-stream-research.jsonl`) and a suffixed id (`claude-opus-5-5[1m]` in
`claude-statusline.jsonl`) [C24]. If Claude Code reports a dated or suffixed id for `claude-sonnet-5-6` in the session transcript
(`claude-runtime-host.cjs:667,906` feed `observed_model` from `sessionEvidence.model`), every Claude dispatch fails closed and the
whole unattended run stops. Effort support is also not checked per model: the host advertises the static list `EFFORTS = low, medium, high, xhigh, max`
for every model (`claude-runtime-host.cjs:17,243,971`) [C23], and `dispatch-boundary.cjs:2163-2166` only checks the list. If 5-6 rejects `xhigh` (the base
rung of `code-review`, `arch-review`, `decomposition`, `integrator`, `research` on Sonnet and `ci-fix`/`review-fix` repeats), the fail-closed
refusal happens at runtime, not at install.
Not checkable here: `claude` could not be run (sandbox: "operation not permitted"); the sandbox configuration names
`/Users/serhii/.local/share/claude/versions/2.1.355` as the running version, which is not proof that this is the installed or the
unattended-run version. Next check: one live capture under `make capture-fixtures BOUNDARY=claude-stream` (or the live round) on
the target machine before the plan commits to the ids. Spike S1 (a live capture is outside this research by contract).
Mitigations: record observed ids for both models at every role effort before changing the palette; widen the matcher only for a documented
suffix (for example `[1m]`), not by prefix; add a doctor/launch check that fails at install, not mid-run.

### R13 — Generated package, digest pin, live fixtures and release rules multiply the change — severity: medium — Must: M1, M2, M3

Facts [C26][C27]: `plugins/shipyard/` is tracked (176 files) and holds generated copies of `deliver.md`, `auto-route.cjs` and
`runtime-adapters.cjs` that carry the 5-5 ids; `make package-shipyard-codex` regenerates them; the runtime-file digest pin changes only through
`make refresh-runtime-digests` and its trailer (`CLAUDE.md:137`; `Makefile:133-134`; `tests/unit/runtime-file-digests.json:5` pins
`runtime-adapters.cjs`); `make release` needs a fresh live receipt per runtime (`Makefile:125-131`). Every prompt edit in M1/M3/M5/M8 also changes
the generated package and a set of tests that pin phrases (22 test files mention `deliver.md`; 5 plugin files and 1 test hold the T-47 ids) [C31].
Risk: a partially regenerated package or a stale digest pin fails CI late, and a missed live receipt blocks the release the operator expects.
Mitigations: one explicit "regenerate and refresh" ticket at the end, a CI check that the generated package matches the source, and a plan line that the live
round needs Claude Code and `gh auth` on the operator's machine (not available to unattended agents).

### R14 — Mixed-version upgrade in the middle of a long run — severity: high — Must: all

Assumption (no command can check it from here): Claude Code resolves `${CLAUDE_PLUGIN_ROOT}` per plugin version, and an operator may upgrade
the plugin while an orchestrator session holds the previous `deliver.md` in context. Then the old prompt (old step order, old repair route via
decompose Step 4, old `report` meaning) runs new scripts that now enforce batch review, new round semantics, a new scope record and a v10
policy, or the reverse (new prompt, old scripts after a downgrade).
Verified parts: the prompt invokes scripts by path under `${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}` (`deliver.md:1788-1789` and many other lines)
[C32]; epic coordinator ownership already has a `downgrade-check` command and a restart transition (`epic-restart.cjs:1315-1332`, `deliver.md` Step 0, lines 551-696)
for the coordinator, not for prompts; ADR-030 covers upgrade with old history for launch (`ARCHIVE_AUTHORITY_INVALID`) [C33c].
Failure modes: (a) records written by new scripts (scope extension record, batch verdict binding) that an old script ignores, then a ticket the old
orchestrator thinks is out of scope; (b) old orchestrator calls `fix-tickets` and decompose Step 4 where the new scripts expect no human; (c) policy v9 records
vs v10 scripts (R11); (d) reviewer reference edits (R10).
Mitigations: every new on-disk record carries an explicit version field and old readers fail closed (the repository already follows this rule); the
release notes say "finish or park the active run before upgrading"; the new scripts refuse to start a run whose orchestrator prompt version (a recorded
digest) differs. OQ-11.

### R15 — Removing bot requests on ticket PRs leaves half-recorded requests — severity: medium — Must: M3

How it fails: bot requests are issued from five places: `reviewers.cjs reinit` after publish (`deliver-dispatch.cjs:678,1386-1389,1562-1582`),
after repairs (`claude-delivery-host.cjs:779-861,1144,1152`), and by the sentinel re-request path (`sentinel.cjs:764-811,2207-2221,2489,2641-2652`) [C29b][C36]. The sentinel refuses
to merge while a request claim is `reserved`/`linked` or prepared-but-unreconciled and finishes it first ("an incomplete review request would be
resumed before merging"). If the new code stops creating requests on ticket PRs but an unfinished run still holds such a claim, either the
claim is resumed (a request is sent to a bot the operator wanted silenced) or the new code drops the branch and the PR is stuck on
a `reserved` claim nobody finishes. Resolution of the claim was not traced end to end (assumption; next check: read `currentReviewRequest` and the effect
ledger consumers when planning).
Also: removing the *request* does not stop bots configured to review automatically, so a bot can still post `CHANGES_REQUESTED` or unresolved threads on a
ticket PR; the merge gate still blocks on both (`sentinel.cjs` `CHANGES_REQUESTED` and `unresolved > 0` lines) [C29]. M3's wording ("reviewer bots are not asked") is about
requests only; the quota refusals are produced by the *request* comment, which the change removes (item B, unverifiable here). Review freshness is required only
when `reviewDecision === 'APPROVED'` (`reviewers.cjs:216-251`) [C29c], so a PR with no review stays "fresh" and merges on green; this is the intended behaviour but it is also
the reason M3 needs the portion review: without it, ticket code has no reviewer at all.
Mitigations: keep the claim-resolution branch for recorded claims, never create new ones on ticket-to-epic PRs, add a test with a pre-existing reserved claim.
OQ-20, OQ-21.

### R16 — The compaction fix may not hold, and a naive fix is costly — severity: low — Must: M1

How it fails: the instruction sits at the top and survives only if the first ~5,000 tokens stay below the kept window
(`deliver.md` head = 19,926 bytes for 326 lines) [C28]; any growth of the first section pushes it out. A model told "re-read your step"
may read the whole file: `deliver.md` is 132,096 bytes (about 33k tokens at 4 bytes/token), which is itself a context cost.
The retained head is preamble and rules, not Step 4/5, and the critical review logic is at lines 1707-2053 [C28].
Mitigations: the instruction names the step by heading and says to read by line range (`grep -n '^## Step'`), and a test pins that the instruction
sits within the first N lines. No incident exists, so keep the fix to one instruction (the audit's own preference).

### R17 — Prompt cleanup removes load-bearing text or picks the wrong side of a contradiction — severity: low — Must: M1

How it fails: 22 test files mention `deliver.md` and others pin its phrases (`source-contract.test.cjs`, `judgment-contract.test.cjs` 18 hits, `front.test.cjs`) [C31];
removing the T-47 paragraph (`deliver.md:60-72`) also removes the text "leave changes uncommitted … do not restart the router", which is part of the paragraph [C27b]. The commit
contradiction has two sides (executor leaves changes uncommitted vs atomic commits with a ticket prefix). The executor host publishes after the executor result and a commit with
a ticket id in a target project breaks the PR-hygiene rule (`SKILL.md:259-261`: plain Conventional Commits, no ticket id, outside the Shipyard repository)
[C27b]; choosing "executor commits" without the hygiene rule would leak ids. `row.critical` is a dead read, but `deliver-dispatch.cjs:117` feeds `buildSignals` and `critical`
is a policy signal in 13 places of `model-policy-internal.cjs`: deleting the reader without reading `claude-role-host.cjs`/`codex-*-context.cjs` could drop a real path [C28c].
Mitigations: delete by diff review against the tests that pin the text, one contradiction decided with the operator, and keep `critical` as a signal while removing only the dead graph read.

### R18 — M8 may make `needs-fix` common and burn the round budget — severity: medium — Must: M8, M4

How it fails: a new finding class ("mechanism that traces to no requirement or decision") is subjective. If it can be a `BLOCKER`, it raises `needs-fix`
(the only verdict that spends a round after M4) and, with M6, spends autonomous repair cycles on removals that the ADR may have intended; if it is only a `WARNING`,
nothing acts on it and the criterion is satisfied on paper. Findings carry host-computed identities (ADR-032) that do not reproduce between runs ("a reviewer's own finding labels do not reproduce"),
so a complexity finding can re-appear as new and spend rounds. Evidence for the reviewer-side hook: no review role prompt names over-engineering (audit item C); the only
mechanical check is the Gate-2 estimate comparison (`decompose.md:646-650`) [C33b].
Mitigations: complexity findings are `WARNING` unless they cite a specific unrequested mechanism and a decision it contradicts; they never spend the repair budget; the arch-review role owns
the check because it already reads the ADR and its decisions. OQ-24.

### R19 — Epic PR CI has no owner, and giving it one adds a new pusher and a new stop — severity: medium — Must: M7

Facts: neither `epic-branch.sh` nor the aggregate readiness path reads CI on the epic PR [C30]; `aggregateReview` verifies only review and architecture evidence
(`deliver-dispatch.cjs:1738-1761`) [C5]. The human merges the epic. So today a red epic PR is a human surprise.
Risks of fixing it: a new repair owner pushes to the epic (rule at `deliver.md:2041`: the epic moves only by ticket-PR merges), each push re-owes three reviews (R1, R9); a flaky
required check blocks readiness forever; a repository with no CI on the epic base has "none reported" (the ticket gate handles this with `merge_without_ci`; the epic path has no equivalent).
Mitigations: report epic CI state in the readiness decision and the run summary first, repair only through a ticket PR into the epic, reuse `check-state.cjs` classification (`state-sync.cjs:1074-1090` shows the shape), and
bound repair attempts with the same `max_attempts`. OQ-18.

### R20 — External inputs collected at Gate 2 can leak secrets or go stale — severity: medium — Must: M7

Assumption (no code for the new feature exists; reasoning on today's stores): Gate 2 output is the plan files and `tickets.json`, which become tracked or copied planning state
(`Makefile` has an `untrack-planning` target; PR hygiene forbids `.planning` paths in target PRs, `deliver.md:1068-1070`) [C27][C28b]. A collected token, access grant or approval recorded
there can leak into a commit, a PR body or a receipt. An approval collected at Gate 2 can also expire before a ticket runs hours later.
Mitigations: store only a reference and a presence check (for example "env var X exists"), never the value; re-verify the declaration at dispatch; keep human checkpoints
(`human_checkpoint: review`) unchanged (PROBLEM.md out of scope). OQ-19.

### R21 — "Scope is a filter" can hide a ticket that really needs a human — severity: low — Must: M7

How it fails: about 20 escalations only recorded "not in this run" (audit F; unverifiable). Making them silent skips is right, but a ticket that is out of scope **and** blocked
by a real human decision then never shows in the summary. Step 5's four-bucket summary already lists `blockers` (`deliver.md:1707-1740`) [C32b]; the phase-complete trigger is "all phase tickets flowed into the epic", so a filter does not make the integrator run early.
Mitigations: keep out-of-scope tickets in a fifth, explicitly labelled summary line; never park them.

### R22 — Audit statistics cannot be reproduced from this repository — severity: low — Must: n/a (org risk)

The numbers behind items 1, 7, B, E, F (94 ticket PRs, 17 of 175 escalations, 46 requests/32 refusals, "at least 10 tickets") come from target projects and a GitHub account that this research
cannot read (the sandbox hides credentials). If a number is wrong, a mechanism may be sized for a problem that is smaller. Next check: the operator re-runs the queries behind each number or names the
source file. OQ-22.

---

## 4. Interaction matrix (which fixes raise or lower another risk)

| Fix | Makes safer | Makes riskier |
|---|---|---|
| M4 free `pass` | cheaper reviews, fewer human stops | R1, R2, R10 (unbounded, round integer, reference reset) |
| M6 auto repair | removes human stop (the goal) | R1, R3, R4, R5 (all loops lose their human bound) |
| M5 one batch | fewer integrator re-runs (8 → ~1 per cycle) | R9 (stale/livelock/wasted), R3 (one cycle costs 3 reviews) |
| M3 portions | earlier findings; smaller diffs per review | R6 (coverage proof), R7 (report valve), R15 (bot claims), R10 (reference) |
| M7 shared CI cause | one repair instead of N | R8 (wrong cause), R4 (lockfile outside every ticket), R19 (epic pusher) |
| M7 scope extension | fewer stops on narrow edits | R4, R5 (digests), consumer drift across 7 scripts |
| M2 models | current models | R11 (v9 records dropped, both runtimes), R12 (observation/effort), R13 (package/digest/live) |
| M1 prompts | less debris, compaction safety | R16, R17; prompt text pinned by 22 test files |
| M8 complexity | simpler phases | R18 (new finding class spends rounds) |
| item 8 epic CI | a red epic is seen before the human | R19; adds a pusher that re-owes reviews (R1, R9) |

Items that make other items unnecessary (evidence for the alternatives line, not a recommendation):
- Item 4 (parallel/one-batch) and item 3 (free pass) both attack "reviews are spent too fast"; with item 3 the repeated passes caused by the serial restart cost no rounds, though they still cost tokens.
- Item 5 (auto repair) makes item 3's bound critical (R1) and removes the human cost that item E/F partly hide.

---

## 5. Open questions (draft for `OPEN-QUESTIONS.md`)

Questions already in `OPEN-QUESTIONS.md` at the time of reading are not repeated unless this research sharpens them.
Those marked (sharpened) refine an existing line.

- [ ] (sharpened) Does the model swap need a new policy version? Evidence says yes: the hash embeds Claude ids via `runtime_repair_prerequisites` and keeping `adr-014.v9` makes old records throw `POLICY_IDENTITY_CONFLICT` and stop every run-store read. Decide: bump to `adr-014.v10`, add `adr-014.v9` to `RETIRED_POLICY_VERSIONS`, and accept that unfinished Codex and Claude runs lose records ("rerun the work"). — owner: operator
- [ ] How is "only needs-fix spends a round" reconciled with the single `review_round` integer used by seal validation (`role-artifact.cjs:3259`), delta lineage (:3050), replay depth (:3304) and `repairAllowed` (`code-review-core.cjs:445`)? — owner: research, then operator
- [ ] (sharpened) What bounds repeated passes on moving heads: a per-phase ceiling on all complete reviews, a ceiling on consecutive free reviews, or a limit by time? And what bounds `incomplete` retries, which are already unbounded? — owner: operator
- [ ] What bounds repeated `needs-fix` from the integrator and the architecture review once M6 removes the human at decompose Step 4 (no per-subject counter was found)? — owner: operator
- [ ] (sharpened) Which deterministic predicate decides that a repair stays "inside the phase's files and the ADR's decisions"? The files half is mechanical (`path-owner.cjs`); what test says a fix does not change an accepted decision? — owner: research, then operator
- [ ] Where is a scope extension recorded so `plan_sha256` and the graph digest stay exact, and which function do the seven ownership consumers (`scope-gate`, `base-merge`, `sentinel`, `gate-trailer`, `delivery-commit-finalizer`, `run-reachability`, `validate-graph`) call to read it? — owner: research
- [ ] (sharpened) What makes an extension conflict-free: no intersection with any open or unordered ticket's `files_modified`, no glob, no protected path, a size cap? Who records it, and is it shown at the next Gate 2? — owner: research, then operator
- [ ] What does Claude Code report as `observed_model` for `claude-sonnet-5-6` and `claude-opus-5-6` (plain, suffixed or dated), and does every effort used by the grid (`medium`, `high`, `xhigh`) work on both? — owner: operator (needs a live capture on the target machine)
- [ ] Which Claude Code version runs the unattended deliveries, and can a plugin upgrade re-point `CLAUDE_PLUGIN_ROOT` mid-session? — owner: operator
- [ ] Is a one-time reset of sealed verdicts in unfinished phases acceptable (the reviewer-reference edits for M4/M8 invalidate them, ADR-035 R-8 precedent), or must the release wait for active epics to drain? — owner: operator
- [ ] If `report` requires a complete review, what is the operator's exit at `limit`/`incomplete` (a head-bound human waiver record?), and which of the five texts that name `report` change with it? — owner: operator
- [ ] (sharpened) Do portion results count toward the final coverage proof? `coverageComplete` accepts only a full review from the merge base or a delta chain, so reuse needs a new proof or a `delta`-shaped portion. — owner: research, then operator
- [ ] Who owns cross-ticket defects that a portion cannot see, and may a portion ever carry `pass` authority? — owner: operator
- [ ] (sharpened) What proves a shared CI cause: the same check failing on the epic head or base commit, or the same signature on ≥2 tickets with non-intersecting diffs? — owner: research, then operator
- [ ] Where does the single shared repair land, given the rule that the epic moves only by ticket-PR merges (`deliver.md:2041`)? — owner: operator
- [ ] Which epic-PR checks make an epic "ready", who repairs a red one, and how many attempts? — owner: research, then operator
- [ ] Where are external inputs collected at Gate 2 stored, and may they ever hold a secret value? — owner: operator
- [ ] Do the target repositories configure CodeRabbit/Copilot to review automatically regardless of Shipyard requests, and what should happen to their unresolved threads on ticket PRs? — owner: operator
- [ ] How are recorded review-request claims in state `reserved`/`linked` handled at upgrade when new code no longer creates them on ticket PRs? — owner: research
- [ ] Can the numbers behind items 1, 7, B, E, F be reproduced (which queries, which repository)? — owner: operator
- [ ] Which of the 22 test files that mention `deliver.md` pin the text that M1/M3/M5 delete, and does anything read `row.critical` beyond `deliver-dispatch.cjs:117`? — owner: research (cheap check at planning)
- [ ] May a complexity finding (M8) be a `BLOCKER`, or only a `WARNING` that never spends the repair budget? — owner: operator

---

## 6. Spikes to recommend (`/gsd-spike`; not run here)

- S1 `/gsd-spike "Capture the observed_model and effort acceptance of claude-sonnet-5-6 and claude-opus-5-6 on the installed Claude Code at every grid effort"` — settles R12 and OQ on ids/efforts; needs a live session.
- S2 `/gsd-spike "Free pass: seal, delta lineage and replay with a lineage of more than five complete verdicts"` — settles R2 before any plan commits to a counting rule; extends ADR-035's own S1 spike (a four-deep needs-fix lineage).
- S3 `/gsd-spike "Run store and receipts after a policy bump: a v9 record read, written and replayed under v10 for Claude and Codex"` — settles R11's unknown (what an in-flight epic loses).
- S4 `/gsd-spike "Scope extension record read by all ownership consumers: scope-gate, base-merge, sentinel, gate-trailer, finalizer, reachability"` — settles R4/R5 (one reader, digests unchanged).
- S5 `/gsd-spike "Shared-cause detection on recorded failure journals: replay the audit's 12-ticket advisory case and a two-ticket same-test different-cause case"` — settles R8.

---

## 7. Limits of this research

- Session refusals (no approval surface, so no retry): (1) a compound `cd <inv-dir> && wc -c … && cat …`; (2) `cd ../../.planning/architecture && wc -c … && sed …`; (3) `cd ../.. && grep … && sed …`; (4) a compound `node scripts/model-policy-internal.cjs fingerprint; node -e …`. Consequence: the policy fingerprint was not run; R11's "new ids change the hash" rests on code reading plus the authenticated packet content. Next check: `node plugins/delivery-pipeline/scripts/model-policy-internal.cjs fingerprint` before and after a swap (S3).
- `claude` could not be executed (`(eval):1: operation not permitted: claude`); `ls /Users/serhii/.local/share/claude/versions` was refused. No claim about installed-Claude-Code behaviour is command-backed.
- No network, no `gh`: all target-project figures (items 1, 7, B, E, F) are unverifiable here.
- Claude Code's compaction behaviour (item 6) is an external claim; only the arithmetic about file size was checked.
- Grep-based negatives (no counter for integrator/arch-review rounds; no check reader on the epic PR; no graph-row writer of `critical`) can miss a differently named mechanism; each is labelled where used.
- Other research lines (system-state, alternatives, constraints) were not read; overlaps (ADR amendments, package regeneration) are cited here only as risk sources.

---

## 8. Command log

All commands ran from `/Volumes/KINGSTON/.wt-claude-shipyard/inv-025/plugins/delivery-pipeline` (the session's working directory after the first call) unless the Grep/Read tools used an absolute path. Read-only throughout.

- **C1** `git rev-parse HEAD; git status --short | head` → `f6adb8543a358171a50bed52aba99a8ef06a60e4`; only `?? ../../.planning/investigations/INV-025-review-autonomy-models/`.
- **C2** `wc -l commands/deliver.md scripts/code-review-core.cjs scripts/phase-code-review.cjs scripts/deliver-dispatch.cjs scripts/failure-signature.cjs scripts/scope-gate.cjs scripts/sentinel.cjs scripts/state-sync.cjs scripts/model-policy-internal.cjs scripts/runtime-adapters.cjs scripts/auto-route.cjs` → 2053 / 632 / 716 / 3074 / 691 / 160 / 2878 / 2080 / 1098 / 89 / 109 lines.
- **C3** Grep `ROUND_CAP|extend` in `scripts/code-review-core.cjs` → `ROUND_CAP = 3` :6, `ROUND_CEILING = 5` :7 (seen in C4's read), `validateReviewExtension` :51-55, `nextRound` limit test :415, `roundLookup` :427-431, export :629.
- **C4** `sed -n 360,430p scripts/code-review-core.cjs` → `countableVerdicts` :374, `lineageComplete`, `coverageComplete`, `nextRound` :413, `extensionState`, `roundLookup`. **C4b** same read: `coverageComplete` accepts a `full` root with `material.from === material.merge_base` or a `delta` with `material.from === entry.prior_head`.
- **C5** `sed -n 190,230p scripts/phase-code-review.cjs; sed -n 1725,1775p scripts/deliver-dispatch.cjs` → `evaluateGate` :203-209 with `ok = current.mode === 'report' || …` at :204; `aggregateReview` calls `reviews.evaluateGate(reviews.status(args, …))` at `deliver-dispatch.cjs:1747-1748` and checks the architecture verdict.
- **C6** Grep `repairAllowed` in `plugins/delivery-pipeline` → `code-review-core.cjs:445` (`round === 1 || round === 2`), `:631` export, `phase-code-review.cjs:182`. **C6b** `grep -n "evaluateGate\|phase-code-review.cjs')…" scripts/*.cjs` and `grep -n "countableVerdicts\|nextRound\|roundLookup\|ROUND_CAP" scripts/*.cjs | grep -v code-review-core` → call sites `phase-code-review.cjs:130,167`, `claude-role-host.cjs:621`, `codex-code-review-context.cjs:155`; gate users `deliver-dispatch.cjs:1747,2813-2819`, `epic-runtime.cjs:898-916`, `gate-trailer.cjs:566`.
- **C7** `grep -n "review_round\|archRound\|arch_round\|integrator_round\|rounds_used" scripts/*.cjs | grep -v …; grep -c "needs-fix" scripts/role-artifact.cjs scripts/deliver-dispatch.cjs scripts/gate-trailer.cjs` → `role-artifact.cjs:3025,3050,3158,3213,3259,3264,3388-3390,3579`; `needs-fix` counts 3 / 0 / 0.
- **C8** `grep -n "ROUND_CEILING\|depth\b\|DEPTH" scripts/role-artifact.cjs` → `:3259` and `:3304` (`lineage.active.size >= ROUND_CEILING`).
- **C9** `sed -n 3186,3194p …; sed -n 3046,3052p scripts/role-artifact.cjs` → `:3050` `original.review_round !== context.review_round - 1 || original.review_completeness !== 'complete'`. **C9b** Read `role-artifact.cjs` 3105-3150 → `context.contract_digest !== core.contractDigest(referenceDigest)` :3140; Claude path `loadClaudeReferenceContent('code-review')`. **C9c** Read 1685-1702 → arch-review "focused role instructions changed" :1699-1700.
- **C10** `grep -n "MAX_ATTEMPTS\|MAX_ROUNDS\|MAX_FIX\|max_attempts\|MAX =" scripts/*.cjs; grep -n "attempts > MAX\|MAX\b" commands/deliver.md; grep -n "integrator" scripts/role-artifact.cjs | grep -i "round\|limit\|count"` → `max_attempts` only for ticket/PR babysit (`pipeline-config.cjs:608`, `escalation-record.cjs:423`, `repo-remedy.cjs:133`, `run-store.cjs:123`); no integrator or arch-review cycle counter matched. **C10b** `sed -n 1515,1530p; sed -n 1285,1300p commands/deliver.md` → `:1523` "THE ATTEMPT BACKSTOP STAYS".
- **C11** Read `scripts/failure-signature.cjs` 1-80 and 340-691, plus Grep → `computeSignature` hash of `error_class\ntest_id\nfile` (:352-372), `readJournal` :369, per-ticket filter :382, `isGreen` :410 (a `merge` event is green), `computeVerdict` :444, `exhausted` :525.
- **C12** `cat scripts/scope-gate.cjs` → exit 1 on any changed path not owned by `files_modified`; comment lines on "ONE ownership matcher" and "a decision, not a retry".
- **C13** `grep -n "require(.*path-owner\|owns(\|…publicationScopePins" scripts/*.cjs; grep -n "scope-gate" scripts/*.cjs commands/deliver.md` → consumers `scope-gate.cjs:83,98`, `base-merge.cjs:383,1121`, `delivery-commit-finalizer.cjs:7,215`, `gate-trailer.cjs:822-843`, `run-reachability.cjs:7,172,187`, `sentinel.cjs:314,382,400,510,519,627`, `validate-graph.cjs:35`; scope-gate invocations `deliver-dispatch.cjs:644,1203,1271`, `base-merge.cjs:879`.
- **C14** `grep -n "files_modified\|plan_digest…" scripts/validate-graph.cjs; grep -rn "plan_digest\|planDigest\|plan_sha256" scripts/*.cjs` → `validate-graph.cjs:243-248,270-340`; `ci-fix-context.cjs:189-245` (`PLAN changed`, graph digest recheck); `codex-delivery-host.cjs:125-131,315,676,700,916`; `claude-delivery-host.cjs:1023`.
- **C15** `sed -n 1,89p scripts/runtime-adapters.cjs; sed -n 1,109p scripts/auto-route.cjs` → `CLAUDE_MODEL_ALIASES` :23-27 (`sonnet: 'claude-sonnet-5-5'`, `opus: 'claude-opus-5-5'`, `fable: 'fable'`), `ACTIVE_POLICY_VERSION = 'adr-014.v9'` :28, `recordedPolicyFor` :31-40, `recordedPalette` :42-44, `matchesModelObservation` :51-55; `auto-route.cjs:21-22` text pins.
- **C16** `grep -n "adr-014\.v\|POLICY_VERSION\|policy_version" scripts/*.cjs` → consumers `run-contract.cjs:168-183`, `codex-delivery-host.cjs:507-516`, `dispatch-boundary.cjs:2248`, `gsd-tune.cjs:157,244`, `epic-runtime.cjs:54,105`, `epic-coordinator.cjs:246`, `pipeline-config.cjs:1010,1751`, `model-policy-internal.cjs:26,319,904,1012,1046-1048,1090`.
- **C17** `sed -n 15,60p scripts/model-policy-internal.cjs; grep -n "POLICY_HASH\s*=…"; sed -n 255,340p` → `POLICY_VERSION` :26; `repairPrerequisitesFromRungs` builds `model: predecessorSelection.model`; `RUNTIME_REPAIR_PREREQUISITES` :275; `fingerprintPolicy` :313-315 (sha256 of stable JSON); `POLICY` :318-334; `POLICY_HASH` :336; CLI `fingerprint` :1088-1091 (not run, §7).
- **C18** `sed -n 160,300p scripts/run-contract.cjs` → `policyIdentity` :160-184 (`UNSUPPORTED_POLICY_VERSION`, `POLICY_IDENTITY_CONFLICT`), `normalizeModel` :186-196.
- **C19** Grep `adr-014\.v|retired|RETIRED|drop` in `scripts/run-store.cjs` → `RETIRED_POLICY_VERSIONS = new Set(['adr-014.v6','adr-014.v7','adr-014.v8'])` :272; `normalizeStore` :449-464 drops only `UNSUPPORTED_POLICY_VERSION` records whose version is retired and rethrows otherwise; read path passes `dropRetiredPolicy: true` :492.
- **C20** `git log --oneline -15 -- scripts/runtime-adapters.cjs; git log -S"adr-014.v8" --oneline -- …; git show --stat --format=… 43254ef89` → precedent `43254ef89` (policy moves to v9 for gpt-6.2-sol), 38 files changed, 254 insertions, 253 deletions; also `bf7a20bcc` "одна активна політика ADR-014 — прибрати реєстр adr-014.v6/v7 (−233 LOC)".
- **C21** Grep `claude-(opus|sonnet)-5-5` (count) over the repo → 396 hits in 118 files; over `tests/` → 239 hits in 35 files (`dispatch-boundary.test.cjs` 38, `model-policy.test.cjs` 58, `claude-runtime-host.test.cjs` 28, …); plugin: `commands/deliver.md:1`, `auto-route.cjs:2`, `runtime-adapters.cjs:2`, and the three generated copies under `plugins/shipyard/host/plugins/delivery-pipeline/`.
- **C22** Grep `adr-014\.v9` in plugin, `capabilities/`, `tests/`, docs → 15 hits in 6 files (`CLAUDE.md`, `model-policy-internal.cjs`, `runtime-adapters.cjs`, `marketplace-install.test.cjs`, `model-policy.test.cjs`, `run-contract.test.cjs`).
- **C23** `grep -rn "xhigh" scripts/claude-*.cjs; grep -rn "supportedEfforts…" scripts/*.cjs` → `claude-runtime-host.cjs:17` (`EFFORTS` list), `:243`, `:971`; `dispatch-boundary.cjs:2163-2166`; `model-capability.cjs:17-23` (pair check only for model-axis escalations).
- **C24** `grep -o '"model"[^,}]*' tests/fixtures/captured/claude-stream-research.jsonl …; grep -o 'claude-[a-z]*-5-5[^"]*' tests/fixtures/captured/claude-statusline.jsonl` → plain `claude-opus-5-5` (stream) and `claude-opus-5-5[1m]` (statusline).
- **C25** `sed -n 455,480p scripts/claude-dispatch-adapter.cjs; sed -n 2470,2490p scripts/dispatch-boundary.cjs` → `observedModelMatchesSelection` :476-478; `NONCOMPLIANT_RECEIPT` on mismatch :2484-2487; `grep -n "observedModel\|observed_model" scripts/claude-runtime-host.cjs` → :244, :667, :906, :972.
- **C26** `grep -n "install-time\|runtime-file-digests\|refresh-runtime-digests\|package-shipyard-codex" Makefile; grep -n "runtime-adapters" tests/unit/runtime-file-digests.json` → targets `package-shipyard-codex` (:6), `refresh-runtime-digests` (:133-134), `test-live` (:125-127) and `release` (:129-131); pin at `runtime-file-digests.json:5`.
- **C27** `git ls-files ../shipyard | wc -l` → 176; `grep -n "digest|package-shipyard|release|Runtime-Digest|live" CLAUDE.md` and `sed -n 100,108p; sed -n 130,141p CLAUDE.md` → `CLAUDE.md:105-108` (earlier policy versions not recognized; the run store skips and deletes such records at its next write), `:137` digest-pin rule. **C27b** `sed -n 970,976p`, Grep `Never commit directly|Atomic commits|leave changes uncommitted|commit atomically` → `deliver.md:70`, `deliver.md:2041`, `SKILL.md:50`, `SKILL.md:259-261`. **C27c** `grep -n -i "sampl\|incomplete\|round" references/code-review.md` → `:51` "Incomplete reviews never consume a round", `:25-26,52-55`. **C27d** `grep -rln "ROUND_CAP\|round_cap\|rounds_used\|countable" tests/unit` → 7 files (`code-review-core`, `code-review-foreign-contract`, `codex-code-review-context`, `role-artifact`, `phase-code-review`, `claude-role-host`, `phase-code-review-publish`).
- **C28** `wc -c commands/deliver.md; grep -n "^## Step\|^## Rules\|^# " commands/deliver.md; head -326 commands/deliver.md | wc -c; cat ../shipyard/hooks/hooks.json` → 132096 bytes; Step 0 :551, Step 1 :697, Step 2 :806, Step 3 :900, Step 4 :1082, Step 5 :1707, Rules :2027; 19926 bytes in the first 326 lines; `hooks.json` has only `SessionStart`. **C28b** `sed -n 1060,1075p`; **C28c** Grep `\.critical\b|critical:` in `scripts/` → 20 hits in 7 files, `deliver-dispatch.cjs:117` reader; `grep -n "critical" scripts/validate-graph.cjs` → no output. **C28d** `grep -n "not in this run\|…" commands/deliver.md scripts/…; sed -n 696,720p commands/deliver.md` → `stop-gate.cjs:240` "run scope is pending"; Step 1 scope rules.
- **C29** `sed -n 2150,2250p scripts/sentinel.cjs` → gate order: `CHANGES_REQUESTED` block, `merge-gate` conform for integration targets, checks (`unavailable`/`failing`/`pending`), `reviewers.cjs unresolved` threads, incomplete-review-request resume, `review_fresh`/`stale_bot_only`, `unresolved > 0` block. **C29b** `grep -n "reinit\|CodeRabbit\|Copilot\|re-request\|rerequest" commands/deliver.md; grep -n "reinit\|rerequest" scripts/deliver-dispatch.cjs scripts/claude-delivery-host.cjs` → call sites listed in R15. **C29c** Read `scripts/reviewers.cjs` 150-260 → `reviewFreshness` :211-251 (`review_freshness_required` true only when `reviewDecision === 'APPROVED'`).
- **C30** `sed -n 1060,1090p scripts/state-sync.cjs; grep -n "checks\|statusCheckRollup\|pr checks\|ci" scripts/epic-branch.sh | head -30; grep -n "aggregate" scripts/state-sync.cjs | head` → `state-sync.cjs` reads ticket PR checks at :1074; `epic-branch.sh` has no check/status reader (three comment lines only); no aggregate handling in `state-sync.cjs`.
- **C31** `grep -rln "T-47-05\|T-47-08\|T-47-16"` via Grep over `plugins/delivery-pipeline/**` and `tests/**` → `commands/deliver.md:2`, `commands/investigate.md:1`, `references/arch-review.md:2`, `references/pr-sentinel.md:2`, `skills/delivery-rules/SKILL.md:2`, `tests/unit/architecture-target.test.cjs:1`; Grep `deliver\.md` over `tests/unit/*.cjs` → 69 hits in 22 files. **C31b** `sed -n 1,12p references/integrator.md` → "Individual PRs were reviewed in isolation". **C31c** `sed -n 36,52p skills/delivery-rules/SKILL.md` → "A moved head or base re-owes review; verdict carry is refused even for an identical tree".
- **C32** Read `commands/deliver.md` 1780-1910 and 1960-2053 → code-review publish/repair/stop rules (:1797-1815), prelaunch gate (:1816-1824), integrator launch and `STALE_CONTEXT` (:1870-1872), `needs-fix → fix tickets → decompose Step 4` (:1994-1996), arch-review order (:2011-2014), Rules (:2027-2052, `:2041` epic rule). **C32b** `sed -n 1707-1745p commands/deliver.md` → Step 5 completion conditions and four-bucket summary.
- **C33** Read `.planning/architecture/ADR-032-code-review-fallback.md` (decision at :26-37, order sentence :29, out of scope :55-63) and `ADR-035-human-granted-review-round.md` (R-4 :29, R-5 :30, R-6 :31, R-8 :33, R-14/R-15 :39-40). **C33b** `sed -n 540,552p commands/decompose.md; grep -n "Gate 2\|Step 4" commands/decompose.md; sed -n 640,650p commands/decompose.md` → Step 4 "Gate 2" at :609, estimate comparison at :646-650. **C33c** Grep ADR-030 for `upgrade|mixed|in-flight|…` → `:19` the upgrade refusal `ARCHIVE_AUTHORITY_INVALID`, `:40` readiness criterion.
- **C34** `ls .planning/investigations/INV-025-review-autonomy-models/; ls plugins/delivery-pipeline` (via the first call) → `DECISIONS.md OPEN-QUESTIONS.md OPTIONS.md PROBLEM.md RESEARCH-CONTRACT.md RESEARCH.md RISKS.md`; `commands references scripts skills templates workflows`; no `.planning/codebase/` map exists.
- **C35** Denied (no approval surface): see §7 (four calls). Nothing from them was used.
- **C36** Citation re-check, three Grep calls after the first draft: Grep `^function computeSignature|decision, not a retry|This is a decision|audit F01|ONE ownership matcher|Blocking, like the did-work` in `scripts/failure-signature.cjs` and `scripts/scope-gate.cjs` → `failure-signature.cjs:352`, `scope-gate.cjs:25,77,82,155`; Grep `^function (countableVerdicts|lineageComplete|coverageComplete|nextRound|extensionState|roundLookup|repairAllowed|validateReviewExtension)` in `scripts/code-review-core.cjs` → `:49,374,386,394,413,423,428,445`; Grep `rerequestReviewOnce|currentReviewRequest|an incomplete review request would be resumed` in `scripts/sentinel.cjs` → `:764,787,811,2207-2221,2489,2641-2652`. Line numbers in sections 2 and 3 were corrected to these results.
