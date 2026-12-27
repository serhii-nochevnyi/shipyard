# INV-026 research line: alternatives (draft for OPTIONS.md)

- Subject: `INV-026-conveyor-defects-sandbox:alternatives`
- Source revision: `468adb688c91563ce21b59bfeb90baf3e9150a3f` (check E1)
- Policy hash: `eea84ef773fd055915d415d2775c5043c8605111f964ea0ff8ad5ef4a55973b6` (from the context packet)
- Policy signals: `{}`
- Status: completed, with open questions (section 9). No recommendation is made.

Paths are relative to the repository root. `S/` is `plugins/delivery-pipeline/scripts/`. `E<n>` points to the check in section 10. All sizes are estimates (assumptions). They count hand-written production files and lines, not tests or the generated mirror.

## 0. Limits of this research

- Nothing was executed: no tests, no delivery, no live round, no sandbox experiment.
- Three shell calls were denied by the session permission policy (`permissions.blockReadsOutsideWorkingDirectories`, "path computed at run time") and were not retried: a compound `ls` of `.planning`, a `node -e` probe of existing functions, and a `node -e` plan-size count with `git status` chained to it. Claims about behaviour therefore rest on source and on existing test lines that were read, not run.
- No external documentation was fetched (the research contract limits reading to the repository and investigation files).
- `EVIDENCE.md` is the only record of the target repositories.

## 1. Two facts that shape every option

### 1.1 There are two sandboxes, not one

| | Executor sandbox (the agent's own Bash) | Host verification sandbox (the authoritative result) |
|---|---|---|
| Built in | `S/claude-runtime-host.cjs:776-792`, `S/codex-runtime-host.cjs:1096-1120` (E6, E7) | `S/command-runner.cjs:373-409`, `:448-508` (E2) |
| File reads | Claude: `blockReadsOutsideWorkingDirectories: true` (`:789`). Codex: profile extends `:workspace` | macOS: `(allow file-read*)` except denied paths (`:379`, `:383`). Linux: only mounted paths |
| Loopback listen | Claude: no `allowLocalBinding` is set. Codex: no network key is set | macOS: `(deny default)` with no `network*` rule, so denied. Linux: private net namespace (`--unshare-all`, `:390`); loopback probably works (assumption) |
| Environment | runtime environment | only `PATH`, `LANG`, `LC_ALL`; `HOME` and `TMPDIR` are redirected (`:437`, `:460-461`) |
| Existing opt-in | `delivery_pipeline.executor_sandbox.{allow_write,allowed_domains}` (`S/executor-sandbox.cjs:17-37`) | `verification_commands.<repo>[]` with `profile: "host"` |

Consequences:

- A change to only one of them does not meet Must 1.
- On macOS the host verifier can already read the corepack cache. It fails to find it because `HOME` is redirected. `COREPACK_HOME` is set only when the top-level executable is `pnpm` or `corepack pnpm` (`S/verification-package-manager.cjs:32-35`, `:58-69`, E4), so `make`, `bash -c` or `yarn` wrappers are not covered.
- `localhost` cannot be put into `allowed_domains`: the pattern needs a dot (`S/executor-sandbox.cjs:8`, E5).

### 1.2 What already exists and can be reused

- A validated, project-root-only opt-in with protected-root checks: `S/executor-sandbox.cjs:78-110` (E5).
- A per-repository config map with a `default` fallback: `S/pipeline-config.cjs:510-549` (E8).
- Verification output is already captured, bounded to 1 MiB, and redaction exists: `S/command-runner.cjs:30-35`, `:489-501` (E2). Only the hashes are persisted (`S/host-verification.cjs:278-279`, E3).
- Unknown ADR ids are already treated as "unresolved" by code review: `S/adr-ingest.cjs:160-188`, `S/codex-code-review-context.cjs:199` (E12).
- The run controller already accepts a `not_applied` settlement: `S/run-controller.cjs:2185` (E13).
- The unguarded base-merge path already reads the remote base tip: `S/base-merge.cjs:805` (E13).

### 1.3 Not architecture levels

| Option | Verdict | Evidence |
|---|---|---|
| Do nothing | Fails Must 1 to 5 | sections below |
| Configuration only, today's keys | Fails Must 1: a `host` entry matches only an exact argv (`S/host-verification.cjs:123-126`), while plan commands are scoped per ticket; `allow_write` never reaches the host verifier; no key grants loopback. Fails Must 2 to 5: no key affects them | E3, E5 |
| Buy / third-party sandbox | Not evaluated. The sandboxes in use are the runtime's own and `sandbox-exec`/`bwrap`; replacing them serves no Must | E2, E6 |

## 2. D1 and D3: the three mechanisms compared

| | P1 Prepared executor environment | P2 Preflight on unchanged code | P3 Per-repository opt-in (cache reads, loopback) |
|---|---|---|---|
| What it does | Host provisions caches and env before launch (extends `verification-package-manager.cjs`) | Runs plan commands in the same sandbox before the executor starts | Named read paths and a loopback switch, applied to both sandboxes |
| Tool-cache reads | Yes, per tool that is coded for | No (only reports) | Yes, for listed paths, plus env mapping for the host verifier |
| Loopback listening | **No**, a profile rule is still needed | **No** | Yes, if the runtimes support it (spike) |
| Meets Must 1 alone | No | No | Yes, conditionally |
| D3 (silent admission, 10 min default) | No effect | Surfaces unrunnable commands early. `S/validate-graph.cjs:386` already calls `inspectPlan` at Gate 2 for syntax and profile | No effect. `timeout_s` already overrides the default per command prefix |
| Main failure mode | New tool means new code; copying caches costs time per launch | False failures: tests the ticket has not written yet fail on unchanged code, so only sandbox-denial signatures can be trusted; adds up to the full command time per ticket | Operator must write the config; an entry that is too wide exposes host files or local services |
| Size (assumption) | 3-5 files, +120-250, 2-3 tickets | 4-6 files, +150-300, new hold reason, 2-3 tickets | 6-8 files, +100-180, 2 config keys, 2 tickets |

D3 is not named by any Must. P2 is therefore an addition, not part of the minimum.

## 3. Option A: Minimal

One fix per cause, no new commands, no record schema change.

### A-M1. Sandbox access (Must 1)

- Add two fields to `executor_sandbox`: `allow_read` (paths, same protected-root checks as `allow_write`) and `allow_local_listen` (boolean). Names are proposals.
- Claude executor: pass `sandbox.filesystem.allowRead` and `sandbox.network.allowLocalBinding`.
- Codex executor: `"read"` filesystem rules; loopback depends on a spike.
- Host verifier: the same block adds loopback rules to `darwinProfile`, read mounts on Linux, and sets the corepack env (`COREPACK_HOME`, network off, no auto pin) whatever the top-level executable is.
- Files: `executor-sandbox`, `claude-runtime-host`, `codex-runtime-host`, `codex-delivery-host`, `claude-delivery-host`, `command-runner`, `host-verification`, `verification-package-manager`. About +110 to +170 / -10.
- Per repository: `executor_sandbox` is one object per project config, not a map (`S/pipeline-config.cjs:1116-1119`). If one project covers several repositories, key it by repository like `verification_commands` (+15 to +25 lines).
- README `:795-823` currently tells operators to add `~/.cache/node/corepack` to `allow_write`. A read-only grant is narrower: the host verifier later runs pnpm from that cache.
- Scope limit: corepack is the only tool cache `EVIDENCE.md` names. Other caches (cargo, composer, npm) are added only on evidence.

### A-M2. Keep failed output (Must 2)

- For a non-passed result, write stdout and stderr to private files (0600) under `<stateRoot>/verification/`, named by the hashes already in the authenticated record. No record change.
- Put a redacted tail into the existing 2 KiB repair diagnostic (`S/host-verification.cjs:377-395`), because the sandbox cannot read the state root.
- Keeping raw bytes on disk preserves the hash check; redact only what enters a prompt or message.
- Files: `host-verification` (+ summary wording in the two hosts). About +25 to +45.
- Covers both runtimes through `run()`. The second Codex runner at `S/codex-delivery-host.cjs:656-702` also records only hashes, but by `:1396-1428` and `:582-586` it is reachable only when a caller injects `options.verification` (inferred, E14). Deleting it is in Option B.

### A-M3. Large-phase reviews (Must 3)

- **Packet size, code review.** Cause: `S/context-packet.cjs:492-502` omits plan bodies from an oversized packet and `:594` allows that, but the sealer `S/role-artifact.cjs:3120-3123` requires content for every required ref, after the model has run (E9). Fix: the sealer accepts an omitted ref after checking path, size and digest against the file. About +8 to +15, 1 file.
  - Deletion alternative: remove the omission block and raise `CODE_REVIEW_PACKET_TOKENS` (262144, `S/claude-role-host.cjs:40`). Fewer lines, but a phase over the new bound then fails before launch. Phase 58 had 62 plan files, about 736 KB or roughly 184k tokens by bytes/4 (E15); the 15-ticket cap makes this far smaller.
- **Example decision id, architecture review.** Cause: `S/codex-arch-review-context.cjs:692-699` fails on any `ADR-NNN` in plan or record text without a record; both runtimes use that selector (`S/claude-role-host.cjs:500-505`, which hard-codes `unresolved: []`). Fix: report them in `adr_unresolved`, the rule code review already uses. About +8 / -4, 2 files. Three tests assert the current refusal (`tests/unit/codex-arch-review-context.test.cjs:63-64`, `:441`; `tests/unit/claude-role-host.test.cjs:1596`). This relaxes a fail-closed check; say so in the ADR.
- **Certain refusal before launch.** With the sealer fixed, the known post-model refusal disappears. The Claude host already refuses overflow and prompt size before launch (`:994-1000`, `:1061-1067`). The Codex code-review path has no `accounting.overflow` check (E10); after the sealer fix no size refusal is known to follow, so none is added.

### A-M4. Run-stopping defects (Must 4)

- **Stale base sha.** The guarded path takes `live.base.sha` as the expected base (`S/base-merge.cjs:581`, `:587`), then requires the remote tip to equal it (`:706`). Use the remote tip and keep the base ref check (`:669`). Check the exact-subject comparisons (`:234`, `:582`). About +10 to +25 / -5.
- **Leftover claim.** The claim is reserved and linked (`:621-626`) and settled only as `applied` (`:784-789`). On a failure with nothing published, abort the merge and settle `not_applied`. About +25 to +45, same file.
- Not sized here: real conflicts. The host rejects them (`S/claude-delivery-host.cjs:427-431`). If the system-state line confirms this stops a run, add +60 to +150 lines and 1-2 tickets to this level.
- Other D9 to D12 items: not confirmed here as run-stopping; each needs the system-state verdict.

### A-M5. Operator name (Must 5)

- `extensionLine` (`S/phase-code-review.cjs:280-288`) is the single builder used by the commit status (`:297`) and the PR comment (`:357`). Drop `by <operator>` from the public line; keep the name in the private record. About +3 / -5, 1 file.
- An opt-in flag to publish the name is not needed by any Must.
- ADR-035 R-7 (line 32) requires the name in the comment and status, so it must be amended (E11).

### A totals (assumption)

- 12-14 production files, +190 to +330 / -20 to -40 lines.
- New: 2 config keys, private output files. No commands, no schema changes.
- 7-9 tickets: sandbox config and executor plumbing; host verifier; keep output; code-review sealer; ADR ids; base tip; claim release; operator name; acceptance run in the four repositories. The two `base-merge.cjs` tickets must be serialized.
- Calibration: the change that introduced `executor_sandbox` (`ef25963ee`) touched 7 non-test files and about 230 lines (E16).
- The generated mirror under `plugins/shipyard/host/` changes alongside (E17); it is regenerated, not hand-written.

## 4. Option B: Balanced (A plus early detection and fewer duplicate paths)

Adds to A:

1. Preflight (P2) that holds a ticket only on sandbox-denial signatures, with the kept output. +150 to +300.
2. One verification runner: delete the second Codex path (`S/codex-delivery-host.cjs:609-627`, `:656-702`). -60 to -80. Tests inject `options.verification` (7 matches, E14), so they need rework.
3. A visible message when a command matches no allow-list entry (D3). +5 to +10.
4. Remove launch variables (`SHIPYARD_GRAPH_DIR`, `CLAUDE*`, `GIT_CONFIG_*`, signing) from the executor's test environment (D4). +20 to +60.
5. One open-repair predicate for `S/parent-moving.cjs:158-165` and `S/phase-repair.cjs:777-782`, which differ today on a repair with no board row (D9). +10 / -10.
6. Confirmed small defects from D10 and D12 (hints, truncation, lease). +40 to +150.

Size (assumption): 18-23 files, +450 to +800 / -100 to -180, 0-1 more config keys, one new hold reason, 11-14 tickets.

Marginal value over A: **no Must criterion**, unless item 4 is shown to break a host-passing command in repository S (see section 8), or conflict repair is confirmed and moved here. Otherwise Nice-to-have only.

## 5. Option C: Full

Adds to B:

1. Prepared per-run toolchain environment (P1) for corepack, yarn, npm, cargo, composer, replacing most host cache reads; writable bundler and jest cache redirection.
2. Model-resolved base conflicts inside host repair.
3. The rest of D11 to D14: graph validity on a clean checkout, flaky tests, decomposition checks, release tooling.

Size (assumption): 30-45 files, +1,300 to +2,500 / -150 to -300, a prepared-toolchain contract, per-run cache directories, a conflict-repair dispatch path, 2-4 config keys, 18-26 tickets. **This exceeds the 15-ticket phase cap**, so it needs two phases.

Marginal value over B: Nice-to-have only (conflict repair excepted, if confirmed).

## 6. Comparison

| | A: Minimal | B: Balanced | C: Full |
|---|---|---|---|
| Production files touched (estimate) | 12-14 | 18-23 | 30-45 |
| Production lines added / removed (estimate) | +190-330 / -20-40 | +450-800 / -100-180 | +1,300-2,500 / -150-300 |
| New state, contracts, schemas, commands, config keys | 2 config keys; private output files | A + one hold reason; 0-1 key | B + toolchain contract, cache dirs, conflict dispatch, 2-4 keys |
| Tickets (estimate) | 7-9 | 11-14 | 18-26 (two phases) |
| Must criteria met | All 5 by design; 1 and 4 conditional (section 7) | Same set | Same set |
| What it adds over the previous level | - | Early detection, one runner, test env hygiene (Nice) | Prepared toolchains, conflict resolution, remaining defects (Nice) |
| Later upgrade without rework | To B: yes, same config and runner | To C: mostly; prepared caches would make some `allow_read` entries redundant | - |
| Main risks | Config too wide; loopback also reaches host services; output files hold secrets and have no retention; runtime may ignore a setting | A + preflight false holds in an unattended run | B + long delivery, more moving parts in unattended repair |
| What it forecloses | Nothing structural; operators keep owning per-repository config | Nothing structural | Commits the host to maintaining toolchain provisioning |

## 7. Sufficiency check

**Minimal is sufficient: yes by design, not yet verified.** No Must criterion needs a mechanism that only B or C has. These conditions can turn the answer to "no":

| # | Condition | Criterion at stake | State |
|---|---|---|---|
| C1 | Claude applies `allowRead` and `allowLocalBinding` from `--settings` in a `--restricted` launch | Must 1 | Unverified. Both setting names appear in this session's harness sandbox guidance, not in the repository (E18) |
| C2 | Codex can allow loopback listening without enabling all network | Must 1 (Codex) | Unknown. If not, Must 1 needs a wider grant, which is the operator's decision |
| C3 | Seatbelt rules limited to loopback work in the host verifier | Must 1 | Unverified |
| C4 | Acceptance commands need only what Must 1 lists. `EVIDENCE.md` also reports unix-socket listen (repos A, S) and writes outside the run directory (A) | Must 1 acceptance | Open: is a unix socket "loopback listening"? |
| C5 | Real-conflict base repair is not run-stopping | Must 4 | System-state line decides |
| C6 | A phase of 15 tickets stays under the architecture-review bound (550000 tokens) | Must 3 | Not measured. No size failure of architecture review is reported in the contract |

Recommended spikes (not run here):

- `/gsd-spike "loopback listen and corepack cache read under the Claude executor settings, the Codex permission profile, and the darwin verification profile"` (C1-C4)

## 8. Uncertainties

- `EVIDENCE.md` error texts come from executor transcripts and are "not by itself a failed verification". The failure counts have no cause, because output was not kept. Must 1 acceptance needs named commands per repository.
- D4 (environment leak) is outside the listed Must items, but the contract says Shipyard tests read operator state. If a host-passing command in repository S fails only because of an inherited launch variable, it needs neither cache nor loopback and still fails under the conveyor. That would move B item 4 into A.
- Whether `allow_write` alone already grants Claude read access to the same path is unknown; do not assume it.
- On macOS the host verifier can read every file outside the state root, `~/.gnupg`, `~/.ssh`, `GNUPGHOME` and the SSH agent socket (`S/host-verification.cjs:231-233`). This is current behaviour, passed to the constraints and risks lines.
- D7 covers only the review-extension line; a search for `user.name` and `userInfo` found no other place that publishes a name (E11). Git commit authorship is not counted.

## 9. Open questions (seeds for OPEN-QUESTIONS.md)

- [ ] Does "loopback listening" in Must 1 include unix-domain sockets under the run's own temp directory? — owner: operator
- [ ] Which exact verification commands must pass in repositories A, B, C and S for acceptance? — owner: operator
- [ ] Which runtime (Claude, Codex or both) do those repositories run executors on? — owner: operator
- [ ] Is each repository its own project root with its own `.planning/config.json`? — owner: operator
- [ ] May the public review line drop the operator name, amending ADR-035 R-7? — owner: operator
- [ ] Is real-conflict base repair run-stopping? — owner: system-state research line
- [ ] Do the runtimes honour the proposed read and loopback settings? — owner: spike
- [ ] Can a 15-ticket phase exceed the architecture-review bound? — owner: system-state research line
- [ ] How long are kept verification outputs retained? — owner: operator

## 10. Checks

Each check is the exact command or tool call, with what it showed. "Read" and "Grep" are the session's file tools; paths are relative to the root.

| Id | Command | Result |
|---|---|---|
| E1 | `git rev-parse HEAD` | `468adb688c91563ce21b59bfeb90baf3e9150a3f` |
| E2 | Read `S/command-runner.cjs` (whole file) | profile, env, output capture, redaction lines as cited |
| E3 | Read `S/host-verification.cjs` (whole file); Grep `host profile\|profile: 'host'\|exact argv` in `tests/unit/host-verification.test.cjs` | admit at `:117-134`, hashes only at `:278-279`; test `:27` shows a `host` entry `['make']` leaves `make deploy` sandboxed |
| E4 | Read `S/verification-package-manager.cjs` (whole file) | pnpm-only gate and `COREPACK_HOME` |
| E5 | Read `S/executor-sandbox.cjs` (whole file) | two fields, protected roots, domain pattern |
| E6 | Read `S/claude-runtime-host.cjs` offsets 690-865 | settings object; `--restricted`, `--setting-sources ''` |
| E7 | Read `S/codex-runtime-host.cjs` offset 1076-1145; Read `S/codex-delivery-host.cjs` offset 4578-4637 | permission profile has filesystem rules only; extensions return `allowWrite` only |
| E8 | Read `S/pipeline-config.cjs` offset 470-549; Grep `resolveExecutorSandbox\|executorSandbox\|executor_sandbox\|...` in `S/` | per-repository map vs single object |
| E9 | Read `S/context-packet.cjs` offsets 430-529 and 590-649; Read `S/role-artifact.cjs` offset 3070-3153; Read `tests/unit/context-packet.test.cjs` offset 150-199; `git blame -L 492,494 --date=short S/context-packet.cjs`; `git blame -L 3120,3123 --date=short S/role-artifact.cjs` | omission added by `647044785` (2026-12-18); content requirement by `0878fb861` (2026-10-26) |
| E10 | Grep `accounting\.overflow\|accounting\?\.overflow` in `S/`; Read `S/codex-code-review-context.cjs` offset 198-211 | only `claude-role-host.cjs:994` among hosts |
| E11 | Read `S/phase-code-review.cjs` offset 275-304 and 575-614; Grep `extensionLine\(\|\.operator\b` in `S/`; Grep `userInfo\|config', 'user\.name\|user\.name` in `S/`; Grep `name\|operator\|publish\|public` in `.planning/architecture/ADR-035-human-granted-review-round.md` | one line builder; ADR-035 `:28`, `:32` |
| E12 | Read `S/codex-arch-review-context.cjs` offset 636-726; Read `S/claude-role-host.cjs` offset 470-509; Read `S/adr-ingest.cjs` offset 150-199; Grep `required (linked )?architecture record is missing` in `tests/` | refusal vs `unresolved`; three asserting tests |
| E13 | Read `S/base-merge.cjs` offsets 560-719 and 774-797; Grep `remoteOid\(\|...\|live\.base\.sha === expectedBase` in `S/base-merge.cjs`; Grep `disposition\|'not_applied'\|...` in `S/run-controller.cjs`; Read `S/claude-delivery-host.cjs` offset 404-453 | lines as cited |
| E14 | Read `S/codex-delivery-host.cjs` offsets 556-702 and 1388-1429; Grep `\bverification:\s*\{\|verification:\s*spec\|verificationRunner` in `tests/unit/codex-delivery-host.test.cjs` | 7 matches |
| E15 | `git ls-tree -r -l HEAD -- .planning/phases/58-cover-every-epic-with-review-and-repair-it-unattended` | 62 `58-NN-PLAN.md` blobs; sizes summed by hand to about 736,041 bytes |
| E16 | `git show --shortstat --stat=120 --format='%h %ad %s' --date=short ef25963ee` | 10 files, +367 / -4, three of them tests |
| E17 | Glob `plugins/shipyard/host/**/{command-runner,host-verification,role-artifact,base-merge,phase-code-review,codex-arch-review-context,executor-sandbox}.cjs`; Grep `plugins/shipyard/host\|gen-codex\|...` in `scripts/` | all seven mirrored; `scripts/gen-codex-shipyard.cjs` among matches |
| E18 | Grep `blockReadsOutsideWorkingDirectories\|allowRead\b\|allowLocalBinding\|allowUnixSockets\|network_access` in the repository, excluding this investigation; harness system guidance of this session | repository has no `allowRead`/`allowLocalBinding` use in product code; guidance names `sandbox.filesystem.allowRead` and `sandbox.network.allowLocalBinding` |

The parent-moving and phase-repair predicates were read with Read `S/parent-moving.cjs` offset 146-185 and Read `S/phase-repair.cjs` offset 760-799. The README text was read with Read `README.md` offset 770-849.
