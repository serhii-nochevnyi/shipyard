# INV-027, research line 4: risks and unknowns

- Source revision: `83e5a7e106df8b2b4fce320911b68a4e4a254510` [C1]
- PROBLEM.md sha256 `3f2218cb…1101d2`, matches the dispatch [C1]
- Selection: claude-sonnet-5-6 / xhigh. Policy signals, as given: `{}`
- `$S` = `plugins/delivery-pipeline/scripts`
- Status words: **verified** = read in code or produced by a command; **inferred** = follows from the code but was not reproduced; **assumption** = not checked, next check named.
- No unit test, delivery, live round or external review was run. No product file was changed.

No architecture level is recommended here. "Mitigation" means what a chosen option has to carry so that the risk does not land.

## 0. The five risks that matter most

1. A per-criterion gate can be impossible to satisfy, and the current round rules give no clean exit (R1, R2).
2. A missing requirement has no line to cite, and today an uncited BLOCKER becomes a WARNING, so the review passes (R3).
3. Making the verifier worktree writable lets a command change what later commands verify, without the tree digest noticing (R10, R11).
4. Longer verification collides with the 30-minute run lease, because verification blocks the process that renews it (R16).
5. Any edit of the code-review reference retires every sealed verdict. A recorded-disagreement file then makes the next review refuse to launch (R8).

---

# Part 1. RISKS.md draft

## A. Review gate

## R1. A per-criterion gate that can never be satisfied
severity: high
mitigation: Define which criteria the static epic review can judge. Route the others (command outcome, fail-before-change, live host, ticket-scoped negative) to `not verifiable` or to host verification evidence, never to `not met` by default. Measure the rule against existing plans before it blocks.

- The reviewer is read-only and runs only read-only git commands; tests that were not run are explicitly not a limitation (`$S/code-review-core.cjs`, `COMPLETENESS_RULE`, `readGit`; `plugins/delivery-pipeline/references/code-review.md`, step 5). verified [C4]
- Phase 58 has 285 parsed criteria: 174 quote a command and 53 require an assertion to fail before the edit. Neither can be shown by a diff. verified count, heuristic classification [C6]
- Some criteria are about one ticket's diff ("Only the three declared files change", "No other script changes"). The review sees the epic diff, where other tickets changed other files, so a literal reading is always `not met`. verified examples, inferred effect [C7]
- Portion reviews run before all tickets are merged (`$S/code-review-core.cjs` `finalSet`, `roundLookup({portion:true})`). A gate applied to them demands verdicts on code that does not exist yet. inferred [C4]

## R2. No exit from a wrong or impossible `not met`, or from a missing verdict
severity: high
mitigation: Give the operator a per-criterion exit that is recorded, scoped to one epic and survives rounds. Decide whether a missing verdict makes the review `incomplete` or refuses the answer, and give it a bounded retry of its own.

- Two `incomplete` reviews of one head stop all further review of that head (`INCOMPLETE_BOUND = 2`, `$S/code-review-core.cjs:11,484`). verified [C4]
- Three spent rounds go to a human; extensions stop at five, finals at eight (`plugins/delivery-pipeline/commands/deliver.md:1910-1922`). verified [C8]
- `report` mode does not release readiness for an incomplete review: `evaluateGate` still needs `review_completeness === 'complete'` (`$S/phase-code-review.cjs:239-245`). The remaining exits are a new head (which resets the two-incomplete count, not the lineage bounds) or a manual merge in GitHub, and `report` applies to the whole project. verified [C9]
- A recorded disagreement can only target a source line: entry keys are `path, line_text, occurrence, reason, recorded_by` (`$S/code-review-core.cjs`, `parseDisagreements`). A criterion verdict has no such key, so it cannot be disputed. verified [C4]
- `runParts` retries only a part-format refusal; the final reviewer is never retried (`$S/code-review-core.cjs`, `runParts`). One omitted criterion in the final answer can cost the whole review. verified code, inferred effect [C4]

## R3. A lost requirement passes because it has no line to cite
severity: high
mitigation: Let the criterion verdict block on its own, not only through a finding. If `not met` must produce a fix ticket, do not require `path` and `line` for absence.

- A BLOCKER without `file`, `line`, `failure_scenario` or a complete `fix_ticket` is demoted to WARNING (`$S/code-review-core.cjs:342-343`). The verdict is `pass` when nothing blocks (`:408`). verified [C4]
- A requirement lost at decomposition is absent code. An implementation that maps `not met` onto ordinary findings therefore passes exactly the case the Must names. inferred
- Automatic repair reads only blocking BLOCKERs (`$S/phase-code-review.cjs`, `fixTickets`), so a `not met` with no fix ticket stops the unattended run. verified code [C9]

## R4. Vacuous pass: the host does not know all the criteria
severity: high
mitigation: Refuse at Gate 2 a plan whose criteria section parses to nothing or only to a generic line, and criteria written in a shape the parser drops. The same parser must define the list the host checks.

- "No criterion without a verdict" can only check what `planAcceptanceCriteria` returns: list items under `## Acceptance criteria` plus `<success_criteria>` blocks (`$S/frontmatter.cjs:322-337`). verified [C10]
- Probe: items below a `###` subheading are dropped; prose and table criteria return `[]`; criteria written in `## Goal` are not seen. verified [C11]
- `59-15-PLAN.md` has one generic criterion while its real criteria sit in `Goal`. verified [C12]
- Gate 2 code does not mention acceptance criteria (no match in `$S/validate-graph.cjs`). verified [C13]
- On the Codex path the plan body is inlined only when the list is empty, so a generic one-line list suppresses it (`$S/codex-code-review-context.cjs:181`). The Claude `plan_acceptance` never inlines it (`$S/claude-role-host.cjs:634`). verified [C14]
- Large packets: criteria lists stay in `role_context`, but text that exists only in an omitted plan body depends on the reviewer reading the file. verified [C14]

## R5. The generic criterion of repair tickets loops the repair
severity: high
mitigation: Replace the template criterion with one built from the finding, or exempt host-generated criteria, before the gate blocks.

- Every admitted repair plan carries "Every file listed in Scope is changed as the Goal describes, and no other file is changed." (`$S/phase-repair.cjs:443`). The plan joins the same phase membership. verified [C15]
- Judged against the epic diff, "no other file is changed" is false. A `not met` creates another repair ticket with the same sentence, until the round cap stops the run. inferred

## R6. Criterion verdicts do not fit the current bounds, or are dropped silently
severity: high
mitigation: Give criteria stable ids, bound the evidence per criterion, split judgment by ticket or part with a host-side merge, and add the field to every projection. Include it in the `runParts` size preflight.

- Bounds: part result 32 KiB, final result 128 KiB, evidence 96 KiB, lists of 128 (`$S/code-review-core.cjs:13,15,395`; reference "Output"). verified [C4]
- Phase 58 has 285 criteria with 41,591 bytes of text; phase 50 has 164 with 50,419 bytes. More than 128 entries or a long echo of criterion text exceeds these bounds. verified count, inferred effect [C6]
- A part normalizer rebuilds the object from a fixed key list, so a new per-criterion field from a part reviewer is discarded (`$S/code-review-core.cjs:237`). `priorCodeReviewVerdicts` and `codeReviewManifestFields` also keep fixed lists (`$S/role-artifact.cjs`). verified [C16]
- Parts are cut by directory, not by ticket (`pathGroups`), so no single part may see all the code of one criterion. verified [C4]

## R7. Delta rounds give a stale `met` or an impossible demand
severity: high
mitigation: State when a `met` expires (the delta touches the ticket's files), and re-judge only those. Seal the verdicts with the lineage so a replay can rebuild them.

- Later rounds review the fix delta; only findings are carried (`$S/code-review-core.cjs`, `nextRound`, `carryPriorFindings`). verified [C4]
- Carrying `met` forward lets a fix break it unnoticed (wrong pass). Requiring a fresh verdict for every criterion on a delta forces a full read, and anything unread makes the review incomplete (R2). inferred

## R8. Shipping the gate retires verdicts, resets rounds and can block the next launch
severity: high
mitigation: Release the reference edit once. Make disagreement entries tolerate an empty prior set, or state the manual step in the release notes and accept that it breaks the autonomy Must for that upgrade.

- A verdict sealed under another reference digest is skipped (`$S/role-artifact.cjs:3360`). ADR-035 R-8 accepted such a reset once. verified [C17]
- Skipped verdicts no longer count, so spent rounds return to zero and the next review is full. inferred from `countableVerdicts` / `roundLookup` [C4]
- With no countable verdict the prior findings are empty, and any entry in `code-review-disagreements.json` then fails with `DISPOSITION_TARGET_UNKNOWN`. Probe output reproduced this on the core function; both runtimes pass the empty set (`$S/claude-role-host.cjs:609-614`, `$S/codex-code-review-context.cjs`). verified [C18]

## R9. The host can check that a verdict exists, not that it is true
severity: medium
mitigation: Require a resolvable citation for `met` where code exists, and define the evidence for negative criteria separately. Otherwise state that the gate proves coverage of criteria, not correctness.

- The only mechanical evidence check today is `resolveCitation` (file, line, quoted text). verified [C4]
- Requiring a citation for every `met` makes negative criteria ("never", "no") unsatisfiable; not requiring it allows a rubber stamp. A heuristic match finds 91 such criteria in phases 54, 58 and 59. heuristic [C7]
- If `not verifiable` never blocks, it is the cheapest answer for a doubtful criterion, and the live-check list can reach hundreds of rows that nobody reads. inferred

## R9a. Flows with no phase code review have no gate
severity: medium
mitigation: Decide whether the Must covers them. Do not remove the integrator sweep for single-ticket criteria until every delivery path reaches the code review.

- Code review refuses ticket PRs and epics that do not target the integration branch (`$S/phase-code-review.cjs:100-101`, `skipped-by-target` in both hosts). verified [C9]
- The integrator sweep is today the only other per-criterion check and the only one that may spot-run ticket commands (`plugins/delivery-pipeline/references/integrator.md`, step 3). verified [C19]

## R9b. Story criteria reach plans as unchecked, untrusted or unavailable text
severity: medium
mitigation: Snapshot story criteria once, with source and digest, at intake; treat the text as data; fail closed with a named reason when a story cannot be read.

- Decompose uses Jira keys only to map and export; it never reads story criteria (`plugins/delivery-pipeline/commands/decompose.md`, Step 5). verified [C20]
- A link written only in planner prose can still be paraphrased or dropped; a host check needs ids that survive decomposition. inferred
- Story text may carry instructions, secrets or personal data into plan files and review packets. assumption; next check: what the intake path stores

## B. Verification and sandbox

## R10. A wider verifier write lets a command change what it verifies
severity: high
mitigation: Do not rely on `tree_before == tree_after` alone. Give each command a fresh writable layer, or allow only named cache directories, and keep scratch files and evidence outside the writable set.

- The tree digest is built from `git status --untracked-files=all`, which omits ignored files; `node_modules/`, `dist/`, `build/` are ignored here (`$S/delivery-commit-finalizer.cjs:99-120,476-504`; `.gitignore`). verified [C21]
- Today's only writable spot is deliberately ignored: `node_modules/.vite-temp` (`$S/host-verification.cjs:280-295`). verified [C22]
- With the worktree writable, command 1 can patch a dependency or a built file that command 2 runs. The code under test is written by the executor, so this needs no outside attacker. inferred
- Conveyor scratch files (`.shipyard-*.md`, the role manifest) are excluded from the digest (`$S/conveyor-scratch.cjs:15`), so a test could rewrite the evidence or PR body. Whether the host has already copied them before verification is **unknown**. verified exclusion [C21]
- Commands of one plan run in sequence in the same tree (`$S/host-verification.cjs:326`). verified [C22]

## R11. A writable `.git` pointer can run code outside the sandbox
severity: high
mitigation: Deny `.git` (file and directory) after any worktree allow rule, on both backends, with a test that a command cannot replace it.

- The macOS profile has no `.git` rule. The pointer is protected only because the whole worktree is read-only (`$S/command-runner.cjs:500-516`, `$S/host-verification.cjs:297-307`). verified [C23]
- The host then runs `git -C <worktree>` unsandboxed with no `core.fsmonitor` or hooks override (`$S/delivery-commit-finalizer.cjs:57-70,476-485`). verified [C21]
- A replaced pointer naming a gitdir whose config sets `core.fsmonitor` would execute on the host. assumption about git behaviour; next check: `/gsd-spike "replace the worktree .git pointer under a writable verifier profile"`

## R12. Writable planning, config or agent settings inside the worktree
severity: medium
mitigation: Keep `.planning/`, `.claude/`, `.codex/` read-only in the verifier even when the rest is writable.

- Verification allow-lists and sandbox grants are read from `.planning/config.json` of the project root; this repository tracks that file (`git ls-files .planning/config.json` prints it), so its worktrees contain a copy. A writable copy can be altered; whether any consumer reads the worktree copy after verification is **unknown** (`$S/codex-delivery-host.cjs:2683,3363` load config from a worktree). verified reads [C24]

## R13. Write access alone does not meet the cache Must
severity: medium
mitigation: Test each acceptance entry under the chosen design, including files left behind.

- A temporary file that is neither ignored nor removed is an out-of-scope path, the digest fails and the command is recorded as failed (`$S/delivery-commit-finalizer.cjs:490-493`). verified [C21]
- Entries 1, 3 and 5 failed at three different places (nested package directory, a test temp directory, a runner cache) (`docs/audits/phase59/acceptance.md`). A list of fixed scratch paths may miss the next repository. verified record [C25]
- ADR-020 and PROBLEM.md rule out default widening. A writable verifier worktree for every repository is a widening; see the open questions. verified text [C26]
- CI runs on Linux and does not exercise the macOS rules (ADR-041, Consequences). A rule that passes CI can still fail or over-permit on macOS. On bwrap the mount order decides which bind wins. verified text [C27]

## R14. The environment item may target the wrong layer, and scrubbing can break runs
severity: medium
mitigation: Name the variable and process that leaked before changing anything.

- Both verifiers already pass only `PATH`, `LANG`, `LC_ALL`, plus `TMPDIR` and `HOME` in the sandbox (`$S/host-verification.cjs:306,335`, `$S/codex-delivery-host.cjs:631`). INV-026 concluded that launch variables reach tests through the executor, not host verification (`.planning/investigations/INV-026-conveyor-defects-sandbox/research/risks.md:153`). verified [C28]
- `PATH` is inherited and also resolves the executables. Removing or rewriting it can make every command unavailable. inferred

## R15. Fixing false `blocked` can turn into self-certification or key exposure
severity: high
mitigation: Allow `committed` with unrun commands only when host verification is configured and runs them. Fix acceptance entry 6 in the test or with a redirected state directory, not by granting the real one.

- The executor is told to return `blocked` when verification cannot be made green (`plugins/delivery-pipeline/workflows/executors.mjs:345`). 59-15 overrode this by a note in the plan. verified [C29]
- With no configured verification the record is `not-configured` (`$S/host-verification.cjs`, `verifyPlan`), so a relaxed executor rule would leave nothing that ran the tests. inferred [C22]
- The real state directory holds host HMAC keys (`verification/hmac.key`, `role-artifact-authority/hmac.key`) and is protected (`$S/executor-sandbox.cjs:105`). Granting it lets an agent forge host evidence. verified paths, inferred attack [C30]

## R16. Longer verification expires the run lease after the commit
severity: high
mitigation: Ship lease renewal (or non-blocking verification) before or with any higher time limit. Keep fencing: a late owner must still be refused if another owner took over.

- Lease TTL is 30 minutes (`$S/run-controller.cjs:21`). Renewal is a `setInterval` (`$S/claude-delivery-host.cjs:1324`, `$S/codex-delivery-host.cjs:5636`). verified [C31]
- Verification uses `spawnSync` in a synchronous loop (`$S/command-runner.cjs:138`, `$S/host-verification.cjs:326-337`), so no timer fires while commands run. verified [C31]
- The first renewal after a block longer than the remaining lease is refused `LEASE_EXPIRED` (`$S/run-controller.cjs:2221`); the host then throws it after the work (`claude-delivery-host.cjs:1335`, `codex-delivery-host.cjs:5691`), after the commit at `claude-delivery-host.cjs:813-815`. inferred; it matches the observed symptom but was not reproduced
- An allow-list entry may set up to 3600 s (`$S/pipeline-config.cjs:527`), and one file of the suite took about 1844 s (research contract, not re-measured), longer than the lease. The sum of all commands counts, not one command. verified limit [C32]

## R17. Two verification runners diverge
severity: medium
mitigation: Apply every verifier change to both paths, or remove the legacy one.

- Codex without a configured allow-list uses its own runner: fixed 10-minute limit, no grant, no tool scratch (`$S/codex-delivery-host.cjs:66,610-634,650-700`). verified [C33]

## C. Autonomy

## R18. Base-merge repair: releasing a claim can merge twice
severity: high
mitigation: Release only when local head, index and remote prove nothing changed. Move every consumer of the base sha in one ticket.

- The base comparison is at `$S/base-merge.cjs:706`, the leftover check at `:522`. Claim settle and reconcile paths are in the same file. ADR-041 deferred this item. verified [C34]
- INV-026 R19 lists other readers of the PR base and the unaudited release paths; this line did not re-audit them. assumption; next check: trace every `controller.settleEffect` and `base.sha` reader
- Removing `AUTO_MERGE` is safe only with no `MERGE_HEAD` and a clean index. inferred

## R19. Publish after parent merge: reordering breaks the artifact binding or weakens the scope gate
severity: high
mitigation: Measure scope against the merged parent tree without moving HEAD, or re-validate after the merge. Do not loosen the scope gate.

- Order today: scope gate, comment policy, artifact validate and read, then base merge (`$S/deliver-dispatch.cjs:651-660`). verified [C35]
- Moving the merge first changes HEAD after the executor's artifact was bound to it. inferred; next check: the head comparison in `role-artifact.cjs validate`

## R20. Projection and branch fixes can rewrite or strand records
severity: medium
mitigation: Never uncheck or rewrite a record that has no newer evidence; freeze the branch of any ticket that has a PR.

- `gsd-sync.cjs` renders REQUIREMENTS from phase evidence (`[x]` only for `passed`) and replaces any generated file whose content differs, including the summaries of all non-leased plans (`:706,1230-1235,1297-1299`). Older phases without `passed` evidence lose their checks, and edits inside a marked file are overwritten. An existing file without the marker is refused (`:1047-1049`), so a fix that drops or changes the marker turns a rewrite into a hard stop. verified [C36]
- A recorded branch is kept only when `delivery-state.json` has `pr_branch`; otherwise it is recomputed from id, title, type and Jira key (`$S/validate-graph.cjs:95-110`). Recording a Jira key or losing state renames a delivered branch. verified code, inferred trigger [C37]

## R21. Repair plans copy commands that do not fit, and filtering them can hold a ticket
severity: medium
mitigation: Derive commands from the repaired files; decide what happens when none match.

- A repair plan copies all verification bullets of every owner of its files (`$S/phase-repair.cjs:487`). verified [C15]
- A plan with no commands while an allow-list exists is a non-retryable HOLD (`$S/host-verification.cjs`, `assignPlan`). verified [C22]

## R22. Opening GitHub access to the sentinel role
severity: medium
mitigation: Prefer host-collected data in the packet over network access for a role that reads PR text.

- The Claude launch adds network domains only for non-read-only launches with extensions and blocks reads outside the working directories (`$S/claude-runtime-host.cjs:812-838`). PR comments are untrusted input, and default widening is out of scope. verified settings, inferred risk [C38]

## D. Security

## R23. Redaction fixes: slow or over-broad patterns, and an open-ended target
severity: medium
mitigation: Freeze the list of shapes as the test list. Keep the 1 MiB linear-time test and add "must stay unchanged" cases.

- The patterns must stay linear on untrusted text (`$S/command-runner.cjs`, `redact`). Escaped JSON and `rawHeaders` pairs are nested structures that single regexes handle badly. verified contract [C23]
- Over-redaction damages the only failure excerpt the repair executor gets (`$S/host-verification.cjs`, `failureExcerpt`). verified consumer [C22]
- "Closed" can only mean the named shapes; the Must says no more. New shapes will exist.

## R24. Protecting the kept store changes pinned launch arguments
severity: low
mitigation: Change the three Codex launch paths and their receipt checks together, between runs.

- Codex permission arguments are built once and compared exactly by the receipt check (`$S/executor-sandbox.cjs`, `codexPermissionArgs`); tests pin denied-path lists (59-15 Scope note). Runs in flight across an upgrade may be refused. verified text, inferred effect [C12][C39]
- On Claude the store is denied to Bash but has no Read/Edit/Write rule; reads outside working directories are already blocked (`INTEGRATION.md` I1). Low residual risk. verified [C40]

## R25. Cloud-managed policy: refuse-when-unsure may stop every grant run
severity: high
mitigation: Spike what Codex exposes before choosing between judging and refusing. A refusal must name the cause and the operator step before dispatch, not mid-run.

- The check judges `config/read` plus `configRequirements` answers (`$S/codex-runtime-host.cjs:1248-1360`); v1.5.0 notes that cloud-managed policy is not judged. verified [C41]
- Whether cloud-managed policy is readable, and whether its presence or absence can be told apart offline or on an enterprise account, is **unknown**. A wrong "absent" allows outbound access; a wrong "cannot judge" stops all granted runs.

## R26. Linux socket grant: changing the code adds a new stop
severity: low
mitigation: If the code is changed to refuse, do it at config validation, not at dispatch.

- ADR-041 R-4 says refused; the code warns and continues without the socket field (`$S/executor-sandbox.cjs:241-246`). A project that runs today would stop if the code refuses. verified [C42]

## E. Rollout, data and organisation

## R27. The conveyor delivers the changes that judge it
severity: high
mitigation: Install a new build only between epics. Enable the criterion gate for phases planned after its release, or in `report` form first. Order the phases so autonomy exits exist before a new blocking gate.

- Both hosts pin digests of their own source files (`$S/claude-role-host.cjs:68-71`, `$S/codex-code-review-context.cjs:22-27`), and prior releases re-owed architecture verdicts (`docs/releases/v1.5.0.md:47`). Two releases mean two such breaks. verified pins, inferred effect [C43]
- If the gate ships in phase 1, phase 2's plans (and any open epic) are judged by it, including vacuous and ticket-scoped criteria. inferred

## R28. Scope is near the cap and grows through repairs
severity: medium
mitigation: Plan each phase below 15 to leave repair room; name which items are not Must and may drop.

- The contract lists 25 items (4 review, 8 verification and sandbox, 9 autonomy, 4 security) for at most 30 tickets. ADR-040 estimated 33–50 tickets; phase 58 has 62 plan files. verified [C44]
- Not named by any Must bullet: `plan-commands`, `comment-policy-unsaid`, `sentinel-blind`, `flaky-dispatch-boundary`, `linux-socket-grant`. verified against PROBLEM.md [C45]

## R29. The Codex side and the live path are unproven
severity: medium
mitigation: Require one Codex executor run and the frozen acceptance list before each release.

- The phase 59 acceptance never ran the Codex executor and did not exercise config opt-in or ticket dispatch (`docs/audits/phase59/acceptance.md`). verified [C25]

## R30. Shared large files force serial tickets; mirrors and pins add failure points
severity: medium
mitigation: Group tickets by file, and include mirror, package build and pinned test lists in every plan's scope.

- `codex-delivery-host.cjs` (5,789 lines) is touched by verifier, timeout, lease and kept-output items. Every script edit also changes the generated Codex mirror (ADR-041, Consequences). verified [C46]

## Minor
- `codex plugin list`: a higher limit than 180 s (`scripts/ensure-gsd-plugin.cjs:15`) also delays a real hang. low [C47]
- Raising a flaky test's timeout hides a real slow barrier. low, assumption

---

# Part 2. OPEN-QUESTIONS.md draft

- [ ] Which criteria may block: only those a static diff review can judge, or also command, mutation and live-host criteria (and who then supplies the evidence)? — owner: operator
- [ ] Does `not verifiable` ever block, and where does the live-check list go and who reads it in an unattended run? — owner: operator
- [ ] What is the operator's exit from a wrong or impossible `not met` or from a missing verdict? — owner: operator
- [ ] Is a missing criterion verdict an `incomplete` review (counts against the two-incomplete limit) or a refused answer with its own retry? — owner: operator, then maintainer
- [ ] Does the code-review Must apply to delivery with no epic review (ticket PR, direct-to-main, skipped-by-target) and to `report` mode? — owner: operator
- [ ] What is a "source story" (Jira issue, `PROBLEM.md`, pasted text), who reads it, and what happens when it is unreachable? — owner: operator
- [ ] Do criteria verdicts apply only to plans made after the release, or also to open epics? — owner: operator
- [ ] Is a writable worktree (or part of it) for the host verifier an allowed change, given "no default widening" and ADR-020? Or must it be a per-repository grant? — owner: operator
- [ ] Which variable leaked into "host verification", in which process? — owner: operator (observed it), then system-state research
- [ ] May cache-directory writes persist between commands of one plan, or must each command start clean? — owner: maintainer
- [ ] Does any host step read `.planning/config.json`, scratch files or evidence from the worktree after verification runs? — owner: maintainer; next check: trace consumers in both delivery hosts
- [ ] Did the observed `LEASE_EXPIRED` follow a verification longer than the lease, or a sleeping host? — owner: operator (run records); spike: `/gsd-spike "lease renewal across a verification longer than the TTL"`
- [ ] Can a replaced worktree `.git` pointer execute code on the host under a writable verifier profile? — owner: maintainer; spike named in R11
- [ ] Does Codex expose cloud-managed policy to the app-server, and how does an account without it answer? — owner: maintainer, from Codex documentation and a spike on a managed account
- [ ] Can an operator retire a sealed `needs-fix` verdict by correcting a plan criterion at the same head? Plan content is not in the membership digest (`$S/architecture-target.cjs:63-66`) or the reuse key. — owner: maintainer
- [ ] Should the Linux socket item amend ADR-041 or the code? — owner: operator
- [ ] Who runs the acceptance list with a signed-in Codex home before each release? — owner: operator
- [ ] Which non-Must items may be dropped if a phase would exceed 15 tickets? — owner: operator

---

# Part 3. Cautions for the other research lines (check before planning)

- `verifier-env`: host verification already uses a three-variable allow-list (R14). [C28]
- `comment-policy-unsaid`: the Claude executor prompt and fix-round prompt already state the comment rule (`workflows/executors.mjs:335`, `workflows/fix-round.mjs:366`); no match in `$S/codex-delivery-host.cjs`. Possibly open only for Codex. [C48]

# Part 4. Recommended spikes (not run)

1. `/gsd-spike "lease renewal across a synchronous verification longer than the TTL"`
2. `/gsd-spike "replace the worktree .git pointer under a writable verifier profile"`
3. `/gsd-spike "cloud-managed Codex policy visibility through app-server"`
4. `/gsd-spike "per-criterion verdicts on the phase 58 plans: output size and share that a static review can judge"`

---

# Part 5. Commands and evidence

All run from the worktree root. Shell commands exited 0 unless noted. "Read/Grep" are the harness file tools.

- C1 `git rev-parse HEAD; git status --short; shasum -a 256 <PROBLEM, CONTRACT, DECISIONS>` → `83e5a7e1…`, clean, digests match the packet.
- C2 `ls $S; wc -l <scripts>` → file list and sizes.
- C4 `sed -n` over `$S/code-review-core.cjs` (1-701), `cat references/code-review.md`, `Grep` for `INCOMPLETE_BOUND|demoted_for_evidence|…` → lines 11, 13, 15, 237, 262, 316, 343, 395, 408, 484, 658.
- C6 temporary script in `$TMPDIR` calling `planAcceptanceCriteria` over `.planning/phases` → phase: plans/criteria/bytes: 50: 29/164/50,419; 54: 15/114/25,752; 58: 62/285/41,591 (174 quote a command, 53 "fail before"); 59: 14/77/6,119.
- C7 second temporary script, regex classes over phases 54, 58, 59 (476 criteria) → samples quoted in R1; negative "never/no" class 91. Regex classification is heuristic.
- C8 `Read deliver.md:1896-1923`.
- C9 `sed -n 100-470p $S/phase-code-review.cjs`; `Grep` `holds nothing|report mode holds|skipped-by-target|CODE_REVIEW_TICKET_PR` → `phase-code-review.cjs:100-101,239,245`; `claude-role-host.cjs:577`; `codex-code-review-context.cjs:125`.
- C10 `sed -n 300,400p $S/frontmatter.cjs`.
- C11 `node -e` calling `planAcceptanceCriteria` → subheading `["- a"]` (b lost); prose `[]`; nested `["- parent:","- child"]`; table `[]`; goal-only returns just the generic line.
- C12 `cat .planning/phases/59-…/59-15-PLAN.md`.
- C13 `grep -n "acceptance\|Acceptance" $S/validate-graph.cjs` → no lines.
- C14 `Grep` → `codex-code-review-context.cjs:181`; `Read claude-role-host.cjs:296-325,600-649`; `claude-role-host.cjs:1012-1023` (`omittedPlanDirections`).
- C15 `sed -n 420-560p $S/phase-repair.cjs` → lines 443, 487.
- C16 `sed -n 2885-3015p` and `3340-3470p $S/role-artifact.cjs`.
- C17 `Grep` → `role-artifact.cjs:3360`; `Grep ADR-035` → R-8.
- C18 `node -e` calling `loadDisagreements` with `priorFindings: []` and one entry → `DISPOSITION_TARGET_UNKNOWN | The entry names no finding of the latest review…`; `contractDigest` differs with the reference digest.
- C19 `sed -n 40,100p references/integrator.md`.
- C20 `Grep`/`sed` over `commands/decompose.md` (Step 5: keys from `PROBLEM.md` or intake, export only).
- C21 `grep`/`sed` over `$S/delivery-commit-finalizer.cjs` (57-129, 220-236, 476-504), `sed -n 1,58p $S/conveyor-scratch.cjs`, `cat .gitignore`.
- C22 `sed -n 1,557p $S/host-verification.cjs`.
- C23 `sed -n 1,712p $S/command-runner.cjs`.
- C24 `grep -n "process\.env\b" $S/codex-delivery-host.cjs` and load-config lines 2683, 3363.
- C25 `cat docs/audits/phase59/acceptance.md`.
- C26 `Grep widen ADR-020` → line 59; PROBLEM.md "out of scope".
- C27 `Read ADR-041` (Consequences); `sed -n 40,100p .github/workflows/test.yml`.
- C28 `grep -rn "envAllowList\|envAllowlist" $S/*.cjs`; `sed -n 140,200p INV-026/research/risks.md`.
- C29 `sed -n 310,345p workflows/executors.mjs`; 59-15 "Executor note".
- C30 `Grep` `hmac|state/shipyard` → `role-artifact.cjs:976-1068`, `executor-sandbox.cjs:105`, `command-runner.cjs:442`; `host-verification.cjs` `evidence()`.
- C31 `Grep` → `run-controller.cjs:21,2221`; `command-runner.cjs:138`; `host-verification.cjs:309,326,337`; `claude-delivery-host.cjs:813,926,933,1324,1335`; `codex-delivery-host.cjs:5636,5691`; `sed` of `heartbeat()` at 2395-2405.
- C32 `Grep timeout_s` → `pipeline-config.cjs:527` (1-3600).
- C33 `sed -n 540-720p $S/codex-delivery-host.cjs`; line 66.
- C34 `sed -n` of `$S/base-merge.cjs` 515-540, 575-712, 775-850; ADR-041 "Out of scope".
- C35 `sed -n 640,680p $S/deliver-dispatch.cjs`.
- C36 `grep -n` over `$S/gsd-sync.cjs` → 706, 1230, 1234, 1299; `Read` 1040-1072 and 1230-1305.
- C37 `sed -n 50,100p` and `grep -n branch $S/validate-graph.cjs`.
- C38 `sed -n 790,880p $S/claude-runtime-host.cjs`.
- C39 `sed -n 160,302p $S/executor-sandbox.cjs`.
- C40 `sed -n 96,111p .planning/phases/59-…/INTEGRATION.md`.
- C41 `sed -n 1290,1360p $S/codex-runtime-host.cjs`; `grep` → line 1248 and `docs/releases/v1.5.0.md:43`.
- C42 `executor-sandbox.cjs:241-246`; ADR-041 R-4.
- C43 `sed` → `claude-role-host.cjs:68-71`, `codex-code-review-context.cjs:22-27`; `Grep docs/releases/v1.5.0.md` → 47.
- C44 `grep -n ticket ADR-040` (line 10); `ls <phase 58> | grep -c PLAN` → 62.
- C45 PROBLEM.md "Must" list, read from the packet (digest in C1).
- C46 `wc -l` (C2); ADR-041 Consequences.
- C47 `sed -n 8,30p scripts/ensure-gsd-plugin.cjs`.
- C48 `Grep` `@invariant:, @security|comment-policy` → `executors.mjs:335`, `fix-round.mjs:366`, none in `codex-delivery-host.cjs`.

## Not done, and why

- One shell command (an inline `node -e` listing the keys of a graph row, joined with a search of `claude-role-host.cjs`) was denied because it needed approval and nobody could approve it. It was not retried. The same facts were read with the Grep and Read tools (C14; `tickets.json` rows carry no plan content digest: `Grep _sha256|content_hash|plan_digest` → 0 matches).
- R16, R11, R19, R25 were not reproduced; they are marked inferred, assumption or unknown.
- Target repositories and external documentation were not read.
- The full text of the phase 59 review findings on redaction was not located in the repository; the shapes come from the research contract.
