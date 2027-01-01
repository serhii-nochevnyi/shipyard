# Phase 62: Runs survive changed heads, provider notices and verification admission - Research

**Researched:** 2027-01-01
**Domain:** Shipyard delivery conveyor (Node.js hosts, git, OS sandbox) on the Claude and Codex paths
**Revised:** 2027-01-01, for planning resolutions P-1 to P-10, including P-2's second operator answer (coordinator retry)
**Confidence:** MEDIUM. HIGH for D-01, D-02, D-09, D-11. MEDIUM for D-03 to D-08, D-10 and D-12; the comment retry in coordinator runs is traced by reading and not exercised.

Conventions: `S/` = `plugins/delivery-pipeline/scripts/`, `P/` = `plugins/delivery-pipeline/`. Line numbers are for this worktree (base `55d8c89ae` plus planning commits). `[VERIFIED: file:lines]` means the lines were read in this session. `(grep)` marks a pointer located by search only: open it before relying on it.

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

- **D-01** (ADR-043 R-1, REQ-288): Provider notice: in the Codex stream an `error` record followed by a completed turn is recovered. `turn.failed`, a non-zero exit and a stream with no completed turn stay fatal. No retry and no provider switch is added.
- **D-02** (ADR-043 R-2, REQ-289): Heredocs: the comment scanner does not read a heredoc body as comments, and cleanup never deletes inside an ambiguous region.
- **D-03** (ADR-043 R-3, REQ-290): Cleanup before sealing: both runtimes remove cleanable comments before verification and signing. The amend-and-republish instruction is removed. A finding that needs judgement goes into the existing single retry of the executor or fixer, and only a repeat refuses. R-2 lands first.
- **D-04** (ADR-043 R-4, REQ-291): Executor rule: every executor and fixer prompt on both runtimes states the comment policy.
- **D-05** (ADR-043 R-5, REQ-292): Moved base: when the base moves after work was done, the host merges the new base, reruns the plan verification and reseals. Work is not discarded and no gate accepts an unverified base. A merge conflict goes to a person. This replaces ADR-039's rejection of merging the live base before publication, because verification now runs on the merged tree.
- **D-06** (ADR-043 R-6, REQ-293): Resolved conflict: the base merge continues a conflict that a person resolved, runs the plan verification on the resolved tree before pushing and settles its claim.
- **D-07** (ADR-043 R-7, REQ-294): Generated files: a repository names its generated paths and their rebuild command in the `generated_files` project key, keyed by `owner/repo`. A merge conflict confined to those paths is resolved by running that command, never by taking one side. The command runs under the same admission and sandbox as plan verification commands, and a change outside the declared paths refuses.
- **D-08** (ADR-043 R-8, REQ-295): Coverage: a merge commit made under R-5, R-6 or R-7 is a covered link only when the host journals it and plan verification passed on its resulting tree. Review verdicts are not carried to the new head unless the existing identical-patch rule holds.
- **D-09** (ADR-043 R-9, REQ-296): Repair signing: the repair path passes the verified tree to the commit finalizer.
- **D-10** (ADR-043 R-10, REQ-297): Admission: a plan command that is a strict prefix or extension of a configured host command is refused at Gate 2 and at assignment. A command that matches no entry of a non-empty allow-list is reported as a warning. A failing host verification shows its redacted output in the refusal. The refusal applies only to phases with no delivered ticket.
- **D-11** (ADR-043 R-11, REQ-298): Scratch files: an untracked out-of-scope file that appears during a sandboxed verification command is moved aside and never deleted.
- **D-12** (ADR-043 R-12, REQ-299): Checker verdict: `issues_found` whose findings are all informational counts as `pass`, and the reported verdict stays sealed. A warning or a blocker still stops.
- **D-13** (ADR-043 R-19): Reproduction: the causes of R-1, R-2, R-5 (fix round), R-12 (denied tools), R-17 and R-18 are reproduced by the first ticket of each before the change. A cause that does not reproduce is closed with that result, except R-1: that failure was observed repeatedly, so a fixture that disproves the record order returns to the operator with the captured stream. In this phase that covers D-01, D-02, the fix-round part of D-05 and the denied
  plan-checker tools of D-12.

**Planning resolutions (2027-01-01)**

These answer the open questions of 62-RESEARCH.md and win over it.

- **P-1** (operator; D-05, D-08): when the base moves after the agent result is sealed, the sealed result stays as it is and
  the host journals a record of the base merge with the verification evidence for the new head. No sealed artifact is
  rewritten and no archive rule is added. Inside one host run the base is merged before the first seal.
- **P-2** (operator; D-03): where no in-host retry exists today (Claude ci-fix and review-fix, Codex review-fix, runs bound
  to the epic coordinator), the same single bounded retry is added for judgement comment findings. Only a repeat refuses. In an epic-coordinator run (operator, second answer) the
  coordinator dispatches that one retry as a new attempt that carries the finding and counts it in its existing
  checkpoint, with no new command. A stored field or contract this needs is in scope; it is named in the plan.
- **P-3** (operator; D-06): only an uncommitted resolution is continued, staged or unstaged, under the existing ownership
  checks. A resolution the person committed goes to a person as today.
- **P-4** (operator; D-05, D-08): plan verification runs on a base merge that touches unfinished agent work, on a continued
  resolution and on a generated-file rebuild. A routine clean base merge of an already published pull request is unchanged.
- **P-5** (D-08): the ADR-020 merge-time coverage gate was removed in earlier work and is not restored. D-08 is met by the
  journal entry, the verification evidence and acceptance of such a merge by the Codex repair history.
- **P-6** (D-05, D-06): when verification fails on the merged tree, the local commits are kept, nothing is pushed and a
  person gets the redacted output.
- **P-7** (D-07): each `generated_files` entry has `paths` and `argv`. `make package-shipyard-codex` passed in the
  verification sandbox of the installed 1.7.0 (no grant, tree unchanged), so no sandbox or allow-list change is needed.
- **P-8** (D-10): an exact match of any configured entry is admitted. A near miss is judged against `host` entries only. A
  delivered ticket is a merged ticket. An unmatched command is always a warning.
- **P-9** (D-12, D-13): the tool denial is reproduced from retained decomposition-role transcripts: 819 Bash calls refused
  for lack of approval out of about 8700, mostly compound commands that start with `cd`. The permission mode and the tool
  list are not widened. The checker prompt gets one sentence: run commands from the worktree root, without `cd`.
- **P-10** (D-01, D-13): no raw stream of a failing run was retained. The fixture is built from the record shapes the parser
  reads; it proves the parser behaviour, not the order of records in a real run, and the ticket says so.

**Planning mode**

- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: at most 15 tickets including one release ticket.
  A plan, module, state file, command, config key or contract that no decision names is out of scope. The only new
  config key in this phase is `generated_files` (D-07).
- Both runtimes (Claude and Codex) get every behaviour change, with a test per runtime where the code differs.
- A reproduction required by D-13 is the first task of the ticket that changes that behaviour, not a separate ticket.
- D-02 lands before D-03: automatic cleanup must not exist while the scanner can delete heredoc lines.
- D-03, D-05, D-06 and D-07 weaken no gate: no relaxed head, base, receipt, scope, plan-digest or comment check. A head
  that changed is accepted only with fresh host verification (D-05, D-06, D-08).
- D-09 and D-10 apply only to the refusal and scope rules they name; the refusal of D-10 applies only to phases with no
  delivered ticket.
- Every change to a packaged plugin file is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`; list those
  mirror files, `plugins/shipyard/package-build.json` and `plugins/shipyard/.codex-plugin/plugin.json` in the plan that
  changes their source. Two tickets that change packaged files conflict on those generated files, so order them in one
  dependency chain.
- `claude-dispatch-adapter.cjs` and `runtime-adapters.cjs` are digest-pinned; a change needs `make refresh-runtime-digests`.
- Verification commands name the existing test files that pin the changed behaviour. A command that needs host state or
  nested launches must be written exactly as a `host` entry of `.planning/config.json` `verification_commands`; a subset
  or a variant silently runs in the sandbox and fails. A test file outside that list runs in the sandbox, which cannot
  read the host state directory. A command longer than 600 s says so in the plan.
- Added source comments are only one-line `@invariant`, `@security` or `@contract` markers.
- The release ticket bumps the version to 1.8.0, regenerates `plugins/shipyard/` and writes `docs/releases/v1.8.0.md`.
  It does not tag.
- Plans name no target repository, user or machine path.

### Claude's Discretion

CONTEXT.md has no Claude's Discretion section.

### Deferred Ideas (OUT OF SCOPE)

- ADR-043 R-13 to R-18 (review results, decision ids, long CI logs, shared CI, sentinel access, second repository): the
  next phase.
- The items closed in the INV-028 ledger.
- A pre-run probe of plan commands, a general reseal command, a conflict resolver role, deduplication of runtime helpers.
- Default widening of sandbox access, new approval prompts during a run, provider switching, automatic tuning.
</user_constraints>

<phase_requirements>
## Phase Requirements

| ID | Description (short; full text in REQUIREMENTS.md) | Research support |
|----|---------------------------------------------------|------------------|
| REQ-288 | Codex `error` followed by a completed turn is recovered | D-01 |
| REQ-289 | Heredoc bodies are not comments; no cleanup in ambiguous regions | D-02 |
| REQ-290 | Cleanup before sealing; judgement findings go to the single retry | D-03 |
| REQ-291 | Executor and fixer prompts state the comment policy | D-04 |
| REQ-292 | Moved base: merge, reverify, reseal | D-05 |
| REQ-293 | A person-resolved conflict is continued, verified, pushed, claim settled | D-06 |
| REQ-294 | `generated_files` rebuild resolves generated conflicts | D-07 |
| REQ-295 | Merge commits are covered only when journalled and verified | D-08 |
| REQ-296 | Repair signing passes the verified tree | D-09 |
| REQ-297 | Near-miss commands refused; unmatched warned; refusal shows output | D-10 |
| REQ-298 | Scratch files moved aside | D-11 |
| REQ-299 | Info-only `issues_found` passes | D-12 |
</phase_requirements>

## Summary

All decisions can be built from existing pieces. No new package or role is needed. Most changes are local: one function each for D-01, D-09, D-11 and D-12. The hard parts are D-05, D-06 and D-08, which share `base-merge.cjs` and both delivery hosts, and the comment retry in epic-bound runs.

Six findings shape the plan:

1. **There is no merge-time coverage check today.** The ADR-020 "every commit must be covered" gate was removed by `11c0cd6f6` (HS-07, #587) and `2541e2e55` (HS-08, #589). P-5: it is not restored. The only commit-chain authentication left is the Codex repair history, which rejects any merge that is not the exact conflict-free `git merge-tree` result, so it must learn to accept a journalled, verified merge.
2. **Only some base merges need plan verification** (P-4): those that touch unfinished agent work, continue a resolution or rebuild generated files. `base-merge` must know which case it is in. A routine clean merge of a published PR, including the one the Claude fix round makes, stays as it is.
3. **One dispatch id holds exactly one executor record** (`S/role-artifact.cjs:2438-2439`). P-1: nothing sealed is rewritten; a base merge after sealing is journalled with evidence for the new head.
4. **The comment scanner has a second data-loss path.** Besides heredocs, a `#` line inside a multi-line quoted shell string is marked `cleanable: true` (reproduced). It matters as soon as D-03 deletes automatically.
5. **Some sandbox entries in this project's config are strict prefixes of host entries.** P-8: an exact match of any entry is admitted.
6. **The P-2 retry needs its own ticket in coordinator runs** (ticket 06). A native authority admits one launch, so the host settles the first attempt with the finding and a new successor or duty attempt carries it. Separately, Codex ci-fix has no in-host retry even unbound, and its CI ledger refuses a second attempt for the same failing check.

**Primary recommendation:** 15 tickets in one linear chain (all change packaged files): small fixes first, then the base-merge verification core, then each runtime's moved-base handling, then release.

## Project Constraints (from CLAUDE.md)

- The Claude plugin under `plugins/delivery-pipeline/` is canonical. Regenerate Codex outputs with `make package-shipyard-codex`; never edit `plugins/shipyard/host/` by hand.
- Add a focused unit or fixture test with each rule.
- Shell scripts use `set -euo pipefail`.
- Keep generated state under `.planning`. Preserve unrelated worktree changes.
- Update the README when a supported command or install flow changes (applies to D-07's new key).
- Digest pins change only through `make refresh-runtime-digests`.
- Run `make test-fast` after edits.

Project skills: none (`.claude/skills` and `.agents/skills` do not exist).

## Architectural Responsibility Map

| Capability | Primary tier | Secondary | Rationale |
|------------|--------------|-----------|-----------|
| Stream parsing (D-01) | Runtime host (`codex-runtime-host`) | none | One parser serves every Codex consumer |
| Comment scan and cleanup (D-02, D-03) | Shared script (`comment-policy`) | Delivery hosts | Scanner is shared; each host calls it before verify and sign |
| One comment retry in coordinator runs (D-03, P-2) | Admission ledger (`epic-admission`, `dispatch-boundary`) | Delivery hosts | Only the admitting authority can settle an attempt |
| Prompts (D-04) | Delivery hosts and workflows | none | Host-built prompt text |
| Merge, claims, receipts (D-05, D-06, D-07) | `base-merge.cjs` | Delivery hosts, `sentinel`, `deliver-dispatch` | Only `base-merge` holds the claim and receipt machinery |
| Verification and sandbox (D-05, D-07, D-10, D-11) | `host-verification` | `command-runner` | One admission and one sandbox path |
| Coverage evidence (D-08) | Host journal (`log-event`) | Codex repair history | Journal already requires a settled claim (grep) |
| Admission at Gate 2 (D-10) | `validate-graph` | `host-verification.inspectPlan` | Existing Gate 2 caller |
| Checker verdict (D-12) | `checker-result` | Planning-context host, `decompose.md` | Status is computed once |

## Standard Stack

Node.js built-ins (`node:fs`, `node:crypto`, `node:child_process`), `git`, the existing OS sandbox (`sandbox-exec` / `bwrap`) and `node:test`. **No new packages**, so no package legitimacy audit applies.

## Architecture Patterns

### Delivery flow and change points

```
PLAN.md ──> admission (D-10) ──> preflight: base, head, allow-list
                                      │
                                      v
                             agent launch (prompt: D-04)
                                      │
             Codex stream parse (D-01)│
                                      v
                     comment cleanup (D-02, D-03) ──judgement──> single retry
                                      │
                                      v
                     host verification (D-07 runner, D-11) ──> sign (D-09)
                                      │
                        base moved? ──┤
                          no          │ yes (D-05)
                          │           v
                          │     base-merge ── conflict ──> person (D-06 resume)
                          │           │         └─ generated only ─> rebuild (D-07)
                          │           v
                          │     verify merged tree + journal (D-08)
                          v           v
                              seal ──> publish ──> PR
```

A base that moves after sealing is merged at publication, verified and journalled (P-1). Routine clean merges of published PRs are outside this flow (P-4). A failed check on a merged tree stops before the push (P-6).

### Per decision: current behaviour and smallest change

#### D-01 Provider notice

`parseCodexStream` treats both record types as permanently fatal [VERIFIED: S/codex-runtime-host.cjs:275-283]:

```javascript
if (record.type === 'turn.failed' || record.type === 'error') {
  failure = record.error && record.error.message || record.message || 'Codex turn failed';
}
...
if (!turnCount || !usageCount) fail('RUNTIME_EVIDENCE_MISSING', 'Codex output did not report a completed turn with usage');
if (failure) fail('RUNTIME_EVIDENCE_INVALID', failure);
```

- **Smallest change:** keep two variables. `turn.failed` stays fatal. An `error` is pending and is cleared only by a later `turn.completed` that carries `usage`. An `error` after the last completion stays fatal. Keep the existing `RUNTIME_EVIDENCE_MISSING` result for "no completed turn". Non-zero exit is already fatal before parsing (`S/codex-runtime-host.cjs:1758-1763`).
- **Codex:** this one function serves all consumers (`codex-delivery-host`, `codex-decompose-host`, `codex-arch-review-context`, `role-artifact`) (grep).
- **Claude: no change.** `parseClaudeStream` has no `error`/`turn.failed` handling and the live path checks only the exit [VERIFIED: S/claude-runtime-host.cjs:267-306, 918-921].
- **Pinning tests:** `tests/unit/role-artifact.test.cjs:854-881` inserts `turn.failed` and expects refusal (keep). `tests/unit/codex-runtime-host.test.cjs:256-279` parses the captured stream. No test pins refusal of an `error` record.
- **Reproduction (D-13, P-10):** no raw stream of a failing run was retained, so the fixture is built from the record shapes the parser reads. It proves parser behaviour, not the record order of a real run, and the ticket says so. Add `tests/fixtures/captured/codex-agent-stream-error-notice.jsonl`, shaped like `codex-agent-stream-exec.jsonl`: fixture header, `thread.started {thread_id}`, `turn.started`, `error {message}`, `item.completed {item:{type:"agent_message",text}}`, `turn.completed {usage}`. Before the change it must throw `RUNTIME_EVIDENCE_INVALID`. An in-memory probe this session confirmed that for a synthetic stream. The order in a real failing stream is not verified (A1).

#### D-02 Heredocs

`scanText` has no heredoc state. A `#` at column 0 or after whitespace is a comment [VERIFIED: S/comment-policy.cjs:225-229], single and double quote state is dropped at end of line [VERIFIED: S/comment-policy.cjs:295-298], and `cleanable` is "comment only, no open block" [VERIFIED: S/comment-policy.cjs:303-306].

**Reproduced this session** (in-memory `scanText` calls); each marked a body line `cleanable: true`:
- `cat > "$out" <<'EOF'` with `# Heading` lines in the body;
- `msg="$(cat <<'EOF'` ... (opener inside double quotes, so the detector must handle `$(` inside quotes);
- `<<-END` with tab indentation;
- a multi-line single-quoted string: `x='first` / `# inside a multi-line string` / `'`.

**Smallest change** (shared file, no per-runtime difference):
- Detect `<<WORD`, `<<-WORD`, `<<'WORD'`, `<<"WORD"`, Ruby `<<~WORD` and PHP `<<<WORD` outside comments. Exclude shell `<<<` and arithmetic shifts.
- Treat a body as code only when the terminator line exists further down. Without a terminator, treat the rest as ambiguous: still report comments, set `cleanable: false`. This makes a false opener (Ruby `a << b`) harmless.
- Ambiguous quotes: once a line ends with an open quote, mark later comment lines `cleanable: false` until the quote closes. D-02's wording ("ambiguous region") covers this; it does not require changing which lines are reported.

**Tests:** `tests/unit/comment-policy.test.cjs` has no heredoc case. Keep green: `:572` (triple quote), `:583`, `:595`, `:620`, `:638`. Add one test per reproduced shape.

#### D-03 Cleanup before sealing

**Why the existing `clean --apply` cannot be called:** it refuses a dirty tracked tree [VERIFIED: S/comment-policy.cjs:733-735], and working-tree analysis runs `git diff <base> --`, which omits untracked new files [VERIFIED: S/comment-policy.cjs:485-491].

**Recommended helper** (export from `comment-policy.cjs`): take `scopedTree(commit).tree`, make an unreferenced commit with `git commit-tree`, call `analyze(worktree, base, {head})` (it needs a commit, `:504`), delete `cleanable` lines from the working files, then recompute the scoped tree. Return the remaining findings.

| Path | Insert the cleanup | Notes |
|------|--------------------|-------|
| Claude executor | `artifactConsumer`, before `scopedTree` at `S/claude-delivery-host.cjs:949` [VERIFIED: :943-969] | cleaned tree becomes `expectedTree` |
| Claude fixer | `finalizedRepair`, inside `withHiddenRepairArtifacts`, before `verifyCommit` at `:833` [VERIFIED: :830-849] | unchanged-review path `:986-988` needs none |
| Codex executor and fixer | `finalizedArtifact`, between `:4197` and `scopedTreeOf` at `:4198` [VERIFIED: S/codex-delivery-host.cjs:4179-4198] | covers both branches |

Skip cleanup when `commit.resumeCommitted`: the content is already committed.

**Judgement findings into the single retry.** The retry accepts only this shape [VERIFIED: S/host-verification.cjs:808-812]: `status === 'verification_failed' && retryable === true && Array.isArray(command) && command.length > 0` plus a 64-hex `evidence_digest`. A comment finding must be raised in that shape, and where a verification retry already exists the two share the one attempt. P-2 adds the same single retry where none exists, for judgement comment findings only; verification failures keep today's reach.

| Runtime / role | Existing in-host retry | Work under P-2 |
|----------------|------------------------|----------------|
| Claude executor, unbound | yes [VERIFIED: S/claude-delivery-host.cjs:1136-1155] | raise the finding in the retry shape |
| Claude ci-fix / review-fix | **none** (`name === 'executors'` only, `:1139`; repair path `:1158-1199`) | add |
| Codex executor, unbound | yes [VERIFIED: S/codex-delivery-host.cjs:5272-5297] | raise the finding in the retry shape |
| Codex ci-fix, unbound | **none**: every branch returns before the retry [VERIFIED: S/codex-delivery-host.cjs:5187-5268] | add, with the ledger rule below |
| Codex review-fix, unbound | **none**: `if (signed.status === 'verification_failed') return signed;` [VERIFIED: S/codex-delivery-host.cjs:5177] | add |
| Runs bound to the epic coordinator, all roles | **none**: `if (!failure \|\| epic) return result;` (Claude `:1141`), `if (!epic && retryableVerificationFailure(artifact))` (Codex `:5274`) | ticket 06, see below |

P-2's list of places does not name Codex ci-fix. Its rule ("where no in-host retry exists today") covers it, and both runtimes get every behaviour change.

- **Claude repair path:** the retry must run before `publishRepair` and while `repairActive` and `ciCustody` are held, because `.finally` clears them [VERIFIED: S/claude-delivery-host.cjs:1158-1199].
- **Retry input:** today it carries `command` plus an output excerpt looked up by `evidence_digest` [VERIFIED: S/claude-delivery-host.cjs:1142-1153]. A comment finding has no command output, so the ticket must carry the finding text to the agent.
- **Codex repair retries:** the fixer's changes are still in the worktree, so `recheckRepair(repairPrepared, options, { clean: true })` before a static launch refuses (`if (clean && dirty.length) fail('WORKTREE_NOT_READY', 'repair launch requires a clean baseline');`) [VERIFIED: S/codex-delivery-host.cjs:5030, 2929]. Require the recorded head and scoped tree for the retry instead of a clean tree. `repairCompleted` also refuses a second completion (`:5019`).
- **Codex CI ledger:** a second ci-fix for the same check returns `already_observed` when a charged attempt has the same `check_run_id` or `job_id` [VERIFIED: S/codex-delivery-host.cjs:3296-3297], and a refused attempt is charged: `return attempt.status !== 'abandoned' || !['reserved', 'not-spawned'].includes(attempt.stage);` [VERIFIED: :3229-3231]. Record the finding on the refused attempt at `complete({ status: 'refused', outcome: 'verification_failed', ... })` (`:5258`) and let `ciDecision` admit exactly one follow-up for that check, which carries it. Both attempts still count against `max_attempts` (`:3345`). Ticket 05 names this field; ticket 06 relies on it.

#### D-03: the one retry in coordinator runs (P-2)

**What admits work today.** The coordinator is Codex only (`approval.runtime !== 'codex'` is refused, `S/epic-coordinator.cjs:222`, grep). Every attempt is an entry in the epic checkpoint, `checkpoint.recovery.admission.attempts`, with `kind: 'successor'` (executor), `'guard'` or `'duty'` (repair).

- **Successor:** `launchSuccessor` runs the `claim` tracker stage, `prepare`, the `setup` stage, `confirmSetup`, the `native` stage and then `dispatcher.launch([..., '--claim', claim])` [VERIFIED: S/epic-runtime.cjs:496-522]. The new entry is built in `trackerChallenge` as `kind: 'successor', attempt, status: 'pending', ticket: id, jira: facts.jira, policy: snapshot.policy, repository: ..., epoch: ..., plan: facts.plan, revision, digest, reset_epoch, watermark` [VERIFIED: S/epic-admission.cjs:282-288].
- **Duty:** the guard agent returns `requested_duties`; `applyGuardRequests` admits each with `guardAdmit` and `guardNativeResult` runs the nested delivery host with `--duty` [VERIFIED: S/dispatch-boundary.cjs:624-790]. The entry is `kind: 'duty', attempt, epoch: ctx.binding.epoch, ticket: member.ticket, parent: input.guard || null, member, action: input.action, status: 'registered', worktree: worktree ?? null` [VERIFIED: S/epic-admission.cjs:1205-1209].
- **One launch each:** `start` refuses when `started` is already set or `dispatch.dispatch_id !== dispatchId` [VERIFIED: S/dispatch-boundary.cjs:312-318]. An unsettled attempt is handled before any new work [VERIFIED: S/epic-runtime.cjs:1044-1068], and a dirty worktree fails `unchangedNativeSubject` [VERIFIED: S/dispatch-boundary.cjs:570-591], so reconciliation cannot settle a finding attempt. The host has to.
- **Tracker:** `productionSeams` returns no `tracker` provider and the view holds `tracker_provider_unavailable` [VERIFIED: S/epic-runtime.cjs:524-549, 1698-1699]. With `jira_todo_statuses` set the coordinator dispatches no successor at all today, first or retry. No tracker change.

**Design**

1. **Settle with the finding.** Add one authority method beside `complete` [VERIFIED: S/dispatch-boundary.cjs:533-563], for example `completeWithFinding(finding)`. It keeps `complete`'s refusals (live descendants, a mutation still `starting`), sets `receipt_digest` and `quiescent`, stores `comment_finding` on the entry, runs `reconcileAttempt` (`applied`) and `finishParentHandback()`. It leaves `native.result_digest` unset: `unpublishedCommit` and `committedSuccessor` read that digest as a committed result (`/^[a-f0-9]{64}$/.test(entry.native_dispatch.result_digest || '')`, `SHA.test(entry.native_dispatch.result_digest || '')`) [VERIFIED: S/epic-admission.cjs:347-352; S/epic-runtime.cjs:597-599].
2. **Stored fields** (the contract P-2 allows; the plan names them):
   - `comment_finding: { findings, head, tree }` on the attempt that found it; `tree` is `scopedTree(...).tree` of the uncommitted work.
   - `comment_retry: { previous, findings, head, tree }` on the next attempt, copied when it is created: in `trackerChallenge` (same ticket and `plan`) and in `guardAdmit` (same ticket, `action` and `member.head_oid`).
   - The count: if any attempt for that subject already carries `comment_retry`, the retry is used. Search all entries, so a new epoch does not reset it.
3. **Executor.** No coordinator or runner change is expected. By reading, the settled ticket is still `pending` (`branched` needs a pushed branch, `S/state-sync.cjs:1118-1121`), `scopedFront` excludes only unsettled claims and unpublished commits [VERIFIED: S/epic-admission.cjs:357-360], the view offers `launch_successor` with a fresh attempt id [VERIFIED: S/epic-runtime.cjs:1714-1715], and `ticket-worktree.sh create` reuses the worktree [VERIFIED: S/ticket-worktree.sh:392-399].
   - Codex host: after `finalizedArtifact` (`:5272`), if `epic`, the result is a comment finding and `!epic.entry.comment_retry`, call the new method; today `:5298` completes only `committed`. The prompt reads `epic.entry.comment_retry` and adds the finding, delimited as data. No `deliver-dispatch` or CLI flag change.
   - `executorPreflight` refuses the dirty worktree (`if (dirty.length) fail('WORKTREE_NOT_READY', 'executor worktree already has changes');`) [VERIFIED: S/codex-delivery-host.cjs:1417-1420]. Accept it only for an attempt with `comment_retry` whose `head` equals HEAD and whose `tree` equals the current scoped tree. Anything else refuses as today.
4. **Repair duties (ci-fix, review-fix).**
   - The nested host settles its duty with the finding, after the same `markEpicTicket(epic, { complete: true })` the success path calls (`S/codex-delivery-host.cjs:5181, 5264`).
   - `guardNativeResult` reads the stored duty; a `settled` one with `comment_finding` means retry. **Handle it inside the inner `catch` (`:668-681`) as well as on success.** The Codex host exits 1 on `verification_failed` [VERIFIED: S/codex-delivery-host.cjs:5822], `runEffectCommand` rejects a non-zero exit [VERIFIED: S/run-controller.cjs:2912-2914], and a throw out of `mutate` leaves the guard's stage `starting` [VERIFIED: S/dispatch-boundary.cjs:465-481], which blocks the guard's `complete` (`:541-542`).
   - `applyGuardRequests` then admits a second duty under a new stage name (`ticket + '-' + duty + '-retry'`; a reused name refuses, `:470-471`) and runs `guardNativeResult` once more. Keep one `performed` row per member, with a status from `new Set(['complete', 'handed-back'])` [VERIFIED: S/role-artifact.cjs:43].
   - With no free capacity the second duty is handed back like a first one; its stored entry already holds the finding.
   - The nested Codex host needs the same head-and-tree acceptance at `executorPreflight` (review-fix reaches it through `prepareRepair`, `:2624`) and at `recheckRepair`. `verifyDuty` checks branch and head, not cleanliness [VERIFIED: S/epic-admission.cjs:1237-1243].
5. **Claude in an epic-bound session** uses the same fields and `applyGuardRequests`. Its host skips the retry when `epic` is set and completes only `committed` (`:1138`) or `no-op`/`escalate` with a receipt (`:1165`), so it calls the new method at those places. A `needsBaseMerge` round requires a clean tree (`S/claude-delivery-host.cjs:450`).
6. **A repeat** is not settled, so it ends as a failed attempt in a coordinator run does today (by reading): the coordinator holds for a person, and for a duty the guard cannot complete. No new un-park rule or command.

**Tests for ticket 06**

| File | Proves |
|------|--------|
| `dispatch-boundary.test.cjs` | finding settles without `result_digest`; a non-zero nested exit with a settled finding admits exactly one second duty; a repeat does not |
| `epic-admission.test.cjs` | `comment_retry` is copied once per subject, never after it was used, also across an epoch change |
| `epic-coordinator.test.cjs` | a settled finding leads to one further `launch_successor`, not two |
| `codex-delivery-host.test.cjs`, `claude-delivery-host.test.cjs` | the host settles the finding, the next prompt carries it, a dirty tree passes only with matching head and tree |

**Remove the amend instruction** from: `P/commands/deliver.md:1087-1090`, `P/references/pr-sentinel.md:241-246`, `P/references/ci-fix.md:109-116`, `P/references/review-fix.md:102-109`, `P/skills/delivery-rules/SKILL.md:61-64`, `P/workflows/fix-round.mjs:386`, and the message at `S/comment-policy.cjs:729` with `requires_amend` near `:803`. Roles that commit for themselves (`pr-sentinel`, non-host fix-round) have no host to clean for them: give them a clean-then-commit instruction using the same helper (a `--working-tree --apply` mode). Telling them to run today's `clean --apply` before committing would fail on the dirty tree.

#### D-04 Prompts state the comment policy

| Prompt | States it today | Action |
|--------|-----------------|--------|
| Claude executor | yes (`P/workflows/executors.mjs:351`) | none |
| Claude fixer, self-commit branch | yes [VERIFIED: P/workflows/fix-round.mjs:382] | none |
| Claude fixer, host-finalize branch | **no**: says the host owns "comment policy" [VERIFIED: fix-round.mjs:280-329] | add the sentence |
| Codex executor | no [VERIFIED: S/deliver-dispatch.cjs:217-231; S/codex-delivery-host.cjs:4952-4956] | add |
| Codex ci-fix | no [VERIFIED: S/codex-delivery-host.cjs:4853-4858] | add |
| Codex review-fix | no [VERIFIED: S/codex-delivery-host.cjs:2672-2681] | add |

Use the exact sentence from `fix-round.mjs:382`, as one constant for the three Codex builders. Add it inside the builders only: the static fixer launch must equal the canonical prompt (`S/codex-delivery-host.cjs:5022`, grep).

#### D-05 Moved base

**Where work is lost or a moved base is refused today**

| Place | Behaviour |
|-------|-----------|
| `S/deliver-dispatch.cjs:1232-1241` (claimless publish) | `BASE_MOVED` if the base oid differs |
| `:1287-1298` | sealed base accepted only for a merged parent or a conflict left to a person [VERIFIED] |
| `:963-974` (scoped publish) | `BASE_MOVED` [VERIFIED] |
| `:1347-1350`, `:1383-1384` | `BASE_MOVED` [VERIFIED] |
| Codex `recheckRepair` | `REPAIR_SUBJECT_CHANGED` when `rev-parse baseRef !== expectedBase` [VERIFIED: S/codex-delivery-host.cjs:2877-2883]; called after verification at `:4218` |
| Codex ci-fix | `live OPEN PR differs` when `baseRefOid` moved [VERIFIED: S/ci-fix-context.cjs:231-244]; `CI_FIX_SUBJECT_CHANGED` [VERIFIED: S/codex-delivery-host.cjs:3375-3378] |
| Claude fix round | refuses **before** dispatch only (`S/claude-delivery-host.cjs:1095-1097`). After the fixer, `publishRepair` compares base **names** only [VERIFIED: :868] |

So by reading, the fix-round loss is a Codex behaviour. On the Claude non-epic path no check was found that discards work when only the base oid moves; epic fences (`epic.liveSuccessor`, `epic.liveRepair`) were not traced.

**Routine path, unchanged (P-4):** in epic mode a `needsBaseMerge` round runs `base-merge --stage publish` and returns without any fixer or plan verification [VERIFIED: S/claude-delivery-host.cjs:1078-1092]. Otherwise a `no-op` fixer with `baseCommit` publishes the merge commit; `verifyCommit` runs only for changed files or an unchanged review [VERIFIED: :979-988, :1164-1192]. Neither merge holds agent work, so both are routine clean merges of a published PR. Keep them as they are. A fixer that changes files is already verified on the merged tree.

**Reused pieces:** the `base-repair` claim (`S/base-merge.cjs:1001-1007`), repair receipts (`:1029-1049`, epic checkpoint or `shipyard-<id>.json` in the git dir), the authority check (`:1056-1122`), `proveResult` (`:1146-1165`), the publication claim `ticket-publish`, `verifyPlan` evidence and `roleArtifact.seal`.

**Smallest design**
1. **Inside a host run** (base moved while the agent worked): verify and sign the work on the old base, then `base-merge --stage merge`, then verify the merged tree (`expectedHead` = merge commit), then seal **once** on the merged head (P-1). Conflicts already return `unresolved`/`contested` and are refused [VERIFIED: S/claude-delivery-host.cjs:468-474], which satisfies "goes to a person".
2. **Publish stage of `base-merge`:** `runRepairGates` runs scope, comment and signature checks only (`S/base-merge.cjs:1277-1295`). Add plan verification there, before `push_started` (`:1242-1246`), **only** for the three cases of P-4. A continued resolution and a rebuild show in `base-merge`'s own state; unfinished agent work does not, so the caller states it. A routine clean merge runs today's gates only. Do not verify during the merge state: `scopedTree` fails out-of-scope paths there. `base-merge` has no state root, allow-list or grant today; pass them from the caller or derive them as the hosts do (`repoValue(config, 'verification_commands', repo)`, `sandboxGrant(..., 'verifier')`).
3. **Codex:** do not relax the equality checks. After a verified, journalled merge, re-pin the prepared subject to the new base and head and run the same checks. The protected CI ledger binds `expected_base` to `base_head` (`S/codex-delivery-host.cjs:3461-3470`), so it needs a recorded successor link. This is the largest risk in the phase.
4. **Between seal and publication (P-1):** publication already merges the base for the parent-fallback case and keeps the artifact bound to `initial_head`: it runs `pre-pr-merge`, publishes `repair.result.head` [VERIFIED: S/deliver-dispatch.cjs:1501-1526] and reads the artifact from the archive (`:1079-1103`). Extend this to any moved base, verify the merged tree and journal the merge with that evidence. No sealed artifact is rewritten and no archive rule is added.

**Failed check on a merged tree (P-6):** keep the local commits, push nothing, give a person the redacted output. This holds for items 1 to 4 and for D-06.

**Reproduction (D-13, fix round):** in `codex-delivery-host.test.cjs`, advance the base ref during the fake fixer and assert the refusal and the unpublished fix. Do the same in `claude-delivery-host.test.cjs` and record the result; by reading it may not reproduce there, which D-13 allows to close.

#### D-06 Resolved conflict

- `sentinel.repairChild` calls `reconcile` first and goes to `merge` only for two error texts or `not_applied` (`S/sentinel.cjs:2368-2400`).
- With a resolution pending in the worktree, `reconcile` reaches `clean()`, which fails `tracked repair worktree is dirty` [VERIFIED: S/base-merge.cjs:867-870; path :1213-1263]. `repairChild` rethrows it.
- A resume already exists but only for stage `merge`: `:1265` → `mergeWork(run, true)` → `resolvePending` (`:1359-1378`): `MERGE_HEAD == expectedBase`, unchanged conflict index, edits only inside owned conflicts, `git add`, `diff --cached --check`, `commit --no-edit`.
- **Smallest change:** route a receipt with recorded conflicts plus a pending `MERGE_HEAD` to the resume branch (from `reconcile`, or in `repairChild`), then publish with plan verification (P-4), which settles the claim. A failed check keeps the local commit and pushes nothing (P-6). No new command.
- **Staged or unstaged (P-3):** by reading, both pass the existing checks. The conflict-index digest leaves out the owned conflict paths (`if (excluded.includes(name)) return null;`) [VERIFIED: S/base-merge.cjs:1130-1144], staged names may be owned paths, and `git add -- ...owned` follows [VERIFIED: :1359-1375]. No ownership check needs to change. This corrects the earlier reading that a staged resolution is refused. Test both forms; a resolution that removes a file was not traced.
- **Committed resolution (P-3):** goes to a person as today (`:1218`, claim judged possibly published, `:483-498`).
- Claude and Codex share this code. The Claude host requires a clean tree before reconciliation (`S/claude-delivery-host.cjs:450`), so resume is a sentinel/CLI path.

#### D-07 Generated files

**Registration** (`S/pipeline-config.cjs`):
- add `generated_files: null` to `DEFAULTS` (near `:655-658`, grep); `KNOWN_KEYS` derives from `DEFAULTS` (`:672`, grep);
- add a normalizer with `normalizeRepositoryArrayMap(value, warnings, 'generated_files', false, ...)` (`allowDefault = false`) [VERIFIED: :411-438] and a parse branch beside `verification_commands` [VERIFIED: :1111-1115];
- add the key to the no-`default` list in `repoValue` [VERIFIED: :546].

**Reader:** `base-merge.cjs` conflict classification (`:1579-1619`), which does not load pipeline config today. The rule must run **before** that classification: today a declared file stays a real conflict and any other file takes the base edition, and D-07 forbids taking a side. "Confined" means every conflicted path matches the declared set; a mix goes to a person. Reuse `scopeMatcher` for path matching.

**Admission and sandbox:** `tokenize` + `admit` approves a command that matches no entry with profile `sandbox` [VERIFIED: S/host-verification.cjs:189-205], so `make package-shipyard-codex` needs no allow-list entry. **Do not call `run()`**: it fails any command that changes the tree and restores the declared files [VERIFIED: :637-642]. Add a sibling that reuses `launchAccess`, `guardCommand` and `defaultSandboxRunner`, then compares before/after snapshots and refuses a change outside the declared paths. `scopedTree` cannot be the comparison during a merge.

**Does this repository's packaging command run there?** Yes. P-7: `make package-shipyard-codex` passed in the verification sandbox of the installed 1.7.0, with no grant and the tree unchanged, so no sandbox or allow-list change is needed. The table shows why, by reading.

| Need | Sandbox | Command |
|------|---------|---------|
| Network | denied without a grant | none: `make` target sources `ensure-gsd-core.sh --library`, which returns at `:340`, then runs `node scripts/package-shipyard-codex.cjs` [VERIFIED: Makefile:6-7; scripts/ensure-gsd-core.sh:340] |
| Environment | `PATH, LANG, LC_ALL`; `HOME` and `TMPDIR` set to a temp dir [VERIFIED: S/command-runner.cjs:741-745] | script reads no other variable |
| Modules | all reads allowed on macOS except denied state and the GnuPG and SSH key directories [VERIFIED: S/host-verification.cjs:582-590] | only `node:fs`, `path`, `crypto` [VERIFIED: scripts/package-shipyard-codex.cjs:5-7] |
| Writes | worktree writable except `.git`, hooks, root `.claude`/`.codex`, `node_modules`-related paths [VERIFIED: S/host-verification.cjs:462-476] | removes and rewrites under `plugins/shipyard/` |

Caveat: when `worktreeAccess` takes its early branch (`:459-461`) the worktree is read-only and a rebuild that has to write would fail. Which worktrees take it was not checked. P-7 covers the command, not the new sibling function or a worktree in merge state, so the D-07 ticket still needs a test that really runs a rebuild in the sandbox.

**Value** (P-7: each entry has `paths` and `argv`): `{"owner/repo": [{"paths": ["plugins/shipyard/**"], "argv": ["make", "package-shipyard-codex"]}]}`. Document the key in `README.md` and `delivery-rules`.

#### D-08 Coverage

- `sentinel.mergeTicket` (`S/sentinel.cjs:1857-2156`) checks head, draft, base, review decision, architecture verdict, CI and threads. No commit coverage.
- Codex repair history is the remaining chain check: `repairBaseMerge` requires the merge tree to equal `git merge-tree --write-tree p0 p1` (`S/codex-delivery-host.cjs:2038-2050`). A person-resolved or rebuilt merge fails there with "base import differs from the exact conflict-free merge tree".
- `log-event.cjs` records `base_merge` only for an authenticated settled applied claim (`:490-544`, grep). Add the verification evidence digest and merged tree to that event and to the claim settlement.
- **Smallest change (P-4, P-5):** journal + evidence in `base-merge` for the three verified cases; let Codex repair history accept a merge that has such a record. No merge gate is restored. Routine clean merges keep today's exact `merge-tree` acceptance.
- **Verdict carry: no change.** `gate-trailer runCarry` always ends in refusal for a new head (`S/gate-trailer.cjs:696-935`) and `base-merge` returns `carried: false` (`:1431-1445`); `trailer.test.cjs:541, 1014, 1177` pin this.

#### D-09 Repair signing

The executor passes `expectedTree` [VERIFIED: S/claude-delivery-host.cjs:949, 959-961]; `finalizedRepair` passes only `verificationEvidenceDigest` [VERIFIED: :835-846]. The finalizer checks the tree only when given (`S/delivery-commit-finalizer.cjs:319-321`). **Change:** compute `scopedTree(repair).tree` inside `withHiddenRepairArtifacts`, before `verifyCommit` (after D-03 cleanup), and pass it. **Codex: no change**, it already passes it (`S/codex-delivery-host.cjs:1021`).

#### D-10 Admission

- `admit` picks the longest entry that is a prefix of the command; a `host` entry must also have equal length; otherwise the profile is `sandbox` [VERIFIED: S/host-verification.cjs:195-198].
- Gate 2: `validate-graph.cjs` skips `merged` tickets and pushes **every** `inspectPlan` problem to `errors` [VERIFIED: :453-467]. A `warnings` array exists (`:122`, grep).
- **Change (P-8):** in `host-verification`, classify each argv in this order: exact match of any configured entry, admitted; element-wise strict prefix or extension of a `host` entry, near miss; no matching entry in a non-empty list, unmatched. `inspectPlan` returns a kind for each. Gate 2 always reports unmatched in `warnings`, and sends a near miss to `errors` when no ticket of the phase is `merged`. In a phase with a merged ticket a near miss is not refused. Keep the existing `hold` check running when only warnings exist (`:248` skips it when any problem exists).
- **Assignment, Codex:** `assignPlan` at `S/codex-delivery-host.cjs:1436` (also used in recheck `:2856` and recovery `:4405`, grep). It has no graph state, so pass an explicit flag; do not refuse recovery of work already assigned.
- **Assignment, Claude:** `withHostVerification` never refuses by contract [VERIFIED: S/claude-delivery-host.cjs:730-738]. Refuse at preflight, where `verificationAllowList` is resolved (`:726-727`), before launch.
- **Refusal output:** the error holds argv and outcome only [VERIFIED: S/host-verification.cjs:787-801]. `failureExcerpt` already returns at most 2048 redacted bytes [VERIFIED: :747-776] but is used only for the retry. Add it as a separate field of the refusal result (Claude `:1121-1124`, Codex `:4213-4216`), delimited as untrusted data like `failedOutputBlock` [VERIFIED: S/codex-delivery-host.cjs:4243-4250]. The 500-character `summary` is too small.
- **Tests:** `host-verification.test.cjs`, `phase47-host-assignment.test.cjs`, both delivery host tests, `tests/smoke/graph-validator-smoke.sh`.

#### D-11 Scratch files

`restoreScopedSource` handles only declared (`covered`) files [VERIFIED: S/host-verification.cjs:539-563]. An out-of-scope untracked file stays, `scopedTree` fails `out-of-scope paths:` [VERIFIED: S/delivery-commit-finalizer.cjs:490-493], and the command is marked failed.

**Change in `run()`** (`:637-642`): for a sandboxed command whose `before` succeeded, first `moveAside` every untracked, non-ignored, non-scratch file outside the declared paths; **then** recompute `after`; then judge `passed`; then restore scoped source if the digest still differs. The order matters: restoring declared files before judging would pass a command that edited them. Because `before` succeeded, no such file existed before the command, so "appears during" holds. The command passes when nothing else differs, which is what the phase boundary requires ("a scratch file left by a check" no longer stops a run). Tracked out-of-scope edits still fail. Shared by both runtimes.

#### D-12 Checker verdict and denied tools

**Verdict.** `pass` may carry only info findings, `issues_found` needs one finding of any level [VERIFIED: S/checker-result.cjs:46-47], and only `pass` becomes `completed` [VERIFIED: :78]: `status: semantic.verdict === 'pass' ? 'completed' : semantic.verdict`.
- **Change:** also `completed` for `issues_found` with all findings `info`; keep `verdict` as reported (the sealed report spreads `semantic`, `:67-68`).
- `S/codex-planning-context-host.cjs:206-208` requires `result.verdict !== 'pass'` to refuse: switch it to the same predicate.
- `P/commands/decompose.md:310-315` and `:528-529` say only `pass` advances: update.
- Decompose hosts call `sealCheckerResult` and need no edit (`S/claude-decompose-host.cjs:480, 643`, grep).
- Existing `issues_found` fixtures use `blocker`, so they stay valid; add info-only and warning cases.

**Denied tools: what the launch allows**
- Claude: tools = `'Bash,Read,Edit,Write,Glob,Grep'` intersected with the agent's `tools` minus `disallowedTools`; `Bash, Read, Glob, Grep` are required [VERIFIED: S/claude-runtime-host.cjs:36, 409-415]. Flags `--restricted --strict-mcp-config --permission-mode dontAsk --permission-prompts none --setting-sources ''` [VERIFIED: :859-867]. `blockReadsOutsideWorkingDirectories: true`; extra reads only from `grant.cacheRead`; no second root [VERIFIED: :829-839]. GSD `@` references are inlined into the prompt [VERIFIED: S/claude-decompose-host.cjs:92-128], but programs they tell the agent to run are outside the worktree.
- Codex: the installed checker role must be `sandbox_mode` `read-only` [VERIFIED: S/codex-runtime-host.cjs:821-823].

**Reproduction (D-13, P-9).** Done from retained decomposition-role transcripts: 819 Bash calls refused for lack of approval out of about 8700, mostly compound commands that start with `cd` [CITED: 62-CONTEXT.md P-9; not re-run in this research]. The refused calls use a tool the checker already has.

**Change (P-9).** The permission mode and the tool list are not widened. Add one sentence to the checker prompt: run commands from the worktree root, without `cd`. The place is `instructions` in `S/checker-result.cjs:20-23`, which both decompose hosts append for the checker (`S/claude-decompose-host.cjs:445`, `S/codex-decompose-host.cjs:538`, grep), so one edit serves both runtimes. Test the sentence per runtime, and extend `claude-runtime-host.test.cjs:598-642` (fixture agent, captured args) to pin the unchanged permission settings.

## Don't Hand-Roll

| Problem | Use instead |
|---------|-------------|
| Merging a base, claims, receipts | `base-merge.cjs`, `run-controller.reserveEffect` |
| Running plan verification | `verifyPlan` + `evidence` (HMAC record) |
| Tree identity | `delivery-commit-finalizer.scopedTree` |
| Moving files out of the way | `moveAside` |
| Command parsing and approval | `tokenize` + `admit` |
| Sandboxed execution | `createVerificationRunner` via `defaultSandboxRunner` |
| Redacted failure output | `failureExcerpt` |
| Path declarations | `scopeMatcher` |
| Per-repository config | `normalizeRepositoryArrayMap` + `repoValue` |
| Counting and carrying the coordinator retry | the admission ledger entry; no new state file |

## Common Pitfalls

1. **Automatic cleanup before the scanner is fixed** deletes heredoc or string content. D-02 first.
2. **Restoring scoped files before judging a command** turns a failing command into a pass (D-11).
3. **Verifying during a merge** fails on `out-of-scope paths`; verify after the local merge commit and before push.
4. **Getting the scope of merge verification wrong (P-4).** A merge that carries agent work, a continued resolution or a rebuild needs new evidence. Verifying every merge changes the routine path, which must stay as it is.
5. **Relaxing Codex equality checks** instead of re-pinning breaks "no relaxed check".
6. **Changing `assignPlan` globally** would refuse recovery of already assigned work.
7. **In-flight work across an upgrade:** `codex-delivery-host`, `codex-runtime-host`, `claude-runtime-host` and `role-artifact` are producer-pinned, so earlier sealed verdicts are owed again. A changed canonical Codex prompt may also fail recovery of an old attempt.
8. **Variant verification commands** silently run in the sandbox; copy the host entry strings below.
9. **Throwing out of `mutate`** leaves the guard stage `starting`; handle a nested finding inside the callback.
10. **Setting `result_digest` on a finding attempt** makes the ticket look committed and waiting for publication.

## Code Examples

D-01 (sketch inside the existing loop of `parseCodexStream`):

```javascript
const detail = record.error && record.error.message || record.message || 'Codex turn failed';
if (record.type === 'turn.failed') fatal = detail;
else if (record.type === 'error') notice = detail;
else if (record.type === 'turn.completed' && object(record.usage)) notice = null;
// after the existing MISSING checks
const failure = fatal || notice;
if (failure) fail('RUNTIME_EVIDENCE_INVALID', failure);
```

D-12 (sketch in `checker-result.cjs`):

```javascript
const passes = value => value.verdict === 'pass'
  || (value.verdict === 'issues_found' && value.findings.every(finding => finding.severity === 'info'));
// status: passes(semantic) ? 'completed' : semantic.verdict
```

## State of the Art

| Old | Current | When | Impact |
|-----|---------|------|--------|
| ADR-020 merge gate refused uncovered commits | removed with its module | `11c0cd6f6`, `2541e2e55` | not restored (P-5); D-08 has no gate to feed |
| ADR-039 refused a live-base merge before publication | D-05 replaces it | ADR-043 | verification must run on the merged tree |
| Carry of a verdict to a new head | always refused | current `gate-trailer` | D-08 needs no carry work |

## Files, mirrors and verification

**Mirror rule** [VERIFIED: scripts/package-shipyard-codex.cjs:19-23, 55-68]: `plugins/delivery-pipeline/<path>` → `plugins/shipyard/host/plugins/delivery-pipeline/<path>`; `capabilities/delivery-pipeline/<path>` → `plugins/shipyard/host/capabilities/delivery-pipeline/<path>`. **Every** ticket that changes a packaged source runs `make package-shipyard-codex` and lists those mirrors plus `plugins/shipyard/package-build.json` and `plugins/shipyard/.codex-plugin/plugin.json` (together "+M" below). Generated skill stubs change only if a command's `description` changes. No ticket touches a digest-pinned file.

**Verification command strings** (copied from `.planning/config.json`)

| Key | Profile | Command |
|-----|---------|---------|
| H-CLAUDE | host | `node --test tests/unit/claude-dispatch-adapter.test.cjs tests/unit/claude-runtime-host.test.cjs tests/unit/claude-decompose-host.test.cjs tests/unit/claude-delivery-host.test.cjs tests/unit/investigation-research.test.cjs` |
| H-CODEX | host | `node --test tests/unit/codex-delivery-host.test.cjs tests/unit/codex-runtime-host.test.cjs tests/unit/codex-dispatch-adapter.test.cjs` |
| H-CODEX2 | host | `node --test tests/unit/codex-decompose-host.test.cjs tests/unit/codex-runtime-host.test.cjs tests/unit/codex-delivery-host.test.cjs tests/unit/dispatch-boundary.test.cjs tests/unit/pipeline-config.test.cjs` |
| H-SENT | host | `node --test tests/unit/trailer.test.cjs tests/unit/sentinel.test.cjs` |
| H-DISPATCH | host | `node --test tests/unit/pipeline-config.test.cjs tests/unit/phase-code-review.test.cjs tests/unit/deliver-dispatch.test.cjs` |
| H-CONFIG | host | `node --test tests/unit/pipeline-config.test.cjs` |
| H-REF | host | `node --test tests/unit/context-packet.test.cjs tests/unit/dispatch-record.test.cjs tests/unit/conveyor-scratch.test.cjs tests/unit/claude-reference-content.test.cjs` |
| H-ART | host | `node --test tests/unit/role-artifact.test.cjs tests/unit/judgment-artifacts.test.cjs tests/unit/judgment-contract.test.cjs` |
| H-PKG | host | `node --test tests/unit/gen-codex-shipyard.test.cjs tests/unit/gsd-tune.test.cjs tests/unit/marketplace-install.test.cjs` |
| S-VERIF | sandbox | `node --test tests/unit/phase47-host-assignment.test.cjs tests/unit/host-verification.test.cjs` |
| S-PLAN | sandbox | `node --test tests/unit/codex-planning-context-host.test.cjs tests/unit/decompose-dispatch-wait-contract.test.cjs tests/unit/deliver-dispatch.test.cjs` |
| S-SRC | sandbox | `node --test tests/unit/source-contract.test.cjs` |
| S-DOCS | sandbox | `bash tests/smoke/docs-smoke.sh` |

**Test files with no configured entry** (they run in the sandbox by default): `comment-policy`, `publish-gate`, `base-merge`, `workflows-args`, `checker-binding-handoff`, `delivery-commit-finalizer`, `epic-admission`, `epic-coordinator` (all `tests/unit/<name>.test.cjs`), `graph-validator-smoke.sh`, `sentinel-smoke.sh`. Whether `base-merge.test.cjs` or the epic tests pass inside the sandbox was not tried (A3).

`host` entries exist for: `dispatch-boundary`, `claude-delivery-host`, `claude-runtime-host`, `claude-decompose-host`, `codex-delivery-host`, `codex-runtime-host`, `codex-decompose-host`, `decompose-dispatch-wait-contract`, `deliver-dispatch`, `sentinel`, `trailer`, `pipeline-config`, `role-artifact`, `claude-reference-content`, `gen-codex-shipyard`. None for `host-verification`, `phase47-host-assignment` or `codex-planning-context-host`. Suite durations were not measured; host entries allow 3600 s.

## Proposed ticket slicing (15)

**Merged to stay at 15.** The coordinator retry is its own ticket (06). To make room, the former scratch-file row (D-11) and the former near-miss admission row (D-10) are one ticket (03); both change `host-verification.cjs`. Numbers 07 to 15 are unchanged.

**Shared files and order.** All tickets share the generated mirror files, so the chain is linear: 01 → 02 → ... → 15. Real content dependencies: 02 before 04-07 (scanner before cleanup); 04 and 05 before 06 (the host retry before its coordinator form); 03 before 09 (reverification must tolerate scratch files); 09 before 10, 11, 12-14.

| Source file | Tickets |
|-------------|---------|
| `claude-delivery-host.cjs` | 03, 04, 06, 12 |
| `codex-delivery-host.cjs` | 03, 05, 06, 07, 13 |
| `base-merge.cjs` | 09, 10, 11 |
| `host-verification.cjs` | 03, 09, 11 |
| `comment-policy.cjs` | 02, 04, 07 |
| `dispatch-boundary.cjs`, `epic-admission.cjs` | 06 |

| # | Ticket (decisions) | Packaged sources (+M) | Other files / tests | Verify |
|---|--------------------|-----------------------|---------------------|--------|
| 01 | Provider notice (D-01; reproduce first) | `S/codex-runtime-host.cjs` | new fixture, `codex-runtime-host.test` | H-CODEX |
| 02 | Heredoc and open-quote scanning (D-02; reproduce first) | `S/comment-policy.cjs` | `comment-policy.test` | comment-policy, publish-gate |
| 03 | Move scratch files aside; near-miss admission and refusal output (D-11, D-10) | `S/host-verification.cjs`, `validate-graph.cjs`, `claude-delivery-host.cjs`, `codex-delivery-host.cjs` | `host-verification.test`, host tests, graph smoke | S-VERIF, H-CLAUDE, H-CODEX, graph-validator smoke |
| 04 | Cleanup helper, Claude cleanup before sealing, repair tree; unbound comment retry for executor, ci-fix and review-fix (D-03, D-09; P-2) | `S/comment-policy.cjs`, `claude-delivery-host.cjs` | `claude-delivery-host.test`, `comment-policy.test` | H-CLAUDE, comment-policy |
| 05 | Codex cleanup before sealing; unbound comment retry for executor, ci-fix and review-fix, with the CI ledger follow-up rule (D-03; P-2) | `S/codex-delivery-host.cjs` | `codex-delivery-host.test` | H-CODEX |
| 06 | Comment retry in coordinator and epic-bound runs: settle with finding, carry it, count it (D-03; P-2) | `S/dispatch-boundary.cjs`, `epic-admission.cjs`, `codex-delivery-host.cjs`, `claude-delivery-host.cjs` | `dispatch-boundary.test`, `epic-admission.test`, `epic-coordinator.test`, both delivery host tests | H-CODEX2, H-CLAUDE, H-SENT, epic-admission, epic-coordinator |
| 07 | Prompts state the policy; amend instructions removed (D-04, D-03) | `P/workflows/fix-round.mjs`, `S/codex-delivery-host.cjs`, `S/comment-policy.cjs`, `P/commands/deliver.md`, `P/references/{pr-sentinel,ci-fix,review-fix}.md`, `P/skills/delivery-rules/SKILL.md` | `workflows-args.test`, prompt tests | H-CODEX, H-REF, workflows-args, comment-policy, S-DOCS |
| 08 | Info-only checker verdict; one checker prompt sentence (D-12; P-9) | `S/checker-result.cjs`, `codex-planning-context-host.cjs`, `P/commands/decompose.md` | checker and decompose host tests | H-CLAUDE, H-CODEX2, S-PLAN, checker-binding-handoff |
| 09 | Verify and journal the base merges that need it (D-05 core, D-08; P-4, P-5, P-6) | `S/base-merge.cjs`, `log-event.cjs`, `host-verification.cjs` | `base-merge.test` (a routine clean merge runs no verification) | base-merge, H-SENT, H-CLAUDE |
| 10 | Continue an uncommitted resolution, staged or unstaged, and verify it (D-06; P-3, P-4, P-6) | `S/base-merge.cjs`, `sentinel.cjs` | `base-merge.test`, `sentinel.test` | base-merge, H-SENT, sentinel smoke |
| 11 | `generated_files` with `paths` and `argv`; verified rebuild (D-07; P-4, P-7) | `S/pipeline-config.cjs`, `base-merge.cjs`, `host-verification.cjs`, `P/skills/delivery-rules/SKILL.md` | `README.md`, config and merge tests | H-CONFIG, S-VERIF, base-merge |
| 12 | Claude moved base in a host run (D-05; P-1, P-6; reproduce first) | `S/claude-delivery-host.cjs` | `claude-delivery-host.test` | H-CLAUDE |
| 13 | Codex moved base in a fix round; history accepts verified merges (D-05, D-08; P-6; reproduce first) | `S/codex-delivery-host.cjs`, `ci-fix-context.cjs` | `codex-delivery-host.test` | H-CODEX |
| 14 | Moved base between seal and publication: keep the sealed result, journal the merge (D-05; P-1, P-4, P-6) | `S/deliver-dispatch.cjs` | `deliver-dispatch.test` | H-DISPATCH |
| 15 | Release 1.8.0 | `P/.claude-plugin/plugin.json`, `capabilities/delivery-pipeline/capability.json` | `docs/releases/v1.8.0.md`; no tag | H-PKG, S-SRC, S-DOCS |

Ticket 15's file set matches the 1.7.0 release commit `9cd71b7d1`. Tickets 03, 05, 06, 09 and 13 are the largest.

Note for plan text: the D-13 reproduction is task 1 of tickets 01, 02, 12 and 13. For ticket 08 it already exists (P-9) and task 1 records it. Ticket 01 says that its fixture proves parser behaviour, not the record order of a real run (P-10).

## Assumptions Log

| # | Claim | Section | Risk if wrong |
|---|-------|---------|---------------|
| A1 | A real failing Codex stream is `error` followed by `turn.completed` | D-01 | The fix has no effect on the real failure. P-10: no raw stream was retained, and ticket 01 says so |
| A3 | `base-merge`, `comment-policy`, `epic-admission`, `epic-coordinator` and the other unlisted tests pass in the sandbox | Verification | Executor verification fails; a host entry would be needed |
| A6 | A successor attempt settled without `result_digest` is offered again by the coordinator and no ledger consumer treats it as committed (read from code, not run) | D-03 | The coordinator holds instead of retrying; ticket 06's coordinator test shows it |
| A4 | `analyze` scans whole file content, so lookahead for heredoc terminators is available there as in `applyCleanup` | D-02 | Scanner needs a different input |
| A5 | `git commit-tree` for the temporary cleanup commit does not require signing | D-03 | Helper needs another way to give `analyze` a commit |

A2 (packaging under the verification sandbox) left this table: P-7 answers it.

## Open Questions (RESOLVED)

All eleven items are answered by the planning resolutions in 62-CONTEXT.md.

1. **What does "reseals" mean when the base moves after sealing?**
   - RESOLVED (D-05): P-1. The sealed result stays; the host journals the base merge with verification evidence for the new head. Inside one host run the base is merged before the first seal.
2. **Is a merge-time coverage check to be restored?**
   - RESOLVED (D-08): P-5. No. The journal entry, the verification evidence and acceptance by the Codex repair history meet D-08.
3. **What happens when verification fails on the merged tree?**
   - RESOLVED (D-05): P-6. The local commits are kept, nothing is pushed and a person gets the redacted output. The same holds for D-06.
4. **What is the "existing single retry" where there is none?**
   - RESOLVED (D-03): P-2. The same single bounded retry is added for judgement comment findings in Claude ci-fix and review-fix, Codex review-fix and epic-bound runs. Only a repeat refuses. Codex ci-fix has none either and falls under the same rule (see D-03).
5. **Does D-06 cover a resolution that the person committed or pushed?**
   - RESOLVED (D-06): P-3. No. Only an uncommitted resolution is continued, staged or unstaged.
6. **What are the field names inside `generated_files`?**
   - RESOLVED (D-07): P-7. `paths` and `argv`.
7. **How do near misses, exact entries, delivered phases and unmatched commands work in D-10?**
   - RESOLVED (D-10): P-8. An exact match of any entry is admitted; a near miss is judged against `host` entries only; delivered means merged; unmatched always warns.
   - Why it mattered: these sandbox entries are strict prefixes of host entries: single-file `codex-delivery-host`, `codex-arch-review-context`, `role-artifact`, and `run-contract run-store run-controller model-policy marketplace-install` (with or without `run-scope`). Host entry `pipeline-config` is a strict prefix of the H-DISPATCH host entry.
8. **Which tools or programs is the plan checker denied?**
   - RESOLVED (D-12): P-9. Bash calls refused for lack of approval, mostly compound commands that start with `cd`. Nothing is widened; the checker prompt gets one sentence.
9. **Is there a captured stream from the failing Codex runs?**
   - RESOLVED (D-01): P-10. No. The fixture is built from the record shapes the parser reads.
10. **Does packaging pass under the sandbox?**
    - RESOLVED (D-07): P-7. Yes, with no grant and the tree unchanged.
11. **How does an epic-bound run get its one comment retry?**
    - RESOLVED (D-03): P-2. The coordinator dispatches the one retry as a new attempt that carries the finding and counts it in its existing checkpoint, with no new command. A stored field or contract this needs is in scope and is named in the plan. The functions, fields and tests are under "D-03: the one retry in coordinator runs".

## Environment Availability

Skipped: no new external dependencies. D-07 and verification tests rely on the existing OS sandbox backend (`sandbox-exec` on macOS, `bwrap` on Linux); not probed.

## Validation Architecture

### Test framework

| Property | Value |
|----------|-------|
| Framework | `node:test` (unit), bash smoke tests |
| Config file | none; `tests/unit/run.sh` |
| Quick run | the single file, for local feedback only (plans use the strings above) |
| Full suite | `make test-fast`; `make test` also needs the network |

### Requirements to test map

All listed test files exist.

| Req | Behaviour to prove | Type | Command |
|-----|--------------------|------|---------|
| REQ-288 | notice then completion passes; `turn.failed`, trailing `error`, no completion fail | unit fixture | H-CODEX |
| REQ-289 | four reproduced shapes are not cleanable; unterminated heredoc is not cleanable | unit | comment-policy |
| REQ-290 | each host cleans before verify and sign; a manual finding retries once on every path of P-2 and on Codex ci-fix, a repeat refuses | unit per runtime and coordinator | H-CLAUDE, H-CODEX, H-CODEX2, epic-admission, epic-coordinator |
| REQ-291 | each of the six prompts contains the rule | unit | workflows-args, H-CODEX |
| REQ-292 | base advanced mid-run: merged, reverified, sealed on merged head; after sealing: journalled, sealed artifact unchanged; conflict and failed check push nothing; routine clean merge runs no verification | unit with real git | H-CLAUDE, H-CODEX, H-DISPATCH, base-merge |
| REQ-293 | staged and unstaged resolution: continue, verify, push, claim settled; committed resolution goes to a person; failing check leaves unpushed | unit with real git | base-merge, H-SENT |
| REQ-294 | generated-only conflict rebuilt; mixed conflict refused; write outside paths refused | unit + one real sandbox run | base-merge, H-CONFIG, S-VERIF |
| REQ-295 | journal has evidence digest; no record without passing verification; verdict not carried | unit | base-merge, H-SENT, H-CODEX |
| REQ-296 | repair passes `expectedTree`; changed tree refuses | unit | H-CLAUDE |
| REQ-297 | near miss refused, exact entry admitted, unmatched always warned, phase with a merged ticket not refused, refusal shows redacted output | unit + smoke | S-VERIF, H-CLAUDE, H-CODEX, graph smoke |
| REQ-298 | scratch file moved, command passes; declared-file edit still fails | unit | S-VERIF |
| REQ-299 | info-only completes, warning and blocker stop, sealed verdict unchanged; checker prompt has the no-`cd` sentence, permissions unchanged | unit per runtime | H-CLAUDE, H-CODEX2, checker-binding-handoff |

### Sampling rate

- Per task commit: the ticket's Verify column.
- Per ticket: `make package-shipyard-codex`, then `make test-fast`.
- Phase gate: full suite green before `/gsd-verify-work`.

### Wave 0 gaps

- `tests/fixtures/captured/codex-agent-stream-error-notice.jsonl` (ticket 01).
- `validate-graph` has only smoke coverage; D-10 cases go into `graph-validator-smoke.sh`.
- No framework install needed.

## Security Domain

ASVS level 1.

| Category | Applies | Control |
|----------|---------|---------|
| V2 Authentication / V3 Session | no | none |
| V4 Access control | yes | OS sandbox, `files_modified` scope, claims |
| V5 Input validation | yes | stream parser, config normalizers, `tokenize` |
| V6 Cryptography | yes | existing HMAC evidence and commit signing; add nothing new |

| Threat | STRIDE | Mitigation |
|--------|--------|------------|
| Rebuild command used as a shell string | Elevation | argv only, no shell, `admit` |
| Rebuild writes outside declared paths | Tampering | before/after comparison, refuse |
| Unverified merged head pushed | Tampering | for the merges of P-4: verification before push, journal |
| Secrets in refusal output | Information disclosure | `failureExcerpt` redaction |
| Instructions hidden in failed output | Tampering | delimit as data |
| Cleanup deletes program text | Tampering | `cleanable: false` in ambiguous regions |
| A retry starts on a changed dirty worktree | Tampering | exact head and scoped-tree match |
| Instructions hidden in a carried comment finding | Tampering | delimit as data |

## Sources

- Repository code and tests at this worktree (paths and lines above). HIGH where read, pointer-only where marked grep.
- `.planning/architecture/ADR-043-unattended-delivery-defects.md`; INV-028 `RESEARCH.md` (items A1-A5, B1, B2, C2, D1, E1); `.planning/config.json`; `CLAUDE.md`.
- `62-CONTEXT.md` planning resolutions P-1 to P-10 (P-7 and P-9 record observations that this research did not re-run).
- `git log` for HS-07, HS-08 and the 1.7.0 release commit.
- No web or library documentation was needed.

## Metadata

- Standard stack: HIGH (no new dependencies).
- Architecture: MEDIUM; D-05 at publication and in the Codex ledger, and the coordinator retry, are design that is not yet exercised.
- Pitfalls: MEDIUM; scanner and parser causes reproduced, the rest by reading. No test suite was run.

**Research date:** 2027-01-01. **Valid until:** the next change to `base-merge.cjs` or either delivery host.
