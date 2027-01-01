# INV-028 research: risks and unknowns

- Line: `risks`
- Source revision: `55d8c89ae6b2ceb4a125ef4be81d67a7ccd35531`. `git rev-parse HEAD` returned the same value.
- Policy hash (from the context packet): `adb3729614ef4bc6774ac9e895b7a394501f915494a253e81c6dcd4e74d510a2`
- Selection, as supplied by the caller and not independently checked: `claude-sonnet-5-6` / `xhigh`
- Policy signals, preserved as data: `{}`
- Problem statement: `PROBLEM.md`, sha256 `c323803a22e44719b67b40b13f9aef8538f5cf5297f4bfeb534362e93dc7790b` (value from the packet)

## Method and limits

- Research was read-only. No test, delivery, live round, external review or throwaway code was run. Behaviour claims marked "code-read" were not executed.
- One early `Bash` `grep` was refused by the permission layer (path computed at run time). I used the Grep and Read tools with explicit in-repo paths instead.
- The first `Bash` call (`git rev-parse HEAD && git status --short && ls ...`) exited 1 only because `research/` and `.planning/codebase/` did not exist.
- Only this repository was read. Behaviour seen in target repositories is taken as reported in `RESEARCH-CONTRACT.md`.
- Path prefixes: `S/` = `plugins/delivery-pipeline/scripts/`, `C/` = `plugins/delivery-pipeline/commands/`. `[Cn]` refers to the command table at the end.

## 1. Headline risks

1. **A1 fixed before B2 can publish damaged code.** `comment-policy.cjs clean --apply` can delete heredoc lines (code-read). Today the next publish then refuses with `STALE_ARTIFACT`, which stops them from shipping. A re-seal path removes that stop. Ship B2 first, or with A1.
2. **Every "resume after head change" fix can bypass verification.** The seal binds head, tree and base. Any relaxation must be computed by the host and must rerun verification.
3. **Some fixes can invalidate work already in flight.** A policy, review-reference or artifact-schema change makes sealed results or review verdicts of open epics unusable.
4. **Parallel tickets on these scripts will conflict with each other.** The Codex package version and digest are derived from all packaged files.
5. **Several items are narrower than stated, or look already handled** (section 4). Fixing them as written would add code with no effect.

## 2. Per-group risk analysis

### A. Sealed result bound to one head

Facts:
- The manifest must equal the live `head`, `head_tree`, `base`, `base_commit` and `policy_hash`, else `STALE_ARTIFACT` (`S/role-artifact.cjs:685-715`) [C3].
- `deliver.md` tells the operator to clean comments, rerun verification, amend and rerun `publish` (`C/deliver.md:1087-1090`) [C5]. The head check above refuses that amended head.
- `S/refusal-hints.cjs` has no `STALE_ARTIFACT` entry [C6].
- A claimless publish accepts a different sealed base only if it comes from a landed parent or leaves a real conflict (`S/deliver-dispatch.cjs:1287-1297`) [C4].
- `sentinel.cjs act --action base-merge` calls `base-merge.cjs --stage reconcile` first and rethrows any other refusal (`S/sentinel.cjs:2379-2386`) [C7]. With a resolved but uncommitted conflict, reconcile reaches `clean()`, which refuses a dirty tree or `MERGE_HEAD` (`S/base-merge.cjs:869-873, 1224-1226`). The resume code exists only in the `merge` stage (`S/base-merge.cjs:1265, 1359-1378`) [C8]. A4's "cannot resume" is confirmed by code-read.
- When a claim can no longer authorize, the unfinished merge is moved to `refs/shipyard/unpublished/<id>` and the worktree is reset (`S/base-merge.cjs:443-480, 539-549`). The work is kept, but nothing reads that ref or `recovery.unpublished_repairs` back [C8, C40].
- Claude repair signing passes no `expectedTree` (`S/claude-delivery-host.cjs:830-848`). Claude executor signing does (`:949-960`) [C27]. A5 is confirmed by code-read.

Failure modes of a fix:

| Change | How it can fail or weaken a gate | Guard to require |
|---|---|---|
| Re-seal after amend | Arbitrary edits get signed under an old executor receipt | Host computes the delta. It accepts only the exact output of the comment cleaner. It reruns verification and records both heads. |
| Accept a moved base | Publishes a tree no executor or verifier saw. ADR-039 rejected this for the same reason. | Reuse the existing retire-and-rerun path (ADR-039, present in `S/epic-runtime.cjs` and `S/epic-admission.cjs` [C39]). Accept the cost of one executor run. |
| Let sentinel resume a conflict | The resume path checks scope and `git diff --cached --check`; the push gates are scope, comment policy and signature (`S/base-merge.cjs:1277-1294, 1359-1378`). No plan verification runs before the push. | Run plan verification on the resolved tree before push, or state that CI is the only check. |
| Keep a discarded fix round | Stale edits get replayed onto a new base and silently drop base changes | Treat the kept ref as input to a new run, never as a publishable result. |
| Regenerate `package-build.json` and `plugin.json` on conflict | "Take the base" on a generated file leaves a digest that does not match the merged sources | Regenerate with the packaging script, then run the generator test. Never pick a side. |
| Add `expectedTree` to repair signing (A5) | Low. Verification that legitimately touches scoped files already fails the tree check. | Add a test for a change between verify and sign. |

The A2 wording "after review fixes on the parent" matches the refusal at `S/deliver-dispatch.cjs:1294-1296` when the parent has not landed. This was not reproduced.

A related unattended hazard: a raw push orphans the repair claim (A4). Any new resume command must be idempotent after a crash between push and settle. The `push_started` receipt flag exists for this (`S/base-merge.cjs:483-486, 1244-1258`).

### B. Comment policy

Facts:
- The scanner tracks only block-comment and quote state. It has no heredoc state (`S/comment-policy.cjs:179-319`). In `hash` languages, `#` at column 0 or after whitespace starts a comment (`:225-229`) [C9].
- Such a whole-line "comment" is `cleanable` (`:300-306`), and `clean --apply` deletes cleanable lines from the file (`:733-756`) [C9].
- The Claude executor prompt states the policy (`plugins/delivery-pipeline/workflows/executors.mjs:351`), and so does the repair prompt (`workflows/fix-round.mjs:382`). No such sentence was found in the Codex hosts [C31, C32].

Risks:
- **High:** heredoc content (Markdown, YAML, config written by a script) is silently removed. The same scanner serves YAML block scalars and multi-line strings in other `hash` formats. Those cases were not checked.
- A heredoc-aware parser can get the terminator wrong (`<<-`, quoted tags, several heredocs on one line, `$(( 1 << n ))`, `<<<`). A wrong terminator hides every later real comment, so the gate passes less than it states. Prefer a fail-closed result: treat heredoc bodies as non-comment only when the terminator is found, and never let `clean` delete inside an ambiguous region.
- Telling the Codex executor the policy changes its prompt. It does not replace the publish gate.

### C. Verification and sandbox

Facts:
- `admit()` gives a `host` profile only on an exact argv match. Any other command silently gets `sandbox` (`S/host-verification.cjs:189-205`) [C10]. C1's mechanism is confirmed by code-read.
- Gate 2 runs `inspectPlan` on every unmerged ticket of every graph (`S/validate-graph.cjs:453-467`) [C28].
- After a sandboxed command changes the tree, only declared (in-scope) paths are restored (`S/host-verification.cjs:539-563, 638-640`). `scopedTree` then refuses out-of-scope paths (`S/delivery-commit-finalizer.cjs:490-493`) [C10, C26].
- The verification runner denies the host state root, `~/.gnupg`, `~/.ssh` and `SSH_AUTH_SOCK`, and passes only `PATH`, `LANG`, `LC_ALL` (`S/host-verification.cjs:582-590`). The evidence HMAC key lives under that state root (`:684-694`) [C10].
- A failure excerpt exists and both delivery hosts consume it (`S/host-verification.cjs:747-776`, `S/claude-delivery-host.cjs:176`, `S/codex-delivery-host.cjs:4240`) [C38].
- Phase 59 live evidence recorded cache entries failing host verification on both runtimes (`docs/audits/phase59/acceptance.md:113`). ADR-042 R-8 widened verifier writes afterwards. I found no rerun of those entries [C33].

Risks:
- **C1, over-refusal:** "refuse every unmatched command" would break every project with no or partial `verification_commands`, because `sandbox` is the normal default. Limit the refusal to a near-miss of a `host` entry (a strict prefix or extension of its argv).
- **C1, retroactivity:** a new Gate 2 rule applies at once to approved, unmerged plans in all target repositories, and can stop a phase mid-run. ADR-042 R-7 is the precedent: apply new rules only to phases with no delivered ticket.
- **C2:** removing out-of-scope files after verification can destroy real executor output that a scope extension would have admitted. Move aside only files that appeared during the command. `moveAside` already keeps content (`S/host-verification.cjs:499-504`). Ignored files are invisible to the tree check.
- **C3, signing agent:** giving model-run tests the agent socket lets them sign commits. Do not grant it.
- **C3, state directory:** granting read of the state root exposes `hmac.key`, so a verification command could forge passing evidence. A test that needs host state must use a temporary state directory or run under a `host` profile.
- **C3, caches and ports:** `PROBLEM.md` excludes default widening. Only the existing per-repository opt-in grant fits. A writable shared cache lets one ticket poison another, so keep cache grants read-only.
- **C4:** stripping inherited variables can remove safety settings. `base-merge.cjs` injects `GIT_CONFIG_PARAMETERS` guards (`S/base-merge.cjs:75-77, 698-699`), and signing uses `SSH_AUTH_SOCK`/`GNUPGHOME`. Strip at the test-launch boundary only, not in the host process.
- **C5:** automatically adding dependent tests or verification commands to plans widens what the executor runs and what `files_modified` covers. That can create new file-ownership overlaps that Gate 2 rejects.

### D. Transient provider errors

Facts (`S/codex-runtime-host.cjs`) [C16, C25]:
- A nonzero exit gives `RUNTIME_UNAVAILABLE` (`:1759-1762`).
- With exit 0, a stream with no completed turn gives `RUNTIME_EVIDENCE_MISSING` (`:282`).
- A completed turn that also has an `error` or `turn.failed` record gives `RUNTIME_EVIDENCE_INVALID` with the provider message (`:275-283`).

So the reported `RUNTIME_EVIDENCE_INVALID` suggests a completed turn plus an error record. This is an inference; the real stream shape is unknown.

Risks:
- Retrying by error code would also retry real evidence tampering, which shares that code. That weakens a fail-closed check.
- Matching the provider's message text breaks silently when the wording changes.
- If the turn completed, a retry may discard a finished answer and repeat its side effects.
- Researcher, planner and executor launches are `workspace-write` (`S/codex-decompose-host.cjs:33-34` [C21]). A retry over partial writes can end in `FOREIGN_EDIT` or double edits.
- A retry needs a new dispatch id and reservation. Backoff must renew run and writer leases.
- Unbounded retries burn subscription quota overnight. Provider switching is out of scope, so use a small fixed cap and then stop with a clear reason.

### E. Planning gate

Facts:
- `pass` may carry only `info` findings. `issues_found` needs at least one finding of any severity (`S/checker-result.cjs:39-48`) [C19].
- `issues_found` starts a revision cycle, at most 3, then BLOCK for a human (`C/decompose.md:510-532`) [C20].

Risks:
- Accepting info-only `issues_found` as `pass` relies on a severity the model chose itself. A real blocker labelled `info` passes. Keep the raw verdict in the sealed report and print the findings.
- `warning` findings must keep blocking, or the gate passes less than it states.
- If the revision cycle is what runs today, check whether info-only results actually converge after one round before changing the contract.
- Fixing "GSD tools denied" by widening checker tools can break its read-only contract (`FOREIGN_EDIT`). The names of the missing tools are unknown.

### F. Multi-repository phases

Facts:
- The Claude runtime host launches with `--restricted --setting-sources ''`, `blockReadsOutsideWorkingDirectories: true` and no additional directory (`S/claude-runtime-host.cjs:823-868`) [C18].
- A precedent exists: review roles add `permissions.additionalDirectories` with `Edit`/`Write` deny and sandbox `denyWrite` (`S/claude-role-host.cjs:1359-1376`) [C41].
- `pipeline.repos["<slug>"]` already maps a repository to an absolute checkout path (`S/repo-resolve.cjs:745-753`) [C41].

Risks:
- **Secrets:** pointing a read root at a live checkout exposes ignored and untracked files (`.env`, credentials, `.git/config`) to the model and the provider. Materialise the pinned ref into a temporary directory and grant only that.
- **Pinned ref:** reading the live checkout breaks "record the SHA", because content can differ from the SHA.
- **Write leak:** the planner has `Write`/`Edit`. An added directory without explicit deny rules may be writable. Whether it is depends on Claude Code behaviour that I did not verify.
- **Trust of the declaration:** the second repository must come from operator config, not from model-written plan frontmatter. Otherwise a plan can name a path to read.
- **Codex parity:** I did not verify what a Codex decomposition sandbox can already read. The risk there may be "not told" rather than "cannot read".
- Temporary checkouts need cleanup after crashes, and large repositories can raise the context cost.
- "Report a missing declaration before any launch" needs a way to know a second repository is needed before the planner has written `delivery.repo`. That source is undefined.

### G. Sentinel role

Facts: the main loop already serves sentinel duty when no background host exists (`C/deliver.md:210-213`). ADR-042 put sentinel network access out of scope (`ADR-042:57`) [C2, C34].

Risks:
- **Give access:** a model role gets network, state directories and the authority to merge. This is the widest security change in the list and reopens ADR-042.
- **Remove the path:** `pr-sentinel` is part of the model policy (packet `policy.content`). Changing the policy changes `POLICY_HASH` (`S/model-policy-internal.cjs:313-315`). Sealed review coverage is refused when the receipt's hash differs from the live one (`S/role-artifact.cjs:1924-1927`) [C35, C36]. In-flight epics would lose that coverage. `guard` claims are also used by epic admission and base repair (`S/base-merge.cjs:241-243`).
- Lower-risk third path: keep the policy entry and stop offering the launch.

### H. Planning state

- **H1:** a requirement is `Pending` only when no evidence is found for its mapped phase (`S/gsd-sync.cjs:758-771`). A passed phase yields `Complete` [C37]. Forcing `Complete` elsewhere would overstate delivery. The mapping or evidence lookup has to be reproduced first.
- **H2:** the blocker string exists (`S/gsd-sync.cjs:641-645`) [C23]. Auto-running a scoped sync could write observations from a partial view.
- **H3:** preflight already tolerates unstaged `.planning/` changes that equal the sync's own output (`S/sentinel-preflight.cjs:189-222`) [C22]. The failing case is unknown. Widening the tolerance would let hand edits be discarded by `restoreProjection` (`:199-206`).
- **H4:** `validate-graph.cjs` exits on errors before writing `tickets.json`, so the old graph stays (`:747-752, 876`) [C29]. Confirmed by code-read. Deleting or poisoning it would stop an unrelated running delivery. Prefer detecting that plan digests differ from the graph.
- **H5:** never reproduced, not checked. Recording "closed: not reproduced" is a valid outcome.

### I. Review results

| Item | Code evidence | Risk of the fix |
|---|---|---|
| I1 | `fitFindings` returns everything when there is no *new* unmet criterion, so carried ones plus warnings can exceed 128 and refuse (`S/code-review-core.cjs:279, 530-532`) [C13] | More displaced warnings with I2 open means findings vanish unseen. Do I2 in the same change. Never drop blockers. |
| I2 | `warnings_dropped` has one occurrence, the writer (`:552`) [C42] | Low. Adds text to a bounded comment. |
| I3 | `acceptanceSweep` ignores the PR base (`S/claude-role-host.cjs:571-576`), while code review skips a non-integration base (`:606-608`) [C14]. No sweep narrowing was found in the Codex hosts [C43] | Needs a live PR lookup at integrator time. On any doubt use `full`. In `report` mode nothing is held and the sweep is still narrowed (ADR-042 R-4); that is an operator decision. |
| I4 | A carried criterion is re-added when nothing is judged, and a claimed `pass` then mismatches (`S/code-review-core.cjs:516-517, 546-549`) [C13] | Let the host override only toward the stricter verdict. |
| I5 | Not checked | Including plan bodies can overflow the token ceiling. Refuse before the launch instead. |
| I6 | Codex arch review treats unmatched ids inside code spans as unresolved and fails on others (`S/codex-arch-review-context.cjs:749-765`) [C30] | Relaxing further can drop a truly required record, so the review runs without it. |
| I7 | Not checked | Low. Fix-ticket titles may feed identity matching; check before changing. |
| I8 | See section 4 | Removing `operator` from the record breaks validation of existing records (`S/code-review-core.cjs:87-89`, `S/phase-code-review.cjs:601-603`) [C44]. |
| I9 | Not checked | Longer CI text raises the chance of leaking secrets into prompts. Redact before cutting. |

### J. Shared CI hold and cascade

J1, J2 and J3 were not verified to code level. General risks:
- A second "open repair" rule (J1) should be merged with the first, not added beside it. Two rules can deadlock a phase.
- A false `FAILED` fix (J2) must not turn a real failure into success.
- Host conflict resolution (J3) is model-free today by design (`S/base-merge.cjs:22-38`). Extending it risks discarding a ticket's own work.

### K. Install and release tooling

Facts:
- `install.lock` is a directory made with `mkdir` and removed in `finally`, with no owner record (`scripts/bootstrap-shipyard-plugin.cjs:90-94, 156-158`) [C24]. A killed process leaves it.
- When the registered marketplace differs from `--source`, the installer runs `marketplace remove` before `add` (`scripts/install-shipyard-marketplace.cjs:203-208`) [C45]. That this deletes the source directory is as reported; the deletion happens inside the vendor CLI and was not verified.

Risks:
- Age-based lock reclaim can steal a live lock: host setup alone may take 10 minutes (`bootstrap-shipyard-plugin.cjs:136`). Parallel sessions are expected. Reclaim only on a proven dead owner.
- A K2 guard must compare real paths, including symlinks and "source inside the marketplace clone". The loss cannot be undone for local uncommitted work.
- K3 (pair evidence only reported by CI) was not verified.

### L. Tests

- L1 and L2 were not run. No flake claim is verified.
- Widening timeouts or retrying tests can hide real races. Several listed tests cover leases, locks and concurrent publish, where intermittent failure may be a product defect.
- L2 depends on the environment (`codex` on `PATH`). This repository delivers itself, so L2 can stop this INV's own verification. Check `verification_commands` before decomposition.

### M. Hygiene

- M1: ADR-042 excluded removing duplicated helpers and the second Codex verification runner (`ADR-042:56`). Merging helpers with different error policies changes behaviour in one runtime. Deleting `unpublished_repairs` removes the only durable pointer to kept work (see A).
- M2: copying constraints into every plan changes plan digests. Apply to new phases only.

## 3. Cross-cutting rollout, integration and organisation risks

| Risk | Severity | Evidence | Mitigation |
|---|---|---|---|
| Tickets that change packaged files conflict on `plugin.json` and `package-build.json` | high | Version is `<v>+codex.<sourceDigest>` (`scripts/package-shipyard-codex.cjs:55-67`) [C46] | Serialise such tickets, or fix A4 regeneration first |
| Generated mirror under `plugins/shipyard/host/` drifts | medium | Comment policy refuses a mirror that differs from its source (`S/comment-policy.cjs:548-563`) | Declare mirror paths in `files_modified` |
| Editing a review reference re-owes sealed verdicts of open epics | medium | `ADR-042:47`; `S/role-artifact.cjs:3177-3178` [C36] | Batch reference edits into one release |
| Policy edit invalidates sealed coverage | high | See G | Avoid policy edits in this INV unless required |
| New record fields are refused by exact-key validators, or old records by new code | medium | `S/phase-code-review.cjs:601-603`; `S/code-review-core.cjs:87-89` [C44] | Read old shapes; add fields only as optional |
| Self-hosting: the conveyor delivering these fixes runs the installed older scripts and hits the same defects | medium | Inference from A, B and C | Expect manual repairs during this delivery, or order A/B/C first and release between phases |
| Two runtimes diverge | medium | B1, I3 and A5 already differ between Claude and Codex | Require a test per runtime for each shared behaviour |
| Scope size: about 40 items in one INV | medium | `RESEARCH-CONTRACT.md` A1-M2 | Phase by Must groups; record an explicit outcome for unverified items |
| Must split not confirmed, no architecture level chosen | medium | `PROBLEM.md` "Proposed split"; `DECISIONS.md` is empty | Operator decision at Gate 1 |

## 4. Items the code does not fully bear out

| Item | Finding | Residual |
|---|---|---|
| I8 | The public status and comment line omits the operator (`S/phase-code-review.cjs:318-326, 442`). The name was removed in `f3d3d39cd` (T-59-01); `git tag --contains` lists v1.5.0, v1.6.0, v1.7.0 [C11, C47, C48] | The reviewer model receives `review_extension.operator` (`S/code-review-core.cjs:639, 835`) and could repeat it in published findings. Not observed. ADR-035 R-7 (`:32`) still says `extended by <operator>`. |
| B1 | Claude prompts already state the policy | Codex executor only |
| C1 (output not shown) | A redacted excerpt is produced and consumed by both hosts | Whether the operator sees it is unverified |
| H3 | Intact projection drift is already tolerated | An unidentified non-intact or staged case |
| I6 | Codex already tolerates ids in code spans | Plain-text example ids; Claude path not fully read |
| C3 (partly) | ADR-042 R-8 changed verifier writes after the phase 59 record | Phase 59 entries need a rerun before being reopened |

## 5. RISKS.md draft

## A head-change resume path signs work that was never verified
severity: high
mitigation: host computes the delta, accepts only mechanical changes, reruns verification, records old and new head; a moved base goes to retire-and-rerun.

## Comment cleanup deletes heredoc content and A1 then lets it publish
severity: high
mitigation: fix B2 before or with A1; `clean` never deletes inside an unresolved heredoc.

## A sandbox fix hands model-run code the signing agent or the evidence key
severity: high
mitigation: keep the deny list; only the existing per-repository opt-in grant; host state tests use a temporary directory.

## A second read root leaks ignored secrets or becomes writable
severity: high
mitigation: materialise the pinned ref into a temporary directory, deny Edit, Write and sandbox writes, take the path from operator config.

## A transient-error retry also retries evidence failures or partial writes
severity: medium
mitigation: classify on a narrow provider signal, cap attempts, require a clean tree, use a new dispatch id.

## A new Gate 2 rule stops approved phases mid-run
severity: medium
mitigation: apply only to phases with no delivered ticket; refuse only near-misses of host entries.

## Gate relaxations pass less than they state (E1, I1, I4)
severity: medium
mitigation: keep warnings blocking, show dropped counts, override verdicts only toward stricter.

## Policy or review-reference edits invalidate sealed results of open epics
severity: high
mitigation: avoid policy edits; batch reference edits; release between phases.

## Delivery tickets conflict on generated package files
severity: high
mitigation: serialise tickets that change packaged files, or deliver regeneration-on-conflict first.

## Removing the sentinel path breaks guard claims or policy identity
severity: medium
mitigation: keep the policy entry; stop offering the launch; test guard-based base repair.

## A stale install lock or a wrong reclaim blocks or corrupts setup
severity: medium
mitigation: record the owner and reclaim only when it is provably dead; refuse a `--source` inside the marketplace clone.

## 6. OPEN-QUESTIONS.md draft

- [ ] Is the proposed Must split (groups A, D, E, G; B, C; F; I3, I8) confirmed, and are Nice-to-have items fixed or closed? — owner: operator
- [ ] Which architecture level (minimal, balanced, full)? — owner: operator
- [ ] G1: give the sentinel role access, remove the path, or stop offering it and keep the policy entry? — owner: operator
- [ ] Is CI an acceptable only check for a host-resumed conflict resolution (A4), or must plan verification run before push? — owner: operator
- [ ] May a new head be re-sealed after a comment-only change, and who may trigger it? — owner: operator
- [ ] Should `report` mode keep the full integrator sweep (I3)? — owner: operator
- [ ] Is I8 closed as already fixed, or was the name seen on a release or a model-written finding this research did not identify? Which PR text showed it? — owner: operator
- [ ] Which Shipyard version produced the H3, C3 and I-group observations? — owner: operator
- [ ] Does `clean --apply` delete `##` lines inside a shell heredoc? (`/gsd-spike "comment-policy clean on a heredoc with markdown headings"`) — owner: spike
- [ ] What exit code and records does Codex emit for "Selected model is at capacity", for CLI and native child launches? (`/gsd-spike "capture the Codex capacity error stream shape"`) — owner: spike
- [ ] With `--restricted` and `additionalDirectories`, can a `dontAsk` planner `Write` into the added directory? (`/gsd-spike "Claude read-only second root"`) — owner: spike
- [ ] What can a Codex decomposition sandbox already read outside the launch repository? — owner: spike
- [ ] How is a needed second repository known before any launch (F1)? — owner: operator
- [ ] Which GSD tools is the plan checker denied or unable to find (E1)? — owner: operator (run logs)
- [ ] Do info-only checker results converge within the 3 revision cycles today? — owner: maintainer (checker archives)
- [ ] Do the phase 59 cache entries pass after ADR-042 R-8? — owner: maintainer
- [ ] Why was a requirement `Pending` after a passed phase (H1): mapping, evidence file or sync never run? — owner: system-state research
- [ ] Are A2, A3 (fix-round path), H5, I5, I7, I9, J1-J3, K3 and M2 borne out by code? This line did not verify them. — owner: system-state research
- [ ] Which L1 and L2 failures are product races and which are test defects? — owner: maintainer (repeat runs outside this read-only research)
- [ ] Does any open epic in a target repository depend on current artifact, review or graph shapes at upgrade time? — owner: operator

## 7. Command table

All ran at revision `55d8c89ae` in the worktree. "Read a:b" is the Read tool on those lines. "Grep p @ f" is the Grep tool.

| ID | Command | Relevant output |
|---|---|---|
| C1 | `Bash: git rev-parse HEAD && git status --short && ls ...` | HEAD `55d8c89ae...`; only INV-028 untracked; exit 1 (missing dirs) |
| C2 | Read `ADR-042` (whole), `ADR-039` (whole) | R-1 to R-19, out of scope; ADR-039 D-1 to D-6 |
| C3 | Read `S/role-artifact.cjs` 660-840; Grep `STALE_ARTIFACT` @ `plugins/delivery-pipeline` | identity field comparison; refusal sites |
| C4 | Read `S/deliver-dispatch.cjs` 1255-1324 | `bindSealedBase` |
| C5 | Read `C/deliver.md` 1040-1119 | publish and comment-clean steps |
| C6 | Read `S/refusal-hints.cjs` 1-90; Grep `STALE_ARTIFACT` @ same | no matches |
| C7 | Read `S/sentinel.cjs` 2355-2614 | `repairChild`, `act` |
| C8 | Read `S/base-merge.cjs` (whole) | stages, resume, keep-unpublished |
| C9 | Read `S/comment-policy.cjs` (whole) | scanner, cleanup |
| C10 | Read `S/host-verification.cjs` (whole) | admit, run, deny list, evidence |
| C11 | Read `S/phase-code-review.cjs` 310-339, 425-454, 668-697 | extension line, comment, extend |
| C13 | Read `S/code-review-core.cjs` 245-297, 422-556 | fitFindings, normalizeResult |
| C14 | Read `S/claude-role-host.cjs` 316-335, 562-621, 736-825 | sweep, ADR naming |
| C16 | Read `S/codex-runtime-host.cjs` 250-289, 1750-1779; Grep `RUNTIME_EVIDENCE_INVALID\|...` @ same | error classification |
| C18 | Read `S/claude-runtime-host.cjs` 400-421, 770-909 | launch args and settings |
| C19 | Read `S/checker-result.cjs` (whole) | verdict rules |
| C20 | Read `C/decompose.md` 296-535 | checker gate and revision loop |
| C21 | Grep sandbox patterns @ `S/codex-decompose-host.cjs` | lines 33-35 |
| C22 | Read `S/sentinel-preflight.cjs` 186-228 | projection drift |
| C23 | Grep `no observation\|--check\|...` @ `S/gsd-sync.cjs` | line 641 |
| C24 | Read `scripts/bootstrap-shipyard-plugin.cjs` 80-159 | lock handling |
| C25 | Grep `parseCodexStream\(\|exit\.code\|...` @ `S/codex-runtime-host.cjs` | lines 253, 1759 |
| C26 | Read `S/delivery-commit-finalizer.cjs` 255-329, 470-499 | scope and tree checks |
| C27 | Read `S/claude-delivery-host.cjs` 830-854, 925-1025 | signing calls |
| C28 | Read `S/validate-graph.cjs` 445-479 | Gate 2 verification check |
| C29 | Read `S/validate-graph.cjs` 740-753; Grep `writeFileSync\|process\.exit` @ same | exit before write |
| C30 | Read `S/codex-arch-review-context.cjs` 730-769 | missing-record rule |
| C31 | Grep `Keep added code comments\|comment policy\|...` @ scripts, workflows, skills | executor/fix-round lines; none in Codex hosts |
| C32 | Grep `code comments\|...` @ `scripts/`, `capabilities/`, generated agents | no matches |
| C33 | Grep `listen\|cache\|...` @ `docs/audits/phase59/acceptance.md` | lines 3, 88-97, 113 |
| C34 | Grep `sentinel\|network` @ `C/deliver.md` | lines 191-219 |
| C35 | Grep `createHash` @ `S/model-policy*.cjs`; Read `model-policy-internal.cjs` 306-317 | `fingerprintPolicy` |
| C36 | Grep `policy_hash`, `reference_digest` @ `S/role-artifact.cjs`; Read 1912-1931 | hash comparisons |
| C37 | Read `S/gsd-sync.cjs` 596-623, 756-775 | phase status, requirement rows |
| C38 | Grep `failureExcerpt` @ `S/` | both delivery hosts |
| C39 | Grep `retired_attempts\|retiredAttemptVersion` @ `S/` | `epic-runtime.cjs`, `epic-admission.cjs` |
| C40 | Grep `unpublished_repairs\|refs/shipyard/unpublished` @ `plugins/delivery-pipeline` | only `base-merge.cjs:57, 510` |
| C41 | Grep `additionalDirectories\|--add-dir` @ `S/`; Read `claude-role-host.cjs` 1345-1384; Grep `pipeline\.repos` @ `repo-resolve.cjs` | precedent; repo path map |
| C42 | Grep `warnings_dropped` @ `plugins/delivery-pipeline` | one match, `code-review-core.cjs:552` |
| C43 | Grep `cross-ticket\|acceptance_sweep` @ `S/` | only `claude-role-host.cjs` |
| C44 | Grep `operator` @ four review scripts | record validators |
| C45 | Read `scripts/install-shipyard-marketplace.cjs` 118-305 | remove-then-add |
| C46 | Grep `\+codex\.\|package-build\.json\|digest` @ `scripts/*package*` | lines 55-67 |
| C47 | `Bash: git log --oneline -S'the operator name never reaches a public surface' ...`; `git show f3d3d39cd -U1 ...` | name removed from public line |
| C48 | `Bash: git log -1 f3d3d39cd; git tag --contains f3d3d39cd` | 2026-12-27; v1.5.0, v1.6.0, v1.7.0 |

ADR-035 line 32 was read through Grep `operator name|extended by|...`.
