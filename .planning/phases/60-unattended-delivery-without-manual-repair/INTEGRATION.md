# Integration: phase 60-unattended-delivery-without-manual-repair

**Verdict: passed.** There are 0 blocking findings and 6 informational findings.

| Item | Value |
|---|---|
| Head | `444af0cdfc9d300256272c33c0cdf3f5997cb4de`, tree `3bf35de083d377a1434ca8d421cab17e06d29031` |
| Base | `origin/main` = `70ea8177f48abe94d027227625d9ef65c84e43e2`, tree `6d679f1d24a1e34cb6a4c2b32fc4420f399048a1` |
| Merge base | `70ea8177f48abe94d027227625d9ef65c84e43e2` |
| Tickets | T-60-01 to T-60-16, PRs #870 to #884 and #888 |

Identity was checked with `git rev-parse HEAD HEAD^{tree} origin/main origin/main^{tree}` and `git merge-base`. All values match the packet, and `git status --short` was empty.

## How this was checked

- The review was static. I read the combined diff of every changed product script, both workflow files, the installers, the manifests, the hook, the README and the release note with `git diff 70ea8177...444af0cd -- <path>`.
- For the test files I listed the added case names and the removed lines, and read selected cases. I did not read every test body.
- **No test suite was run.** The role allows read-only commands only. Statements about tests below mean that the case exists, not that it passed here.
- CI status, the macOS real-sandbox run and any Linux run were not observed.
- Four compound shell commands were refused by the session's permission mode and did not run. I repeated the checks I needed from them with the search and read tools or with narrower commands.

Commands that ran and their results:

| Command | Result |
|---|---|
| `cmp` of each changed file under `plugins/shipyard/host/` with its source, through `git show` | 21 of 21 equal |
| `node scripts/refresh-runtime-digests.cjs --check .` | exit 0 |
| `node -e` over `.planning/config.json` | 88 entries: 84 name a test file and all have `timeout_s` 3600; the other 4 have 600 |
| `grep -c` of the prefixes in `tests/unit/base-merge.test.cjs` | `remote-tip:` 4, `base-pin:` 8, `stale-auto-merge:` 4, `claim-settle:` 6, `older-claim:` 13, `duty-reuse:` 4 |
| `grep -c` of the seven required README phrases | each at least 1 |
| `git tag -l "v1.6*"` | empty |
| `grep` for internal ids in `docs/releases/v1.6.0.md` | no match; Added, Changed, Known limits and Validation are present |
| Search for `STALE_LOCK_MS` in the installer scripts, their packaged copies, the installer tests, the README and the release note | no match |

## 1. Cross-ticket coherence

**Repair claims (T-60-01, T-60-02, T-60-15).**
- One judgment, `judgeRepair` (`plugins/delivery-pipeline/scripts/base-merge.cjs:483`), decides every settlement. It is used by the repair run, `settleUnpublishedRepair` (`:552`), `settleIdleRepair` (`:560`) and `claimRepairDuty` (`:580`).
- Sentinel calls `claimRepairDuty`. Admission calls `settleIdleRepair` through a lazy require (`epic-admission.cjs:1163`). Restart calls `settleUnpublishedRepair` with `unable` and `observe`, then settles through its existing path. The seam that plan 02 left open is connected.
- `epic-restart.cjs:499` already reads `recovery.sentinel_actions`. The new repair records carry the `pid` and `group` it needs, so a live repair still holds a restart.
- The journal and the repair script share the exported `includesBase` rule. `holdsBase` (`log-event.cjs:475`) adds a check that the branch on origin still contains the settled base.

**Lease and limit (T-60-03, T-60-04).**
- `renewVerifiedLease` (`run-controller.cjs:654`) is the only caller that recovers an expired lease. The interval heartbeat stays strict because `heartbeat` needs an explicit `recoverExpired` (`:2410`).
- Claude renews in `verifyCommit`. Codex renews in `collectVerificationEvidence` (`codex-delivery-host.cjs:638`), which covers both of its call sites (`:4211`, `:5238`).
- Both hosts refresh the in-flight row before each command. `inflightRowLive` reads `refreshed_at` first (`dispatch-record.cjs:1097`), and a search found no other reader that applies the in-flight time limit to `started_at`.

**Verifier write policy (T-60-05, T-60-06, T-60-07).**
- The legacy Codex runner calls the same `launchAccess`, `guardCommand`, `defaultSandboxRunner` and `restoreScopedSource` as host verification. No second discovery exists.
- The set is read once before the first command, also when a host-profile command runs first.

**Prompts (T-60-08, T-60-09).** The Claude and Codex texts state the same rule. The Codex retry text no longer asks to reproduce a host-assigned failure.

**Publication (T-60-10).** The dispatcher and `base-merge` share `landedParent` and `containedIn`. The gates before a reservation use the sealed base.

**Projection and preflight (T-60-11).** The preflight tolerance is limited to files that equal the projection's own output (`gsd-sync.cjs:1416`, `sentinel-preflight.cjs:190`).

**Installed copies.** `scripts/install-shipyard-capability.sh:91` copies every script, so the new requires between scripts are present after an install.

The duplicated helpers are listed as I2 and I3. They agree today and contradict no decision.

## 2. Architecture (ADR-042)

| Decision | Result |
|---|---|
| R-8 verifier writes | Opt-in worktree write. Protected denies follow the grant rules and denied paths come last (`command-runner.cjs:556`, `:588`). |
| R-9 environment | The allow list is still `PATH`, `LANG`, `LC_ALL`, with test cases for both profiles. |
| R-10 executor limits | Stated in the executor, retry and repair prompts and in the Codex block. |
| R-11 time limits | Lease recovery (#872) was merged before the raised limit (#873). Takeover cases exist for both hosts. |
| R-12 base merge | Remote tip pinned (`base-merge.cjs:800`), stale `AUTO_MERGE` retired (`:876`), claims settled. |
| R-13 publication and planning state | `applyFromSealedBase` (`base-merge.cjs:1487`), `effectiveObservation` (`gsd-sync.cjs:682`), `recordedName` (`validate-graph.cjs:135`). |
| R-14 installer | 300 s for the Codex list in both scripts, 600 s for wrappers and for the hook. |

R-1 to R-7 and R-15 to R-18 belong to the second phase and are not expected here (R-19).

## 3. Acceptance sweep

"Met in code" means the merged code and a named case show the behaviour. The criterion "CI is green at the merge head" is **unknown** for every ticket that states it.

| Ticket | Result | Evidence |
|---|---|---|
| T-60-01 | Met in code | `includesBase` (`base-merge.cjs:122`), `dutyIncludes` (`:208`), refusal cases at `base-merge.test.cjs:704`, `:928`, `:982` |
| T-60-02 | Met in code | Work is written to `refs/shipyard/unpublished/` and read back before the reset (`:444`); settlement failures are reported beside the refusal |
| T-60-03 | Met in code | `run-controller.test.cjs:174`, `:202`; `codex-delivery-host.test.cjs:1946`, `:1993`; epic lease case at `:2017` |
| T-60-04 | Met in code | `host-verification.cjs:13`; config count above; `codex-delivery-host.test.cjs:1968`; `claude-delivery-host.test.cjs:645` |
| T-60-05 | Met in code; real-sandbox runs unknown | The non-opt-in branch keeps the old rule order; exact-text and real-sandbox cases exist |
| T-60-06 | Met in code; macOS run unknown | `worktreeAccess` (`host-verification.cjs:447`), `GUARDED_FOLDERS` (`:283`), link restore with rename aside (`:499`) |
| T-60-07 | Met in code | Shared functions in the legacy loop; README section "What a verification command can write"; the docs smoke script was not run |
| T-60-08 | Met in code | `withHostVerification` (`claude-delivery-host.cjs:731`) adds nothing on an invalid, empty or oversized list; angle brackets are escaped in both prompts |
| T-60-09 | Met in code | `codex-delivery-host.cjs:4018`; the pinned phrase about invalid commands is kept |
| T-60-10 | Met in code | Sealed-base conditions at `base-merge.cjs:1487`; refusals before a claim at `deliver-dispatch.cjs:1287`; the README states the three holds |
| T-60-11 | Met in code | `projectRequirements` (`gsd-sync.cjs:828`) merges with the owned file; the recorded summary is kept byte for byte |
| T-60-12 | Met in code | Precedence is explicit, live, recorded, computed; only the Jira segment follows the current key (`validate-graph.cjs:172`) |
| T-60-13 | Met in code | List 300 s, wrappers 600 s, hook 600 s; the Claude list and other calls keep their limits |
| T-60-14 | Met in code | Manifests read 1.6.0; no tag; the limits named in the plan are in Known limits; Validation claims no Linux or live run |
| T-60-15 | Met in code | `retainedRepairDuty` (`sentinel.cjs:2333`), `releaseIdleDuties`, restart ordering of a duty before its guard; `guardAdmit` stays synchronous |
| T-60-16 | Met in code | `scripts/bootstrap-shipyard-plugin.cjs:90-94` refuses any existing lock; the case at `marketplace-install.test.cjs:175-180` keeps a 24-hour-old lock in place. The commit changes exactly the six listed files. |

The release note still mentions `install.lock`. It describes a leftover lock as a known limit with a manual remedy and mentions no takeover, which fits T-60-16.

## 4. Untraced-mechanism sweep

| Addition | Trace | Result |
|---|---|---|
| `refs/shipyard/unpublished/` | T-60-02 acceptance criteria | traced |
| `recovery.unpublished_repairs` | T-60-02: keep the ref name with the settlement evidence | traced, see I4 |
| `recovery.sentinel_actions` fields `group` and `returned` | T-60-15: a duty still in use, or waiting for its dispatch, keeps its claim | traced |
| `refreshed_at` and `refreshInflight` | T-60-04 scope | traced |
| Protected `.claude`, `.codex`, `.venv`, `vendor` | T-60-06 scope, operator decision | traced |
| Jira key segment rule | T-60-12 scope, operator decision | traced |
| Preflight tolerance, and restoring intact projection files before a fast-forward | T-60-11 scope: tolerate only files the sync generated and marked | traced |
| Holding a conflict that the ordinary merge would hide | T-60-10: a real conflict with later epic work holds publication | traced |
| Install-lock takeover | none | removed by T-60-16 |
| Restore of scoped source after a rejected command | REQ-270 and R-8: a command that changes the scoped source tree still fails | traced by purpose, see I1 |

I weighed the last row most carefully, because no plan names the restore. Version 1.5.0 kept the worktree read-only, so a rejected command could leave no edit behind. With a writable worktree, a rerun would take the edited tree as its starting point and could pass. The restore keeps the required failure effective. It lives in an existing module, adds no command, config key or state file, and replaced files are moved aside or rebuilt from the recorded tree.

## 5. Findings

All six are informational and `blocking: false`.

- **I1 (T-60-06).** The host restores scoped source after a rejected command. `host-verification.cjs:539`, `:499`; `README.md:911`; `docs/releases/v1.6.0.md:43`; test at `host-verification.test.cjs:1304`.
- **I2 (phase).** Two ancestry helpers have different error policies. `base-merge.cjs:122` returns false when GitHub cannot be read; `deliver-dispatch.cjs:885` throws except on HTTP 404.
- **I3 (T-60-15).** The never-dispatched test is written separately in three scripts, and admission uses a looser status check. `base-merge.cjs:342`, `sentinel.cjs:2333`, `epic-restart.cjs:845`, `epic-admission.cjs:1163`.
- **I4 (T-60-02).** `recovery.unpublished_repairs` is written and never read. `base-merge.cjs:505`, `:510`.
- **I5 (T-60-08).** The Claude host verifies an unchanged review repair before threads are resolved. `claude-delivery-host.cjs:982`, `:987`.
- **I6 (T-60-13).** The lock is released even when the last isolation check throws, and a failed plugin list reports its cause. `scripts/bootstrap-shipyard-plugin.cjs:157`, `scripts/install-shipyard-marketplace.cjs:35`.

## 6. Unknown, with the next check

- **CI at the head.** Not observed. Next check: read the check results of the epic pull request at `444af0cdfc9d300256272c33c0cdf3f5997cb4de`.
- **macOS real-sandbox proof for T-60-05 and T-60-06.** Not observed. Next check, on a macOS host outside every sandbox: `SHIPYARD_REQUIRE_OS_SANDBOX=1 node --test tests/unit/command-runner.test.cjs tests/unit/host-verification.test.cjs`. It must exit 0 with 0 skipped.
- **Facts that the plans ask a summary to record.** No SUMMARY file for this phase is in the tree at the head. Planning files are outside this judgment, so this is not a finding.

## Verdict

`passed`. No fix ticket and no human question.
