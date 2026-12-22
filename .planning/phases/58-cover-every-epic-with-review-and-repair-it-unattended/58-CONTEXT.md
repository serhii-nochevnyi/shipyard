# Phase 58: Cover every epic with review and repair it unattended — Context

**Gathered:** 2026-12-22
**Status:** Ready for planning
**Source:** ADR Ingest Express Path (.planning/.adr-ingest/ADR-040-review-coverage-and-unattended-repair.ingest.md)
**Base:** `main` at `f6adb8543` (v1.3.0). Line numbers below are against it.

<domain>
## Phase boundary

The Claude grid moves to the 5.6 models and runtime prompts lose their history and contradictions. Every epic gets a
complete code review of its head within a bound. Repairs inside the phase, shared CI causes and narrow scope gaps stop
needing a human. Work is limited to the Shipyard plugin, its tests and its documentation.
</domain>

<decisions>
## Locked decisions

- **D-01** (ADR-040 R-1, REQ-235): Models: the Claude grid uses `claude-sonnet-5-6` and `claude-opus-5-6` with the same efforts per role. The policy becomes `adr-014.v10`, and `adr-014.v9` is retired. Work recorded under v9 is rerun, as ADR-014's amendment of 2026-10-29 says; the older rollout rule of ADR-024 does not apply.
- **D-02** (ADR-040 R-2, REQ-236): Prompts: `commands/deliver.md` tells the orchestrator near its top to re-read the section of its current step after compaction. The file is not split.
- **D-03** (ADR-040 R-3, REQ-237): Cleanup: runtime prompts carry no Shipyard project history. The one commit rule is that the executor leaves changes uncommitted and the host commits. The unused `row.critical` reads and the duplicated architecture-review preamble are removed.
- **D-04** (ADR-040 R-4, REQ-238): Portions: a script reports a portion review as owed when the unreviewed epic diff nears one review session. It runs in the background as a delta of the epic with the existing `code-review` role, and never blocks a ticket merge.
- **D-05** (ADR-040 R-5, REQ-239): Rounds: only a `needs-fix` verdict of a final code review spends the limit of three. Spend is counted apart from the delta lineage. Automatic repair follows the first and second such verdict; the third goes to the human. One `extend` record still grants one more round, up to five.
- **D-06** (ADR-040 R-6, REQ-240): Ceiling: at most eight complete final code reviews run per epic, passes and extended rounds included. After two `incomplete` reviews of one head, or at the ceiling, the work goes to the human.
- **D-07** (ADR-040 R-7, REQ-241): Readiness: an epic becomes ready only with a complete code review of its head, in `report` mode too. Without one it stays draft and the human may merge it in GitHub.
- **D-08** (ADR-040 R-8, REQ-242): Bots: Shipyard has no CodeRabbit or Copilot integration. It requests no reviewer bot on any PR and keeps no bot-specific rule, command or text. An unresolved thread is handled the same way whoever wrote it, and a bot account never counts as a human approval. Requests recorded before the upgrade stay readable and settle without a new request.
- **D-09** (ADR-040 R-9, REQ-243): One batch: code review, integrator and architecture review judge the same head, and their findings are repaired together. The epic is not refreshed while they run.
- **D-10** (ADR-040 R-10, REQ-244): Complexity: a new module, state file, command, config key or contract that no requirement or ADR decision names is a blocker. Other complexity remarks are warnings.
- **D-11** (ADR-040 R-11, REQ-245): Repairs: a fix inside the phase's files that changes no ADR decision becomes a ticket in the same run after the mechanical part of Gate 2, without a human approval. One module collects these fixes from every source.
- **D-12** (ADR-040 R-12, REQ-246): Decision check: the reviewer names the ADR decisions a fix touches and whether it changes them, and a script checks that they exist. The ADR template gives every decision a label such as `R-1`, and `adr-ingest.cjs` returns the labels. A changed decision, an unsure reviewer or an ADR without labels goes to the human. The field is added to the sealed finding under the existing contract id, as `review_extension` was in phase 54.
- **D-13** (ADR-040 R-13, REQ-247): File scope: a script may add up to three exact files to a ticket when no unfinished ticket owns them and none is protected. The record stays outside the plan and graph digests and is read through the one ownership matcher.
- **D-14** (ADR-040 R-14, REQ-248): Shared CI cause: the same known failure on the base, or on two tickets whose changes do not touch the failing file, gets one repair. The other tickets wait; their own windows and receipts do not change.
- **D-15** (ADR-040 R-15, REQ-249): Epic CI: the checks of the epic PR are recorded and must be green for readiness. A red epic PR and a shared cause are repaired by an automatic ticket within `max_attempts`, which alone may touch a lock file or CI configuration outside the phase.
- **D-16** (ADR-040 R-16, REQ-250): Gate 2 inputs: decomposition asks once for the access, inputs and approvals the tickets need. It records a name and a presence check, never a value.
- **D-17** (ADR-040 R-17, REQ-251): Run scope: a ticket outside the run is filtered and listed in the summary, never parked or escalated.
- **D-18** (ADR-040 R-18, REQ-252): Template: a new investigation gets `RESEARCH-CONTRACT.md` from a template.
- **D-19** (ADR-040 R-19, REQ-253): Order: models and prompts first, then reviews, then repairs and stops. All reviewer reference edits ship in one release.
- **D-20** (ADR-040 R-20, REQ-254): Lineage bound: seal validation, normalization and replay share one absolute bound of 32 complete code reviews per epic, in place of five. Portions stop at 24, so the eight final reviews always fit. A spike proves the bound before the change.
- **D-21** (ADR-040 R-21, REQ-255): Release evidence: before the release each changed Claude pair has a dispatch receipt whose requested, applied and observed model and effort agree: Sonnet at low, medium, high and xhigh, and Opus at high.
- **D-22** (ADR-040 R-22, REQ-256): pdf-review: in a repository connected through `.revmux/pdf-review.json`, the conveyor runs the installed `pdf-review:run` skill once per epic PR, without asking, after the internal reviews pass on its head. The findings enter the one repair path of R-11 and R-12. A script reports the review as owed until its result is on the PR, and the epic stays draft while it is owed. When the skill cannot run or its result is degraded, the work goes to the human. The label `pdf-review:skip` on the epic PR opts out. A red pdf-review check is an owed review, never a CI failure to repair. Ticket PRs keep `pdf-review:skip`.

## Planning mode

- `--tdd`, granularity `fine`, `--skip-ui`. The operator accepted an estimate of 33–50 tickets, 33–40 production files
  and +970–1650 / −310–550 production lines. A plan that no decision needs is out of scope.
- Order (D-19): models and prompts, then reviews, then repairs and stops. Add a dependency only when the child needs
  the parent's code or edits the same file.

## Planning resolutions

These settle the open questions of `58-RESEARCH.md` inside the locked decisions. The operator sees P-1, P-10, P-11 and P-12 at Gate 2.

- **P-1 Run membership (question 1, D-11).** An ordinary run has no epic record: `coordinatorView` (`epic-restart.cjs:1053`)
  takes its tickets from `tickets.json` on every read, so an admitted repair ticket enters at the next state-sync. Only an
  epic a person bound (Codex `--epic-enrollment`, or `epic-restart.cjs request --direction bind-legacy`) has fixed members,
  and the enrollment approval signs them (`members_sha256`). There `phase-repair.cjs` writes no plan and returns the fix to
  the human with a named reason. No amendment of a bound membership is built, and no third spike is planned. The admission
  ticket proves both cases with fixture tests.
- **P-2 ADR text for code review (question 2, D-12).** The code-review packet of both hosts gets the phase ADR decisions
  and labels, through the same architecture sources the integrator already uses.
- **P-3 Architecture review fixes (question 3).** `fix_ticket` is allowed on `violation` and never on `adr-outdated`.
- **P-4 Failure on the base (question 4, D-14).** It is the recorded failing check of the epic PR (D-15), signed with the
  existing `computeSignature`. An unreadable log gives an unknown signature, and an unknown signature is never shared.
- **P-5 Requirements of a repair plan (question 5).** The union of the requirements of the tickets that own the files;
  for a CI ticket without an owner, the requirement ids of the phase.
- **P-6 Portion cadence (question 6, D-04).** Owed at 75% of the part budget of the active runtime, one portion at a time.
  The draft epic PR is created as soon as the epic has a landed ticket.
- **P-7 Bot removal (D-08; research questions 11 to 14).** Follow the readers-first order of research F9, in as few plans as
  keep each commit working (three or four, prompts included).
  - After the phase no production script, prompt or hook text names CodeRabbit or Copilot, comments included. One scan test
    pins it. History documents, ADRs, old release notes and test data may name them. `repo_remedies[].bot` and the account-type
    tolerance `byBot` are not reviewer-bot code and stay.
  - No frozen reader is kept. An unsettled bot request recorded before the upgrade is retired: it settles without a request
    and without an observation, as `not_applied` with evidence `{ retired: true, observed: false }`. This covers
    `review-rerequest` and `legacy-publish-review`, on restart reconcile and on publish reconcile. If a settlement validator
    refuses that evidence, extend the validator for these two actions only.
  - The separate list of PR-level bot comments is deleted. Review threads of every author stay. The Codex comment inventory
    keeps its rule for all authors and loses only the command-reply exemption.
  - `reviewer_bots` is deleted. A review row counts for freshness and approval only when its GitHub account type is `User`
    and the login has no `[bot]` suffix, so a stale bot approval cannot hold a PR.
- **P-12 pdf-review (D-22; research question 15).** The facts below were read from pdf-review 0.5.2 and a real report, so
  no plan has to read the skill.
  - The main loop runs the skill, because only it can load one; no host role is added. It works from the epic worktree: branch
    checked out at the PR head, clean tree, open PR, `revmux` installed, preferences `duo`, `viewer` and `lang` set
    (`prefs.js get <key>` exits 3 when unset). A missing precondition goes to the human by name.
  - The report is `<run dir>/report.json` with the arrays `findings`, `open_questions`, `pre_existing` and `immaterial`. An
    item has `id`, `file`, `line`, `end_line`, `severity` (critical, major, minor), `confidence`, `title`, `body`, `fix`,
    `sources`, `lenses`, `verdict`. The run is degraded unless `sources.expected` and `sources.reported` are equal positive
    integers and `sources.degraded` is an empty array. `<run dir>/decisions.json` needs one entry `{ id, decision, reason }`
    for every item of the four arrays; `decision` is `applied`, `declined` or `no_action`.
  - Shipyard takes the developer's seat. The main loop opens no viewer and applies nothing inside the skill. It checks each
    item of `findings` against the code. A wrong one is `declined` with the reason. A right one is `no_action` with the reason
    that it is repaired separately. Items of the other arrays are `no_action`. Then it publishes at once.
  - For each right finding the main loop writes a repair input with `source: 'pdf-review'`, the item id and a `fix_ticket`
    with its `decision` field. `phase-repair.cjs` takes the report file with these inputs, refuses an id that is not in
    `findings`, and applies the same checks as for every other source: files inside the phase, existing ADR labels, unsure or
    changed goes to the human. The internal reviews then judge the repaired head, so a wrong decision claim is still caught.
  - The result comment carries `<!-- pdf-review:result -->`, or the legacy `<!-- crit-review:result -->`. A degraded result
    contains the headline `Partial review —`. The gate is a check named `pdf-review` or ending in `/ pdf-review`; the skill
    re-runs it after publishing. That check is removed from the epic tally before any CI rule reads it.
  - The owed check is one verb of `phase-code-review.cjs` and the states of research F11 item 6. It is not bound to the head:
    one run per epic is enough. Readiness refuses every state except `not_applicable` and `done`, on the ordinary, the bound
    and the enrolled path. No new state file or config key.
  - The label description becomes: `Epic-flow PR: pdf-review runs on the epic PR`.
- **P-13 Human stops.** `risk: high` is only for a plan whose mistake would pass unnoticed: sealed review evidence and its
  bounds, the readiness gate, automatic admission of a ticket, and the release evidence. Everything else is at most medium.
  Every high plan uses `human_checkpoint: merge`, never `review`, so that the operator can pre-authorize it at Gate 2.
- **P-15 Run scope (D-17).** An ordinary run passes its ticket list to `state-sync.cjs --scope T,T`, the same flag
  `sentinel.cjs` already takes. The published front is then computed with the existing `ownedTickets` input of `computeFront`,
  so a ticket outside the run is not actionable for the board or for the stop gate. The flag is per call, like `--parked`: no
  new state file, no config key. Without the flag nothing changes. Epic-bound and ticket-run views stay as they are, and an
  epic protected by another run stays excluded.
- **P-14 Size.** At most 56 plans. Merge small neighbours that edit the same files for the same decision.
- **P-8 `max_attempts` (question 8, D-15).** It bounds the automatic repair tickets per cause within one epic. At the bound
  the cause goes to the human.
- **P-9 Portions on an enrolled epic (question 9).** The second spike checks it. If the coordinator cannot launch a review
  before the phase ends, an enrolled epic gets no portions and its final reviews still run in parts.
- **P-10 Integrator in ordinary readiness (question 10).** Not changed; no decision asks for it.
- **P-11 Epic PR in an ordinary run (D-04, D-07, D-15).** `epic-branch.sh pr` and `ready` refuse a run without an epic
  binding since phase 55 (`stagedContext`, `deliver-dispatch.cjs:782`), so ordinary runs open and ready the epic PR by hand
  and no script checks readiness. One ticket restores the ordinary path of both commands, before the portion, readiness and
  epic CI tickets that need it. It applies only to a phase without an epic record whose branch and PR are not protected, the
  condition `epic-restart.cjs` already uses for its legacy helpers. `pr` finds or creates one draft PR, with the title and
  body checks the bound path uses. `ready` calls the same readiness check as the bound path (`aggregateReview`) on the exact
  head. A bound phase without its binding is still refused. No new command, state file or config key. This overrides the
  reach notes of `58-RESEARCH.md` that say an ordinary run gets no portions. The test `aggregate epic PR shell refuses an
  unbound draft creation` changes to a protected phase.

## The agent's discretion

- The slicing into plans, function names, and which existing module hosts each piece, as long as the smallest change that
  meets the decision is used and each new mechanism names what it replaces.
</decisions>

<code_context>
## Verified facts to plan from

- `countableVerdicts` (`scripts/code-review-core.cjs:374`) is the delta lineage, the round number, the spend and the repair
  gate at once. Dropping `pass` from it breaks delta coverage. `role-artifact.cjs:3050` needs the predecessor exactly one
  round earlier; `:3259` and `:3304` use `ROUND_CEILING`.
- `evaluateGate().ok` in `report` is used by `deliver-dispatch.cjs:1748` and `:2819`, `epic-runtime.cjs:916` and the CLI gate.
- The publish ledger requires its `reinit` stage. `reviewers.cjs:789-793` already returns early without a request and
  still completes the stage. `sentinel.cjs` `rerequestReviewOnce` treats "no reviewer confirmed" as an error.
- `finding.fix_ticket` is a sealed field with a closed schema (`claude-role-host.cjs:1145`, `additionalProperties: false`);
  `code-review-core.cjs:193` copies only known keys, and `role-artifact.cjs:2866` validates it for two roles. The Codex
  context (`codex-code-review-context.cjs:270`) names its fields too. T-54-08 (`6aef8047e`) is the precedent for a new
  sealed field under `shipyard.phase-code-review.v1`.
- Seven consumers decide file ownership through `path-owner.cjs`: `scope-gate`, `base-merge`, `sentinel`, `gate-trailer`,
  `delivery-commit-finalizer`, `run-reachability`, `validate-graph`. `plan_sha256` and the graph digest bind dispatches.
- `failure-signature.cjs:382` reads one ticket's events. Its per-ticket windows must not change.
- `state-sync.cjs:1074` reads checks of ticket PRs only; `epicInfo` (`:1218`) has none; `front.cjs:1880` watches tickets only.
- Model swap: with `adr-014.v9` kept, old records give `POLICY_IDENTITY_CONFLICT` and stop store reads. The version literal
  is in `model-policy-internal.cjs:26` and `runtime-adapters.cjs:28`; v9 joins `RETIRED_POLICY_VERSIONS` (`run-store.cjs:272`).
  Commit `43254ef89` is the template (38 files). About 35 test, smoke and fixture files name the 5-5 ids.
- `R8 INCOMPLETE` in `commands/deliver.md` is pinned by `tests/unit/deliver-builders-contract.test.cjs:107`.
- `.shipyard/generated/gsd-delivery-rules/SKILL.md` is a tracked projection of `skills/delivery-rules/SKILL.md`.

## Constraints for every plan

- Edit `plugins/delivery-pipeline/` only. Never edit `plugins/shipyard/host/` by hand. The mirror is regenerated with
  `make package-shipyard-codex`; a ticket that changes the packaged file set regenerates it, because package tests compare
  the build with the committed mirror. Plan a final regeneration before the epic goes to `main`.
- A change to `runtime-adapters.cjs` or `claude-dispatch-adapter.cjs` needs `make refresh-runtime-digests` and its trailer.
- No comments in production code except one-line `@invariant:`, `@security:` or `@contract:` markers.
- A decision that decides whether work continues lives in a script that both runtimes use. Prompts name only what scripts do.
- No new contract id, role, or protocol version other than `adr-014.v10`. The Codex grid and Fable do not change.
- Text written to a target repository carries no ticket, ADR or plan ids.
- Tests never read or write the real `~/.local/state/shipyard`.
- Verification commands name the touched test files. The full suite, live rounds and network calls are not plan commands.
- The spikes (D-19 and Consequences) come before the code that depends on them and change no production behaviour.
- The release needs an operator: plans prepare the version and notes but never tag or publish. D-21 receipts and live rounds
  need the operator's machine, so they belong to a ticket with `human_checkpoint: merge`.
- `high` risk needs a human checkpoint. Do not set `preauthorized`.
</code_context>

<canonical_refs>
## Canonical references

- `.planning/architecture/ADR-040-review-coverage-and-unattended-repair.md` — the locked decisions
- `.planning/investigations/INV-025-review-autonomy-models/` — `DECISIONS.md`, `RESEARCH.md`, `RISKS.md` and the sealed lines in `research/`
- ADR-014, ADR-021, ADR-024, ADR-032, ADR-033, ADR-035, ADR-036 and ADR-038 in `.planning/architecture/`
- `CLAUDE.md` and `docs/gsd_multilevel_delivery_pipeline.md`
</canonical_refs>

<specifics>
## Consequences accepted with the ADR

- ADR-014 and the Claude ids and rollout rule of ADR-024 are amended by R-1. ADR-032 is amended by R-4, R-7 and R-9: reviews also run during the phase, `report` needs a complete review, and the three final reviews no longer wait for each other. ADR-035 is amended by R-5, R-6 and R-20.
- The live round covers base rungs only, so R-21 needs separate dispatches for the higher rungs, Opus included.
- Active runs must be finished or parked before the upgrade, on both runtimes. Verdicts sealed before the reviewer edits are owed again once.
- A phase spends more review sessions while it runs and fewer at its end.
- The phase adds more production lines than it removes. The offsetting deletions are the preamble, the project history, the dead reads and the serial repair prose.
- Two spikes come before the code that depends on them: a review lineage up to the new bound, and a portion review on a partly merged epic on both hosts.
- Repairs without a human raise the cost of a wrong verdict. The bounds are R-6, R-12, `max_attempts` and the human merge of the epic.
</specifics>

<scope_fence>
## Out of scope

- The Codex model grid and the Fable ceiling.
- A new role, a new contract id or a protocol version other than the model policy version.
- Splitting `commands/deliver.md` into several files.
- Holding a ticket merge for a review.
- Running pdf-review on a ticket PR, or changing the pdf-review plugin.
- Merging an epic into the default branch automatically.
- Any weakening of the comment policy, receipts, post-run scope check, head binding, plan and ADR digests, plan checker or live round.
</scope_fence>

<deferred>
None.
</deferred>
