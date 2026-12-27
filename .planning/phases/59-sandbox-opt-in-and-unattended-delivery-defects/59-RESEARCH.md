# Phase 59: Sandbox opt-in and unattended delivery defects - Research

**Researched:** 2026-12-26
**Domain:** Node CJS host-side delivery conveyor: OS sandbox policy, verification evidence, review packets, git repair
**Confidence:** HIGH for the change map (code read at `468adb688`); MEDIUM for sandbox runtime behaviour (reused INV-026 spike); LOW for exact Codex and SBPL rule text

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions
- **D-01** (ADR-041 R-1, REQ-257): Opt-in: a project grants a repository named cache reads, loopback TCP and unix sockets by an entry keyed `owner/repo`. The entry is read from the project root, is never inherited from `default` and is never given to read-only roles. When set it is part of the pinned allow-list digest, so access cannot widen between dispatch and verification; when unset it is omitted from normalized config and digests, and both sandboxes behave as before.
- **D-02** (ADR-041 R-2, REQ-258): Both layers: the grant applies to the Claude executor settings, the Codex permission profile and the host verification sandbox. Because the host verifier redirects `HOME`, a cache grant also sets the tool's cache environment, such as `COREPACK_HOME`, for wrapped commands as well as direct ones. This amends the no-widening rule of ADR-020 for opted-in repositories only.
- **D-03** (ADR-041 R-3, REQ-259): Limits: outbound network stays denied. A read entry must be a directory below a tool cache root: the home directory, `~/.cache` and other whole cache roots, and credential files or directories are refused. A Codex launch with a grant sets the network proxy feature and refuses to run when the effective sandbox allows outbound access.
- **D-04** (ADR-041 R-4, REQ-260): Sockets: unix sockets are granted only under the worktree and a temporary directory created for that run, which the host sets as `TMPDIR` for Codex and `CLAUDE_CODE_TMPDIR` for Claude, short enough for the socket path limit. The shared runtime temporary directory is not granted. On Linux a socket grant is refused with a reason; cache reads and loopback on Linux are accepted only with a CI fixture that proves them.
- **D-05** (ADR-041 R-5, REQ-261): Loopback reach: a loopback grant may reach other local services. The verification record names the grant in an optional field that is omitted without a grant, and the README says what is reachable.
- **D-06** (ADR-041 R-6, REQ-262): Output: a failed verification keeps stdout and stderr in private host files referenced by the recorded hashes, at most 1 MiB each, pruned after 14 days on the next write. Output never enters the record.
- **D-07** (ADR-041 R-7, REQ-263): Excerpt: redaction is extended to the secret shapes it misses today, and only then does the repair executor receive a redacted excerpt of at most 2 KiB, labelled as data. Kept output is never copied to a public surface.
- **D-08** (ADR-041 R-8, REQ-264): Large review: a plan body left out of a code review packet stays as path and digest, the reviewer is required to read the file, and the sealer accepts the omission only when the digest verifies. A packet still over the bound after omission is refused before launch on both runtimes.
- **D-09** (ADR-041 R-9, REQ-265): Decision ids: in architecture review an id written as code with no record is reported as unresolved. A plain reference to a missing record still refuses.
- **D-10** (ADR-041 R-10, REQ-266): Base merge: the base is verified against the remote tip, a claim is settled when nothing was published, and a leftover `AUTO_MERGE` with no merge in progress no longer blocks. Declared merge conflicts stay with a human.
- **D-11** (ADR-041 R-11, REQ-267): Epic PR: the printed command to open an epic PR is one that succeeds for that phase, and its base check follows the remote-tip rule of R-10.
- **D-12** (ADR-041 R-12, REQ-268): Public name: the public review status and comment no longer name the operator. The stored extension record keeps it. This amends R-7 of ADR-035.
- **D-13** (ADR-041 R-13, REQ-269): Acceptance: before decomposition the operator's list is frozen outside this repository with at least one cache command for each of the four repositories and one socket or listen command for each repository where that cause was observed. Before release the operator runs the list on the real host from a dogfood install with the opt-in set.

Planning mode (verbatim):
- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: an estimate of 10-12 tickets and 13-16 files.
  At most 15 tickets. A plan that no decision needs is out of scope.
- Add a dependency only when the child needs the parent's code or edits the same file.
- A change to packaged plugin files is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`.
- The private acceptance list of D-13 lives outside this repository. Plans name no target repository, user or machine path.

### Claude's Discretion
CONTEXT.md has no discretion section. Names (config key, field names, sidecar layout, exit strings) are not fixed by any decision; proposals below are marked.

### Deferred Ideas (OUT OF SCOPE)
- Default widening of sandbox access for any repository.
- Preflight of plan commands, a prepared toolchain environment and model-resolved merge conflicts.
- Launch variables reaching tests, the second Codex verification runner and the two open-repair rules.
- Flaky tests, release tooling, decomposition misses and other smaller long-run defects.
- Ownership refusals when opening an epic PR for a legacy phase.
- Phase size above 15 tickets.
</user_constraints>

<phase_requirements>
## Phase Requirements

Text of each requirement equals the matching locked decision above (`.planning/REQUIREMENTS.md:239-251`).

| ID | Description (short) | Research Support |
|----|---------------------|------------------|
| REQ-257 | Repo-keyed opt-in, never from `default`, never for read-only roles, pinned | Change map D-01 |
| REQ-258 | Grant applies to Claude, Codex and host verifier; cache env | D-02 |
| REQ-259 | Outbound denied, narrow reads, Codex proxy feature and refusal | D-03 |
| REQ-260 | Sockets only under worktree and per-run temp dir; Linux refusal and fixture | D-04 |
| REQ-261 | Optional record field and README | D-05 |
| REQ-262 | Private kept output, 1 MiB, 14 days | D-06 |
| REQ-263 | Extended redaction, then a labelled excerpt of 2 KiB | D-07 |
| REQ-264 | Omitted plan bodies accepted by digest; overflow refused on both runtimes | D-08 |
| REQ-265 | Code-span ids without a record are unresolved | D-09 |
| REQ-266 | Remote-tip base, settled claim, lone `AUTO_MERGE` | D-10 |
| REQ-267 | Correct epic PR command and base check | D-11 |
| REQ-268 | No operator name on public surfaces | D-12 |
| REQ-269 | Private acceptance list and dogfood run | D-13 |
</phase_requirements>

## Summary

All changes are in existing files of `plugins/delivery-pipeline/`. No new dependency is needed. The sandbox opt-in (D-01..D-05) is the large, tightly coupled part. D-06/D-07, D-08, D-09, D-10, D-11 and D-12 are mostly independent and can run in parallel if the shared hot files are ordered (see the collision matrix).

**Primary recommendation:** build one grant resolver in `executor-sandbox.cjs` and pass its result unchanged to all three layers. Fix the Codex receipt validator in the same ticket that adds the Codex grant. Without that fix every Codex executor launch with a write extension is refused.

Findings beyond INV-026 that change the plans:

1. **Codex receipt validation refuses extra write paths today.** `[VERIFIED: probe this session]` A launch through `codex-dispatch-adapter` with args from the real `signerPermissionProfileArgs` was accepted with no extra paths and refused (`MISSING_RECEIPT`, "lacks matching native session evidence") with one extra write path. `codex-dispatch-adapter.cjs:132-160` rebuilds the expected filesystem string from protected paths and the evidence path only.
2. **A native-repo ticket has no `repo`.** `claude-delivery-host.cjs:665` is `repo: row.repo || null`. A repo-keyed grant with no `default` fallback never matches such a ticket unless the slug is resolved from the origin (as `repo-remedy.cjs:39-43` does).
3. **Review of omitted plans may not be able to read them** (D-08): Claude settings set `blockReadsOutsideWorkingDirectories: true` (`claude-runtime-host.cjs:789`), no `additionalDirectories`/`--add-dir` exists in `scripts/`, and plans are read from `canonical.projectRoot`, not the review worktree (`claude-role-host.cjs:496-501`).
4. **Codex code review never refuses an overflowing packet** (D-08).
5. **An existing test asserts the reverse of D-10** (`tests/unit/base-merge.test.cjs:376-394`).
6. **The Claude retry prompt drops unknown diagnostic fields** (D-07): `workflows/executors.mjs:126-149` rebuilds the block from a fixed key list.
7. **The host verifier denies writes in the worktree**, so a socket under the worktree cannot be created there today (D-04).

## Architectural Responsibility Map

| Capability | Primary Tier | Secondary Tier | Rationale |
|------------|-------------|----------------|-----------|
| Grant config and resolution | Host config layer (`pipeline-config`, `executor-sandbox`) | - | Read from project root only |
| Executor sandbox settings | Runtime host (`claude-runtime-host`, `codex-runtime-host`) | Delivery hosts | Runtime hosts render settings |
| Launch proof | Codex dispatch adapter | - | Rebuilds and compares args |
| Host verification sandbox | `command-runner` | `host-verification` | Separate OS profile |
| Evidence, kept output, excerpt | `host-verification` | Delivery hosts | Owns private state dir |
| Review packet and seal | `context-packet`, `role-artifact` | Role hosts | Host seals, model answers |
| Base repair, epic PR | `base-merge`, `deliver-dispatch`, `state-sync` | - | Git and GitHub effects |

## Standard Stack

| Item | Version | Use |
|------|---------|-----|
| Node built-ins only (`fs`, `path`, `crypto`, `child_process`) | Node 24.15.0 in CI `[CITED: INV-026 constraints G-4]` | All changes |
| `node:test` / `tests/unit/assert-harness.cjs` | built in | Tests |
| `sandbox-exec` (macOS), `bwrap` (Linux) | host tools | Host verifier |

**Package Legitimacy Audit:** not applicable. This phase installs no package; the repository has no `package.json` `[CITED: INV-026 constraints G-4]`.

## Architecture Patterns

### Grant data flow

```
<project root>/.planning/config.json
  -> pipeline-config: repo-keyed entry, no default
  -> resolver(repo slug from row or origin, worktree, platform)  -- refuses bad entries
       |-> delivery host -> Claude runtime host: settings.sandbox (read, loopback, sockets) + CLAUDE_CODE_TMPDIR
       |-> delivery host -> Codex runtime host: profile args + TMPDIR -> dispatch adapter proves args
       |                                                           -> outbound probe, refuse if open
       |-> pinned digest (dispatch) -> host-verification -> command-runner: SBPL / bwrap + cache env
                                           |-> record {.., grant?}
                                           |-> failed: private output sidecars -> redact -> excerpt -> repair prompt
```

### Change map

`S/` = `plugins/delivery-pipeline/scripts/`. `T/` = `tests/unit/`.

#### D-01 opt-in

| Where | Change |
|-------|--------|
| `S/pipeline-config.cjs` `DEFAULTS` (~569-660; `executor_sandbox: null` at 659), loader 1106-1121, `repoValue` 541-549 | New repo-keyed key, default `null`. Exclude it from the `default` fallback next to line 546 (`if (key === 'repo_remedies') return null;`). `normalizeRepositoryArrayMap` (411-438) is for array values; an object-valued entry needs its own normalizer that reuses `REPOSITORY_CONFIG_SLUG_RE` (408). Unknown field in a grant: drop the whole entry with a warning (narrower, never wider). |
| `S/executor-sandbox.cjs` 90-112 | Add the grant resolver beside `resolveExecutorSandbox`. Leave `executor_sandbox` behaviour unchanged. |
| `S/claude-delivery-host.cjs` `executorSandboxExtensions` 196-212 | Pass the repository slug; today no repo is passed. |
| `S/codex-delivery-host.cjs` `executorSandboxExtensions` 4580-4598, pass-through 4629-4631 | Same. Guard and duty admissions get `{ allowWrite: [] }` today; keep them without a grant. |
| `S/codex-delivery-host.cjs` `allowListDigest` 402-404 and its users 926, 1423-1427, 2044, 2803-2813, 3727-3729, 4108, 4350, 4509, 5090 | Include the grant only when set, so an unset digest is byte-identical. |
| `S/claude-delivery-host.cjs` `verificationInput` 671-685, `verifyCommit` 687-697 | Capture the grant with the allow-list at dispatch and pass that captured value to `verifyPlan`. The Claude host pins no digest today; capture is what prevents widening. |

Proposed shape `[ASSUMED]` (names are free): `delivery_pipeline.sandbox_grants["owner/repo"] = { "cache_read": ["~/..."], "loopback": true, "unix_sockets": true }`. Booleans suffice for sockets because D-04 fixes the directories.

Match the key against `row.repo || normalizeOrigin(origin)`. GitHub slugs are case-insensitive; `repoValue` is exact-key, so decide the case rule explicitly (recommend case-insensitive, refuse duplicates) `[ASSUMED]`.

Read-only gating: `claude-runtime-host.cjs:782-785` drops extensions when `launchOptions.readOnly === true`; Codex adds writes only for `workspace-write` (`codex-runtime-host.cjs:1104`). New fields need the same two gates. A search of `S/` found no `sandboxExtensions` in `claude-role-host.cjs`; keep it so.

Epic-bound launches (`S/dispatch-boundary.cjs:983-993`): successor executors keep Bash and `network`, so a grant survives, but line 986 resets `allowWrite` to `[options.cwd]`. Duty fixers get `network = { allowedDomains: [] }` and Bash denied, so the grant is irrelevant there.

Tests: `T/executor-sandbox.test.cjs` (existing cases 40-60), `T/pipeline-config.test.cjs`, `T/codex-delivery-host.test.cjs`, `T/claude-delivery-host.test.cjs`.

#### D-02 both layers

**Claude** (`S/claude-runtime-host.cjs`): `sandboxExtensions(value)` 700-714 returns only `{ allowWrite, allowedDomains }`, so add the new fields here or they are silently dropped. Render in settings 776-809: `sandbox.filesystem.allowRead`, `sandbox.network.allowLocalBinding`, `sandbox.network.allowUnixSockets` `[CITED: INV-026 RESEARCH.md spike table]`. Today `network` is emitted only when `allowedDomains.length` (784-785); loopback or sockets must also emit it. Tests: `T/claude-runtime-host.test.cjs` 232-252, 298-312.

**Codex** (`S/codex-runtime-host.cjs`): `signerPermissionProfileArgs` 1096-1120 (rules are `"path"="deny"` / `"write"`; add `"read"` rules, network table and feature flag), `createCodexCliLauncher` 1137-1138 and args 1211-1227, `runtimeLaunch` sandbox evidence 1242-1247, completion `runtimeEvidence` 1482-1518 (1496-1501), pass-through 1627.
**Codex adapter** (`S/codex-dispatch-adapter.cjs`): `validateRuntimeEvidence` 66-197. The allowed `sandbox_evidence` keys are exactly `'profile', 'base_profile', 'protected_paths', 'read_only_protected_paths', 'evidence_write_path'` (147-149). Add the grant fields, rebuild write + read + network + feature args, and compare them exactly. Tests: `T/codex-dispatch-adapter.test.cjs` (`runtimeEvidence()` 92-129, `setup()` 62-83), `T/codex-runtime-host.test.cjs` 203-210, `T/codex-delivery-host.test.cjs` ~581-586. `S/codex-decompose-host.cjs` compares `sandbox_evidence` (406, 625); planning roles get no grant, so it should need no change.

**Host verifier**: `S/host-verification.cjs` `verifyPlan` 342-367 -> `run` 237-287 -> `defaultSandboxRunner` 226-235 (takes no repo config today); `S/command-runner.cjs` `createVerificationRunner` 430-518, `darwinProfile` 373-387, `linuxArguments` 389-409.
- macOS: reads are already allowed (`(allow file-read*)`, line 379). The profile has no `network*` rule, so add localhost and unix-socket rules only under a grant. INV-026 proved that `localhost`-limited rules and directory-limited socket rules work; the exact SBPL text is not recorded `[ASSUMED]`.
- Linux: add granted caches to `readOnly` binds. `--unshare-all` gives a private network namespace.
- `env.HOME = writable` (461): set the cache variable from the real cache path for every granted cache, whatever the top-level executable is. `S/verification-package-manager.cjs:34-35` handles only `pnpm` and `corepack pnpm`, so `make`, `bash -c` and `yarn` wrappers get nothing today. Keep its offline variables (52-56) and pin check unchanged.
- Cache-variable mapping: use a closed table in code, not free-form env from config (a grant must not be able to set `NODE_OPTIONS` or `PATH`). Which tools to cover comes from the D-13 list, which the planner does not have; `COREPACK_HOME` is the only one named by a decision. Others (`npm_config_cache`, `COMPOSER_CACHE_DIR`, `CARGO_HOME`, `GOMODCACHE`) are `[ASSUMED]`.
- Commands with `profile === 'host'` run unsandboxed and are unaffected (261-263).
- A repo with a grant but no `verification_commands` takes the Codex legacy runner (`codex-delivery-host.cjs:609-627, 643`), which is out of scope. Document it or refuse that combination with a reason.

Tests: `T/command-runner.test.cjs`, `T/host-verification.test.cjs`.

#### D-03 limits
- Read entry rule, in the resolver: `realpathClosest` first; must be a directory strictly below a known cache root; refuse home, `~/.cache` and other roots themselves, and anything overlapping credentials. `protectedRoots` (78-87) lists `.claude .codex .ssh .gnupg .config/gh .config/git .gitconfig .local/state/shipyard .agents` plus the Git common dir. It does **not** list `.aws .netrc .npmrc .yarnrc.yml .docker .kube .config/gcloud .composer/auth.json .cargo/credentials*` or keychains. Add a credential list for reads. The set of accepted cache roots is a design choice `[ASSUMED]`: `~/.cache`, `~/Library/Caches`, plus per-tool cache dirs.
- Outbound: never emit `allowedDomains` from a grant.
- Codex: network enabled **without** the proxy feature opens outbound access `[CITED: INV-026 RESEARCH.md spike row 5]`. Set the feature and probe the effective result before launch; refuse on success of an outbound connect. `tests/smoke/codex-runtime-smoke.sh:233-236` shows the probe form: `spawnSync('codex', ['sandbox', ...signerPermissionProfileArgs(protectedPaths, 'workspace-write'), '--permission-profile', 'shipyard-runtime', '--cd', worktree, '/bin/sh', '-c', command, ...])`. Make the probe injectable for unit tests; a probe that cannot run must refuse, not pass.
- `executor_sandbox.allowed_domains` on Codex stays ignored with a notice (4580-4598).

#### D-04 sockets and temp dir
- One short per-run directory (sun_path is about 104 bytes on macOS `[ASSUMED]`), created and removed by the host, not the shared runtime temp dir.
- Set `CLAUDE_CODE_TMPDIR` in `claude-runtime-host.cjs` `claudeEnvironment` (91-95) or the `childEnvironment` (724); set `TMPDIR` in `codex-runtime-host.cjs` at the launch env (~1195). Only when sockets are granted.
- Grant list = `[worktree, runTmp]` in both runtimes; INV-026 showed an unlisted `TMPDIR` is denied.
- Host verifier: socket rules cover `writable` and the worktree only. `darwinProfile` already allows file writes on `tempRoot`, `/tmp`, `/private/tmp` (374, 380); do not reuse that list for sockets. The worktree is write-denied (`readOnly` -> line 381), so creating a socket file there fails unless a socket-only write rule is added `[ASSUMED]`; see Open Question 1. The default `tempRoot` plus `shipyard-verify-XXXXXX` is long on macOS; use a short root when sockets are granted.
- Linux: refuse `unix_sockets` in the resolver with a reason (inject `platform` for tests).
- Linux fixture: a `command-runner` test that, under real `bwrap`, reads a granted cache file and listens and connects on `127.0.0.1`. Follow the existing pattern: skip without a sandbox, fail when `SHIPYARD_REQUIRE_OS_SANDBOX=1` (`T/command-runner.test.cjs:211, 265-266`). CI sets that variable (`.github/workflows/test.yml:72, 119`). No fixture, no Linux acceptance.

#### D-05 record field and README
- `S/host-verification.cjs` `evidence()` 289-315: add `...(meta.grant ? { grant: meta.grant } : {})` to `payload`. `readEvidence` (332-339) checks schema, digest and MAC only, and the Codex replay check (`codex-delivery-host.cjs:4517-4533`) reads named fields, so an extra key is compatible.
- Record names and booleans; avoid absolute home paths if the record can be quoted anywhere.
- `README.md` "Executor sandbox extensions" 795-823: document the new key, say that loopback reaches other local services (databases, container daemons, proxies, debugger ports), that Linux refuses sockets, and that outbound stays denied. Lines 799-809 currently suggest granting the corepack cache through `allow_write`; revise.

#### D-06 kept output
- `S/host-verification.cjs` `run()` 254-285: when not passed and `options.stateRoot` is set, write `result.stdout` and `result.stderr` to `<stateRoot>/verification/output/<sha256>` (dir 0700, file 0600, `writeExclusive` 19-39). The runners already hash exactly the bounded string they return (`command-runner.cjs:489-501, 537-541`), and `MAX_OUTPUT` is `1024 * 1024`.
- Never put text in `results`: `readEvidence` returns `null` above `MAX_OUTPUT` (326) and D-06 forbids it.
- Prune files older than 14 days in that output dir only, on write. `writeExclusive` does not touch an existing file, so refresh mtime on reuse or a referenced identical output can be pruned.
- Keep raw bytes (hash must match); redact only the excerpt.
- The Codex legacy runner path is out of scope.

Tests: `T/host-verification.test.cjs`.

#### D-07 redaction and excerpt
- `S/command-runner.cjs` `redact` 30-35 covers `Bearer` and `api_key|token|password|secret|authorization|cookie` pairs only. INV-026 found these unchanged: password inside a URL, `AWS_SECRET_ACCESS_KEY=`, `ghp_` tokens, database URLs, PEM blocks `[CITED: INV-026, constraint C14]`. `redact` also feeds `displayCommand` (37-39) and diagnostics, so broader patterns affect those too.
- Redact the whole text first, then cut to 2048 **bytes** (a cut first can leave half a secret that no pattern matches).
- Put the excerpt helper in `host-verification.cjs` (`{stateRoot, evidenceDigest}` -> read record -> first failed result -> sidecars -> redact -> bound). Keep it **outside** the diagnostic object: `scheduleRetry` (397-408) writes `JSON.stringify(failure)` into the run controller's retry reason, and `failureContext` (377-395) and `verificationRepairPrompt` both bound the diagnostic at 2048 bytes.
- Codex: `S/codex-delivery-host.cjs` `verificationRepairPrompt` 4175-4180, retry 5133-5155: append a second labelled data block.
- Claude: `S/claude-delivery-host.cjs` 1048-1059 adds a ticket field; `plugins/delivery-pipeline/workflows/executors.mjs` 126-149 and 316 must render it. Without the workflow change it is dropped.
- The excerpt is untrusted text: fence it, say it is data, and neutralize a literal closing tag.

Tests: `T/command-runner.test.cjs`, `T/host-verification.test.cjs`, `T/workflows-args.test.cjs` (keep the byte-identical baseline when the field is absent), `T/codex-delivery-host.test.cjs` ~1310, `T/claude-delivery-host.test.cjs` ~1711.

#### D-08 large review
- `S/context-packet.cjs` 492-501 already omits plan bodies (`content_omitted`, `content_ref`); `assertDigestRef` 534-551 and 594 already allow this for code-review.
- `S/role-artifact.cjs` 3120-3123 is the refusal: `if (typeof ref.content !== 'string' || ...) fail('REVIEW_NATIVE_INVALID', 'original code-review planning material differs')`. Accept a `content_omitted` ref only after verifying the file under `planningRoot` (safe relative path, no symlink, `bytes` and `sha256` equal). Present content is still checked as today.
- Claude prompt: `S/claude-role-host.cjs` `makePrompt` 1011-1070 (instruction ~1053): require reading each omitted file at `<canonical_root>/<path>` and checking its SHA-256. Reusable wording: `codex-planning-context-host.cjs:104`. `buildPacket` 975-1004 already refuses overflow (`CONTEXT_PACKET_OVER_BOUND`, 994-1000).
- **Claude read access:** when the planning root is outside the review worktree, add read access limited to the omitted files or the planning directory in the read-only launch (`claude-runtime-host.cjs` 776-809). Verify with a real run before relying on it.
- Codex: `S/codex-code-review-context.cjs` builds and validates the packet at 202-208 with no `accounting.overflow` check: add the refusal; add the read instruction in the prompt assembly 267-284 (`INPUT_MAX_BYTES` check at 284).
- `references/code-review.md:23` says an omitted plan "is judged by" the acceptance criteria; change it to require the read. Editing the reference changes `contractDigest` (`role-artifact.cjs` 2998-3001, 3150), so sealed code-review verdicts are owed again.
- Replay: `role-artifact.cjs` 3374-3377, 4262-4265 (seal) and 4444-4446 (readback) reach the same check. See Open Question 2.

Tests: `T/context-packet.test.cjs` 178-203, `T/claude-role-host.test.cjs` 2366+, 2569-2600, `T/role-artifact.test.cjs` ~2410, `T/codex-code-review-context.test.cjs` 849-856; reference-text contracts: `T/judgment-contract.test.cjs` 613-620, `T/review-cascade-contract.test.cjs`, `T/decision-reference-contract.test.cjs`.

#### D-09 decision ids
- `S/codex-arch-review-context.cjs` `selectFocusedArchitecture` 644-726. Lines 695-699 refuse every `ADR-\d{3}` without a record (`required architecture record is missing: `, `required linked architecture record is missing: `). Classify each missing id: if **every** occurrence is inside an inline code span or fenced block, add it to a new `unresolved` list; any plain occurrence still refuses. Apply to plan seeds and linked records.
- `S/claude-role-host.cjs:500-505` hard-codes `unresolved: []`: use the returned list (flows to `adr_unresolved`, ~530, ~779). Codex packet 389-403 has `adr_selection` and no unresolved field; add it there (check `role-artifact.cjs` ~1830, which reads `adr_selection`).
- Code review already reports unresolved ids (`adr-ingest.cjs` `namedAdrs` 160-188); do not change it.
- Both files are listed producer files (568-573, 822), so sealed architecture verdicts are owed again (ADR consequence).

Tests: `T/codex-arch-review-context.test.cjs` 55-64, 224, 441; `T/claude-role-host.test.cjs` 1586-1612, 2454-2457.

#### D-10 base merge (`S/base-merge.cjs`)
- Stale base: 580-587 takes `expectedBase` from `live.base.sha`; 706 requires `remoteOid(repo, branchBase, env) === expectedBase`. Use the remote tip as the expected base and keep the ref-name check (669) and the remote check (706). Revisit every other comparison with PR `base.sha`: 142 (`livePull`), 234 (`dutyContext` subject), 505, 582, 669-672 (`observeOpen`). Duty subjects compare `entry.member.base_oid` with `subject.baseOid` (218), so change the observation consistently.
- Claim: `reserveEffect`/`linkEffect` at 623-626 run before `authority()` (673-739); `settleRepair` 784-789 handles only `applied`, and the `not_applied` reconcile (832-837) returns without settling. Settle as `not_applied` when nothing was published, through `run-controller.cjs` `settleEffect` 2161-2201 (needs `owner_quiescent: true` and an evidence object). Never settle after a push may have happened.
- `AUTO_MERGE`: `clean()` 520-526 and `mergeWork` `requireAbsent('AUTO_MERGE')` (933, 1018) refuse a lone `AUTO_MERGE`. Ignore or remove it only when `MERGE_HEAD` is absent. Keep the post-merge use at 1089-1097. Conflict handling (1139-1161) is unchanged.
- **Tests:** `T/base-merge.test.cjs` 376-394 loops `['MERGE_HEAD','AUTO_MERGE']` and asserts refusal; the `AUTO_MERGE` case must flip. Cases 403-422 (failures after a merge) stay. Add a fixture whose PR `base.sha` trails the remote tip, and a claim-released-on-refusal case. `squashFixture` helper exists.

Whether GitHub's `base.sha` really lags is unverified `[CITED: INV-026 system-state D8]`; the fix must hold for any mismatch.

#### D-11 epic PR
- Hint: `S/state-sync.cjs:1952` prints `open it: epic-branch.sh pr ${info.branch}`. `ordinaryScope` (`S/deliver-dispatch.cjs` 1809-1823) fails `USAGE` without `--graph`. Print `epic-branch.sh pr <branch> <base> --graph <GRAPH_DIR> --phase <N>` with `shellQuote`, run inside the repo checkout for a foreign repo (the protected form at 1949 is already complete).
- Base check: `ordinaryScope` already reads the remote tip (`exactRemoteRef`, 1864), then `checkPullRequest` (755-763) requires `pr.base.sha === baseOid`, so a lagging `base.sha` fails `PR_UNVERIFIED` after creation (1916 via `aggregatePull` 1643) and in `ready` (1879-1889). Apply the remote-tip rule to the aggregate path only (keep the base ref name check and `currentRefs()` 1655-1661). `checkPullRequest` is shared with `base-merge`, `reviewers`, `epic-restart`: do not loosen it globally. The bound path compares base oids too (1956-1958, 1990-1991).
- Do not change ownership refusals (1856-1858); out of scope.

Tests: `T/deliver-dispatch.test.cjs`; hint text: `T/epic-admission.test.cjs` 172-177 covers the protected form only. Add a legacy-phase hint case, ideally executing the printed command against the fixture.

#### D-12 public name
- `S/phase-code-review.cjs` `extensionLine` 280-288: `round N of CAP, extended at <time>Z: <reason>`; drop the operator from the text and the truncation. Used by `statusDescription` (290-309) and `findingsComment` (354-357).
- Keep the record (schema keys 513-517, operator source 578-598) and the packet's `review_extension` (`references/code-review.md:30`).
- Residual: the reason is operator text and reviewer findings could repeat a name; D-12 does not cover that.

Tests: `T/phase-code-review-publish.test.cjs` 462-463, 583-605, 615, 634-646, 660, 671, 693, and 699-712 (the `operator: 'gsd bot'` hygiene case no longer refuses).

#### D-13 acceptance
No production code. The list stays outside the repository, and plans name none of it. Plan one human checkpoint at the end: install with `make install-shipyard-dogfood-claude` / `make install-shipyard-dogfood-codex`, set the grant, run the list on the real host. The frozen-before-decomposition half is already due when planning starts: confirm it with the operator.

## Shared Files and Ticket Order

| File | Decisions | Rule |
|------|-----------|------|
| `S/codex-delivery-host.cjs` | D-01, D-02, D-07 | Chain these tickets |
| `S/claude-delivery-host.cjs` | D-01, D-02, D-05, D-07 | Chain |
| `S/host-verification.cjs` | D-02, D-05, D-06, D-07 | Chain |
| `S/command-runner.cjs` | D-02, D-04, D-07 | Chain |
| `S/executor-sandbox.cjs` | D-01, D-03, D-04 | One resolver ticket or chain |
| `S/claude-runtime-host.cjs` | D-02, D-04, D-08 (read access) | Chain |
| `S/codex-runtime-host.cjs`, `S/codex-dispatch-adapter.cjs` | D-02, D-03, D-04 | Chain; adapter moves with the host |
| `S/claude-role-host.cjs` | D-08, D-09 | Order the two |
| `S/role-artifact.cjs` | D-08, maybe D-09 | Order |
| `S/deliver-dispatch.cjs` | D-11 (D-10 only if it edits `checkPullRequest`) | Keep D-10 out of it |
| `README.md` | D-05 (and D-04 text) | One docs owner |
| `plugins/shipyard/**` | every packaged change | See mirror section |

Suggested 12 tickets (within the 10-12 estimate):

| # | Content | Depends on |
|---|---------|------------|
| 1 | Config key + resolver: D-01, D-03 path rules, D-04 Linux refusal | - |
| 2 | Claude executor grant + run temp dir (D-02, D-04) | 1 |
| 3 | Codex grant, adapter proof, outbound probe (D-02, D-03, D-04) | 1 |
| 4 | Host verifier rules, cache env, Linux fixture (D-02, D-04); threads the grant through both delivery hosts | 1, 2, 3 |
| 5 | Pinned digest, record field, README (D-01, D-05) | 2, 3, 4 |
| 6 | Kept output (D-06) | 5 |
| 7 | Redaction + excerpt in both hosts and workflow (D-07) | 6 |
| 8 | Large review (D-08) | 2 |
| 9 | Decision ids (D-09) | 8 |
| 10 | Base merge (D-10) | - |
| 11 | Epic PR hint and base check (D-11) | 10 |
| 12 | Public name (D-12) | - |

Ticket 11 depends on 10 only for the shared remote-tip rule; drop the edge if D-11 shares no code. D-13 is a release checkpoint.

**Size warning:** the change map touches about 20 production files (tests and mirror excluded), above the ADR-041 estimate of 13-16. The cap of 15 tickets still holds. The extra files are mostly the two hosts, the Codex adapter, the workflow and the reference text that the decisions require.

## Mirror, Digest Pin and Producer Pins

- **Mirror:** `plugins/shipyard/` is generated by `make package-shipyard-codex` (`scripts/package-shipyard-codex.cjs`) from the canonical plugin, the capability and listed `scripts/`. Never hand-edit it. Every ticket that changes a packaged file regenerates and declares the mirror in its scope. Concurrent tickets conflict in `plugins/shipyard/package-build.json`; resolve by regenerating.
- The test "checked-in marketplace package matches a fresh build" is skipped only when `GITHUB_BASE_REF` starts with `epic/` (`T/gen-codex-shipyard.test.cjs:184-188`). Host verification strips the environment, so a plan that lists `gen-codex-shipyard` must regenerate first.
- **Runtime digest pin:** `tests/unit/runtime-file-digests.json` pins only `claude-dispatch-adapter.cjs` and `runtime-adapters.cjs`. No decision needs to edit either. If one does: `make refresh-runtime-digests` and the printed trailer; never edit by hand. `node scripts/refresh-runtime-digests.cjs --check .` is an allow-listed command.
- **Producer pins:** `codex-arch-review-context.cjs` 568-573 and 822, `codex-code-review-context.cjs` 22-26 and `claude-role-host.cjs` `HOST_IDENTITY` 68-71 hash many of the edited files. Open epics owe sealed verdicts again after upgrade. This is accepted in the ADR; no code action.
- **Comment policy:** added lines may carry only one-line `@invariant:`, `@security:` or `@contract:` comments (≤120 chars, no ticket/ADR/history words).

## Don't Hand-Roll

| Problem | Don't Build | Use Instead |
|---------|-------------|-------------|
| Path containment and realpath | new string-prefix checks | `realpathClosest`, `within` in `executor-sandbox.cjs` |
| Repo-keyed config | new parser | `REPOSITORY_CONFIG_SLUG_RE`, `repoValue` |
| Origin slug | new URL regex | `normalizeOrigin` from `repo-resolve.cjs` |
| Private exclusive file write | new tmp+rename | `writeExclusive` (`host-verification.cjs:19-39`) |
| Claim settlement | editing the run store | `settleEffect` |
| Outbound filtering | a proxy of our own | runtime sandbox network rules |
| Mirror and digest pin | manual edits | make targets |

## Common Pitfalls

1. **Grant silently dropped.** `sandboxExtensions()` (Claude) and the Codex launcher copy only known fields. Assert on the rendered settings and args, not on the resolver output.
2. **Grant silently never matches** (native tickets, key case). Add a native-repo test.
3. **Unset behaviour drifts.** Add golden tests: settings, Codex args, SBPL text, digest and record are byte-identical without a grant.
4. **Codex network without the proxy feature opens outbound.** Refuse unless both the args and the probe prove closed.
5. **Adapter and host disagree** on rule order or quoting: the comparison is exact string equality. Build both from one function.
6. **Redaction after truncation** leaks partial secrets.
7. **Excerpt enters the retry reason, record or a PR body.** Keep it in the prompt only.
8. **Settling a claim that did publish.** Require positive evidence that the remote did not move.
9. **Gate-2 graph validation in a clean clone** fails without `delivery-state.json`; validate against a graph directory that has it `[CITED: INV-026 RESEARCH.md]`.
10. **Never write an example ADR number that has no record** in a plan; it trips the very refusal D-09 addresses. Write `ADR-NNN`.

## Project Constraints (from CLAUDE.md)

- `make test-fast` after each edit; `make test-unit`, `make test-codex-shipyard`, `make test-docs` as relevant.
- The Claude plugin is canonical; regenerate the Codex copy.
- Shell scripts use `set -euo pipefail`.
- Runtime state stays in `.planning`.
- Update README when a supported command or installation flow changes; docs contract is `tests/smoke/docs-smoke.sh`.
- `refresh-runtime-digests` is the only way to change the digest pin.
- Do not change the routed model dispatch policy.
- Config: `tdd_mode: true`, `nyquist_validation: true`, `security_enforcement: true` (ASVS level 1).

## Environment Availability

| Dependency | Required By | Available | Fallback |
|------------|------------|-----------|----------|
| macOS `sandbox-exec` | D-02/D-04 host rules | used by the INV-026 host probe | none; CI has no macOS job |
| Claude Code 2.1.358, codex-cli 0.180.0 | runtime grant proof | used by the INV-026 spike | unit tests with injected probes |
| `bwrap` | Linux fixture | CI installs it; not on this macOS host | CI only |

Nested sandbox behaviour (running these probes from inside an executor sandbox) is unchecked `[CITED: INV-026 risks]`; treat real-runtime proofs as host checkpoints.

## Validation Architecture

### Test Framework
| Property | Value |
|----------|-------|
| Framework | `node --test` files with `tests/unit/assert-harness.cjs`; bash smokes |
| Config file | none; `tests/unit/run.sh` runs the unit set |
| Quick run command | `node --test tests/unit/<file>.test.cjs` |
| Full suite command | `make test-fast` (`make test` adds Codex and release smokes) |

**Plan verification commands and the allow-list.** `admit()` (`host-verification.cjs:117-134`) does not refuse an unmatched command: it runs it with `profile: 'sandbox'`. A `host` entry in `.planning/config.json` must match argv exactly; a `sandbox` entry matches by prefix. `executor-sandbox`, `command-runner`, `base-merge`, `workflows-args`, `epic-admission` and `state-sync-*` tests have no entry, so they run sandboxed with no network, listen or socket. Any new test that needs listen or sockets must be written to skip there and be proven in CI or at a host checkpoint, or the operator adds an exact `host` entry before dispatch.

### Phase Requirements -> Test Map
| Req | Behaviour to prove | Type | File (all exist) |
|-----|-------------------|------|------------------|
| REQ-257 | no `default`; native repo matches; read-only gets nothing; unset digest unchanged; changed grant refused | unit | `executor-sandbox`, `pipeline-config`, `codex-delivery-host`, `claude-delivery-host` |
| REQ-258 | rendered settings/args/profile contain the grant; wrapped command gets cache env | unit | `claude-runtime-host`, `codex-runtime-host`, `codex-dispatch-adapter`, `command-runner` |
| REQ-259 | home, cache root, credential and symlink entries refused; open outbound refuses launch | unit | `executor-sandbox`, `codex-runtime-host` |
| REQ-260 | only worktree and run temp dir listed; temp dir short and removed; Linux socket refusal; bwrap fixture | unit + CI | `command-runner`, `executor-sandbox` |
| REQ-261 | record field present only with grant; README text | unit + smoke | `host-verification`; `bash tests/smoke/docs-smoke.sh` |
| REQ-262 | sidecars 0600, hash-equal, ≤1 MiB, pruned, absent from record, none on pass | unit | `host-verification` |
| REQ-263 | each missed secret shape redacted; excerpt ≤2048 bytes; absent from retry reason | unit | `command-runner`, `host-verification`, `workflows-args`, both delivery hosts |
| REQ-264 | omitted ref seals with good digest, refuses changed file; overflow refused on both | unit | `context-packet`, `role-artifact`, `claude-role-host`, `codex-code-review-context` |
| REQ-265 | code-span id unresolved; plain id refuses | unit | `codex-arch-review-context`, `claude-role-host` |
| REQ-266 | stale base merges; claim released; lone `AUTO_MERGE` passes; `MERGE_HEAD` refuses | unit (git fixtures) | `base-merge` |
| REQ-267 | printed command runs; lagging `base.sha` passes | unit | `deliver-dispatch`, `epic-admission` |
| REQ-268 | no operator name in status or comment; record keeps it | unit | `phase-code-review-publish` |
| REQ-269 | operator's list passes from dogfood install | manual | none |

### Sampling Rate
- **Per task:** the touched `node --test` file.
- **Per wave:** `make test-fast`, then `make package-shipyard-codex` and a clean mirror diff.
- **Phase gate:** full suite green in Linux CI (with `SHIPYARD_REQUIRE_OS_SANDBOX=1`), plus a local macOS run of `command-runner` tests, plus the D-13 list.

### Wave 0 Gaps
No framework or shared-fixture gap. New cases needed: macOS SBPL loopback/socket test (skip off darwin and when the sandbox cannot apply), Linux `bwrap` cache+loopback fixture, injectable Codex outbound probe, stale-base fixture.

## Security Domain

| ASVS Category | Applies | Control |
|---------------|---------|---------|
| V2 / V3 Authentication, Session | no | - |
| V4 Access Control | yes | opt-in per repo, no default, no read-only roles, pinned grant |
| V5 Input Validation | yes | strict entry shape, realpath containment, closed env table |
| V6 Cryptography | yes | existing SHA-256 and HMAC; no new scheme |
| V7/V8 Logging, Data Protection | yes | 0600 sidecars, redaction, retention |

| Threat | STRIDE | Mitigation |
|--------|--------|------------|
| Cache grant exposes credentials | Information disclosure | root allow-list, credential deny list, realpath |
| Loopback reaches a local proxy or debugger | Elevation / disclosure | opt-in only; documented; outbound probe |
| Shared temp socket reaches another process | Elevation | per-run directory only |
| Writable cache poisons later host runs | Tampering | grant is read-only |
| Test output injects instructions into the repair prompt | Tampering | fenced, labelled data, bounded |
| Secrets in kept output or excerpt | Disclosure | private files, redaction, never public |
| Omitted plan swapped before sealing | Tampering | digest check at seal |

## Assumptions Log

| # | Claim | Risk if Wrong |
|---|-------|---------------|
| A1 | Exact Codex config keys for network, unix sockets and the proxy feature. INV-026 records them only in shorthand (network `enabled`, `allow_local_binding`, `features.network_proxy=true`, `unix_sockets`) | Grant ineffective or outbound open. Ticket 3 first confirms with `codex sandbox` |
| A2 | Exact SBPL rules for localhost and directory sockets, including a socket-only write rule | Host verifier still denies, or too wide |
| A3 | macOS socket path limit about 104 bytes | Sockets fail in deep temp dirs |
| A4 | Config key and field names | Cosmetic |
| A5 | Accepted cache roots and cache env variables beyond `COREPACK_HOME` | An acceptance command still fails |
| A6 | Case-insensitive slug match | Grant missed or ambiguous |
| A7 | Loopback is up inside the `bwrap` namespace | Linux acceptance refused; the fixture decides |

## Open Questions

1. **Sockets under the worktree in the host verifier.** The worktree is write-denied. Recommendation: allow creation of socket files only there, if SBPL can express it; otherwise grant sockets in the run temp dir only and say so (narrower than D-04, so ask the operator).
2. **Historical replay of a sealed review after a plan was edited.** Inline content needed no file; an omitted ref does. Recommendation: verify the file at seal and current readback; historical replay accepts the sealed digest reference. Needs a plan-level decision.
3. **Linux executor layer.** INV-026 did not probe Linux; Claude documents that `allowLocalBinding` and `allowUnixSockets` have no effect there. The CI fixture proves only the host verifier. Recommendation: say this in README and in the refusal reason; do not claim executor loopback on Linux.
4. **D-13 list status.** Confirm the frozen list exists; it determines which cache tools ticket 4 must cover, without its contents entering plans.

## Sources

### Primary (HIGH)
- Source files at `468adb688`, paths and lines cited above; one `node -e` probe of the Codex adapter.
- `ADR-041`, `59-CONTEXT.md`, `REQUIREMENTS.md:239-251`, `.planning/config.json`, `CLAUDE.md`.

### Secondary (MEDIUM)
- INV-026 `RESEARCH.md` (macOS runtime spike, host verifier probe), `research/*.md`.

### Not used
- No web or Context7 lookup was run; this session has no such tool. All search providers are off in config.

## Metadata

**Confidence:** stack HIGH (nothing new); change map HIGH, except line numbers given with `~` and items marked "check"; sandbox runtime behaviour MEDIUM; exact rule text LOW.

**Research date:** 2026-12-26
**Valid until:** while `main` stays at `468adb688` for line numbers; re-check runtime behaviour on any Claude Code or codex-cli upgrade.
