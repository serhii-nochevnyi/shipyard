# INV-026 research: constraints

- Line: `constraints`
- Source revision: `468adb688c91563ce21b59bfeb90baf3e9150a3f` (`git rev-parse HEAD`)
- Policy hash (from the dispatch packet): `eea84ef773fd055915d415d2775c5043c8605111f964ea0ff8ad5ef4a55973b6`
- Policy signals (as supplied): `{}`
- Selection resolved by the caller: `claude-sonnet-5-6/xhigh` (caller-supplied; this research did not verify it)
- Status: completed, with the unknowns in section 9
- `S/` = `plugins/delivery-pipeline/scripts/`. `[Kn]` points to the command log in section 10.
- Confidence: **High** = read in code, test or accepted ADR; **Medium** = derived from those; **Assumption** = not checked.

## 0. The constraints that most affect the options

1. There are two different sandboxes: the **executor sandbox** (runtime-provided, model agents) and the **host verification sandbox** (`S/command-runner.cjs`). The only existing opt-in, `delivery_pipeline.executor_sandbox`, covers executor writes and Claude domains. It has no read or loopback field, and the verification sandbox has no opt-in at all (B-4, B-7).
2. Earlier decisions say "no sandbox widening" for host verification. A loopback opt-in needs an explicit new ADR decision (B-9).
3. The `verification_commands` digest is pinned into delivery candidates. A new normalized field must be absent when not set, or in-flight candidates go stale at upgrade (K-3).
4. Retained output cannot be embedded in the authenticated verification record: its reader rejects a file over 1 MiB (K-2).
5. ADR-035 R-7 **requires** the operator name in the public comment and commit status. The D7 Must conflicts with it, so R-7 must be amended (V-6).
6. Editing producer scripts or reviewer references makes sealed review verdicts owed again (K-5, K-6).
7. CI runs on Linux only. macOS sandbox behaviour (where the evidence errors come from) is not proven by CI (G-4).
8. Every new config key, state file or command must be named by a requirement or ADR decision, or review blocks it (G-9).
9. `validate-graph.cjs` exits 1 in a clean clone of the base (898 errors); Gate 2 needs a graph directory with delivery state (G-10).

## 1. Product constraints

| id | constraint | source | confidence |
|---|---|---|---|
| P-1 | Must: a command that passes on the host and needs only tool-cache reads or loopback listening passes in all four acceptance repositories (A, B, C, S); wider access only by explicit per-repository opt-in. | `PROBLEM.md` [K1] | High |
| P-2 | Out of scope: default widening for every repository; automatic tuning or provider switching; **new approval prompts during a run**; phase size above 15 tickets. | `PROBLEM.md`, `RESEARCH-CONTRACT.md` [K1] | High |
| P-3 | The 15-ticket limit is a user decision. No plugin code enforcing it was found (search for `phase size`, `15 tickets`, `phase_max` in `plugins/delivery-pipeline` returned nothing). | [K20] | High for the decision, Medium for "not enforced" |
| P-4 | Admission must not start asking for approval: PLAN commands run sandboxed by default "without per-ticket allowlist approval", and a sandbox failure "never falls back to host execution or requests blanket approval". A fix for D3 can add a message or a preflight, not an approval gate. | `plugins/delivery-pipeline/skills/delivery-rules/SKILL.md:162-165`; `tests/unit/host-verification.test.cjs:233,287,316` [K11, K21] | High |
| P-5 | Access, inputs and approvals are asked once at Gate 2 and recorded as names plus presence checks (ADR-040 R-16; `commands/decompose.md:691`). This is the existing pre-run place to raise a missing opt-in. | [K9, K22] | Medium |
| P-6 | Read-only review roles never receive sandbox extensions; Codex epic `guard`/`duty` launches get `allowWrite: []`. | `README.md:822`; `S/claude-runtime-host.cjs:782-785`; `S/codex-delivery-host.cjs:4629-4631` [K6, K7] | High |
| P-7 | Sandbox configuration is read from the project root, never from the ticket worktree (the agent must not grant itself access). | `README.md:822-823`; `S/claude-delivery-host.cjs:195-212`; `S/codex-delivery-host.cjs:579-585,4583-4589` [K6] | High |
| P-8 | Public text in target repositories stays neutral: no internal ticket ids or Shipyard markers. | `S/codex-delivery-host.cjs` `executorResultPrompt`; `S/phase-code-review.cjs:593-598` (`pr-hygiene`) [K6, K13] | High |

## 2. Security boundaries

### 2.1 Host verification sandbox

- **B-1 macOS profile** is `deny default`, `file-read*` allowed for everything, writes only to the per-run directory, the temp root, `/tmp` and `/private/tmp` (plus declared scratch), and explicit read/write deny entries. **No network rule exists**, so listen, connect and unix sockets are denied. `S/command-runner.cjs:373-387`. High [K3].
- **B-2 Linux** uses `bwrap --unshare-all ... --clearenv` and mounts only `/usr,/bin,/sbin,/lib,/lib64,/etc` plus the read-only paths. So on Linux caches outside those paths are not visible, and the network namespace is private. `S/command-runner.cjs:333,389-409`. High for the arguments [K3]. That loopback is up inside that namespace is an **Assumption** (no test found for it).
- **B-3 Fixed inputs:** `HOME` and `TMPDIR` are the per-run directory; the environment allow-list is `PATH, LANG, LC_ALL`; denied paths are the host state root, `~/.gnupg`, `~/.ssh`, `GNUPGHOME`, `SSH_AUTH_SOCK`; no backend means refusal, never a bare process. `S/command-runner.cjs:350-367,437,460-461,510-516`; `S/host-verification.cjs:226-235`; `S/codex-delivery-host.cjs` `verificationRunner`. High [K3, K4, K6].
- **B-4 No opt-in exists** for this sandbox. `verification_commands` entries allow only `argv`, `profile` (`sandbox`|`host`) and `timeout_s`; unknown fields make the entry be skipped with a warning. `S/pipeline-config.cjs:510-539`. The only wider mode is `profile: "host"`, admitted **only on an exact argv match**. `S/host-verification.cjs:117-134`. High [K4, K8].
- **B-5 One scratch exception exists** and is the precedent for a narrow, code-owned allowance: `node_modules/.vite-temp`, which must be a real directory inside a read-only root and outside denied paths. `S/command-runner.cjs:440-446`; `S/host-verification.cjs:209-224`. High [K3, K4].
- **B-6 What it protects against:** the code under test is model-written. Commands come only from the pinned PLAN text, and an executable resolving inside the worktree is refused (`S/host-verification.cjs:185-207`). Pinned by the hostile-fixture test: protected read, outside write and **network** are all denied (`tests/unit/command-runner.test.cjs:241-286`); the pnpm test pins empty `HOME` and no network (`:394`). High [K4, K12]. An opt-in must leave the default case of these tests unchanged (Medium).

### 2.2 Executor sandbox

- **B-7 Claude:** sandbox enabled, `failIfUnavailable`, no unsandboxed commands, writes to the worktree plus opt-in paths, `network.allowedDomains` only if declared, credential env vars denied, and `permissions.blockReadsOutsideWorkingDirectories: true`. No `allowRead` or local-binding setting is passed. `S/claude-runtime-host.cjs:776-790`; pinned by `tests/unit/claude-runtime-host.test.cjs:298-300`; search for `loopback|allowLocalBinding|allowUnixSockets|network-bind` in the plugin returns nothing. High [K7, K23]. That the read block is what makes tool caches unreadable for executors is **Medium** (inferred from the settings and `EVIDENCE.md`; not reproduced).
- **B-8 Codex:** a permission profile extending `:read-only` or `:workspace` with deny rules and opt-in **write** paths; write extensions overlapping a protected path are refused; `allowed_domains` is ignored with a notice. `S/codex-runtime-host.cjs:1096-1124`; `S/codex-delivery-host.cjs:4583-4598`. High [K6, K7]. Whether Codex permission profiles can grant extra reads or loopback only is **unknown** (U-2).
- **B-9 `executor_sandbox` path rules** (keep them for any read extension): absolute or `~/`, no glob, no `..`, at most 32 entries; refused if it is `/`, contains `$HOME` or the worktree, or overlaps `~/.claude, ~/.codex, ~/.ssh, ~/.gnupg, ~/.config/gh, ~/.config/git, ~/.gitconfig, ~/.local/state/shipyard, ~/.agents` or the Git common directory. `S/executor-sandbox.cjs` (`shapeError`, `protectedRoots`, `resolveExecutorSandbox`). Note that this list does not name `~/.aws`, `~/.config/gcloud`, `~/.npmrc`, `~/.composer`; for a **write** allowance that may be acceptable, for a **read** allowance it would expose credentials. High for the list [K5], Medium for the implication.
- **B-10 Decisions to amend:** INV-007 locked "Executor work is verified host-side, outside the agent sandbox ... **No sandbox widening**", and rejected a declared verification environment inside the sandbox (`.planning/investigations/INV-007-target-project-scale/DECISIONS.md:11-14`). ADR-020 keeps "the agent sandbox is not widened" and lists widening under out of scope. The later `executor_sandbox` opt-in (commit `ef25963ee`) widened the executor side; **no ADR text mentioning it was found** in `.planning/architecture` [K38]. The new ADR should state the opt-in as an amendment to ADR-020. High for the texts, Medium for "no ADR records `ef25963ee`" [K10, K14].
- **B-11 Scope of the opt-in key:** `executor_sandbox` is one object per project, not keyed by repository. Per-repository keys follow ADR-020: registered in `pipeline-config.cjs`, keyed `owner/repo`, `delivery_pipeline.*` wins, bad shapes warn and fall back. `repoValue` also falls back to a `default` key (`S/pipeline-config.cjs:541-549`), which would grant every repository of the project; decide whether an opt-in honours `default` (U-4). High [K8, K10].
- **B-12 Invalid config permits no mutation** (ADR-004 family, REQ-30; `validate-graph.cjs:381` rejects invalid config). A broken opt-in must fail closed. High [K15, K24].

## 3. Compatibility constraints (receipts, records, pins)

- **K-1 Receipts and the model boundary do not move.** resolve → validate → launch → receipt (ADR-014, `CLAUDE.md`); ADR-020 "the receipt shape does not change". A preflight that runs commands on the host launches no model and needs no receipt. A preflight must run **before** the launch to satisfy "raised before a model is launched". High / Medium [K2, K10].
- **K-2 Authenticated evidence record.** `shipyard.host-verification.v1` is HMAC-sealed, digest-named, written exclusively with mode 0600 under `<stateRoot>/verification/` (0700), and `readEvidence` returns null for a record over `MAX_OUTPUT` = 1 MiB (`S/host-verification.cjs:11,289-340`). Each stream is already bounded at 1 MiB, so embedding output can make a valid record unreadable and the candidate "stale" (`S/codex-delivery-host.cjs:4513-4520`). The second record type `shipyard.verification-record.v1` also stores hashes only (`:55,672-690`). Keep output in separate host-private files referenced by the existing `stdout_sha256`/`stderr_sha256`. Redaction changes bytes, so a redacted copy will not match those digests (the record must keep the raw digest or add a second one). High for the limit [K4, K6], Medium for the design consequence. The state root is deny-listed for both sandboxes, so agents cannot read retained files; the repair prompt receives only a diagnostic bounded to 2 KiB, one attempt (`:377-395`). High.
- **K-3 Allow-list digest.** `allowListDigest(verification_commands)` is stored in candidates and rechecked (`S/codex-delivery-host.cjs:402-404,926,2044,2803-2813,4509,3727-3729`). A config edit mid-run, or a normalized entry that gains a default field after upgrade, changes the digest and can stop the run (`REPAIR_SUBJECT_CHANGED` / `IDENTITY_CHANGED`). Omit new fields when unset, as `timeout_s` does. Older installed bundles skip an entry with an unknown field. High [K6, K8].
- **K-4 Assignment bounds:** approved command assignment ≤ 16384 bytes; `timeout_s` 1–3600; default 10 minutes; PLAN commands are argv only (shell operators refused unless via explicit `bash -c`/`sh -c`). `S/host-verification.cjs:12-13,62,117-156`; `S/pipeline-config.cjs:527-529`. High [K4, K8].
- **K-5 Focused arch-review verdicts pin producer bytes.** Claude: `claude-role-host, claude-runtime-host, claude-dispatch-adapter, claude-reference-content, context-packet, codex-arch-review-context, role-artifact, model-policy, model-policy-internal, architecture-target, dispatch-boundary` (`S/codex-arch-review-context.cjs:568-573`; checked at `S/role-artifact.cjs:1697-1709`). Codex pins a similar set including `codex-delivery-host`, `codex-runtime-host`, `lock`, `plan-delivery` (`S/codex-arch-review-context.cjs:818-823`). So D1 (executor side), D5 and D6 invalidate retained verdicts; active epics need a drain or a release note. High [K16].
- **K-6 Reviewer reference digest is part of the review counter** (`S/code-review-core.cjs:69,694`; ADR-035 context and R-8; v1.4.0 known limits). Editing `references/*.md` owes verdicts again once. High [K9, K17].
- **K-7 Runtime-file digest pin** covers exactly two files: `S/claude-dispatch-adapter.cjs` and `S/runtime-adapters.cjs` (`tests/unit/runtime-file-digests.json`; enforced by `tests/unit/source-contract.test.cjs:1784-1791`). `node scripts/refresh-runtime-digests.cjs --check` exits 0 at base. None of D1–D14 names these files. If one is touched: `make refresh-runtime-digests` plus the printed `Runtime-Digest-Refresh:` trailer. High [K18, K19].
- **K-8 Policy version** `adr-014.v10`; a policy change forces active runs to finish or park (v1.4.0 notes). No D item needs a grid change; do not include one. High [K17].

## 4. Review constraints (D5, D6, D7)

- **V-1 Bounds:** code-review packet 262144 estimated tokens, arch-review/integrator 550000, sentinel 40000, prompt 3,000,000 bytes, architecture corpus 768 KiB (`S/claude-role-host.cjs:34-41,341-347,989-1001,1061-1063`). `CODE_REVIEW_PACKET_TOKENS` is imported by the Codex code-review context. High [K25].
- **V-2 No partial review.** ADR-033 R-1: a route that cannot close its proof escalates and never accepts a partial review; the prompt refusal says "without omitting required inputs". A D5 fix may route, partition or refuse early; it may not drop required plans. ADR-040 R-4 (portion reviews) is the existing large-epic mechanism. Code-review has no window ceiling rung (grid), so raising the bound needs a measured window (ADR-033 R-10). High [K9, K25].
- **V-3 Known limit on record:** v1.4.0 states that plan texts are left out above 262144 tokens and the verdict cannot be sealed after the model ran. High [K17].
- **V-4 D6 must keep the real refusal.** A genuinely missing ADR must still stop the review: `tests/unit/codex-arch-review-context.test.cjs:64,441`, `tests/unit/claude-role-host.test.cjs:1596`. Current rule: every `ADR-ddd` mention in the seeds and in selected records needs a primary file (`S/codex-arch-review-context.cjs:687-700`; the same function serves both runtimes, `S/claude-role-host.cjs:500`). v1.4.0 lists this as a known limit. High [K16, K17].
- **V-5 Packet bound tests:** `tests/unit/claude-role-host.test.cjs:536,1697,3401` expect `CONTEXT_PACKET_OVER_BOUND`. High [K26].
- **V-6 D7 conflicts with ADR-035.** R-3 records the caller's git identity (fallback OS user); R-7 requires `extended by <operator> at <time>: <reason>` in the `<!-- code-review -->` comment and the `code-review` status. Code: `S/phase-code-review.cjs:278-287,579-598`. Tests pin the name: `tests/unit/phase-code-review-publish.test.cjs:463,584-693`, `tests/unit/phase-code-review.test.cjs:887`. Amend R-7 (and state whether R-3 local recording stays). The record schema is exact-keys `base_commit,created_at,head,operator,reason` (`:513-515`); changing it would void existing records, so change **rendering**, not the record. `references/code-review.md:30` describes `review_extension` with the operator, so editing it triggers K-6. High [K13, K17, K26].
- **V-7 Extension authority:** a role-hosted child cannot grant a round (`SHIPYARD_ROLE_CHILD=1` check, `S/phase-code-review.cjs:582-583`). Any D4 environment scrubbing must keep that variable (`S/claude-runtime-host.cjs:92`). High [K7, K13].

## 5. Constraints on run-stopping fixes (D8–D10, D12)

- **R-1 Positive evidence before a mutation** (ADR-004). `base-merge.cjs` takes the base sha from the live PR for an open PR (`S/base-merge.cjs:580-587`) and then requires the remote ref to equal it (`:706`, "the remote base moved before repair"). A stale-base fix may change **which** observation is used but must still verify the remote ref; it may not drop the check. The other path already uses `remoteOid` (`:805`). High [K15, K27].
- **R-2 Claims** are released only on positive evidence: ADR-038 requires prior-owner and local-effect quiescence before retry and exposes uncertainty as a typed hold; ADR-036 says a successful command or stale projection alone cannot advance. A D8 claim cleanup must settle the claim with a disposition, not delete it. Mutation requires a `linked` claim (`S/base-merge.cjs:634-636,683-684`). High [K15, K27].
- **R-3 Base-merge conflict rule** resolves mechanically only for files the ticket does not declare; declared conflicts stay for an agent or a human (header of `S/base-merge.cjs`; ADR-004 D1; REQ-29). "Host base repair resolves real conflicts" would change an accepted rule. High [K15, K24].
- **R-4 ADR-039** (retire and re-run a stale executor attempt) is **proposed**, not accepted; do not treat it as binding or delivered. High [K28].
- **R-5 Shared CI repair:** ADR-040 R-14/R-15 bind D9; the v1.4.0 notes keep one window open (red siblings may be charged one repair before the next state sync). High [K9, K17].
- **R-6 Run lease** TTL is a 30-minute constant in two places (`S/run-controller.cjs:21`, `S/run-store.cjs:14`). High [K29].
- **R-7 `epic-branch.sh pr`** is a pass-through to `deliver-dispatch.cjs aggregate-pr-number create` (`S/epic-branch.sh:300-302`); ownership rules of ADR-036 (fenced owner epoch) apply to any legacy-phase relaxation. High for the pass-through [K30], Medium for the rule.
- **R-8 No new merge authority:** automatic merge of an epic into the default branch is out of scope (ADR-040). High [K9].

## 6. Delivery constraints

- **G-1 Comment policy:** zero non-allowed comment lines on added lines; only one-line `@invariant:`, `@security:`, `@contract:` markers (≤ 120 chars, no `ticket|issue|commit|legacy|previously|because|temporary|adr-N|#N` wording) and tool directives. Enforced by `publish-gate.cjs` in CI and `make test-fast`. `S/comment-policy.cjs:10-15`, `markerComment`. High [K31].
- **G-2 Generated mirror:** `plugins/shipyard/` is built by `scripts/package-shipyard-codex.cjs` from `plugins/delivery-pipeline`, `capabilities/delivery-pipeline` and eight listed `scripts/` files; never edit `host/`. `make package-shipyard-codex` regenerates it. The test "checked-in marketplace package matches a fresh build" is skipped only when `GITHUB_BASE_REF` starts with `epic/` (`tests/unit/gen-codex-shipyard.test.cjs:184-188`). Host verification strips that variable (B-3), so a ticket that changes canonical files **without** regenerating cannot list the mirror-comparing tests in its sandbox verification commands. A changed mirror file that differs from its source fails the publish gate. High [K18, K31, K32]; the sandbox consequence is Medium.
- **G-3 Mirror as shared path:** in phase 58, 58 of 62 tickets changed canonical code and 9 declared `plugins/shipyard` (graph count). With few tickets, a dedicated or ordered regeneration avoids contested paths. High for the count [K33].
- **G-4 CI:** `.github/workflows/test.yml` runs 12 unit shards plus `make test-fast-rest` on `ubuntu-latest` with bubblewrap and `SHIPYARD_REQUIRE_OS_SANDBOX=1`. macOS-only tests skip (`tests/unit/command-runner.test.cjs:325-326`). No macOS job exists: SBPL changes need a local macOS run as evidence. Node `24.15.0`, no `package.json`, no new npm dependency. High [K12, K34].
- **G-5 Test rule:** a new rule gets a focused unit or fixture test (`CLAUDE.md`); ADR-020: each fix carries a test that fails on base. `make test-fast` after each edit. High [K2, K10].
- **G-6 Repository verification config:** many of this repository's own `verification_commands` entries use `profile: "host"` with exact argv. New test combinations that need loopback or host state will run sandboxed unless an exact host entry is added (`.planning/config.json`). High [K35].
- **G-7 Docs:** update `README.md` when the supported command or install flow changes; `tests/smoke/docs-smoke.sh` is the contract for documented commands and `make` targets. High [K2].
- **G-8 Commits and PRs:** executors leave changes uncommitted; the host commits and verifies; for Shipyard itself the PR body's first line is `Ticket: <id>` (`executorResultPrompt`). Merge of the epic into the default branch is human. High [K6, K9].
- **G-9 Untraced mechanism is blocking:** "a new module, state file, command, config key or contract that no requirement or ADR decision names is a blocker" (ADR-040 R-10). The INV-026 ADR needs labelled decisions (`R-n`, ADR-040 R-12) naming each one. High [K9].
- **G-10 Graph gate:** the `plan:post` gate fails closed on an invalid graph, and `cross_phase_contention` defaults to `block` (`S/pipeline-config.cjs:584`). In a disposable clone at base (only tracked inputs) `validate-graph.cjs` exits 1 with 898 errors: 828 contested paths and 70 refused verification commands in older PLANs. Merged tickets are skipped only when the untracked `delivery-state.json` says `merged` (`S/validate-graph.cjs:84-89,383,490-504`). This worktree has no `delivery-state.json`. Plan the decomposition against a graph directory that has it. High for the clone result [K36], unknown for the operator's checkout (U-6).
- **G-11 Release:** `make release` refuses without a version match, clean tree, fresh live receipts for both runtimes and the release-notes smoke (`scripts/release.sh`). Version at base is `1.4.0`. High [K37].

## 7. What each change area touches

| D | likely files | pins / generated / tests that move | decisions bound or amended |
|---|---|---|---|
| D1 (verification) | `command-runner`, `host-verification`, `pipeline-config`, `verification-package-manager` | mirror; hostile-fixture and pnpm tests; K-3 | amend ADR-020 / INV-007 "no widening" (B-10) |
| D1 (executor) | `executor-sandbox`, `claude-runtime-host`, `codex-runtime-host`, both delivery hosts | mirror; K-5; `claude-runtime-host.test` settings | same; keep B-9 rules, P-6, P-7 |
| D2 | `host-verification`, `codex-delivery-host`, `claude-delivery-host` | mirror; K-2; K-5 (codex host) | ADR-020 evidence rule; no receipt change |
| D3 | `host-verification`, `validate-graph`, `command-runner` | mirror; P-4 tests | no approval prompt (P-2, P-4) |
| D4 | runtime hosts, tests | mirror; K-5; V-7 | keep credential scrubbing and `SHIPYARD_ROLE_CHILD` |
| D5 | `claude-role-host`, `codex-code-review-context`, `context-packet`, `phase-code-review` | mirror; K-5, K-6 (if references change); V-5 | ADR-033, ADR-040 R-4; no partial review |
| D6 | `codex-arch-review-context`, `adr-ingest` | mirror; K-5; V-4 | ADR digests and closure stay |
| D7 | `phase-code-review` | mirror; V-6 tests | **amend ADR-035 R-7** |
| D8 | `base-merge`, `run-controller` | mirror; `base-merge.test` | ADR-004, ADR-036, ADR-038 |
| D9 | `parent-moving`, `phase-repair` | mirror | ADR-040 R-14/R-15 |
| D10 | `epic-branch.sh`, `deliver-dispatch` | mirror | ADR-036 ownership |
| D11-D13 | `validate-graph`, `run-controller`, `sentinel`, `gsd-sync`, tests | mirror for scripts | R-6 lease, G-5 tests |
| D14 | `scripts/ensure-gsd-core.sh` (packaged) | mirror | installer contract (ADR-024 rollout) |

"Likely files" is a Medium-confidence estimate; the system-state line owns the confirmed map.

## 8. CONSTRAINTS seeds

1. C-1 Default sandbox profiles stay deny-network and unchanged when no opt-in is set (tests B-6 stay green).
2. C-2 Opt-in is per repository, read from the project root, validated before launch, refused on protected paths, never given to read-only roles.
3. C-3 No approval prompt during a run; refusals are raised before a model launch.
4. C-4 Receipt shape, evidence schema and HMAC rules unchanged; retained output is host-private, bounded, outside the 1 MiB record.
5. C-5 New normalized config fields are omitted when unset (stable allow-list digest).
6. C-6 No review passes on partial input; real missing ADRs still refuse.
7. C-7 No mutation without positive remote evidence; claims are settled, not deleted.
8. C-8 ADR names every new key, file and command, and states amendments to ADR-020 (opt-in) and ADR-035 R-7 (name).
9. C-9 Mirror regenerated before the epic → `main` PR; comment policy zero; digest pin changed only by `make refresh-runtime-digests`.
10. C-10 ≤ 15 tickets; active epics drained or re-reviewed because of producer and reference pins.

## 9. Uncertainties and unknowns

- [ ] U-1 Can macOS Seatbelt allow loopback listen **without** also allowing connect to other host services on loopback? On macOS loopback is the host's (no network namespace). Not checkable within this research boundary. Next check: `/gsd-spike "sandbox-exec rules for loopback TCP listen and connect and unix sockets, and whether connect can be limited"` — owner: spike / operator.
- [ ] U-2 Which executor runtime settings can grant specific extra reads and loopback binding (Claude `sandbox.filesystem.allowRead`, `sandbox.network.allowLocalBinding`; Codex permission-profile equivalents)? Setting names are **Assumption** from runtime documentation knowledge; not verified against the installed runtimes, which are outside the research boundary. Next check: spike with a settings file on each runtime — owner: spike.
- [ ] U-3 Do "loopback listening" in Must 1 and the observed unix socket/pipe failures (`tsx` pipe, `UnixListener::bind`) count as the same requirement? — owner: operator.
- [ ] U-4 Should a per-repository opt-in honour the `default` key, which grants every repository of the project? — owner: operator.
- [ ] U-5 Does "publishes the operator's name without asking" allow the name when the operator runs `extend` knowing it is published, or must publication need an explicit flag? — owner: operator.
- [ ] U-6 Does `validate-graph.cjs` pass in the operator's checkout with its `delivery-state.json`? Next check: run it there before decomposition — owner: operator.
- [ ] U-7 Do older unmerged tickets own paths the new phase will touch (error under `block`)? Needs delivery state — owner: decomposition.
- [ ] U-8 Are there active epics whose sealed verdicts the producer-pin changes would invalidate at upgrade? — owner: operator.
- [ ] U-9 Is loopback usable inside the Linux `bwrap --unshare-all` namespace? Next check: a CI fixture that listens on `127.0.0.1` — owner: delivery.

Not done: no tests, delivery, live round or external review were run. Only `refresh-runtime-digests.cjs --check` and `validate-graph.cjs` (in a disposable clone) were executed.

## 10. Command log

One Bash call was denied by the permission mode (it needed an approval nobody could give): a `sed -n` print of `S/base-merge.cjs` lines 540-600 and of the ADR-004 decision section. It was not retried; the same files were read with the Read tool [K15, K27].

"Read" and "Grep" are the session's file tools.

- K1 Read `PROBLEM.md`, `RESEARCH-CONTRACT.md`, `DECISIONS.md` (dispatch packet) and `EVIDENCE.md`
- K2 Read `CLAUDE.md`
- K3 Read `S/command-runner.cjs` (whole)
- K4 `cat S/host-verification.cjs`; Grep for function and constant line numbers in it
- K5 `cat S/executor-sandbox.cjs`
- K6 `sed -n` / Read of `S/codex-delivery-host.cjs` (lines 560-720, 2795-2814, 3940-4000, 4505-4554, 4570-4640) and `S/claude-delivery-host.cjs` (190-230); Grep for `sandbox`, `verifyPlan`
- K7 `sed -n 690,800p S/claude-runtime-host.cjs`; `sed -n 1083,1145p S/codex-runtime-host.cjs`; `grep -n "blockReadsOutsideWorkingDirectories\|allowUnsandboxedCommands\|denyRead\|SHIPYARD_ROLE_CHILD" S/claude-runtime-host.cjs`
- K8 `sed -n` / Read / Grep of `S/pipeline-config.cjs` (411-438, 500-549, 584, 1095-1125)
- K9 Read `ADR-040`; headings and Decision sections of ADR-001, 002, 006, 007, 009, 010, 036, 038 via `sed -n`
- K10 `sed -n 1,90p` of `ADR-020`; `grep -rn -i "sandbox\|verification command\|host profile\|verification_commands" .planning/architecture/*.md`
- K11 `sed -n 150,200p plugins/delivery-pipeline/skills/delivery-rules/SKILL.md`; Grep for the sandbox sentences
- K12 Read `tests/unit/command-runner.test.cjs:236-295`; Grep for `darwin`, `SHIPYARD_REQUIRE_OS_SANDBOX`
- K13 `sed -n 270,300p` and `575,610p` of `S/phase-code-review.cjs`; `grep -n "operator\|user\.name"`
- K14 `git log -S'resolveExecutorSandbox'`; `git show ef25963ee --stat` ; `sed`/Read of INV-007 `DECISIONS.md`
- K15 Read `ADR-004` (1-70); Read `ADR-038` (15-28); `sed -n` Decision section of ADR-036
- K16 Read/`sed` `S/codex-arch-review-context.cjs` (565-580, 675-720, 818-825); Read `S/role-artifact.cjs:1699-1712`
- K17 Read `docs/releases/v1.4.0.md`; `sed -n 14,75p ADR-035`; `sed -n 14,60p ADR-033`; Grep `references/code-review.md` for `extension`
- K18 `cat tests/unit/runtime-file-digests.json tests/unit/runtime-digests.test.cjs scripts/refresh-runtime-digests.cjs`; `grep -n` in `tests/unit/source-contract.test.cjs`
- K19 `node scripts/refresh-runtime-digests.cjs --check` → exit 0
- K20 Grep `phase size|more than 15|MAX_PHASE|15 tickets|ticket budget|phase_max` in `plugins/delivery-pipeline` → no matches
- K21 Grep of test names in `tests/unit/host-verification.test.cjs`
- K22 Grep `R-16|access|preconditions` in `commands/decompose.md`
- K23 Grep `loopback|network-bind|network-outbound|allowLocalBinding|allowUnixSockets|local binding` in `plugins/delivery-pipeline` → no matches
- K24 `sed -n 1,60p .planning/REQUIREMENTS.md`
- K25 `sed -n` of `S/claude-role-host.cjs` (25-80, 300-360, 960-1010); `grep -n` for bounds
- K26 Grep in `tests/unit/{codex-arch-review-context,claude-role-host,phase-code-review,phase-code-review-publish}.test.cjs`
- K27 `sed -n 1,80p`, `390,520p`, `600,720p` of `S/base-merge.cjs`; Read 540-601; Grep for `expectedBase`, `remote base moved`
- K28 Grep `status` in `ADR-039` → `status: proposed`
- K29 `grep -n` for lease constants in `S/run-controller.cjs`, `S/run-store.cjs`
- K30 Read `S/epic-branch.sh:296-330`
- K31 `cat S/comment-policy.cjs` (parts 1-150, 250-830); `cat S/publish-gate.cjs`
- K32 `cat scripts/package-shipyard-codex.cjs`; `sed -n 160,235p tests/unit/gen-codex-shipyard.test.cjs`; `cat S/development-artifacts.cjs`
- K33 `node -e` count over `.planning/graph/tickets.json` → `{"tickets":62,"touch_canonical":58,"declare_mirror":9,"both":8}`
- K34 `cat .github/workflows/test.yml`, `Makefile`, `.github/actions/scope/action.yml`
- K35 `python3 -I` print of `delivery_pipeline` from `.planning/config.json`
- K36 `git clone` of this worktree into `$TMPDIR`, then `node S/validate-graph.cjs` → exit 1, `INVALID (898 error(s))`; `node -e` tally: contested 828, refused commands 70; clone removed; `git ls-files .planning/graph` → `tickets.json`, `tickets.yaml`
- K37 Read `scripts/release.sh`; `grep -n '"version"' plugins/delivery-pipeline/.claude-plugin/plugin.json`
- K38 Grep `executor_sandbox|executor sandbox|verification sandbox|profile: host|host profile` in `.planning` → 37 files, all under `investigations/` or `phases/`, none under `architecture/`
