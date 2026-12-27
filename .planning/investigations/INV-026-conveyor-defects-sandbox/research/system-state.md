# INV-026 research line: system-state

## Identity

| Field | Value |
|---|---|
| Subject | `INV-026-conveyor-defects-sandbox:system-state` |
| Context packet schema | `shipyard.context-packet.v1` |
| Source revision | `468adb688c91563ce21b59bfeb90baf3e9150a3f` |
| Policy hash | `eea84ef773fd055915d415d2775c5043c8605111f964ea0ff8ad5ef4a55973b6` |
| Policy signals (DATA, as given) | `{}` |
| Runtime selection (as resolved by the caller) | `claude-sonnet-5-6/xhigh` |

Path shorthand: `S/` = `plugins/delivery-pipeline/scripts/`, `T/` = `tests/unit/`.

## 1. Method and limits

- Checks were source reads (Read, Grep, Glob) at the revision above, a few read-only `git` commands, and one `gsd-sync.cjs --check` run. A "confirmed" below means **confirmed by reading the code**, unless it says a command was run.
- **Not run:** unit tests, delivery, live rounds, external review, GitHub queries, `validate-graph.cjs`, any sandbox experiment.
- Two commands were denied by this session's read block (`permissions.blockReadsOutsideWorkingDirectories`) and were not retried: a `cd ... && wc ...` chain (path judged run-time computed; the files were read with Read instead) and a `validate-graph.cjs` run in a scratch clone under `/private/tmp` (D11 is therefore confirmed from code only). The scratch clone was removed.
- The target repositories A, B, C were not read. Their record is `EVIDENCE.md` (sha256 `aa4a94fa8f91fa8c643e90b0ff872f0058f0056b30d095e01b466a29f68218bb`).
- No product code changed. `git status --porcelain` shows only `?? .planning/investigations/INV-026-conveyor-defects-sandbox/`.
- `ls .planning/codebase` returned nothing: there are no codebase maps to start from.

### Deployment check (hypothesis #1)

- `git rev-parse HEAD` = `468adb688…`; `git tag --contains HEAD` = `v1.4.0`; `git branch -a --contains HEAD` includes `origin/main`. The code studied here is the released 1.4.0 code.
- **Unknown:** which plugin version is installed on the operator's host and was used for the runs in the target repositories. Next check: the installed plugin's `plugin.json` version on that host, and the version recorded in the runs.

### What "stops an unattended run" means here

`plugins/delivery-pipeline/commands/deliver.md:137-140`: a blocker parks one ticket and the run continues with the rest of the front. So:

- **STOP**: the affected ticket, PR or epic cannot finish without a person (its dependents wait).
- **DEGRADE**: costs an attempt, a round, a wait or diagnosis time, but can finish.
- **NO**: no effect on run progress.

## 2. Verdict table

| Id | Item | Verdict | Stops an unattended run? |
|---|---|---|---|
| D1 | Sandbox access | **Confirmed**, and split into two different sandboxes | **STOP** |
| D2 | Verification output lost | **Confirmed** | NO alone; DEGRADE (blind repair) |
| D3 | Silent admission | **Confirmed** | Indirectly (feeds D1) |
| D4 | Environment leak | **Narrowed**: refuted for host verification, confirmed for agent shells | DEGRADE; STOP only if a PLAN command depends on a leaked value |
| D5 | Review packet overflow | **Confirmed** | **STOP** |
| D6 | Example decision ids | **Confirmed**, architecture review only | **STOP** |
| D7 | Operator name published | **Confirmed**, deliberate ADR design | NO (privacy) |
| D8 | Base merge and claims | **Confirmed in code** (GitHub `base.sha` lag itself unverified) | **STOP** |
| D9 | CI-hold remainder | **Narrowed** | DEGRADE; possible silent wait |
| D10 | Epic PR command | **Confirmed** (wrong hint; strict preconditions) | **STOP** when the hint is followed or ownership/base checks refuse |
| D11 | Graph state | **Confirmed by code** | **STOP** for graph changes; otherwise stale graph |
| D12 | Long-run limits | Mixed: 2 confirmed, 4 narrow or unconfirmed | per sub-item |
| D13 | Tests and decomposition | Mixed: gen-codex confirmed; recorded lease flake already fixed; decomposition misses unchecked | DEGRADE |
| D14 | Release tooling | **Confirmed mechanism** (depends on Codex CLI behaviour) | NO (install/release tooling) |

## 3. How it works today

### 3.1 Verification data flow

1. PLAN heading `## Verification commands`; each bullet is one backticked plain argv (`S/host-verification.cjs:99-115`).
2. `admit` matches each argv against `delivery_pipeline.verification_commands` (`S/host-verification.cjs:117-134`); `assignPlan` (`:136-156`) pins the list into the dispatch; `validate-graph.cjs:384-386` runs `inspectPlan` at plan time.
3. The executor agent works inside an **agent sandbox** (3.2). Its own command runs are the source of the transcript errors in `EVIDENCE.md`.
4. The host then re-runs the same commands itself inside a **second sandbox** (3.3) before signing the commit (`S/claude-delivery-host.cjs:671-697`; `S/codex-delivery-host.cjs:641-702`).
5. The first failing command skips the rest (`S/host-verification.cjs:281-283`). If the PLAN has commands, a non-pass is fatal even with no allow-list configured (`admit` always returns `configured: true`, `:133`; `verifyPlan`, `:351`).

### 3.2 Sandbox 1: the agent sandbox

Claude executor/fixer settings, `S/claude-runtime-host.cjs:776-792`:

- `allowUnsandboxedCommands: false`, `autoAllowBashIfSandboxed`;
- `filesystem.allowWrite`: worktree plus `executor_sandbox.allow_write`; `denyRead`/`denyWrite`: `~/.local/state/shipyard/role-artifact-authority` (path from `S/role-artifact.cjs:974-998`), publications denied for write;
- `network` set only when `executor_sandbox.allowed_domains` is non-empty;
- `permissions.blockReadsOutsideWorkingDirectories: true` (`:789`), asserted in `T/claude-runtime-host.test.cjs:300`. Added by commit `98556be37` (#191, `git log -S`).

Codex: a permission profile extending `:workspace` or `:read-only`, deny on protected paths, write extensions (`S/codex-runtime-host.cjs:1096-1120`). `allowed_domains` is Claude-only; Codex network stays off with a warning (`S/codex-delivery-host.cjs:4586-4597`).

Opt-in today (`S/executor-sandbox.cjs`): only `allow_write` and `allowed_domains`, at most 32 entries each; protected roots and home ancestors refused. **There is no read-only grant, no loopback-listen grant and no unix-socket grant.** Added by `ef25963ee` (`git log -S'executor_sandbox'`).

Non-executor duties get no network and Bash is restricted (`S/dispatch-boundary.cjs:955-1010`).

### 3.3 Sandbox 2: the host verification sandbox

`S/command-runner.cjs`:

- macOS profile (`:373-387`): `(deny default)`; **`(allow file-read*)`** except explicit denies; writes only to the per-run dir, `/private/tmp`, `/tmp`, `/dev/null` and scratch; **no `network*` rule**, so all network including loopback listen/bind and unix sockets is denied.
- Linux (`:389-409`): `bwrap --unshare-all --clearenv`, read-only binds of system paths plus listed read-only paths; tool caches under HOME are not mounted.
- Environment (`:430-518`): only `PATH`, `LANG`, `LC_ALL` pass; **`HOME` and `TMPDIR` point at a fresh per-run directory** (`:460-461`), deleted afterwards. Only `pnpm` gets cache preparation (`S/verification-package-manager.cjs`: exact `packageManager: pnpm@x.y.z` pin, selected version mounted read-only, else `VERIFICATION_ENVIRONMENT_UNAVAILABLE`).
- `profile: "host"` (`:520-544`): unsandboxed, but env is still only `PATH`/`LANG`/`LC_ALL` (no `HOME`).
- `defaultSandboxRunner` (`S/host-verification.cjs:226-235`) takes **no repository configuration**: `executor_sandbox` does not affect host verification at all. Only writable extra is `node_modules/.vite-temp` (`:209-224`).

## 4. Findings per item

### D1. Sandbox access: confirmed, two separate causes

The acceptance condition ("passes under the conveyor") has to hold in **both** sandboxes, and they fail differently. Attribution below is an inference from the profiles; the records cannot prove which sandbox produced a given text.

| `EVIDENCE.md` class | Agent sandbox (Claude) | Host sandbox (macOS) |
|---|---|---|
| Tool cache unreadable (`~/.cache/node/corepack/...` EPERM) | yes: read block | not EPERM: all reads allowed, but `HOME` is redirected so caches are **not found** (pnpm prepared) |
| Credential/cert unreadable (`~/.composer/auth.json`) | yes: read block | same redirect; `~/.ssh`, `~/.gnupg` explicitly denied |
| `listen EPERM 127.0.0.1` | platform-sandbox default (assumption) | yes: no `network*` rule |
| Unix socket/pipe (`tsx` pipe, `UnixListener::bind`) | platform-sandbox default (assumption) | yes: no `network*` rule |
| `ENOTFOUND` | unless `allowed_domains` | yes |
| Write outside run dir (`/var/folders/...`, `xcrun_db`) | yes | yes for `/var/folders`; `TMPDIR` is redirected, so only tools that ignore it |
| `/dev/fd` (`diff <(...)`) | unverified | only `/dev/null` is writable; reading `/dev/fd` is allowed by `file-read*` (needs a spike) |
| Operator state / main checkout `lstat` | yes: `denyRead` and read block | `stateRoot` is denied; other reads allowed |

- **Wider access:** the decided direction (per-repository opt-in) has a config home only for writes and domains in the agent sandbox, and only `profile: host` for the host sandbox. `profile: host` removes the whole sandbox for that exact argv rather than granting one capability, and still has no `HOME`.
- **Linux:** bwrap normally brings up loopback in a new network namespace, so loopback listen may already work there. **Assumption**, not tested.
- **Run effect:** host re-run failure returns `verification_failed` (`S/claude-delivery-host.cjs:1024-1032`; `S/codex-delivery-host.cjs:4140-4154`). There is one bounded executor repair for plain non-zero exits (`S/host-verification.cjs:361-363, 397-408`), and **none for epic-bound runs** (`S/claude-delivery-host.cjs:1047` `if (!failure || epic) return result;`; `S/codex-delivery-host.cjs:5133` `!epic && ...`). An environment cause cannot be repaired by the executor, so the ticket ends blocked. **STOP.**
- **Consumers:** `S/claude-delivery-host.cjs` (`:196-212`, `:671-697`, `:1024-1060`, `:1276-1280`), `S/codex-delivery-host.cjs` (`:579`, `:609-627`, `:641-702`, `:4586-4597`, `:5133-5150`, `:5587-5593`), `S/claude-runtime-host.cjs` (`:700-713`, `:776-792`), `S/codex-runtime-host.cjs:1096-1120`, `S/pipeline-config.cjs` (`:511-525`, `:1111-1119`), `S/validate-graph.cjs:384-386`, `S/executor-sandbox.cjs`, `S/verification-package-manager.cjs`. `createVerificationRunner` is also used by the Codex legacy spec path.
- **Other users of `command-runner.cjs`** (change-blast radius): `epic-restart.cjs:14`, `escalation-record.cjs:369`, `gsd-sync.cjs:15`, `repo-remedy.cjs:10`, `reviewers.cjs:260` use other exports (`runScoped`, `runBounded`, lock and timeout helpers).
- **Tests:** `T/command-runner.test.cjs`, `T/host-verification.test.cjs`, `T/executor-sandbox.test.cjs`, `T/claude-runtime-host.test.cjs`, `T/codex-runtime-host.test.cjs`.
- **Counts** from `EVIDENCE.md` (results / failed / of the failed, timed out): A 3072/277/0, B 211/21/0, C 78/12/0, S 774/29/4. A failed result is not proof of a sandbox cause.

### D2. Failed verification keeps no output: confirmed

- The runner returns `stdout`, `stderr` and hashes in memory (`S/command-runner.cjs:491-503`); `host-verification.cjs:273-280` records **only** `stdout_sha256`/`stderr_sha256`. The Codex legacy path does the same (`S/codex-delivery-host.cjs:671-684`).
- The error is just `"<argv>: failed"` (`S/host-verification.cjs:356-357`). The repair context carries command, evidence digest and a summary of at most 500 characters inside a 2 KiB bound (`:377-395`), so **the one repair never sees the failure output**.
- Constraint: `readEvidence` rejects evidence records over 1 MiB (`S/host-verification.cjs:326`) and the runner caps output at 1 MiB (`S/command-runner.cjs:334`), so kept output should be a bounded sidecar or tail, not inline in the sealed record.
- **Run effect:** NO alone; DEGRADE. **Consumers:** same hosts as D1, plus anyone diagnosing from `stateRoot/verification`.

### D3. Silent admission: confirmed

- `S/host-verification.cjs:130-131`: an argv that matches no allow-list entry is approved as `profile: 'sandbox'` with a 10-minute timeout (`:12`). No warning, no hold.
- `sandbox` entries match by **prefix**; `host` entries require the **exact** argv (`:123-126`). One extra argument silently moves a host command back into the sandbox.
- `not_allowed` only arises for an invalid profile value, which `pipeline-config.cjs:522-525` already rejects at load.
- **Run effect:** indirect; the failure surfaces later as D1. A certain refusal is knowable before launch. **Consumers:** `assignPlan`, `inspectPlan`, `validate-graph.cjs:384-386`, both delivery hosts.

### D4. Environment leak: narrowed

- **Refuted for host verification:** only `PATH`, `LANG`, `LC_ALL`, redirected `HOME`/`TMPDIR` (3.3).
- **Confirmed for agent shells:** `S/runtime-context.cjs:471-482` (`launchEnvironment`) copies every key; `S/claude-runtime-host.cjs:91-95` spreads it, adds two variables and removes only OpenAI/Codex keys (sensitive-subprocess scrubbing list at `:45-49`); `S/codex-runtime-host.cjs:1195-1210` removes model/API key variables, `ANTHROPIC_*`, GnuPG and SSH only.
- `T/run.sh:10` unsets only `CLAUDE_PLUGIN_ROOT`, `CLAUDE_CODE_ENTRYPOINT`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`; `:119-125` overrides `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `TMPDIR`, `XDG_*`, `GIT_CONFIG_GLOBAL`. It does not unset `SHIPYARD_GRAPH_DIR`, `SHIPYARD_ROLE_CHILD`, `GIT_CONFIG_COUNT`/`GIT_CONFIG_PARAMETERS`.
- PLAN verification commands call test files directly (`node --test tests/unit/...`, `.planning/config.json` `verification_commands.default`, from line 98), which **bypasses `run.sh` isolation** when the executor runs them.
- A test that reads live repository planning state: `T/host-verification.test.cjs:216-217` reads `.planning/config.json` (tracked file). A Grep for `REPOSITORY/.planning` in `T/` found only this one; other path spellings were not searched exhaustively.
- **Inference, not proven:** the S-repo `lstat ~/.local/state/shipyard/role-artifact-authority` errors come from tests run in the executor shell without HOME isolation.
- **Run effect:** DEGRADE.

### D5. Review packet overflow: confirmed, STOP

1. Ceilings: `ARCH_REVIEW_PACKET_TOKENS = 550000`, `CODE_REVIEW_PACKET_TOKENS = 262144`, `PROMPT_MAX_BYTES = 3000000` (`S/claude-role-host.cjs:37-40`). `buildPacket` (`:975-1004`) refuses `CONTEXT_PACKET_OVER_BOUND` only if overflow remains.
2. For code review, `S/context-packet.cjs:492-501` removes content from plan refs with acceptance criteria and optional refs (`content_omitted = true`); validation allows that (`:594`).
3. The result sealer requires string content on **every** required ref: `S/role-artifact.cjs:3120-3122`, `REVIEW_NATIVE_INVALID 'original code-review planning material differs'`.
4. So any packet large enough to trigger omission is built, the model runs and is paid for, and the result is then refused. Deterministic: a retry repeats it.

- History: omission from `647044785` (#710) and `0878fb861`; sealer check from `67335dd5f` (#787) and `647044785` (`git log -S`).
- The Codex path builds with the same ceiling (`S/codex-code-review-context.cjs:202-205`).
- Documented as a known limit in `docs/releases/v1.4.0.md:83-86`.
- Test: `T/context-packet.test.cjs:152` covers omission only; the omission-then-seal path is where the two rules disagree, and no test was found for it.
- **Consumers:** `claude-role-host.cjs`, `codex-code-review-context.cjs`, `codex-arch-review-context.cjs`, `role-artifact.cjs`, `claude-dispatch-adapter.cjs`, `codex-dispatch-adapter.cjs`, `codex-planning-context-host.cjs` (`:104` tells the reader to open omitted files), `deliver-dispatch.cjs:24`.
- Architecture review is not subject to omission (`role === 'code-review'` only); it refuses before launch if over 550000 tokens.

### D6. Example decision ids: confirmed for architecture review, STOP

- `S/codex-arch-review-context.cjs:695-699`: every `ADR-\d{3}` match in the concatenated PLAN texts (and in linked records) must resolve to a record, else `required architecture record is missing`. No word boundary, no notion of an example, placeholder or code span.
- Consumers: `S/claude-role-host.cjs:500` (Claude arch review) and `S/codex-arch-review-context.cjs:345`.
- Code review does not fail this way: `claude-role-host.cjs:312-365` with `adr-ingest.cjs:160-188` records `unresolved`.
- The refusal is raised before model launch, so it wastes no model call, but it is a false refusal that only an edit to the plans clears. That was done for phase 58: commit `4ebba87bc` (#846) changed four PLAN files.
- Introduced around `898ea3466`, `c7633d9e1`, `d8a70decb` (`git log -S`). Noted in `docs/releases/v1.4.0.md:87-89`.
- Test file: `T/codex-arch-review-context.test.cjs`.

### D7. Operator name in a public PR: confirmed

- `S/phase-code-review.cjs:588-589`: `git config user.name`, falling back to `os.userInfo().username`, stored in the extension record.
- `extensionLine` (`:280-288`) renders "extended by <operator> at <time>: <reason>"; `statusDescription` (`:290-309`) puts it into the commit status; `findingsComment` (`:354-357`) into the PR comment header. Publication is in `publish` (`:620-718`), not at `extend`.
- This is a **deliberate decision**: `.planning/architecture/ADR-035-human-granted-review-round.md:32` (R-7 Visibility). Changing it means amending or superseding that record.
- The OS-login fallback can publish an account name the operator never set anywhere.
- Other publishers of the operator name were **not** exhaustively audited (git commit authorship is a normal git behaviour and was not considered).
- Tests: `T/phase-code-review-publish.test.cjs:462-463, 583-615`. Operator docs: `commands/deliver.md:36, 1914`.
- **Run effect:** NO.

### D8. Base merge on stale base sha and leftover claim: confirmed in code, STOP

Sequence in `S/base-merge.cjs`:

1. `:579-587`: `expectedBase` = the PR's REST `base.sha` (`livePull`, `:139-143`).
2. `:609-629`: selector `base-repair-<digest(..., expectedBase)>`; `reserveEffect` and `linkEffect` run **before** the authority checks.
3. `:706`: inside `protectedRepair`, `remoteOid(branchBase) === expectedBase` else `the remote base moved before repair`. The linked claim is left outstanding.
4. Retry with the same `base.sha` fails the same way. Retry with a newer one has a new selector and is refused `EFFECT_HELD` by the still-held target (`S/run-controller.cjs:1819-1822`); legacy path message at `base-merge.cjs:614-619`.
5. `refAuthority` (`:155-163`) refuses other work while an outstanding effect holds the base refs.

- **External assumption, unverified:** that GitHub's `pulls.base.sha` lags the branch tip. The code defect (claim linked before a check that can fail, no settle on that failure) holds for any mismatch, including a base that moves between steps 1 and 3.
- Real conflicts: `base-merge.cjs:1125-1161` exits 1 leaving the merge in progress; resume exists only for guarded receipts (`:870`, `:964-983`). `S/claude-delivery-host.cjs:406-433` rejects `trusted base reconciliation failed` / `left unresolved conflicts or ambiguous evidence` (used at `:988-1004`), so a person is needed. `claude-delivery-host.cjs:649` and `codex-delivery-host.cjs:4810` print manual base-merge commands.
- **Consumers:** `sentinel.cjs` (`repairChild` `:2332-2364`, routing `:2484-2504`), `claude-delivery-host.cjs`, `codex-delivery-host.cjs`, `deliver-dispatch.cjs:1408`, `references/ci-fix.md:35-48,144`, `references/review-fix.md:46,118`, `references/pr-sentinel.md:282-296`. `dispatch-boundary.cjs`, `gate-trailer.cjs` and `log-event.cjs` import helpers from the same file.
- **Tests:** `T/base-merge.test.cjs`. A Grep for `remote base moved|stale base|base\.sha|conflicts remain|claim.*linked|not_applied` found no case for a leftover claim after this failure.

### D9. CI-hold remainder: narrowed

- `S/parent-moving.cjs:158-165` `repairIsLive` needs a board row for the repair ticket (no row means not live), not merged, not parked.
- `S/phase-repair.cjs:777-782` `open(cause)`: **no row means open**; a parked repair also stays open, so the cause reports `repair_in_flight` as waiting (`:811-812`).
- The two rules therefore disagree twice:
  - A newly admitted repair has no board row until the next state-sync (`deliver.md:1649-1667` runs state-sync before `ci-causes`), so `decideCause` (`S/failure-signature.cjs:785-807`) can answer `no_live_repair` and dependents may be charged an ordinary repair attempt. Noted in `docs/releases/v1.4.0.md:90-91`.
  - A parked repair frees dependents in `parent-moving` (`deliver.md:1287-1293`) while `phase-repair` keeps waiting; the deliver text treats waiting as needing nothing (`deliver.md:1665`). Whether a person is ever told on this branch was not traced.
- **Run effect:** DEGRADE; a silent wait is possible (unverified).
- Recently changed area: `e5b0d4b16`, `5b4242bca`, `0390dcf2e` (T-58-60/61/62).
- **Consumers:** `front.cjs:96`, `failure-signature.cjs:799`, `phase-repair.cjs`. **Tests:** `T/parent-moving.test.cjs`, `T/phase-repair.test.cjs`, `T/front.test.cjs`.

### D10. Epic PR command: confirmed

- `S/epic-branch.sh:300-304`: `pr`/`ready` call `deliver-dispatch.cjs aggregate-pr-number create|ready`; the usage comment (line 10) omits `--graph`.
- `S/deliver-dispatch.cjs:1809-1873` (`ordinaryScope`) requires `--graph` (`:1818-1820` `USAGE`), and refuses `EPIC_OWNER_REQUIRED` unless the phase is plain legacy, with no restart, no owner and no outstanding effect on the target including the integration branch (`:1856-1858`; `run-controller.cjs:1423-1432`).
- `aggregateRevision` (`:1653-1663`) requires the remote base to equal the PR's base oid; a base moved with an effect outstanding becomes `EFFECT_HELD` (`:1956-1958`, `:1990-1991`). This is the same stale-`base.sha` sensitivity as D8.
- **Wrong hint:** `S/state-sync.cjs:1952` prints `open it: epic-branch.sh pr <branch>` with no base, phase or `--graph`; following it fails with `USAGE`. The protected-run hint at `:1949` is complete. `deliver.md:1773-1781, 1825-1828` document the correct form.
- **Run effect:** STOP when an agent follows the printed hint without recovering, or when ownership/base checks refuse.
- **Consumers:** `epic-branch.sh`, `state-sync.cjs`, `deliver.md`.

### D11. Graph state: confirmed by code

- `S/validate-graph.cjs:486-494`: only rows in `delivery-state.json` with `status: merged` are exempt from contested-path checks; absent or unreadable state means every ticket is treated as live.
- `.planning/graph/delivery-state.json` is git-ignored (`git check-ignore -v` gives `.gitignore:11:.planning/graph/*`; `git ls-files .planning/graph` lists only `tickets.json`, `tickets.yaml`). In this worktree it does not exist (`ls .planning/graph`: `dispatches.json`, `provenance`, `tickets.json`, `tickets.yaml`).
- `:581-586`: any error exits 1 before the graph is written, so the previous `tickets.json` stays and consumers (`state-sync.cjs:485-517`, `pipeline-stats.cjs:66`, others) read a stale graph. `phase-repair.cjs:457` runs `validate-graph` to admit repair tickets.
- Default `cross_phase_contention` is `block` (`S/pipeline-config.cjs:584`); this repository's `.planning/config.json` does not set it.
- **Not verified:** that the validator fails here today (run was denied).
- **Run effect:** STOP for anything that must regenerate the graph (new repair ticket) in a checkout without delivery state.
- **Tests:** `T/validate-graph-epic-jira.test.cjs` and others.

### D12. Long-run limits

| Sub-item | Verdict | Evidence | Run effect |
|---|---|---|---|
| 30-minute run lease | Limit confirmed; failure path not shown | `S/run-controller.cjs:21`, `S/run-store.cjs:14`; expiry status `run-controller.cjs:175-189`. Hosts heartbeat during dispatch (`claude-delivery-host.cjs:1263-1297`, `codex-delivery-host.cjs:5527-5537`, `ci-wait.cjs:1617-1645`) | What stops **outside** a host process is unconfirmed |
| Stale `AUTO_MERGE` | **Confirmed** | `S/base-merge.cjs:522` (clean check), `:933`, `:1018` require it absent; the only `AUTO_MERGE` ref uses in scripts are reads (`:522, 933, 1018, 1089-1097`), none removes it | **STOP** for that base repair |
| Detached sentinel denied a shell command | Mechanism plausible; exact case unconfirmed | read block `claude-runtime-host.cjs:789`, no approval surface; review roles get `permissions.allow=[]` with tools `Bash,Read,Glob,Grep` (`claude-role-host.cjs:1300-1315`). This research session hit the same class of denial twice (section 1) | DEGRADE or STOP, depending on the command |
| False `FAILED` on cascade retarget | **Unconfirmed** | `S/sentinel.cjs:2228-2282` (`gh pr edit --base` `:2276`, `ok` from output type `:2280`), printed `:2652-2654`. No read-back of the live base was seen; cause of a false negative not identified | DEGRADE (assumption) |
| ci-fix failure text truncated | **Not reproduced as silent truncation** | Trusted ci-fix path does not cut: a job log over 256 KiB exceeds `maxBuffer` and is **refused** as `GitHub observation unavailable` (`S/ci-fix-context.cjs:12, 59-74, 137`). The epic/shared-cause path keeps only the **last 200,000 characters** (`S/phase-repair.cjs:45-46, 636-642`). The 2 KiB/500-char bounds belong to verification repair (D2) | Refusal on a large log would be **STOP** for that ci-fix; not exercised |
| `gsd-sync` check blocked/stale in worktrees | **Confirmed by running** | `node plugins/delivery-pipeline/scripts/gsd-sync.cjs --check --json` here: `ok:false`, 423 blockers, first `delivery-state.json must be an object`, then missing/stale STATE, REQUIREMENTS, ROADMAP, SUMMARY files; `drift: 0`. Code: `S/gsd-sync.cjs:625, 640, 1343-1349` | DEGRADE (noise, false blocked) |

`Makefile:91-92` (`test-gsd-sync`) is one consumer of the gsd-sync check.

### D13. Tests and decomposition

- **Recorded lease flake: fixed.** `.planning/backlog/codex-plan-checker-lease-test-flakes-on-ci.md` describes `leaseTtlMs: 120`. The named test now uses `manualClock` and `manualHeartbeat` (`T/codex-decompose-host.test.cjs:632-638`), and a Grep of `T/` finds no `leaseTtlMs: 120`. The backlog note is stale.
- **Wall-clock assertions remain** (candidate flakes, none observed failing): `T/ci-wait.test.cjs:1363, 1388`; `T/command-runner.test.cjs:91`; `T/archive-lock-liveness.test.cjs:117, 134, 157, 189`. Which tests `EVIDENCE.md` or delivery notes mean by "timing tests" should be pinned before ticketing.
- **gen-codex with `codex` on PATH: confirmed mechanism.** `T/gen-codex-shipyard.test.cjs:1083-1094` looks up `codex` on PATH and, if present, uses the real app-server discovery (`discoverThroughAppServer`, `:980`) instead of the fake. Result depends on the host. The failure itself was not reproduced.
- **Decomposition misses** (dependent tests, mirrors, shared-file ordering): not checked against code; remains a delivery note. Relevant fact: script changes have a generated mirror under `plugins/shipyard/host/plugins/delivery-pipeline/` (`git ls-files` confirms mirrors of `host-verification.cjs`, `command-runner.cjs`) with `plugins/shipyard/package-build.json`, so any ticket editing a script also touches generated files.
- **Run effect:** DEGRADE; a flaky test inside a PLAN verification command becomes a D1-style STOP.

### D14. Release tooling

- `scripts/ensure-gsd-plugin.cjs:14-20`: `timeout: 180000` for Codex `plugin list --json` (`:22-27`). `:45` removes `CODEX_HOME/shipyard-gsd-marketplace`. Whether a cold profile needs more than 180 s is a runtime fact, **unverified**. `bootstrap-shipyard-plugin.cjs:10` imports the same module.
- `scripts/install-shipyard-marketplace.cjs:125-160`: if the registered source differs, `plugin marketplace remove shipyard` (`:148`) runs before `add <source>` (`:150`), with rollback to the former source (`:154-155`). If `--source` is the registered marketplace's own checkout, the removal can delete it first. The Codex CLI deleting the directory is an **external assumption**. Claude path similar (`:201-211`).
- Dispatch: `scripts/ensure-gsd-core.sh:324-331`; documented use `--source "$PWD"` (`README.md:84, 165`). Timeouts: 30 s capture, 300 s run (`:30-39`).
- **Run effect:** NO. **Test:** `T/marketplace-installer.test.cjs`.

## 5. Cross-cutting facts for planning

- **Must items that stop runs today:** D1 (Must 1), D5 and D6 (Must 3), D8 (Must 4). Also run-stopping and candidates for "others confirmed" under Must 4: D10, D11, stale `AUTO_MERGE` (D12). Must 2 is D2. Must 5 is D7.
- **D8 and D10 share one root:** trusting PR `base.sha` against a separately read remote tip.
- **D1 needs a decision per sandbox.** A change to only `executor_sandbox` cannot make a host re-run pass, and a change to only the host profile cannot make the executor's own runs pass.
- **Default behaviour is a constraint:** `PROBLEM.md` puts default widening of sandbox permissions out of scope, while Must 1 asks that tool-cache reads and loopback listening pass, "wider access only by explicit per-repository opt-in". Whether loopback and cache reads are the default or part of the opt-in is for the decision record; today neither exists in either form (except whole-command `profile: host`).
- Generated mirror files change with every script edit (see D13).

## 6. Open questions

- [ ] Which runtime (Claude or Codex) does each acceptance repository use for delivery, and which OS runs them? The two agent sandboxes and two host backends differ. — owner: operator
- [ ] Which sandbox produced each `EVIDENCE.md` error class? Records keep no output, so transcripts are the only source. — owner: investigation orchestrator
- [ ] Does the Claude read block also refuse reads of paths listed in `allow_write`, i.e. is an `allow_write` cache grant already enough for cache reads? — owner: spike
- [ ] Does the Codex `:workspace` profile allow reads outside the workspace and loopback listening? — owner: spike
- [ ] Does GitHub's `pulls.base.sha` lag the base branch tip, and by how long? — owner: external research
- [ ] Which installed plugin version produced the failures? — owner: operator
- [ ] Which tests does D13 mean by "lease/timing" flakes, given the recorded one is fixed? — owner: operator
- [ ] What produced the false `FAILED` retarget report (D12)? Needs the original report line. — owner: operator
- [ ] Does a parked repair ever surface to a person on the `repair_in_flight` path (D9)? — owner: decomposition research

## 7. Recommended spikes (throwaway code; not run here)

- `/gsd-spike "Run loopback listen, unix-socket bind, diff <(..), corepack and composer cache reads under the current Claude executor sandbox settings and under command-runner's darwin and linux profiles; record pass/fail per cell"`
- `/gsd-spike "Find the narrowest macOS Seatbelt and Claude sandbox settings that allow loopback listen and tool-cache reads without allowing outbound network or credential reads"`
- `/gsd-spike "Reproduce the base-merge leftover claim with a fixture whose PR base.sha trails the remote tip, and confirm what releases the claim"`

## 8. Commands run

All from the worktree root.

| Command | Result |
|---|---|
| `git rev-parse HEAD` | `468adb688c91563ce21b59bfeb90baf3e9150a3f` |
| `git status --porcelain` | only the untracked investigation directory |
| `git tag --contains HEAD`; `git branch -a --contains HEAD` | `v1.4.0`; includes `origin/main` |
| `git log -S'<string>'` for `blockReadsOutsideWorkingDirectories`, `executor_sandbox`, `code review gets plan criteria in role_context`, `original code-review planning material differs`, `required architecture record is missing` | commits cited above |
| `git show 4ebba87bc` | example-id edits in four phase-58 PLANs |
| `git ls-files .planning/graph`; `git check-ignore -v .planning/graph/delivery-state.json` | see D11 |
| `git ls-files` for two mirrored scripts and `package-build.json` | all tracked |
| `node plugins/delivery-pipeline/scripts/gsd-sync.cjs --check --json \| node -e <summarise>` | see D12 |
| `ls .planning/codebase`, `ls .planning/graph` | no maps; no `delivery-state.json` |
| Read / Grep / Glob over the cited files | line references above |
