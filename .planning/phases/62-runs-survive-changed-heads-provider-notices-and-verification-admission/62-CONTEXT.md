# Phase 62: Runs survive changed heads, provider notices and verification admission — Context

**Gathered:** 2027-01-01
**Status:** Ready for planning
**Source:** ADR Ingest Express Path (.planning/.adr-ingest/ADR-043-unattended-delivery-defects.ingest.md)
**Base:** `main` at `55d8c89ae` (v1.7.0). The INV-028 research line numbers are against this commit.

<domain>
## Phase boundary

An unattended run no longer stops or throws away finished work because of a recovered provider notice, a removable or
misread comment, a moved base, a resolved or generated merge conflict, a near-miss verification command, a scratch file
left by a check, or an informational checker verdict. First of the two phases of ADR-043 (R-20). Work is limited to the
Shipyard plugin, its installer scripts, its tests and its documentation.
</domain>

<decisions>
## Locked decisions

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

## Planning resolutions (2027-01-01)

These answer the open questions of 62-RESEARCH.md and win over it.

- **P-1** (operator; D-05, D-08): when the base moves after the agent result is sealed, the sealed result stays as it is and
  the host journals a record of the base merge with the verification evidence for the new head. No sealed artifact is
  rewritten and no archive rule is added. Inside one host run the base is merged before the first seal.
- **P-2** (operator; D-03): where no in-host retry exists today (Claude ci-fix and review-fix, Codex review-fix, runs bound
  to the epic coordinator), the same single bounded retry is added for judgement comment findings. Only a repeat refuses. In an epic-coordinator run (operator, second answer) the
  coordinator dispatches that one retry as a new attempt that carries the finding and counts it in its existing
  checkpoint, with no new command. A stored field or contract this needs is in scope; it is named in the plan.
- **P-3** (operator, revised 2027-01-01; D-06): an uncommitted resolution, staged or unstaged, is continued. A resolution
  the person committed is already accepted by the code under its ownership checks and stays accepted; the earlier answer
  rested on the wrong premise that it was not. Either one passes plan verification before anything is pushed, and the
  conflict message stays truthful about both ways.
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

- **P-11** (D-03): the host deletes no comment in a file that has a generated mirror in the repository. Such a finding goes to
  the agent in the bounded retry, and the agent fixes the source and regenerates the package.
- **P-12** (operator; D-05): a moved base in an epic-coordinator run, including claimed and recovered-epoch publication,
  stays refused in this phase and is designed in the next phase of ADR-043.
- **P-13** (planning note from checker findings, not an operator decision; D-05): a stuck ticket is not an accepted limit. When a claimless publication is refused with
  nothing pushed and no pull request, its claim is settled as not applied, so that a later run can publish. A claim the
  same command needs in order to finish is held. No check is weakened for it.

- **P-14** (planning note from checker findings; D-05, D-08, P-4): `base-merge` itself decides whether plan verification is
  required, with one predicate, and no caller can skip it by leaving out an argument. Only a clean merge onto an already
  published pull request head, with no recorded conflicts and no generated-file rebuild, is exempt. Coordinator paths are
  unchanged (P-12). Verification runs outside the shared Git lock; the head and base pins are rechecked under the lock
  before a push.

## Planning mode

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
</decisions>

<canonical_refs>
## Canonical references

- `.planning/architecture/ADR-043-unattended-delivery-defects.md`
- `.planning/investigations/INV-028-unattended-delivery-defects/RESEARCH.md` (ledger, items A1-A5, B1, B2, C1, C2, D1,
  E1 and the D1 note) and `research/`
- `.planning/investigations/INV-028-unattended-delivery-defects/DECISIONS.md`, `RISKS.md`
- `.planning/config.json` (`verification_commands`)
- `CLAUDE.md`
</canonical_refs>

<deferred>
## Out of scope

- A moved base in an epic-coordinator run (P-12): next phase.
- ADR-043 R-13 to R-18 (review results, decision ids, long CI logs, shared CI, sentinel access, second repository): the
  next phase.
- The items closed in the INV-028 ledger.
- A pre-run probe of plan commands, a general reseal command, a conflict resolver role, deduplication of runtime helpers.
- Default widening of sandbox access, new approval prompts during a run, provider switching, automatic tuning.
</deferred>
