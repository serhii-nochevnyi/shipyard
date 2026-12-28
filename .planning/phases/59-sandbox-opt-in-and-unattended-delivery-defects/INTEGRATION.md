# Integration review: phase 59, sandbox opt-in and unattended delivery defects

**Verdict: passed.** 0 blocking findings, 5 informational.

| Identity | Value |
|---|---|
| Head | `0aff37e0e0fb30368c867b4e2e84f4771b066bd6` |
| Head tree | `c9f30c996106e598571808af7362e237315c37f9` |
| Base | `origin/main` = merge base `ca66b7635853add2bfed842541a3d781ba84e6e3` |
| Base tree | `c074ad16cbe399319ab7b431afc176120f24d957` |

Checked with `git rev-parse HEAD <head>^{tree} <base>^{tree} origin/main` and `git merge-base`; all values match the packet.

## Method and limits

- The review was static. I read the full `git diff <base>...<head>` of every changed product source under `plugins/delivery-pipeline` and of `README.md`, plus surrounding code where tickets meet.
- For the test files I read the names of the added cases and selected assertions, not every test body.
- I did not run tests, CI, `make package-shipyard-codex` or any real-sandbox check: the role allows read-only git commands only. Statements below that a case exists do not say that it passed.
- Two combined shell commands that only collected line numbers were denied by the session's permission rules. I collected the same references with `git grep` instead.
- `docs/audits/phase59/acceptance.md` is an audit record. I used it as context only, not as a source of findings or a gate.
- `git status --short` shows only the untracked `.shipyard-code-review-evidence.md` that existed at the start.

## 1. Cross-ticket coherence

**Grant path (T-59-06, 07, 08, 09, 10).**
- There is one resolver, `resolveSandboxGrant` (`executor-sandbox.cjs:222`), with one slug helper, `ticketRepoSlug` (`:260`). Both delivery hosts call them (`claude-delivery-host.cjs:223`, `codex-delivery-host.cjs:4665`) with the project-root config, found two levels above the graph directory.
- Both hosts resolve the `verifier` layer before launch and pin it, then resolve their own executor layer for the launch. Claude pins in `pinVerificationGrant` (`claude-delivery-host.cjs:242`); Codex pins in `executorPreflight`.
- The Claude repair flow keeps the pin when the repair object is rebuilt after a base merge: `verificationGrant` is saved before the merge and re-attached before `repairs.set`.
- On Codex, every use of `allowListDigest` (`codex-delivery-host.cjs:406`) was traced with `grep`. Candidate admission, the assignment, the historical endpoint, repair recovery, finalization recovery and the no-source CI path all pass the pinned or freshly resolved grant. The two calls in `recheckRepairAllowList` (`:2820`) omit it on purpose, because that function compares the grant separately first.
- Action recovery rebuilds its preparation from the sealed attempt, which now includes `verificationGrant`, so the later recheck compares the right value.
- The launch and the receipt check build permission arguments with the same function, `codexPermissionArgs` (`executor-sandbox.cjs:274`). The adapter takes authorization from the host (`codex-dispatch-adapter.cjs:389`), not from the evidence.

**Kept output and excerpt (T-59-11, 12, 13, 15).**
- The store location is defined once, `keptOutputRoot` (`command-runner.cjs:441`). The writer (`host-verification.cjs:84`), reader (`:57`) and pruning (`:68`) use it.
- The deny path `keptOutputDenyPath` (`command-runner.cjs:457`) is applied to every verification runner, to all Claude launches (`claude-runtime-host.cjs:830`) and to Codex delivery-host launches (`codex-delivery-host.cjs:4721`).
- The excerpt builder (`host-verification.cjs:450`) reads the shared store, redacts each whole stream and then cuts to 2048 bytes. Both runtimes pass it apart from the diagnostic object: `claude-delivery-host.cjs:1114` with `executors.mjs:331`, and `codex-delivery-host.cjs:4208`.

**Review and epic tickets (T-59-01, 02, 04, 05).**
- T-59-02 and T-59-05 both edit `claude-role-host.cjs` and `role-artifact.cjs`; their changes touch different roles and do not interact.
- The omitted-plan access wrapper runs inside the epic spawn rewrite as well as the ordinary review rewrite, so the added directory and its write denial survive both.
- `state-sync.cjs` uses `epicOwnerRequired` from `deliver-dispatch.cjs:1635`, the same condition the command itself applies.

**Mirror.** For each of the 18 changed source files, `git rev-parse <head>:<path>` equals the value for its copy under `plugins/shipyard/host`. I did not recompute the package digest.

`git diff --check` over `plugins`, `tests` and `README.md` printed nothing.

## 2. Architecture

| Decision | Result | Evidence |
|---|---|---|
| R-1 opt-in | holds | No `default` lookup (`pipeline-config.cjs:546`); the key is absent from normalized config when unset; the digest without a grant hashes the allow list alone (`codex-delivery-host.cjs:406`). |
| R-2 both layers | holds | Claude settings, Codex profile and verifier profile all take the grant; cache variables come from a closed table in `executor-sandbox.cjs`. |
| R-3 limits | holds | Path rules in `resolveCacheRead` (`executor-sandbox.cjs:183`); a granted Codex launch refuses with `SANDBOX_OUTBOUND_UNVERIFIED` unless denial is proven (`codex-runtime-host.cjs:1383`). |
| R-4 sockets | holds | Only the worktree and a private run directory (`claude-runtime-host.cjs:816`, `command-runner.cjs:485` and `:578`); Linux gives no socket grant. CI installs bubblewrap and sets `SHIPYARD_REQUIRE_OS_SANDBOX=1` (`.github/workflows/test.yml:63-72`). |
| R-5 loopback reach | holds | Optional record field (`host-verification.cjs:381`) and the README section. |
| R-6 output | holds | Private files named by hash, at most 1 MiB, 14-day pruning on a later keep. |
| R-7 excerpt | holds | Redaction before the cut; no use of the excerpt found outside the repair prompts. |
| R-8 large review | holds | `role-artifact.cjs:2999`; over-bound refusal at `codex-code-review-context.cjs:209` and `claude-role-host.cjs:994`. |
| R-9 decision ids | holds | `codex-arch-review-context.cjs:645`; an unclosed fence, indented text or an HTML comment counts as plain text. |
| R-11 epic pull request | holds | `verifiedBase` (`deliver-dispatch.cjs:1625`) is called only in `aggregatePull`; `checkPullRequest` (`:755`) is unchanged. |
| R-12 public name | holds | `phase-code-review.cjs:280`. |
| R-13 acceptance run | not judged | Rests on the audit record; see the T-59-14 row below. |
| ADR-014 model ladder | not affected | The diff changes no role grid or model selection. |

## 3. Acceptance sweep

"Tests" means the cases exist in the diff; they were not run here.

| Ticket | Result in merged code |
|---|---|
| T-59-01 | Met. The public line has no operator. Tests assert its absence in the status and comment and its presence in the stored record (`phase-code-review.test.cjs:891-892`, `phase-code-review-publish.test.cjs:486`). |
| T-59-02 | Met. Both packets carry the list (`claude-role-host.cjs:505`, `codex-arch-review-context.cjs:389`); a plain reference still refuses with the same message. A readback case for a packet without the field exists. |
| T-59-04 | Met. Both hint forms print the quoted script path; a trailing base is accepted only when it is an ancestor of the verified tip. Tests run the printed command unchanged and cover the refusals. |
| T-59-05 | Met. The digest, byte count, path and file type are checked at seal; historical replay accepts the sealed reference; added directories are denied to writes, Edit and Write. The real-runtime check was not repeated here. |
| T-59-06 | Met. Slug matching, dropped entries, duplicate keys, path rules, credential names, platform rules and the slug helper match the plan. The real-cache check was not repeated here. |
| T-59-07 | Met. The grant is attached only to `executors` and `fix-round` runs, a supplied `sandboxGrant` is removed, and each field renders alone. The macOS check was not repeated here. |
| T-59-08 | Met. Roles are limited to executor, ci-fix and review-fix (`codex-delivery-host.cjs:53`); direct, proxy and effective-settings checks run before launch; receipts are compared with the host's authorization. The macOS check was not repeated here. |
| T-59-09 | Met. Each macOS rule follows its own field; Linux adds only read-only mounts; exact-text cases protect the ungranted profile. The macOS fixture was not run here. |
| T-59-10 | Met. A changed grant refuses on both runtimes (`claude-delivery-host.cjs:735`, `codex-delivery-host.cjs:2822` and `:5193`, and the assignment and recovery checks). The README covers loopback, Linux, outbound denial and the legacy runner. |
| T-59-11 | Met. Private modes, hash check, whole-character bound, pruning and the deny rule are present, and the record shape is unchanged. |
| T-59-12 | Met. The listed secret shapes have patterns, and the excerpt handles one-stream output and returns null for a missing file. |
| T-59-13 | Met. Both prompts carry a labelled block with neutralized delimiters; without an excerpt nothing is added. |
| T-59-14 | The record exists at `docs/audits/phase59/acceptance.md`. As an audit record its content was not judged. |
| T-59-15 | Met. Whole header values, camelCase fields, flag-and-value pairs, URL tokens and package tokens are redacted, and the store is denied on both executor launches. `git show --stat 61bdec5b5` lists exactly the 12 files in scope. |

**For the person deciding on release:** the acceptance record states its own status as "run, with open failures". It lists three cache entries that fail under host verification, one listen entry that fails in the executor, and a Codex executor that was not run. This is outside what this review may gate on, and the verdict above does not vouch for that run.

## 4. Untraced-mechanism sweep

No blocker. Each addition is named by a decision or a ticket's plan or acceptance criteria:

| Addition | Named by |
|---|---|
| `delivery_pipeline.sandbox_grants` | R-1, T-59-06 |
| Kept-output store | R-6, T-59-11 |
| Failed-output excerpt and its prompt block | R-7, T-59-12, T-59-13 |
| Optional `grant` record field | R-5, T-59-10 |
| `write_paths` and `grant` in sandbox evidence, `sandboxAuthorization` | T-59-08 |
| Outbound checks, including managed requirements and `--ignore-rules` | R-3 and the T-59-08 criterion that any doubt about outbound denial refuses |
| `unresolved` packet field | R-9, T-59-02 |

No new module, command or state file appears beyond these. The only added files are two unit test files and the acceptance record (`git diff --name-status`).

## 5. Informational findings

- **I1, T-59-15.** The Claude launch denies the kept-output store in the Bash sandbox (`claude-runtime-host.cjs:830`) but adds no tool-level deny rules for it, unlike the archive authority. Outside reads are already blocked by `blockReadsOutsideWorkingDirectories`, and the reader rejects altered files.
- **I2, T-59-15.** Codex launches from `codex-decompose-host.cjs:492` and `codex-agent.cjs:247` do not list the store as protected. Only the delivery-host launch was in scope.
- **I3, phase level.** Grant validation, run-temp creation and the failed-output block exist once per runtime, and the closest-ancestor path resolver exists in two modules. They agree today.
- **I4, T-59-08.** A grant combined with automatic approval is refused (`codex-runtime-host.cjs:1471`); the README does not say so.
- **I5, T-59-11.** The README does not mention that raw failed output is kept, unredacted, in the account home, or that pruning happens only on a later keep.

None of these needs a fix ticket for the phase to be coherent.