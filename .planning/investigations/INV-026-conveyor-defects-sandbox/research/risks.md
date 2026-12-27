# INV-026, research line 4: risks and unknowns

- Base: `468adb688c91563ce21b59bfeb90baf3e9150a3f` (check C1). Policy signals: `{}`.
- Paths are relative to the repository root. `S/` means `plugins/delivery-pipeline/scripts/`.
- Tags: **[C]** checked by a command in "Command log". **[A]** assumption or external behaviour, not checked. **[U]** unknown, mirrored in the open questions.
- Not done: no unit tests, no delivery, no live round, no external review. No D-item was reproduced at run time. "Confirmed" below means the code shape was read.
- Two commands were denied by the session's permission mode and were not retried (see "Command log"). Nested `sandbox-exec` behaviour is therefore unchecked.

# Summary: what changes the risk picture

1. **Two different sandboxes are involved.** The host verifier and the executor agent have separate rules. EVIDENCE.md takes its error texts from executor transcripts and its counts from host verification records.
2. **The host verifier differs by platform.** On macOS it already allows all file reads except a short deny list and grants no network. On Linux it mounts only named paths. CI runs on Linux only, and the research host is macOS.
3. **The existing config plumbing is unsafe for a new opt-in.** `default` is inherited by every repository, `executor_sandbox` has no repository key, an older host drops unknown keys with only a warning, and only `verification_commands` is pinned by digest.
4. **Keeping output is not a free fix.** The current redaction misses common secret shapes, and records over 1 MiB are rejected on re-read.
5. **Verification is synchronous.** The 30-minute lease heartbeat cannot fire while a command runs.

# Failure modes by approach (D1 and D3)

## Prepared executor environment

- **Stale preparation mid-phase.** Only the exact pinned pnpm in the Corepack cache is prepared (`S/verification-package-manager.cjs:49-70`). A ticket that bumps `packageManager` fails with `VERIFICATION_ENVIRONMENT_UNAVAILABLE`, which is not retryable (`S/host-verification.cjs:361-363`), so the run stops. [C: C3, C2]
- **Narrow coverage today.** The preparation handles pnpm and `corepack pnpm` only. npm, yarn, composer, jest and bundler caches get nothing, and `HOME` points at an empty per-run directory (`S/command-runner.cjs:459-462`). [C: C2, C3]
- **Preparation that installs or downloads** needs network and, on the host side, may run package lifecycle scripts outside any sandbox. [A]
- **Copying caches into the run directory** costs time and disk on every command, times `max_concurrent_agents: 4` in this repository's config. [A]

## Preflight of the plan's commands on unchanged code

- **False holds for tests-first tickets.** This repository sets `tdd_mode: true`. A command that names a test file the ticket has not written yet, or a test that should fail before the change, fails on unchanged code by design. Telling that apart from a sandbox failure needs matching on error text, which is brittle. [C: C16 for the setting; A for the rest]
- **Lease expiry.** Commands run through `spawnSync` (`S/command-runner.cjs:48`). The heartbeat is a 60 s `setInterval` in the same process, the lease is 30 minutes, and the default command timeout is 10 minutes. Several slow commands can expire the lease, and a preflight doubles the blocking time. Not reproduced. [C: C2, C12; A for the outcome]
- **Tree side effects.** Only `node_modules/.vite-temp` is scratch space (`S/host-verification.cjs:209`). A command that writes elsewhere in the worktree changes the scoped tree and counts as failed. [C: C2]
- **A preflight that asks a person** collides with "no new approval prompts during a run" in PROBLEM.md. It should only hold or report before launch. [A]

## Per-repository opt-in (named cache reads, loopback)

See risks R2 to R7.

# RISKS.md draft

## R1. The fix lands in one sandbox and the failure stays in the other
severity: high
mitigation: For each D1 error text, first record which layer produced it. Specify the opt-in for every launch path, or name the paths it does not cover.

- Host verifier, macOS: `(deny default)`, `(allow file-read*)`, then deny for the state root, `~/.gnupg`, `~/.ssh`, `GNUPGHOME` and `SSH_AUTH_SOCK`. There is no network rule (`S/command-runner.cjs:373-387`, `S/host-verification.cjs:226-235`). [C: C2]
- Claude executor: `filesystem` carries `allowWrite`, `denyRead`, `denyWrite`; permissions set `blockReadsOutsideWorkingDirectories: true`; the only extensions are `allowWrite` and `allowedDomains` (`S/claude-runtime-host.cjs:700-714, 776-792`). There is no read allowance to opt into. [C: C6]
- Codex executor: a permission profile that extends `:workspace` with deny and write entries only (`S/codex-runtime-host.cjs:1096-1120`). `allowed_domains` is ignored there (`S/codex-delivery-host.cjs:4594-4597`). [C: C7]
- An `EPERM` on a tool cache read cannot come from the macOS host profile as written, unless the file is on the deny list. It most likely comes from the executor layer. [A, inference]
- Consequence: the Must criterion says "passes under the conveyor", which may cover up to four backends (Seatbelt, bwrap, Claude settings, Codex profile).

## R2. Platform asymmetry, and CI cannot see macOS regressions
severity: high
mitigation: Treat macOS and Linux as separate acceptance cases. Add a macOS probe that the operator runs on the host before release.

- Linux backend: `--unshare-all --clearenv` and mounts of `/usr /bin /sbin /lib /lib64 /etc` plus the read-only paths (`S/command-runner.cjs:333, 389-409`). A cache read there needs a new bind mount. [C: C2]
- Loopback probably already works inside the bwrap network namespace and probably fails under Seatbelt. [A]
- Every job in `.github/workflows/test.yml` runs on `ubuntu-latest`. No job exercises the Seatbelt profile. [C: C17]
- The runner itself has a refusal for hosts that "cannot apply a profile" (`S/command-runner.cjs:510-515`), so an executor inside a sandbox may be unable to test profile changes. [C: C2; A for nesting]

## R3. A loopback opt-in reaches more than the test's own server
severity: high
mitigation: Default off. Run a spike on the exact rules before design. Record the granted capability in the verification record. State in the docs what is reachable.

- Tests that listen on loopback usually also connect to it. A rule that allows `localhost` connections would reach any local service: a container daemon on TCP, a debugger port, a development database, or a local forwarding proxy. A proxy or debugger port would turn "no network" into egress or unsandboxed execution. [A]
- It is unknown whether the Codex profile can allow loopback without enabling network access. If it cannot, the Codex path either fails the Must or widens far more than the operator decided. [U]
- With `max_concurrent_agents: 4`, tests that bind fixed ports can collide between tickets. [A]

## R4. A cache-read opt-in exposes credentials
severity: high
mitigation: Accept named entries only. Resolve real paths and refuse the home directory, whole cache roots and known credential files. Do not reuse the write-protection list unchanged.

- `protectedRoots` (`S/executor-sandbox.cjs:78`) covers `.claude`, `.codex`, `.ssh`, `.gnupg`, `.config/gh`, `.config/git`, `.gitconfig`, `.local/state/shipyard`, `.agents` and the git common directory. It does not cover `.aws`, `.netrc`, `.npmrc`, `.yarnrc.yml`, `.docker`, `.kube`, `.config/gcloud`, `.composer/auth.json` or the keychain directory. [C: C8]
- EVIDENCE.md lists `~/.composer/auth.json` and a user CA file next to cache errors, so "what the tool wants to read" includes secrets. [C: C0]
- The macOS host verifier can already read most of these files (R1). Today the output is discarded and there is no network. Retaining output (R10) or adding loopback (R3) changes that. [C: C2]
- Claude executors can have `allowed_domains`. Cache reads plus an allowed domain is a path out. [C: C6; A for the threat]

## R5. An opt-in silently applies to every repository
severity: high
mitigation: Require an explicit `owner/repo` key. Do not honour `default` for widened access. Do not put the opt-in in `executor_sandbox` as it is shaped now.

- `repoValue` returns `map.default` for any repository without its own entry, except for `repo_remedies` (`S/pipeline-config.cjs:541-549`). [C: C9]
- `executor_sandbox` accepts only `allow_write` and `allowed_domains`, with no repository key (`S/executor-sandbox.cjs`). [C: C8]
- PROBLEM.md puts default widening for every repository out of scope. [C: C0]

## R6. Opt-in changes are not pinned, and pinned changes stop runs
severity: medium
mitigation: Include the opt-in in the same digest as the command allow-list. Change verification config only between runs.

- `allowListDigest` hashes the command allow-list only (`S/codex-delivery-host.cjs:402-404`). A new sibling key could widen access between dispatch and verification without detection. [C: C4]
- Editing `verification_commands` while a run is in flight refuses the candidate (`verification-allow-list`, `S/codex-delivery-host.cjs:4509`) or the repair (`REPAIR_SUBJECT_CHANGED`, `:2803-2814`). [C: C10]
- `.planning/` counts as a development artifact (`S/development-artifacts.cjs:5`), and the role prompt tells reviewers to exclude those from findings. A merged change that widens access would get no review finding. [C: C11; C13 for the prompt line]

## R7. Mixed plugin versions turn an opt-in into silent behaviour
severity: medium
mitigation: Version the new setting. Make hosts refuse, not skip, a command whose entry they cannot read. Upgrade all hosts before using the key.

- A `verification_commands` entry with an unknown field is skipped with a warning (`S/pipeline-config.cjs:427-433, 515-517`). The command then falls back to the `sandbox` profile with the default timeout (`S/host-verification.cjs:122-132`). That is the D3 silent admission again. [C: C9, C2]
- An unknown key in `executor_sandbox` drops the whole block, including existing `allow_write` and `allowed_domains` (`S/executor-sandbox.cjs`, `S/pipeline-config.cjs:1116-1119`). [C: C8, C9]

## R8. The existing `host` profile gets used as the opt-in
severity: high
mitigation: Decide explicitly whether `profile: "host"` counts as the opt-in. If a narrower grant is added, say when `host` is still right.

- `host` runs the command with no sandbox. Test code written by a model then runs with the operator's full account (`S/command-runner.cjs:520-543`). [C: C2]
- It needs an exact argv match (`S/host-verification.cjs:126`) and passes only `PATH`, `LANG`, `LC_ALL`, without `HOME`. [C: C2]
- This repository's config already marks 26 of 88 argv entries as `host`. [C: C16]

## R9. Leftover listeners accumulate over a long run
severity: medium
mitigation: Run verification in its own process group and kill the group at the end. The module already has `runScoped` for this.

- Verification uses `runBounded`, which is `spawnSync` with no process group (`S/command-runner.cjs:48, 484, 533`). [C: C2]
- On macOS and in the `host` profile, a server started by a test can outlive its command and keep its port. bwrap with `--die-with-parent` probably prevents this on Linux. [A]

## R10. Retained output leaks secrets or the operator's identity
severity: high
mitigation: Keep output in private local files (mode 0600) under the state root. Never copy it into PR text, commit status or committed planning files. Extend redaction before writing.

- `redact` (`S/command-runner.cjs:30-35`) was run on eight fake secrets. It left five unchanged: a password inside a URL, `AWS_SECRET_ACCESS_KEY=`, a `ghp_` token, a database URL and a PEM header. [C: C14]
- Test output commonly holds absolute home paths, which contain the account name. If any of it reaches a public surface, the fifth Must criterion fails. [A]

## R11. Storing output inside the authenticated record breaks finalization
severity: high
mitigation: Write output to separate files referenced by digest, with a bounded tail. Change both writers together.

- `readEvidence` returns `null` for a record over 1 MiB (`S/host-verification.cjs:324-326`). stdout and stderr are each bounded at 1 MiB (`:11`, `:260`). [C: C2]
- A `null` record fails the `verification-evidence` check on the candidate (`S/codex-delivery-host.cjs:4513-4520`). [C: C10]
- There are two writers that keep hashes only: `S/host-verification.cjs:278-279` and `S/codex-delivery-host.cjs:680`. Fixing one leaves D2 open. [C: C2, C4]

## R12. Retained output grows without limit
severity: low
mitigation: Keep failed results only, cap per file, prune by age or per run.

- A search for references to the `verification` directory found writers and readers, and no pruning. [C: C15]
- EVIDENCE.md records 3072 results in repository A alone. [C: C0]

## R13. Retained output fed back to a model carries untrusted instructions
severity: medium
mitigation: If a repair executor gets an excerpt, bound it, redact it and label it as data.

- The repair context today carries the command, the evidence digest and a summary of at most 500 characters (`S/host-verification.cjs:377-395`). [C: C2]
- Test and dependency output is not trusted text. [A]

## R14. Making D3 loud adds new run stops
severity: medium
mitigation: Log and record the admission. Do not turn an unmatched command into a hold.

- An unmatched command runs in the sandbox by design; delivery rules say PLAN commands need no per-ticket approval (`plugins/delivery-pipeline/skills/delivery-rules/SKILL.md`, `S/host-verification.cjs:117-134`). [C: C2, C9]
- A timeout is never retryable (`S/host-verification.cjs:361-363`), so changing the default timeout changes which runs stop. EVIDENCE.md shows four timeouts in repository S. [C: C2, C0]

## R15. Scrubbing the environment for D4 breaks conveyor calls
severity: medium
mitigation: Separate what the executor needs from what tests should see. Test signing and graph resolution inside the executor after any change.

- Both host verifiers already pass only `PATH`, `LANG`, `LC_ALL` (plus `TMPDIR` and `HOME` in the sandbox). So launch variables reach tests through the executor or agent process, not through host verification. [C: C2, C4]
- Removing `SHIPYARD_GRAPH_DIR` or signing variables from that process may break hooks and commits that depend on them. [A]

## R16. The D5 fix trades a late refusal for a certain early stop, or weakens review
severity: high
mitigation: Make the large review fit (partition it) before moving the refusal. If the sealer accepts omitted bodies, record that the reviewer did not receive them and check digests.

- A code review packet over 262144 tokens may drop plan bodies before launch (`S/context-packet.cjs:492-501`, `S/claude-role-host.cjs:40`), and validation allows that for `code-review` only (`S/context-packet.cjs:594`). [C: C13]
- The sealer then requires `content` on every required ref and fails with "original code-review planning material differs" (`S/role-artifact.cjs:3120-3123`), after the model ran. [C: C13]
- Refusing earlier with no other change still fails "do not fail because of packet size".
- Changing the sealer must keep older sealed reviews replayable. [A]
- `S/claude-role-host.cjs:68-71` and `S/codex-code-review-context.cjs:23-28` pin the digests of host files. Updating the plugin mid-run can invalidate prepared reviews. [C: C18; A for the effect]

## R17. The D6 fix lets a really missing decision record pass
severity: medium
mitigation: Report unresolved ids to the reviewer, as the code review path does. Keep failing when a record that governs a changed path is missing.

- Architecture review fails on any three-digit record id in plan text or in a selected record that has no primary file (`S/codex-arch-review-context.cjs:696, 699`). The Claude host uses the same selector (`S/claude-role-host.cjs:500`). Code review only lists it as unresolved (`:319`). [C: C19]
- Plans for this phase are likely to quote example ids. Write them in a non-numeric form, or the phase can trip its own defect. [C: C19; commit `4ebba87bc` did this for phase 58]

## R18. The D7 fix invalidates granted review rounds
severity: medium
mitigation: Change the public rendering only. Keep the stored record shape.

- The stored record requires exactly `base_commit, created_at, head, operator, reason` (`S/phase-code-review.cjs:513-517`). Removing `operator` would reject existing records, so a granted round is lost. [C: C20; A for the effect]
- The name falls back to the OS account name when `git config user.name` is empty (`:589`). It appears in the findings comment (`:357`) and the status description (`:297`). [C: C20]
- The free-text `reason` can also contain a name. Already published comments stay. [A]

## R19. The D8 fix creates disagreement between consumers, or a double merge
severity: high
mitigation: Define one source of the base head and move all consumers to it in one ticket. Release a claim only when local head, index and remote prove nothing changed.

- The base is taken from the pull request's `base.sha` (`S/base-merge.cjs:581`) and then compared with the live remote head (`:706`, "the remote base moved before repair"). The claim is reserved and linked earlier (`:623-626`). [C: C21]
- Other readers of the PR base: `S/base-merge.cjs:142, 234, 505, 669`, `S/ci-fix-context.cjs:234`, `S/ci-wait.cjs:1389`, and several in `S/claude-role-host.cjs`. A partial change yields "differs from the live ticket PR" refusals. [C: C22]
- Within `S/base-merge.cjs` the claim is settled on success only (`:784-789`). The `not_applied` reconcile path returns without settling (`:825-836`). Release paths in other modules were not audited. Releasing on an uncertain push risks a second merge. [C: C21; A for the lockout]
- A leftover `AUTO_MERGE` blocks the clean check (`:522`). Removing it is safe only with no `MERGE_HEAD` and a clean index. [C: C21; A]
- Letting the host resolve real conflicts widens what an unattended run may rewrite. [A]

## R20. Two repair liveness rules disagree (D9)
severity: medium
mitigation: Use one definition of "open repair" for both holding and opening.

- `repairIsLive` needs a board row and excludes parked repairs (`S/parent-moving.cjs:158-166`). [C: C23]
- `ciCauses` treats a repair with no board row as open and ignores parking (`S/phase-repair.cjs:777-782`). [C: C23]
- A freshly admitted repair therefore releases holds until the board has its row. A parked repair releases holds but still counts as open, so no new repair is opened; the cause may wait with no escalation. [A, from the two rules; not reproduced]
- Counting a graph-only ticket as live could hold forever if the board never gets the row. [A]

## R21. "Fixing" D11 switches off the path contention gate
severity: medium
mitigation: Treat the clean-checkout failure as missing delivery state. Do not skip old phases without proof that they merged.

- In this worktree the validator exits 1 with 898 errors: 828 contested paths and 70 refused commands. [C: C24]
- `.planning/graph/delivery-state.json` is ignored by git and absent here. Tickets with no row are treated as live on purpose (`S/validate-graph.cjs:486-494`). [C: C24]
- That this explains all 898 errors is an inference; the validator was not run with delivery state. [A]
- The part of D11 about a stale graph fits the code: the validator exits before it writes a new graph (`S/validate-graph.cjs`, the `errors.length` exit). [C: C24]

## R22. The phase does not fit, or cannot protect its own delivery
severity: high
mitigation: Plan the Must items first and leave D12 to D14 out unless confirmed as run-stopping. Order tickets around shared files. Do not update the installed plugin mid-phase.

- The limit is 15 tickets for 14 items, and several fixes need a Claude and a Codex change. [C: C0; A for sizing]
- `S/codex-delivery-host.cjs` has 5682 lines and takes part in D1, D2 and D3, so tickets will serialize on it. [C: C25]
- The phase will be delivered by the installed plugin, not by the code under change, so these defects can stop this phase. [A]
- A generated copy exists under `plugins/shipyard/host/`; `command-runner.cjs` is identical there today, so each script change needs regeneration. [C: C26]

## R23. Acceptance cannot be checked inside the conveyor or CI
severity: high
mitigation: Ship output retention (D2) early and measure. Fix an acceptance list per repository that the operator runs by hand on the real host.

- The four repositories are not available to research, and CI has none of them. [C: C0, C17]
- Failed results mix sandbox causes with ordinary test failures, and only hashes survive. The sandbox share of the 277 failures in A is unknown. [C: C0]

## R24. Smaller items can still stop a run
severity: low
mitigation: Require a log or a reproduction before a D12 to D14 item gets a ticket.

- D13: a gen-codex test is said to fail when `codex` is on `PATH`. It is on `PATH` on this host, so any plan that lists that test could fail here. The test was not run. [C: C27 for PATH; U for the failure]
- D14: the plugin command timeout is 180 s (`scripts/ensure-gsd-plugin.cjs:15-16`). The Codex installer removes the marketplace before it adds a new local source (`scripts/install-shipyard-marketplace.cjs:145-151`); whether that deletes the source directory depends on Codex. This is release tooling, not delivery. [C: C28; A]
- D10: the hint for a legacy phase omits `--graph` (`S/state-sync.cjs:1952`). The binding and unmoved-base requirements were not checked. [C: C29; U]

# OPEN-QUESTIONS.md draft

- [ ] Which layer produced each D1 error text (executor sandbox or host verifier), per repository and runtime? — owner: operator (transcripts) with the system-state line
- [ ] How many failed records in A, B, C and S are sandbox failures rather than test failures? — owner: operator, after output retention ships
- [ ] Which exact commands, hosts and operating systems form the acceptance set, and who runs it? — owner: operator
- [ ] Does "loopback listening" include connecting to loopback? — owner: operator
- [ ] Are Unix sockets and pipes (tsx pipe, `UnixListener::bind`) in a Must? PROBLEM.md names loopback only. — owner: operator
- [ ] Are writes outside the run directory and `/dev/fd` use in a Must? PROBLEM.md names cache reads and loopback only. — owner: operator
- [ ] Does "per-repository" mean a target repository slug or a project config, and may `default` ever carry wider access? — owner: operator
- [ ] Is the existing `profile: "host"` an acceptable opt-in for the first Must? — owner: operator
- [ ] Which Claude Code settings allow named reads and loopback under the conveyor's launch flags, and does local binding allow connecting to any local port? — owner: spike
- [ ] Can a Codex permission profile allow loopback without enabling network access? — owner: spike
- [ ] Which Seatbelt rules give loopback only on the operator's macOS version, what do they reach, and can a sandboxed executor test them? — owner: spike on the host
- [ ] May a repair executor see retained output, or only the operator? — owner: operator
- [ ] How long is output kept, and what size cap applies? — owner: operator
- [ ] Is resolving real conflicts in host base repair a Must? — owner: operator
- [ ] In the observed D8 failure, did the pull request's `base.sha` lag the base branch head? — owner: operator (delivery logs)
- [ ] Does the name rule cover only the extend command's text, or also the OS account fallback, home paths and the free-text reason? — owner: operator
- [ ] Which of the D10, D12 and D13 items have stopped a real run, and what do the logs say? — owner: operator
- [ ] Which plugin version will deliver this phase, and will it change mid-phase? — owner: operator
- [ ] Does the planning host have delivery state so that graph validation passes for the new phase? — owner: operator

Recommended spikes (not run here):

- `/gsd-spike "Seatbelt and bwrap rules that allow loopback listen and connect only; probe egress, local proxy, debugger port and Unix sockets"`
- `/gsd-spike "Under the conveyor's Claude and Codex executor launch settings, find the smallest grant for a named cache read and for a loopback listener"`

# Command log

All run from the worktree root. "Read" and "Grep" are the file tools; their arguments are given.

| id | command | result |
|---|---|---|
| C0 | Read `PROBLEM.md` (from the context packet), Read `EVIDENCE.md`, `cat` of the other investigation files | source text |
| C1 | `git rev-parse HEAD && git status --porcelain` | `468adb688…`; only the investigation directory untracked |
| C2 | Read `S/command-runner.cjs`; Read `S/host-verification.cjs` (both in full) | cited lines |
| C3 | Read `S/verification-package-manager.cjs` (full) | cited lines |
| C4 | `sed -n 395,700p S/codex-delivery-host.cjs` | allow-list digest, second record writer |
| C5 | `sed -n 670,715p S/claude-delivery-host.cjs`; `sed -n 4575,4620p S/codex-delivery-host.cjs` | verifier call, Codex extensions |
| C6 | Read `S/claude-runtime-host.cjs` offset 690 limit 115 | sandbox settings |
| C7 | Read `S/codex-runtime-host.cjs` offset 1085 limit 42, offset 1130 limit 70; C5 | permission profile |
| C8 | `sed -n 1,200p S/executor-sandbox.cjs` | config shape, protected roots |
| C9 | Grep `function repoValue`, `function normalizeRepositoryArrayMap` in `S/pipeline-config.cjs`; `sed -n 495,530p` and `sed -n 1105,1125p` of it; `sed -n 150,185p` of delivery-rules `SKILL.md` | fallback and skip rules |
| C10 | Read `S/codex-delivery-host.cjs` offset 2800 limit 30, offset 4505 limit 35 | candidate and repair checks |
| C11 | Grep `development-artifacts\|isDevelopmentArtifact\|planning/config` over `S/`; Grep `config\.json\|\.planning` in `S/development-artifacts.cjs` | `.planning/` prefix |
| C12 | Grep `LEASE\|lease_ms\|TTL…` and `renew\|heartbeat\|LEASE_EXPIRED\|setInterval` over `S/`; Read `S/claude-delivery-host.cjs` offset 1255 limit 45; Grep `function heartbeat\(` in `S/run-controller.cjs` | 30 min TTL, 60 s timer |
| C13 | `sed -n 25,75p` and `sed -n 975,1070p S/claude-role-host.cjs`; `sed -n 470,560p S/context-packet.cjs`; Read it offset 594; Read `S/role-artifact.cjs` offset 3110 limit 30 | D5 path, prompt line |
| C14 | `node -p` calling `redact()` on eight fake strings | 5 of 8 unchanged |
| C15 | Grep `['"]verification['"]` over `S/` | writers and readers, no pruning |
| C16 | `cat .planning/config.json \| head -80`; `sed -n 95,160p` of it; `grep -c '"argv"'` = 88; `grep -c '"profile": "host"'` = 26 | config facts |
| C17 | Read `.github/workflows/test.yml` | `ubuntu-latest` only |
| C18 | `sed -n 18,35p S/codex-code-review-context.cjs; grep -n HOST_IDENTITY S/claude-role-host.cjs` | digest pins |
| C19 | `sed -n 655,720p S/codex-arch-review-context.cjs`; Grep for the two "record is missing" messages; Grep `selectFocusedArchitecture\|codeReviewArchitecture\|namedAdrs`; `git show 4ebba87bc` | D6 |
| C20 | `sed -n 270,300p`, `340,365p`, `505,520p`, `570,610p` of `S/phase-code-review.cjs` | D7 |
| C21 | `sed -n 495,600p`, `600,720p`, `790,880p` of `S/base-merge.cjs`; `sed -n 784,790p` | D8 |
| C22 | `grep -rn "base\.sha\|baseRefOid" S/*.cjs` | consumers |
| C23 | `sed -n 140,180p S/parent-moving.cjs`; Read `S/phase-repair.cjs` offset 753 limit 40 | D9 |
| C24 | `node S/validate-graph.cjs > "$TMPDIR/vg.txt"` (exit 1) with `grep -c` counts; `ls .planning/graph/`; `git check-ignore -v .planning/graph/delivery-state.json` (`.gitignore:11`); Read `S/validate-graph.cjs` offsets 80 and 484 | D11; `git status` unchanged afterwards |
| C25 | `wc -l` on the delivery scripts | 5682 lines |
| C26 | `git diff --no-index --stat S/command-runner.cjs plugins/shipyard/host/…/command-runner.cjs` (exit 0); Glob of mirrored files | identical |
| C27 | `which codex` (exit 0); `sw_vers -productVersion` (27.2.1) | host facts |
| C28 | `sed -n 10,30p scripts/ensure-gsd-plugin.cjs`; Read `scripts/install-shipyard-marketplace.cjs` offset 112 limit 36 | D14 |
| C29 | Read `S/state-sync.cjs` offset 1932 limit 25; `sed -n 295,330p S/epic-branch.sh` | D10 hint |

Denied by the permission mode, not retried:

- A compound command with `grep` on the config, a `grep -c` on the validator output and a `node -e` graph query. The config facts it wanted were read with the Grep tool instead (no `cross_phase_contention` or `executor_sandbox` key found in `.planning/config.json`). The count of cross-phase errors was not obtained.
- `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`, a probe for nested sandboxing. Unchecked.
