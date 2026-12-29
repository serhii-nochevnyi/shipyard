# Phase 60: Unattended delivery without manual repair - Research

**Researched:** 2026-12-28
**Domain:** Shipyard delivery conveyor (Node.js host scripts, OS sandbox profiles, git, planning projection)
**Confidence:** HIGH for code facts, MEDIUM for designs, LOW for the causes of the lease expiry and the unchecked requirements

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

- **D-01** (ADR-042 R-8, REQ-270): Verifier writes: the host verification sandbox may write anywhere in the worktree except Git data and installed dependencies, where only cache folders are writable. A command that changes the scoped source tree still fails. This amends ADR-020 and ADR-041 R-2 for the verification sandbox only.
- **D-02** (ADR-042 R-9, REQ-271): Verifier environment: verification keeps passing only `PATH`, `LANG`, `LC_ALL` and the sandbox and grant variables, and a test pins it.
- **D-03** (ADR-042 R-10, REQ-272): Executor limits: the executor is told which verification commands the host runs, and a sandbox denial is not a reason to report `blocked`.
- **D-04** (ADR-042 R-11, REQ-273): Time limits: the run lease is renewed or recovered by its own owner before the verification limit is raised, and the limit then covers this repository's slowest test file. A takeover by another owner still fences the previous one.
- **D-05** (ADR-042 R-12, REQ-274): Base merge: the base check expects the remote tip, a leftover `AUTO_MERGE` without a merge does not stop the run, and a claim with nothing published is settled.
- **D-06** (ADR-042 R-13, REQ-275): Publication and planning state: a child of a merged parent can be published, the projection never unchecks a finished requirement or rewrites the record of a merged plan without new facts, and graph validation keeps the branch names already recorded.
- **D-07** (ADR-042 R-14, REQ-276): Installer: the `codex plugin list` limit covers a cold profile.

#### Planning mode (same CONTEXT.md section)

- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: about 12 work tickets and one release ticket.
  At most 15 tickets. A plan that no decision needs is out of scope.
- Add a dependency only when the child needs the parent's code or edits the same file.
- D-04 orders two changes: lease renewal or recovery comes before the verification limit is raised.
- The verifier write change (D-01) must first prove that the worktree `.git` pointer cannot be replaced, and trace any
  host step that reads files from the worktree after verification (`RISKS.md`).
- The causes of the lease expiry and of the unchecked requirements are inferred: reproduce each before changing it.
- The release ticket bumps the version, regenerates `plugins/shipyard/` and writes `docs/releases`. It does not tag.
- A change to packaged plugin files is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`; list those
  mirror files in the plan that changes their source.
- Verification commands name the existing test files that pin the changed behaviour, including exact deny lists and
  launch argument tests. A command that needs the host sandbox or runs longer than 600 s must say so in the plan.
- Plans name no target repository, user or machine path.

### Claude's Discretion

None. CONTEXT.md has no Claude's Discretion section.

### Deferred Ideas (OUT OF SCOPE)

- The review criterion gate, source criteria, secrets and README items (ADR-042 R-1 to R-7 and R-15 to R-18): next phase.
- Verification in a disposable copy and asynchronous verification.
- Removing the second Codex verification runner or duplicated helpers.
- Network access for the sentinel role, and default widening of the executor sandbox.
- Flaky tests that do not stop a run.
</user_constraints>

<phase_requirements>
## Phase Requirements

| ID | Description | Research Support |
|----|-------------|------------------|
| REQ-270 | Verifier writes anywhere in the worktree except Git data and installed dependencies (cache folders only); a source change still fails | Pattern 1, Pitfalls 1-4 |
| REQ-271 | Verification passes only `PATH`, `LANG`, `LC_ALL`, sandbox and grant variables; a test pins it | Pattern 2 |
| REQ-272 | Executor is told which commands the host runs; a sandbox denial is not a reason for `blocked` | Pattern 3, Pitfall 5 |
| REQ-273 | Own lease renewed or recovered first, then the limit covers the slowest test file; takeover still fences | Pattern 4, Pitfall 6 |
| REQ-274 | Base check expects the remote tip; stale `AUTO_MERGE` does not stop; claim with nothing published is settled | Pattern 5 |
| REQ-275 | Child of merged parent publishes; projection keeps finished records; graph keeps branch names | Patterns 6-8, Pitfalls 7-9 |
| REQ-276 | `codex plugin list` limit covers a cold profile | Pattern 9 |
</phase_requirements>

## Summary

All seven items are changes to existing Node scripts. No new dependency, module, state file or command is needed. [VERIFIED: the code read below]

Four findings change how the plans should be written. (1) Making the worktree writable also opens paths the host later trusts: the `.git` pointer and, if configured, a hooks directory inside the worktree. (2) Publishing a child of a merged parent on the no-claim path fails on two gates, not one: artifact base identity and scope. (3) The projection does not only uncheck boxes; it regenerates `REQUIREMENTS.md` from `ROADMAP.md` definitions, and at least 51 current rows have none, including REQ-270..REQ-276. (4) Every packaged change also rewrites two package digest files, so Gate 2 forces the packaged tickets into one dependency chain.

**Primary recommendation:** about 13 work tickets plus one release ticket; reproduce the lease expiry, the unchecked requirements and the publish refusal with a failing test before changing code; never run `gsd-sync` in write mode against this repository until the projection tickets have landed.

## Architectural Responsibility Map

| Capability | Primary Tier | Secondary Tier | Rationale |
|------------|--------------|----------------|-----------|
| Verifier write and env policy | Sandbox profile (`command-runner.cjs`) | Host verification (`host-verification.cjs`) | Profile text and bwrap mounts are built there |
| Executor instructions | Host adapters (`claude-delivery-host.cjs`, `codex-delivery-host.cjs`) | Workflows (`executors.mjs`, `fix-round.mjs`) | Only the host knows the command assignment |
| Lease renewal | Run controller (`run-controller.cjs`) | Both delivery hosts | Lease authority lives in the controller |
| Base repair and claims | `base-merge.cjs` | `run-controller.cjs` | Effect reservation and settlement |
| Publication | `deliver-dispatch.cjs` | `role-artifact.cjs` | Gates run before the remote effect |
| Planning projection | `gsd-sync.cjs` | `sentinel-preflight.cjs` | Projection owns the generated files |
| Branch names | `validate-graph.cjs` | - | Sole writer of `tickets.json` |
| Installer limits | `scripts/ensure-gsd-plugin.cjs` | `scripts/install-shipyard-marketplace.cjs`, `scripts/package-shipyard-codex.cjs` | Three separate limits |

`S/` below means `plugins/delivery-pipeline/scripts/`.

## Project Constraints (from CLAUDE.md)

- The Claude plugin `plugins/delivery-pipeline/` is canonical; regenerate Codex outputs after shared changes. Never edit `plugins/shipyard/host/` directly.
- A ticket that changes the packaged file set regenerates the mirror.
- Shell scripts use `set -euo pipefail`; generated state lives in `.planning`; preserve unrelated worktree changes.
- Update `README.md` when a supported command or installation flow changes.
- Change a runtime-file digest pin only through `make refresh-runtime-digests`.
- A new rule gets a focused unit or fixture test; run `make test-fast` after each edit.
- ADR-014 routed dispatch keeps resolve, validate, launch, receipt.

Delivery rules that bind the plans (`.shipyard/generated/gsd-delivery-rules/SKILL.md`):

- Frontmatter: `phase`, `plan`, `title`, `type`, `wave`, `depends_on`, `files_modified`, `requirements`; a `delivery` block with `ticket`, `risk`, `human_checkpoint`. Omit `delivery.branch`. The title carries no requirement, decision or phase id.
- Name what already does the job (path and line) in the context reads.
- `files_modified` lists every test that pins the changed files.
- Only bullets under `## Verification commands` run; keep them scoped, argv-shaped, runnable in a bare worktree; `host` profile only by exact allow-list entry.
- Comments: only one-line `@invariant:`, `@security:`, `@contract:` markers of at most 120 characters.

## Standard Stack

### Core

| Library | Version | Purpose | Why Standard |
|---------|---------|---------|--------------|
| Node.js built-ins (`fs`, `path`, `child_process`, `node:test`) | 24.15.0 in CI [CITED: INV-027 research] | All changes and tests | Already the only runtime |
| `sandbox-exec` (SBPL) / `bwrap` | OS provided | Verification sandbox | Existing backends (`S/command-runner.cjs:561-565`) |
| `git` plumbing | OS provided | Base repair, digests, branch checks | Existing |

**Installation:** none.

## Package Legitimacy Audit

No external package is installed by this phase, so the legitimacy gate was not run. **Removed [SLOP]:** none. **Flagged [SUS]:** none.

## Architecture Patterns

### System Architecture Diagram

```
PLAN "## Verification commands" + allow-list
        |
   assignPlan (profile, timeout per command)
        |------------------------------> executor prompt: "host runs these"   [REQ-272]
        v
executor commits nothing; host snapshots PR body + evidence (digests)
        |
        v
 host verification: tree digest -> command in sandbox | host -> tree digest
        |            writable: worktree, caches, temp        [REQ-270/271]
        |            denied:   Git data, dependencies, secrets
        |  (blocking spawnSync; lease timer cannot fire)     [REQ-273]
        v
 renew / recover own lease -> assertOwner -> sign commit (commit-tree)
        |
        v
 publish: gates -> [child of merged parent: merge epic first] -> push -> PR   [REQ-274/275]
        |
        v
 delivery-state -> gsd-sync projection (REQUIREMENTS, SUMMARY) -> sentinel preflight
```

### Recommended Project Structure

No new files other than tests and the release note. All changes go into the existing scripts named above and `tests/unit/`.

### Pattern 1: Writable worktree with protected paths (REQ-270)

**Now.** The worktree is mounted read-only; the only writable spot inside it is `const TOOL_SCRATCH = Object.freeze(['node_modules/.vite-temp']);` [VERIFIED: S/host-verification.cjs:280]. The runner gets `readOnlyPaths: [worktree, commonDir, path.dirname(process.execPath), path.dirname(program)]` [VERIFIED: S/host-verification.cjs:301]. macOS SBPL is last-match-wins: allow `writable` and temp, deny `readOnly`, allow scratch, grant rules, deny `denied` [VERIFIED: S/command-runner.cjs:500-515]. Linux does `--ro-bind` then `--bind writable` then scratch then denied [VERIFIED: S/command-runner.cjs:517-537].

**Change.**
1. Give `createVerificationRunner` a separate "writable worktree" input. Do not just drop the worktree from `readOnlyPaths`: the cwd check (`readOnly.some(...)`, `:590-592`) and the scratch filter (`:580-585`) both depend on it. [VERIFIED: S/command-runner.cjs:580-592]
2. macOS order: existing allows and read-only denies, then allow the worktree subpath, then deny the protected paths, then re-allow cache folders, then grant rules, then `denied` last.
3. Linux order: `--bind` worktree, `--ro-bind` each protected path found at launch, `--bind` each cache folder (pre-created as today), then `denied`.
4. Protected set: the root `.git` entry (a file in a linked worktree), the common Git directory, existing nested `.git` entries, every `node_modules`, and the directory named by `core.hooksPath` when it lies inside the worktree. This is what exists at launch, the same on macOS and Linux; `.git` or `node_modules` folders a command creates itself are writable (D-08). The cache folders are `.cache`, `.vite` and `.vite-temp` directly under any `node_modules` (D-09).
5. Apply the same policy to the second Codex runner (`S/codex-delivery-host.cjs:618-715`, used when there is no assignment), which mounts the worktree read-only with no scratch. Removing that runner is out of scope. [VERIFIED: S/codex-delivery-host.cjs:618-715]

**Prove first (CONTEXT).** Real-sandbox test that each of these fails: write `.git`, unlink it, rename it away, rename another file over it, move a parent of a nested `.git`. A bwrap mount point cannot be renamed; SBPL needs the test. [ASSUMED]

**Trace of host reads after verification.**

| Host step | Source | After verification | Protection |
|-----------|--------|--------------------|------------|
| Claude PR body / evidence | snapshot at `S/claude-delivery-host.cjs:920`, verify at `:926` | read again at seal | `expectedFiles` mismatch is `ARTIFACT_MUTATED` (`S/role-artifact.cjs:656-660`) [VERIFIED] |
| Codex PR body / evidence | snapshot at `S/codex-delivery-host.cjs:4146` | seal at `:4096-4116` with `expectedFiles` | same [VERIFIED] |
| Source files into the commit | tree digest | `commit-tree` (`S/delivery-commit-finalizer.cjs:323`) | before/after tree and `expectedTree` [VERIFIED] |
| Repair evidence and artifact dir | - | finalize | moved out of the worktree during verify (`S/claude-delivery-host.cjs:778-829`) [VERIFIED] |
| Archived executor artifact | `.shipyard-role-artifacts` in worktree | publish / recovery | pinned by size and sha256 (`S/deliver-dispatch.cjs:1059-1061`) [VERIFIED] |
| Git hooks: `update-ref` (`:356`), later `git push` | hooks directory | host runs hooks unsandboxed | **not covered** if `core.hooksPath` is an ignored worktree folder; protect it (step 4) [ASSUMED: git hook behaviour] |

The executor can already write the worktree, so the hooks exposure is not wholly new, but D-01 extends it to code run by verification.

### Pattern 2: Pin the verifier environment (REQ-271, tests only)

The sandbox env is built from the allow list, then `env.TMPDIR = writable;` `env.HOME = writable;` `Object.assign(env, grant?.cacheEnv, manager?.env);` [VERIFIED: S/command-runner.cjs:597-601]. The `host` profile passes `envAllowList: ['PATH', 'LANG', 'LC_ALL']` [VERIFIED: S/host-verification.cjs:335]. Add a test that sets canary variables in the parent and asserts that neither profile's child sees them. No source change.

### Pattern 3: Tell the executor what the host runs (REQ-272)

- **Claude:** `run()` already holds `commit.planText` and `commit.verificationAllowList` where it builds the ticket args (`S/claude-delivery-host.cjs:1000-1008`, retry `:1109-1119`). Call `hostVerification.assignPlan(planText, allowList)` and pass the list to `executors.mjs` (and repair args to `fix-round.mjs`). [VERIFIED: S/host-verification.cjs:207-227]
- **Prompt:** today `4. Run the ticket's Verification commands locally until GREEN. Run exactly those` and `If verification cannot be made green within scope, or the work needs out-of-scope changes: return status "blocked"` [VERIFIED: workflows/executors.mjs:333,345]. With an assignment: do not run `host`-profile commands; a sandbox denial or time limit on any assigned command is not a reason for `blocked`; report committed and name what was not run. Assertion failures still block.
- **Without an assignment** keep today's text, so nothing is self-certified.
- **Codex:** already has `Do not run or retry the host-assigned commands in the sandbox, including during repair.` but ends `denial, missing evidence, invalid commands and unknown profiles remain HOLD.` [VERIFIED: S/codex-delivery-host.cjs:3996,4001]. Align the second sentence with D-03. The first sentence is pinned by `tests/unit/codex-delivery-host.test.cjs:1803` and `tests/unit/phase47-host-assignment.test.cjs:102-103,184`.

### Pattern 4: Recover own lease, then raise the limit (REQ-273)

**Now.** `const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;` [VERIFIED: S/run-controller.cjs:21]. `heartbeat()` calls `currentSession`, which refuses `if (record.owner.status === 'active' && record.owner.expires_at <= now)` with `LEASE_EXPIRED` [VERIFIED: S/run-controller.cjs:2220-2222,2395-2405]. Both hosts renew from `setInterval`, while verification uses `spawnSync`, so the timer cannot fire during a command [VERIFIED: S/command-runner.cjs:131-164, S/codex-delivery-host.cjs:5636-5643]. Then `controller.assertOwner` refuses (`S/codex-delivery-host.cjs:5692`, `S/claude-delivery-host.cjs:1133`). That this caused the phase 59 event is **inferred**: reproduce with a short `leaseTtlMs` and a slow command.

**Ticket A.**
- `heartbeat()` only: renew an expired lease (status `active` or `expired`) when `owner_id`, `lease_id` and `epoch` all still match the process session. A takeover changes lease id and epoch, so fencing holds. Keep every other operation strict.
- Both hosts renew explicitly after verification returns and before `assertOwner` / `controller.complete`. A renewal between commands alone is not enough: one command may exceed the TTL.
- Check the epic lease too: under epic admission an expired `epic.owner` is refused (`S/dispatch-boundary.cjs:211`, `LEASE_EXPIRED` in `S/run-controller.cjs:705-713`). Reproduce; renew through the existing `updateEpic` (`:831-860`) if it expires.
- Existing test to keep: `begin is idempotent and an expired owner can be fenced by a successor` (`tests/unit/run-controller.test.cjs:152-172`).

**Ticket B (depends on A).** `const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;` [VERIFIED: S/host-verification.cjs:12]; the ceiling is `spec.timeoutMs <= 3600_000` [VERIFIED: S/command-runner.cjs:545] and allow-list `timeout_s` is `1 to 3600` [VERIFIED: S/pipeline-config.cjs:527-528]. The slowest file, `codex-delivery-host.test.cjs`, is reported at about 1844 s (research contract, not re-measured). `.planning/config.json` names it in five places at 600 s. Set the limit to 3600 s, both as the default for every project and in this repository's entries that need it; the ticket may edit `.planning/config.json` for them (D-10).

### Pattern 5: Base tip, `AUTO_MERGE`, claim settlement (REQ-274, two tickets)

**Remote tip.** `baseOid: live.base.sha` then `expectedBase = subject.baseOid` (`:581,587`), and later `requireFact(remoteOid(repo, branchBase, env) === expectedBase, 'the remote base moved before repair')` (`:706`) [VERIFIED: S/base-merge.cjs]. Take the verified remote tip as expected base and accept a reported base that is its ancestor; reuse the rule in `verifiedBase` (`S/deliver-dispatch.cjs:1620-1632`). Follow the other exact comparisons: `:582` and `observeOpen` (`:669`). Keep the remote check itself.

**`AUTO_MERGE`.** `clean()` refuses any of `'MERGE_HEAD', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'` [VERIFIED: S/base-merge.cjs:522]. When there is no `MERGE_HEAD` and the tracked tree is clean, delete the stale ref (`git update-ref -d AUTO_MERGE`) before merging; do not merely skip the check, because the script reads `AUTO_MERGE^{tree}` after its own merge (`:1089`). Update the pinned case at `tests/unit/base-merge.test.cjs:376-394`.

**Claim.** The reconcile path prints `disposition: 'not_applied'` and returns without settling [VERIFIED: S/base-merge.cjs:832-838]; `settleRepair` (`:784-789`) settles only `'applied'`. Settle with `not_applied` through `settleEffect`, which needs `owner_quiescent: true` and evidence (`S/run-controller.cjs:2161-2201`). Positive evidence: local head equals initial head, remote PR head equals initial head, no push started, no merge in progress. Never delete a claim; never settle on an uncertain push. Cover a failure after reserve/link (`:621-626`) too.

### Pattern 6: Publish a child of a merged parent (REQ-275a)

On the no-claim path, `fallback = Boolean(row.primary_parent && row.epic === base)` and the record binds `artifact_base: base, artifact_base_oid: baseOid` (the current epic) [VERIFIED: S/deliver-dispatch.cjs:1169,1195]. `runLocalGates()` and `readBoundPublishArtifact` run **before** reservation (`:1219-1220`), while the base repair happens only afterwards, in `advanceTicketPublication` (`:1414-1439`). For a child built on its parent's branch and squash-merged parent:
- the artifact check requires `validated.manifest?.base_commit !== artifact_base_oid` to be false (`:1046`), but the sealed base is the parent head;
- the scope gate against the epic tip also sees the parent's files.

**Change (design inference).** For `fallback` with no previous claim: bind `artifact_base_oid` to the sealed manifest's `base_commit` through the authenticated-archive branch (`:1053-1077`), run the pre-reservation gates against that sealed base, and keep the post-repair `runLocalGates()` (`:1450`) against the epic tip. The deleted parent branch must not be needed. Write the failing test first, with the real `scope-gate`: the existing fallback test (`tests/unit/deliver-dispatch.test.cjs:2540-2647`) uses the claim path and stubs the gates. Which path refused in phase 59 is not recorded, so test both.

### Pattern 7: Projection keeps finished records (REQ-275b)

**Now.** `const complete = evidence && evidence.status === 'passed';` sets the box (`:705-706`) [VERIFIED: S/gsd-sync.cjs]. `passed` needs `allMerged && integration.status === 'passed' && verification.status === 'passed'` (`:606`). Delivery state is untracked (`.planning/graph/*`, `.gitignore:11-13`), so a checkout without old observations renders plans `pending`, summaries `halted` and boxes empty (inferred cause: reproduce). Requirements are rendered only from `ROADMAP.md` lines matching `- **ID** — text` (`:384`). `REQUIREMENTS.md` has 245 rows (64 checked); `ROADMAP.md` has 194 such lines, so at least 51 rows would be dropped, including REQ-270..REQ-276.

**Change.**
- Never turn `[x]` into `[ ]`; do not downgrade `Complete` in the traceability table.
- Keep rows the roadmap does not define, with their state. Dropping a finished row is the same loss as unchecking it.
- Keep an existing marker-owned summary of a merged plan unchanged unless delivery state has an observation for that ticket whose facts differ (`stablePlanFacts`, `:189-200`). A missing observation is not a new fact.
- Build `expected` from the preserved content so `--check` reports no false drift.

`sentinel-preflight.cjs:181-194` refuses tracked drift with `WORKTREE_DIRTY`; tolerance for projection files is added only if the reproduction shows that a run still stops after the projection fix (D-11).

### Pattern 8: Graph validation keeps branch names (REQ-275c)

`branchFor` reuses a recorded name only when delivery state has `pr_branch` with `head.startsWith('ticket/')`; otherwise it recomputes from the title [VERIFIED: S/validate-graph.cjs:94-116]. `tickets.json` already stores `branch` per ticket (`:701`) and per epic (`:677`), and is tracked. Read it before writing and keep recorded ticket **and** epic branch names (`:630-635` recomputes the epic name from the hygiene rule). An explicit `delivery.branch` still wins and is still validated (`:215-222`); recorded names are not re-validated against today's naming rule. A missing or unreadable `tickets.json` means compute as today.

### Pattern 9: Plugin list limit (REQ-276)

| Limit | Value | Source |
|-------|-------|--------|
| Every runtime call in ensure, including `plugin list --json` | `timeout: 180000` | `scripts/ensure-gsd-plugin.cjs:15,23` [VERIFIED] |
| Marketplace installer `capture`, used for `codex plugin list` at `:146,227` | `timeout: 30000` | `scripts/install-shipyard-marketplace.cjs:34` [VERIFIED] |
| SessionStart hook total | `timeout: 360` | `scripts/package-shipyard-codex.cjs:49` [VERIFIED] |

Set the `plugin list` limit to 300 s in both scripts, not every call, and raise the hook total from 360 s to 600 s (D-12). Export the value so `tests/unit/marketplace-install.test.cjs` can pin it.

### Suggested ticket slicing

| # | Work | Main files | Needs |
|---|------|-----------|-------|
| 1 | Writable worktree, protected paths, macOS | command-runner, host-verification, codex host legacy runner | - |
| 2 | Same on Linux (bwrap) | command-runner | 1 |
| 3 | Env pin test | tests only | - |
| 4 | Executor notice, Claude | claude host, executors.mjs, fix-round.mjs | - |
| 5 | Executor notice, Codex wording | codex host | - |
| 6 | Lease recovery and renewal | run-controller, both hosts | - |
| 7 | Raise verification limit | host-verification, config | 6 |
| 8 | Base tip and `AUTO_MERGE` | base-merge | - |
| 9 | Claim settlement | base-merge | 8 |
| 10 | Publish child of merged parent | deliver-dispatch | - |
| 11 | Projection keeps records | gsd-sync | - |
| 12 | Recorded branch names | validate-graph | - |
| 13 | Plugin list limit | installer scripts | - |
| 14 | Release: version, mirror, `docs/releases/`, README | manifests | all |

"Needs" lists code dependencies only. Gate 2 also needs an order between any two unmerged tickets that share a file (`S/validate-graph.cjs:496-531`) [VERIFIED]. `plugins/shipyard/package-build.json` and `plugins/shipyard/.codex-plugin/plugin.json` change with every packaged change, so set `depends_on` as one chain through the packaged tickets (put 8, 9, 6, 7 early). If more than 15 tickets appear, merge 4 and 5; do not drop a decision.

### Anti-Patterns to Avoid

- **Trusting the tree check alone:** it does not see ignored files. Protect paths in the sandbox.
- **Making `currentSession` lenient:** it would un-fence every operation. Relax `heartbeat` only.
- **Removing the remote base check** to get past a moved base.
- **Deleting a claim** instead of settling it with a disposition.
- **Editing `plugins/shipyard/host/` by hand.**

## Don't Hand-Roll

| Problem | Don't Build | Use Instead | Why |
|---------|-------------|-------------|-----|
| Command assignment text | A second PLAN parser in the workflow | `assignPlan` | Same commands and profiles as the host runs |
| Trailing-base rule | A new ancestry policy | `verifiedBase` rule | One accepted meaning of "stale but valid" |
| Claim release | Direct journal edits | `settleEffect` | Keeps quiescence and evidence checks |
| Artifact recovery | Reading worktree copies | authenticated archive pins | Digest-bound |
| Sandbox | New backend or disposable copy | existing profiles | Disposable copy is deferred |
| Mirror files | Manual copies | `make package-shipyard-codex` | Digests must match |

## Common Pitfalls

1. **`git init` in tests.** A deny on `.git` at any depth breaks tests that create repositories in temp directories inside the worktree (acceptance entry 3 creates such directories). Warning sign: `.git: Operation not permitted`.
2. **macOS rules are not exercised by CI**, which is Linux with bwrap. Pin profile text in `tests/unit/command-runner.test.cjs` and run the real macOS proof on a host.
3. **Worktrees under the temp root.** `/tmp`, `/private/tmp` and the temp root are already writable, so a fixture there can pass while a real worktree fails, and the deny rules must come after the temp allow.
4. **Leftover temp files** that are not ignored still fail the tree check. This is D-01 behaviour, not a bug.
5. **Prompt changes break pinned tests** (see Pattern 3).
6. **Testing lease expiry with timers** hides the bug: inject the clock (`now`, `leaseTtlMs`) and block the loop.
7. **Running `gsd-sync` (or a gate that writes it) in this repository** before ticket 11 can drop REQ-270..REQ-276. Use `--check` only.
8. **Projection fingerprints** include plan text, so a plan edit rewrites a summary; compare facts, not the fingerprint line.
9. **Keeping names too eagerly:** a reused ticket id keeps its old slug. Acceptable under D-06; state it in the release note.

## Code Examples

Current protection rule to extend (order is the contract):

```javascript
// Source: plugins/delivery-pipeline/scripts/command-runner.cjs:506-511
'(allow file-read*)',
`(allow file-write* ${[writable, ...temporaryPaths].map((entry) => `(subpath ${sbplString(entry)})`).join(' ')} (literal "/dev/null"))`,
...readOnly.map((entry) => `(deny file-write* (subpath ${sbplString(entry)}))`),
...scratch.map((entry) => `(allow file-write* (subpath ${sbplString(entry)}))`),
...darwinGrantRules(grant, worktree, writable),
...denied.map((entry) => `(deny file-read* file-write* (subpath ${sbplString(entry)}))`),
```

Lease renewal today:

```javascript
// Source: plugins/delivery-pipeline/scripts/run-controller.cjs:2398-2403
store.transaction(runId, (record, now) => {
  currentSession(record, now);
  record.owner.heartbeat_at = now;
  record.owner.expires_at = now + leaseTtlMs;
  result = { renewed: true, run_id: runId, expires_at: record.owner.expires_at };
});
```

## State of the Art

| Old Approach | Current Approach | When Changed | Impact |
|--------------|------------------|--------------|--------|
| Read-only worktree plus one scratch folder | Writable worktree with protected paths | This phase | Amends ADR-020 and ADR-041 R-2 for the verifier only |
| Exact reported base | Verified remote tip | This phase (publish path already does it) | Same rule in base repair |

## Assumptions Log

| # | Claim | Section | Risk if Wrong |
|---|-------|---------|---------------|
| A1 | A blocked event loop let the lease expire in phase 59 | Pattern 4 | Wrong fix; the reproduction guards this |
| A2 | Missing delivery observations unchecked the requirements | Pattern 7 | Another input still unchecks; reproduce first |
| A3 | The phase 59 publish refusal is the artifact-base and scope mismatch | Pattern 6 | A second cause remains |
| A4 | SBPL write denial on a literal path blocks unlink and rename-over | Pattern 1 | Sandbox escape; the real-sandbox test is mandatory |
| A5 | `update-ref` and `push` run hooks from a worktree-relative `core.hooksPath` | Pattern 1 | Extra protection is unnecessary but harmless |
| A6 | Vite, Vitest and similar tools cache under `node_modules/.cache`, `.vite`, `.vite-temp` | Open Question 2 | Cache-class commands still fail |
| A7 | A cold `codex plugin list` takes about 200 s (contract figure, not measured) | Pattern 9 | Limit still too short |
| A8 | `codex-delivery-host.test.cjs` takes about 1844 s | Pattern 4 | Limit too short or needlessly long |
| A9 | GitHub `pulls.base.sha` can lag the branch tip | Pattern 5 | Fix is still correct for a base that moves |

## Open Questions

1. **Does "Git data and installed dependencies" (D-01) include `.git` and `node_modules` folders that a command creates itself?**
   - What we know: bwrap can only protect paths that exist at launch; tests create temp directories inside the worktree.
   - RESOLVED (D-08): the protected set is what exists at launch: the root `.git` entry, the common Git directory, existing nested `.git` entries, every `node_modules`, and a `core.hooksPath` directory inside the worktree. `.git` or `node_modules` folders a command creates itself are writable. The same on macOS and Linux.
2. **Which folder names count as cache folders?**
   - What we know: only `node_modules/.vite-temp` is writable today; D-01 and ADR-042 name no folders, and the phase 59 acceptance record names no paths.
   - RESOLVED (D-09): the cache folders are `.cache`, `.vite` and `.vite-temp` directly under any `node_modules`.
3. **What is the new verification limit, and does the 600 s default move too?**
   - What we know: ceiling 3600 s; the slowest file is reported at 1844 s; repository entries set 600 s. A raised default affects every project using the plugin.
   - RESOLVED (D-10): the verification limit is 3600 s, both as the default for every project and in this repository's entries that need it; a ticket may edit `.planning/config.json` for them.
4. **Is preflight tolerance for projection drift part of this phase?**
   - What we know: D-06 does not name it; INV-027 research lists it as a separate item; legitimate new facts still dirty tracked files.
   - RESOLVED (D-11): preflight tolerance for projection drift is added only if the reproduction shows that a run still stops after the projection fix.
5. **What `codex plugin list` limit, and does the 360 s hook total change?**
   - What we know: 180 s, 30 s and 360 s limits; the cold figure is unmeasured.
   - RESOLVED (D-12): `codex plugin list` gets 300 s in both installer scripts and the hook total rises to 600 s.

## Environment Availability

| Dependency | Required By | Available | Version | Fallback |
|------------|-------------|-----------|---------|----------|
| Node.js | all | yes (used by existing suites) | not probed here | - |
| git | base repair, graph | yes | not probed | - |
| `sandbox-exec` | macOS proof for REQ-270 | expected on macOS | - | profile-text tests; host run needed for proof |
| `bwrap` | Linux proof | not on this macOS host | - | CI (ubuntu) |
| Codex sign-in | live executor check | reported missing in phase 59 acceptance | - | fake-runtime unit tests |

No suite or probe was run during this research. A nested sandbox cannot be assumed to work inside an agent sandbox, so real-sandbox tests need the `host` profile or CI.

## Validation Architecture

### Test Framework

| Property | Value |
|----------|-------|
| Framework | `node:test` |
| Config file | none; allow-list in `.planning/config.json` `delivery_pipeline.verification_commands` |
| Quick run command | `node --test tests/unit/<file>.test.cjs` |
| Full suite command | `make test-fast` |

### Phase Requirements to Test Map

| Req | Behavior | Type | Command (`node --test tests/unit/...`) | Exists? |
|-----|----------|------|----------------------------------------|---------|
| REQ-270 | cache writes pass; `.git`, dependencies, hooks denied; source change fails | unit + real sandbox | `command-runner.test.cjs host-verification.test.cjs` | files yes, cases new |
| REQ-271 | canary variables absent | unit | `host-verification.test.cjs` | case new |
| REQ-272 | executor args and prompt list host commands | unit | `claude-delivery-host.test.cjs phase47-host-assignment.test.cjs codex-delivery-host.test.cjs` | cases new |
| REQ-273 | own expired lease recovers; successor fences; limit value | unit | `run-controller.test.cjs host-verification.test.cjs` | cases new |
| REQ-274 | trailing base merges; stale `AUTO_MERGE`; claim settled | unit (git fixture) | `base-merge.test.cjs` | one case changes |
| REQ-275 | child publishes after squash; box and summary kept; names kept | unit (git fixture) | `deliver-dispatch.test.cjs gsd-sync.test.cjs gsd-sync-gate.test.cjs validate-graph-epic-jira.test.cjs gate2-inputs-contract.test.cjs plan-delivery.test.cjs` | cases new |
| REQ-276 | limit value and use | unit | `marketplace-install.test.cjs marketplace-installer.test.cjs` | cases new |

`codex-delivery-host.test.cjs` exceeds 600 s by the reported figure: a plan that runs it must say so, and `claude-delivery-host.test.cjs` and other real-sandbox or launch tests must be checked against the allow-list profile (`host` or `sandbox`).

### Sampling Rate

- Per task commit: the focused file for the changed script.
- Per wave merge: `make test-fast`.
- Phase gate: full suite green; `node scripts/refresh-runtime-digests.cjs --check .`; mirror matches source (`cmp`).

### Wave 0 Gaps

- None for framework or fixtures. New cases are written first (TDD) inside existing files.

## Security Domain

ASVS level 1.

| ASVS Category | Applies | Standard Control |
|---------------|---------|------------------|
| V2 Authentication | no | - |
| V3 Session Management | yes (run lease) | owner, lease id and epoch match before recovery |
| V4 Access Control | yes | OS sandbox write and read denies; `denied` stays last |
| V5 Input Validation | yes | existing argv allow-list and spec validation |
| V6 Cryptography | yes (digests, signed commits) | existing `crypto` and `git commit-tree -S`; nothing new |

| Threat | STRIDE | Mitigation |
|--------|--------|------------|
| Replacing `.git` so host git reads attacker config | Elevation of privilege | protect pointer; real-sandbox test |
| Planting a hook the host runs | Elevation of privilege | protect the hooks directory |
| Rewriting PR body or evidence after review of it | Tampering | existing snapshot digests |
| Secrets reaching tests | Information disclosure | env pin; existing `denied` paths |
| Stale owner acting after takeover | Spoofing | epoch and lease id fencing |
| Settling an uncertain push | Tampering (double merge) | settle only on positive evidence |

## Sources

### Primary (HIGH confidence)
- Code read this session: `S/host-verification.cjs`, `command-runner.cjs`, `run-controller.cjs`, `base-merge.cjs`, `deliver-dispatch.cjs`, `role-artifact.cjs`, `gsd-sync.cjs`, `validate-graph.cjs`, both delivery hosts, `workflows/executors.mjs`, installer scripts, named tests.
- `.planning/architecture/ADR-042-criterion-gate-and-unattended-delivery.md`, `60-CONTEXT.md`, `REQUIREMENTS.md`, `docs/audits/phase59/acceptance.md`.

### Secondary (MEDIUM confidence)
- INV-027 `RESEARCH.md`, `RISKS.md`, `DECISIONS.md`, `research/` (measured figures and prior traces not re-run here). SHA-256 recomputed for the seven top-level INV-027 documents, ADR-042 and `60-CONTEXT.md`: each matches the packet on its first 8 characters. The other packet files were not recomputed.

### Tertiary (LOW confidence)
- Git hook, SBPL, bwrap and tool-cache behaviour from training knowledge (marked in the Assumptions Log). No web or library documentation lookup was needed or run.

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH - no new dependency
- Architecture: MEDIUM - designs for REQ-270, REQ-273 and REQ-275 are unproven until the reproductions run
- Pitfalls: MEDIUM - derived from code and the phase 59 record

**Research date:** 2026-12-28
**Valid until:** the first merged phase 60 ticket changes the cited lines (base `64b036844`)
