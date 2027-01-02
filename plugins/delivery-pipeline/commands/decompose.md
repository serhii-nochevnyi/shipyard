---
name: decompose
description: "Decomposition (loop 2): ADR → GSD plan-tickets with dependencies → valid graph (Gate 2), then export to Jira. Finds undecomposed ADRs on its own. Use when the user explicitly wants an accepted design/ADR broken into tickets — it creates tickets, so invoke it deliberately, not from idle discussion."
argument-hint: "[phase number — optional]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
  - AskUserQuestion
  - Skill
---

# /shipyard:decompose

You run loop 2: turning accepted architecture into tickets with an explicit DAG.
A ticket = a GSD plan + a `delivery:` block in the frontmatter. Dependencies live in
the plans' frontmatter; `graph/tickets.json` is the generated machine view every
script consumes, and `graph/tickets.yaml` the same data rendered for humans. Both
are generated — never hand-edited.

> **Communication language.** These instructions and every artifact you produce
> (PLAN files, frontmatter, branch names, the graph) are in English. But when you
> talk to the *user* — AskUserQuestion prompts, the ticket-summary for approval,
> progress notes — reply in the user's language (match the language they write to
> you). English is for the pipeline; the user's language is for the conversation.

**The SINGLE source of truth is the files `.planning/phases/<N>-*/<N>-<M>-PLAN.md`.**
Jira/GitHub issues, ROLLOUT.md, chat lists are NOT conveyor tickets — at most they are
export projections. Decomposition without materialized PLAN files does not
exist: /shipyard:deliver reads only those. Declaring Gate 2 passed on the
basis of any other artifacts is FORBIDDEN — Gate 2 is exclusively
exit 0 from validate-graph.cjs.

## Runtime and host selection

Run `node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/pipeline-config.cjs resolve --json` and
take the active runtime from `config.gsd.runtime`; it must be exactly `claude`
or `codex`. Keep it fixed for the complete GSD chain. Claude uses
`${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/claude-decompose-host.cjs --request-file
<json>`. Codex uses
`${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/codex-planning-context-host.cjs --args-file <json>`;
that adapter verifies the structured packet against the live worktree, then
delegates the typed launch and durable receipt to `codex-decompose-host.cjs`.
Each host request carries one exact typed role (`gsd-phase-researcher`,
`gsd-planner`, or `gsd-plan-checker`), declared signals, and scoped prompt
data. Host request fields differ by runtime. The host resolves model and effort,
generates or validates the dispatch id, builds `createDispatchBoundary`, calls
`boundary.dispatch`, and proves the exact GSD agent in its durable receipt. Do
not pass caller-selected model/effort fields or invoke GSD callbacks outside
that host.

An unavailable or refused host cannot switch to the other provider; stop its
launch before planning output is accepted.

## Host evidence directory

Every host this command launches keeps its run state, sealed planning
artifacts, and finalization keys under `~/.local/state/shipyard/` — one
family of directories (`claude/`, `claude-decompose/`, `codex/`,
`codex-decompose/`) per runtime and role, always outside the model
worktree. `claude-decompose-host.cjs` resolves its root under
`claude-decompose/` in the user's home directory and does not check it
against the worktree; `codex-decompose-host.cjs` resolves its root under
`codex-decompose/` and refuses to start if that root would resolve inside
the worktree. A path under `~/.local/state/shipyard/…` appearing
during or after a decomposition run is expected host evidence, never the
model's own output leaking onto disk — it is not a leak and not something
to clean.

## Step 0 — Find the input

1. Read `.planning/architecture/` — the list of `ADR-*.md`.
2. Determine which ADRs are not yet decomposed: check ROADMAP.md and the existing
   `phases/*/`*-PLAN.md for mentions of ADRs. If ambiguous — ask.
3. No ADR at all → say to run `/shipyard:investigate` first, and stop.
4. Multiple candidates → AskUserQuestion: which ADR (or several into one phase).
5. **A new wave is a new phase.** One phase is one epic and one landing. When the
   phase's epic has already landed on the integration branch, create the next phase
   for the further tickets; never add plans to the landed one.
6. Bootstrap a missing GSD project from the accepted ADR: when
   `.planning/config.json`, `.planning/ROADMAP.md` or
   `.planning/REQUIREMENTS.md` is missing, run `node
   ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/adr-bootstrap.cjs --adr <accepted ADR>
   [--phase <N>] --json` from the project root; it creates only missing
   files. Exit 1 means the ADR has no decisions — relay the message to the
   user and stop. Requirements come from the bootstrap report, never
   invented. `gsd-tune --apply` (Step 0.5) is allowed only for a
   `config.json` this run's bootstrap created; otherwise Step 0.5 stays "do
   not apply tuning automatically".
6. Warn once on untracked planning, and never block: run `git ls-files
   --error-unmatch .planning >/dev/null 2>&1`; if `.planning/` is not
   tracked, tell the user once — delivery worktrees are created from git, so
   they will not contain the PLAN files or graph, and the conveyor falls
   back to `graph-dir.cjs` resolution. Remedy: commit `.planning/`, or keep
   it untracked deliberately and pass the graph dir explicitly. This is the
   Shipyard-repository meaning; a target project inverts it — see
   "Planning files in target projects" below.

### Planning files in target projects

Target projects keep `.planning/` untracked (REQ-142): delivery worktrees
are created from git, so a tracked `.planning/` would ship conveyor and GSD
internals into that project's own history and PRs. The one-time migration
is explicit and confirmed, never automatic — the conveyor never writes
`.gitignore` on its own:

```bash
node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/planning-untrack.cjs --project-root <repo-root>
node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/planning-untrack.cjs --project-root <repo-root> \
  --apply --confirm untrack-planning
```

The first run is a dry run: it prints the `.gitignore` line and the
`git rm -r --cached .planning` it would run, and changes nothing. The
second commits the untrack on the current branch (never the default
branch) for a normal PR; it refuses in the Shipyard repository itself, on a
dirty worktree, on the default branch, or when `.planning/` is already
untracked.

In the Shipyard repository the warning above keeps its phase-39 meaning: it
fires when `.planning/` is not tracked. In a target project it inverts
(D-17): the warning fires when `.planning/` is tracked in a target project,
since untracked is the expected state there and the migration above is the
remedy.

## Step 0.5 — Mandatory GSD runtime dispatch

Every GSD launch made by this command crosses the ADR-014 dispatch boundary.
The selected executable host, not `.planning/config.json`, a model profile, or
an inherited session, is the authority for runtime, model, effort, escalation,
and receipt. The command invokes that host for each named role; the following
boundary contract describes what the host enforces.

1. Identify the active host runtime. It MUST be exactly `codex` or `claude` and
   MUST be saved as `runtime` and passed explicitly to every later preflight
   and host selection. A project preference, an installed integration, or an
   ambiguous host is not runtime selection.
2. With `runtime` fixed, preflight the project-relative delivery contract. Run
   `node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/gsd-tune.cjs --check --runtime "$runtime"`
   and inspect the report by category. Tuning drift is harmless and MUST NOT
   block decomposition; required delivery-contract or projection failures and
   every entry in the report's `blockers` array do block. A required failure
   includes the conveyor setting, or a missing, stale, foreign, or unreadable
   `.shipyard/generated/gsd-delivery-rules/SKILL.md` projection needed by the
   planner and executor. A blocker is a non-remediable runtime/model floor or
   equivalent REQUIRED refusal, so it must stop the chain until the runtime is
   made capable. A hard preflight refusal is still fail-closed. Do not apply
   tuning automatically, and do not treat the aggregate non-zero status caused
   only by tuning drift as a block. The
   explicit `--runtime "$runtime"` keeps a dual-runtime host from checking the
   wrong install or reporting ambiguity; this preflight does not replace a
   dispatch receipt.
3. The selected host uses `createDispatchBoundary` from `dispatch-boundary.cjs` with
   `requireGsdRole: true`, the matching `createCodexDispatchAdapter` or
   `createClaudeDispatchAdapter`, and a `createDurableRecorder`. The adapter
   must advertise the selected model and effort pair. If the adapter,
   capabilities, recorder, or typed GSD launch hook is unavailable, refuse
   before launching.
4. Before every researcher, planner, or checker launch, the host loads the
   authoritative routed configuration and resolves that role through
   `pipelineConfig.resolveDispatch({ root, runtime, role, signals, dispatch_id })`.
   This is mandatory even when the project has no overrides. The host keeps the
   complete resolution and passes its selected `model` and `effort` to the
   boundary. Any malformed, stale, ambiguous, or conflicting project/GSD
   override is refused before launch; do not inspect compatibility settings or
   continue with the canonical default.
5. The host uses the canonical boundary call for each role, including its exact
   typed GSD role:
   `boundary.dispatch({ runtime, role, gsd_role, signals, dispatch_id,
   model: resolution.model, effort: resolution.effort }, context)`.
   Use `gsd-phase-researcher` for `research`, `gsd-planner` for the planner,
   and `gsd-plan-checker` for the checker. With `requireGsdRole: true`, a
   missing or mismatched typed role is refused before any host launch.
   The boundary resolves and validates the canonical policy, invokes the
   runtime adapter, verifies application evidence, and records the receipt.
   Do not resolve a model and then launch it through another path.
6. On a non-zero exit from any of these host launches, read its
   `hint[<CODE>]` stderr line and explain the hint and its remedy to the
   user in the user's language; never propose bypassing the host or
   switching runtime because of it.

The GSD role mapping is fixed, explicit, and runtime-specific. Each runtime
keeps its own native model ladder; never pass a logical model name from one
ladder into the other.

**Codex runtime — logical model ladder**

| GSD launch | Boundary role | Base selection | Escalation selections | Declared escalation signals |
| --- | --- | --- | --- | --- |
| `gsd-phase-researcher` | `research` | Sol/high | Sol/xhigh | `complexity: very-complex` |
| `gsd-planner` | `decomposition` | Sol/high | Sol/xhigh | `critical: true` or `checkpoint: true` |
| `gsd-plan-checker` | `decomposition` | Sol/high | Sol/xhigh | `critical: true` or `checkpoint: true` |

**Claude runtime — Anthropic alias ladder**

| GSD launch | Boundary role | Base selection | Escalation selections | Declared escalation signals |
| --- | --- | --- | --- | --- |
| `gsd-phase-researcher` | `research` | sonnet/xhigh | opus/high | `complexity: very-complex` |
| `gsd-planner` | `decomposition` | sonnet/xhigh | opus/high | `critical: true` or `checkpoint: true` |
| `gsd-plan-checker` | `decomposition` | sonnet/xhigh | opus/high | `critical: true` or `checkpoint: true` |

On the Codex ladder, research and decomposition start at Sol/high. Research
may escalate to Sol/xhigh only for `complexity: very-complex`; `type:
alternatives` is inert. Decomposition may escalate to Sol/xhigh only for
the declared critical or checkpoint signal. On the Anthropic alias ladder,
research starts at sonnet/xhigh and escalates to opus/high only for the declared
`complexity: very-complex` signal; `type: alternatives` is inert. Decomposition
starts at sonnet/xhigh and escalates to opus/high under the declared critical or
checkpoint signal. If both declared signals are present, let the canonical
policy choose the highest applicable rung and retain the signal evidence.
Pass signals as policy inputs; never compose a model, effort, alias, or literal
fallback in this command. `complexity` takes only `normal` or `very-complex`;
omit it unless the phase is very complex. The decomposition host refuses any
other value, such as `complex`, before launch.

For the Anthropic alias ladder, `sonnet/xhigh` is the ADR-014 policy result for
the base research and decomposition selections, and `opus/high` is the result
for their declared escalations. Fable is not a valid rung for either
role. The routed `pipeline-config.cjs` `resolveDispatch` bridge must validate the
explicit runtime, the canonical role, and the declared signals before launch.
If that bridge or the durable recorder is unavailable, refuse before launch; do
not use the compatibility `model` reader, bypass the boundary, or invent an
Opus/Fable fallback here.
The `pipeline.fable: auto` consent remains relevant only to canonical roles that
actually expose a Fable ceiling, such as the measured-window architecture
review; it cannot add a rung to research or decomposition.

Runtime-specific launch handling is also fixed:

- Static Codex roles use the boundary's validated `agent_file` and immutable
  handoff through `launchStatic`. Codex `decomposition` is dynamic: its
  `agent_file` is null, so the boundary passes
  `resolution.launch_arguments.model` and `reasoning_effort` to the typed GSD
  host callback. The workflow-native alias runtime is dynamic for this role as
  well and passes the native `model` and `effort` pair. Never send a dynamic
  decomposition selection through `launchStatic`, translate a native alias into
  a logical model id, or invent a selection here.

The `/gsd-plan-phase` Skill is only a coordinator for these callbacks. Wire its
`gsd-phase-researcher`, `gsd-planner`, and `gsd-plan-checker` launches to the
boundary map above; an opaque Skill invocation that spawns them outside the
boundary is unavailable and MUST be refused. The typed host callback MUST carry
the exact `gsd-phase-researcher`, `gsd-planner`, or `gsd-plan-checker` name and
its application evidence MUST attest that same named role before the boundary
receipt is accepted. If the adapter cannot enforce that attestation, treat the
callback as unavailable. The callback may run the named GSD role, but it must
not replace it with a `generic-agent`, a bare Agent/Task launch, or a direct
inline call. It must not inherit a model, effort, runtime, or session selection.

The runtime adapters and the Workflow host enforce this contract. Codex routes
through the host-owned `launchTypedGsd` method; Claude routes through the
host-owned `typedGsdCallback`. Both methods receive the exact `gsd_role`, and
their host application evidence must attest that same role together with
`gsd_launch_mechanism: "typed-gsd-callback"` before the boundary receipt is
accepted. If either typed method or the durable recorder is unavailable, the
boundary refuses before launch. If the callback returns missing or mismatched
application evidence, the boundary rejects that launch after it returns; it
does not fall back to a generic launch. `context.gsd_role`, `agentType`,
`agent_type`, bare Agent/Task markers, and self-asserted application evidence
are not attestation; source-contract fixtures exercise the missing and
mismatched cases as well as the successful typed path.

The production entrypoints are `claude-decompose-host.cjs` and
`codex-decompose-host.cjs`. They provide the typed runtime callback and refuse
before accepting a plan without a verified boundary receipt. Do not call an
ordinary `agent()` function or invoke an unbound native Workflow.

Treat a dispatch as successful only when the returned record contains a
boundary-verified receipt (`receipt.compliance` is `verified`) and the durable
recorder has acknowledged the record. Retain the dispatch id, receipt, and
trace as decomposition evidence for the corresponding researcher, planner, or
checker launch. Host exit status or self-asserted application evidence alone
is not a receipt. Missing or failed evidence is a refusal, not a fallback.

Prepare all context, input files, and manifests and bind their exact digests before
capturing the containment snapshot and acquiring the planning writer. Keep those
inputs immutable while the callback owns the writer; do not refresh context or
rewrite manifests to make an active or timed-out callback pass.

On timeout or lost-child refusal, retain the primary refusal and inspect the
original dispatch's completion, authenticated receipt, transcript, and recovery
state before taking another action. Wait or recover using that original identity;
a timeout does not authorize another child launch. Semantic `blocked` or
`verification_failed` output cannot count as successful completion. Preserve
original accepted siblings and the failed role. Refresh inputs only after
authenticated writer release, and retry only the failed role through the existing
admitted callback. Unaccepted output or a later task hash cannot satisfy the
original relay receipt. Keep the instruction payload and launch argv unchanged.

Planning callbacks also have a bounded handback contract. Every researcher,
planner, and checker receives the authenticated source revision, repository
identity, policy hash, and a host-owned artifact destination. The callback may
return only a bounded summary and a reference; it must not return a complete
research draft, `CONTEXT.md`, or any `PLAN.md` inline. The trusted consumer
seals `shipyard.role-artifact.v1` with one of these envelopes:

| callback | envelope | authenticated subject | complete files that must remain on disk |
| --- | --- | --- | --- |
| `gsd-phase-researcher` | `shipyard.research-result.v1` | `<INV-ID>:<line-id>` | the complete line artifact |
| `gsd-planner` | `shipyard.decomposition-result.v1` | `phase=<phase>;repository=<repo>;adr=<ADR digest>` | `CONTEXT.md` and every materialized `PLAN.md` |

Both runtimes seal planner output as `shipyard.decomposition-result.v1`.
The checker returns `shipyard.checker-result.v1` with an explicit `verdict`
(`pass`, `issues_found`, or `blocked`), a short summary, findings, its independently
verified application receipt, and an `artifact_index` for the original result,
receipt/transcript references and checked PLAN digests. A verified receipt
proves the launch, not a positive checker conclusion. Only `status: completed`
may advance to Gate 2: `verdict: pass`, or `verdict: issues_found` whose findings
are all `info` (the reported verdict stays sealed). Any `warning` or `blocker`
finding stops. Missing/invalid semantic output refuses
with `CHECKER_VERDICT_UNVERIFIED`; retain negative results and retry only the
failed checker, preserving accepted researcher/planner output and PLAN bytes.
An `issues_found` verdict with a `warning` or `blocker` finding is not a retry:
it starts a revision cycle (Step 2, item 6).

Codex relay proof must be the first standalone `TASK_SHA256=<computed digest>`
forwarded text item of the first tool call after reading the exact TASK_FILE.
Only a standalone `Script completed` / `Wall time … seconds` / `Output:` framing
item is ignored. Warnings before the marker, a marker embedded in source text,
or a marker from a later call refuse with `TASK_RELAY_UNVERIFIED`, including
plaintext task delivery. Keep the first command digest-only and read bodies in
bounded later calls to avoid both nested and outer truncation.

The decomposition envelope must carry a bounded `artifact_index` reference.
That index lists the exact relative paths, byte counts, and SHA-256 digests of
`CONTEXT.md` and every `PLAN.md`. The trusted consumer checks containment,
source revision, phase/repository/ADR identity, and every listed digest before
Gate 2. The ADR digest in the subject is the SHA-256 of the bytes of the one
accepted ADR the decomposition was launched for, named by the request's `adr`
field: a repository-relative path to a regular file directly inside
`.planning/architecture/`. Both hosts resolve and hash it from the worktree at
launch and again when the envelope is sealed. A success message without those
materialized files, a subject without `adr=`, a wrong phase, repository or ADR
digest, an ADR edited after launch, a stale or altered plan, a missing receipt,
or a forged application receipt is a hard refusal. Artifact validity never replaces the real
`validate-graph.cjs` gate; it is evidence that the gate consumed the intended
planning output.

The routed configuration bridge above is required before every callback, not
only when a caller happens to notice configuration. It performs canonical
preflight and selection validation with the explicit active runtime. Its
compatibility tier/model readers, GSD `models` or `model_overrides`,
`model_profile`, and session defaults cannot select or authorize a launch, and
they cannot replace the boundary receipt. If the bridge is unavailable or
refuses a configuration conflict, stop before launching; there is no
configuration-free fallback.

## Step 1 — Clarify the mode and the ticket size

One question (AskUserQuestion), with a recommendation based on the type of work:
- `--tdd` — when the work is well testable at the unit level (recommend for
  backend logic);
- `--mvp` — vertical slices UI→API→DB (recommend for new features with UI);
- no flags — standard planning.

**Ticket size is `granularity`, not a flag.** GSD's top-level `granularity`
controls how many tasks the planner emits per phase — `coarse` 2–4, `standard`
4–6 (default), `fine` 6–10 — which is exactly the knob that decides how big a
ticket gets. Check it, and propose changing it when the ADR's shape argues for it:
`fine` for risky work you want reviewed in small PRs, `coarse` when the phase is a
handful of large, cohesive units. Say which value you are planning under so the
resulting ticket count is not a surprise.

(If the input is a PRD or an acceptance-criteria document rather than an ADR,
`/gsd-plan-phase --prd <path>` parses it into CONTEXT.md the same way `--ingest`
parses ADRs.)

## Step 2 — GSD chain

Before invoking GSD, complete Step 0.5 and keep one durable boundary recorder
for the chain. The invocation below is one coordinated operation: phase and GSD
context first, then one callback set, then materialization verification.

1. Pick the phase number: the next free one (or the user's argument), and
   gather the selected ADR path(s) and the mode/granularity chosen in Step 1.
   Build the planner request from the selected investigation or ADR and the
   canonical graph with `deliver-dispatch.cjs build decomposition
   <INV-id|ADR-id> --phase <N>`. Pass the active runtime explicitly:

   ```bash
   node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/deliver-dispatch.cjs \
     build decomposition "$planningInput" --phase "$phase" --runtime "$runtime"
   ```

   The builder resolves the accepted ADR (the selected ADR, or the one the
   investigation links with `adr:` in `PROBLEM.md`; an investigation with no
   linked ADR is refused) and puts its path in the request's `adr` field.
   The builder attaches a verified context packet with required source content
   and digest-bound references for the selected ADR or investigation,
   requirements, roadmap, applicable research, phase context, and the graph
   when one exists (a repository's first decomposition has none yet). It
   never selects a model or effort. Optional file bodies are elided to fit the
   token ceiling while their paths and hashes remain verifiable; the planner
   reads only relevant omitted files and checks their hashes. It validates the
   generated request with the selected runtime's exported host validator. Codex
   decomposition passes the packet through `codex-planning-context-host.cjs`,
   which checks the packet, source digests, policy hash, and source revision
   against the live worktree immediately before launch. It includes the verified
   packet as structured JSON data in the typed planner prompt and delegates
   runtime selection and receipt creation to `codex-decompose-host.cjs`.
2. Normalize every selected ADR before invoking GSD:
   `mkdir -p .planning/.adr-ingest && node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/adr-ingest.cjs
   --input <adr-path> [--input <another-adr-path>] --output-dir .planning/.adr-ingest --json`.
   Repeat `--input` in the same invocation for multiple ADRs; the staging directory
   is refreshed before the command writes its outputs. The command converts nested
   `###` decision/consequence/scope sections into parser-compatible lists and exits
   non-zero when an ADR has no decisions. Stop on that error; do not pass the raw ADR
   to GSD.
3. Gather/invoke the GSD context by running
   `/gsd-plan-phase <N> --ingest .planning/.adr-ingest/*.ingest.md [--skip-ui] [--tdd|--mvp]` only through the
   Skill. Add `--skip-ui` only when every selected ADR's header carries the
   line `- **UI design:** none` (case-insensitive on `none`); when any
   selected ADR lacks that line, invoke exactly as before, with no
   `--skip-ui`. The Skill must first establish one explicit context carrying phase
   `<N>`, the ADR path(s), mode, granularity, and relevant reads; no callback is
   eligible before that context is fixed. The phase must already be in
   `ROADMAP.md`: `/gsd-plan-phase` creates `.planning/phases/<NN>-<slug>/` and
   its `CONTEXT` before the researcher callback, and the host never invents a
   directory or slug. A `PHASE_DIRECTORY_MISSING` refusal means this step has not
   run for `<N>`; add the phase to `ROADMAP.md` if needed and run the chain again. If GSD, the Skill, callback wiring,
   or the durable recorder is unavailable, refuse before launching or making
   any callback; do not prompt the user to run an external command and do not
   run the Skill opaquely.
   Build the callback context with
   `${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/context-packet.cjs` before the first typed
   launch. The decomposition packet uses the resolved project root and source
   revision, role `decomposition`, subject
   `phase=<N>;input=<INV-id|ADR-id>;repository=<repo>`, the ADR-014 policy object and
   `policy_hash`, complete ADR/requirements/research/context references, and
   `roleContext: { adr_refs, requirements, research_refs, context }`. Select
   backlog items through `backlog-index.cjs`, carry their source hashes and
   `whySelected` metadata, and set `contextPacketRequired: true`. Claude callbacks
   receive the packet as boundary context; the Codex planning adapter validates
   and fences it as DATA in the typed prompt. A missing requested item, stale verification,
   altered reference, symlink escape or forged model/capability/callback field
   refuses the callback before reservation. The packet keeps the full ADR,
   requirements and mandatory GSD policy even when the estimated UTF-8/4 size
   exceeds 12,000 tokens, recording overflow and indexed optional references.
4. With that context fixed, invoke the selected host once for each typed GSD
   role, in this order (the first pass):
   - `gsd-phase-researcher` → `role: research`, with only the declared research
     signals.
   - `gsd-planner` → `role: decomposition`, with only the declared
     critical/checkpoint signals.
   - `gsd-plan-checker` → `role: decomposition`, with only the declared
     critical/checkpoint signals.

   Each host request receives the same explicit context, its typed role, the
   declared signals, and the planning artifact contract above. The host resolves
   the model and effort and binds them to its dispatch id. Each call must return
   one acknowledged, verified durable receipt and one bounded, receipt-bound
   artifact reference. The first pass is one host dispatch and one verified
   receipt per typed role; any later dispatch (the revision loop in item 6) is
   a new host dispatch with its own verified receipt. Never collapse these roles
   into one inline prompt or launch a generic agent when a host refuses.
5. **Verify materialization**: inspect the trusted artifact index, then run
   `ls .planning/phases/<N>-*/*-PLAN.md` and verify the listed `CONTEXT.md` plus
   every `PLAN.md` still matches its sealed digest from the latest planner seal.
   The files MUST exist, and the receipts from item 4 (the researcher, the
   latest planner and the latest checker) must be present and verified. If the GSD
   chain is unavailable, any receipt is missing or failed, the phase/ADR
   identity is wrong, or the files were not created or were altered — stop with
   a BLOCK. Do NOT substitute Jira tickets for them and do NOT create PLAN.md
   files yourself; there is no receipt-bound decomposition fallback.

   ```markdown
   ---
   # wave: 1 + max(wave of dependencies); no dependencies = 1. The graph is
   # authoritative — validate-graph recomputes the depth and warns on a mismatch.
   # requirements: REQUIRED. Requirement ids from ROADMAP.md only; an empty array is
   # a BLOCKER in both the GSD plan-checker and Gate 2. An external story is first
   # recorded as a requirement in ROADMAP.md, and the plan cites that id.
   # Acceptance criteria: each id in requirements is cited by at least one criterion,
   # and a criterion is never a reference to the Goal. Only list items are judged —
   # a subheading, prose or a table inside a criteria section is not read, so write
   # each criterion as one list item. A phase lists at most 400 criteria in all.
   phase: <NN>
   plan: <MM>
   title: "<ticket title>"
   type: implementation
   wave: <N>
   depends_on: [<T-...>]
   files_modified: [<globs>]
   requirements: [<REQ-ids>]
   delivery:
     ticket: T-<NN>-<MM>
     risk: low|medium|high
     human_checkpoint: false
     # repo: owner/name  ← REQUIRED when the files live in another repository
   ---
   ## Goal / ## Context (Reads) / ## Scope / ## Out of scope /
   ## Acceptance criteria / ## Test strategy / ## Verification commands
   ```

   **Verification commands are scoped to `files_modified`** (delivery-rules §6):
   the specific test files/filters plus typecheck and lint over the touched
   paths, runnable in a bare worktree with no external services. Never a bare
   `npm test` / `make test` / the whole e2e suite — the executor runs these on
   every attempt and the fix roles on every round, so an unscoped command sets
   the tick rate of the entire conveyor. A check that genuinely needs a live
   service belongs under Test strategy as CI-only, not here.

   **Comments go on their own line, never after a value.** A trailing `# note` on
   `files_modified`/`requirements` is rejected by Gate 2: it is almost always a
   comment that leaked into the value, and a corrupted path silently disables the
   file-overlap guarantee for that entry.
6. Revision loop. The checker is read-only, like GSD's own `gsd-plan-checker`:
   it never edits `CONTEXT.md` or any `PLAN.md`, and a checker that changes a
   phase file is refused with `FOREIGN_EDIT`. On `verdict: issues_found` with a
   `warning` or `blocker` finding (only informational findings advance),
   re-dispatch `gsd-planner` through the host as a revision (same context and
   signals, the checker findings in its prompt, a new dispatch and receipt) so
   the planner re-seals `CONTEXT.md` and every `PLAN.md`, then dispatch a fresh
   `gsd-plan-checker` against the revised files. Item 5's digest verification
   and Gate 2 bind to the latest planner seal and the latest checker result.
   The planner may write only `CONTEXT.md` and its `PLAN.md` files, so findings
   about `RESEARCH.md`, such as an unresolved `## Open Questions` section, go
   to the researcher first. Re-dispatch `gsd-phase-researcher` through the host
   as a revision, with the checker findings and the current `CONTEXT.md` and
   plans in its prompt. It may mark a question `RESOLVED` only where `CONTEXT.md`
   or a plan actually decides it, naming that decision; a question nothing
   decides stays open and leads to a BLOCK for a human. Then rebuild the
   context packet, re-dispatch the planner and run a fresh checker. These three
   dispatches count as one revision cycle. `NN-VALIDATION.md` needs no revision:
   when Nyquist validation is on and the research has a `## Validation
   Architecture` section, the host seeds it from the runtime's GSD template
   before the planner launches (GSD plan-phase step 5.5) and never overwrites it.
   Run at most 3 revision cycles; if the checker still returns `issues_found`
   with a `warning` or `blocker` finding, or returns `blocked` at any point,
   stop with a BLOCK for a human. Never run
   `/gsd-plan-review-convergence` inside the checker callback, never open an
   opaque Skill, never skip the loop as a tuning choice, and never synthesize a
   convergence result without a verified checker receipt.

## Step 3 — Delivery frontmatter extension

For EACH generated `phases/<N>-*/**-PLAN.md`, add to the frontmatter:

```yaml
delivery:
  ticket: T-<phase>-<plan>          # e.g. T-01-02
  branch: ticket/T-<phase>-<plan>-<slug-from-title>   # can be omitted — validate-graph will generate it
  risk: low|medium|high             # assess from the plan content
  human_checkpoint: false|review|merge|true  # high risk requires review, merge, or true
  # preauthorized: true|false       # do NOT set by hand — Step 4.3 writes it
  repo: owner/name                  # ONLY if the ticket's files live in ANOTHER repository
  # jira: <KEY>                     # do NOT set by hand — Step 5 writes it back after export
```

**`preauthorized` is a record of a decision, not a setting.** It says a person
looked at THIS ticket while approving the set and accepted its risk in advance,
so a `merge` checkpoint no longer has to wake anyone. A `review` checkpoint
still requires a human approval on the current PR head. Only Step 4.3 writes
it, and only onto
a ticket that already declares a checkpoint — authorizing a stop that
does not exist is a planning mistake, and Gate 2 rejects it. Absent means `false`:
nothing is pre-authorized by default. Never set it while writing a plan to make
your own phase run unattended; a later reader must be able to read it as a
person's signature and nothing else.

**Choose the checkpoint consequence at Gate 2.** `review` means a human approves
the ticket PR on its current head, then the guard merges it into the epic.
`merge` means the human performs the merge; use it for external-dependency
holds. The legacy boolean `true` has exactly the `merge` consequence. `false`
declares no checkpoint. Either `review` or `merge` satisfies the high-risk
checkpoint requirement. A child of an open `review` checkpoint parent still
waits for that parent to land before it can merge.

**Multi-repo phases: `repo` is not optional.** If a ticket's files belong to a
sibling repository (a frontend monorepo, an editor package), declare
`delivery.repo: owner/name` and write `files_modified` **relative to that repo**.
Two failure modes this closes, both observed in production:
- no `repo` → the conveyor watches the wrong repository: the PR merges next door,
  the board keeps saying `pending`, and every dependent is blocked behind a ticket
  that can never move;
- `../other-repo/src/x.ts` paths → an executor works in a `git worktree` and cannot
  reach them at all; the ticket is a permanent no-op (Gate 2 warns, state-sync
  parks it).
Also prefer NOT to make a ticket depend across repos: branches do not cascade
between repositories, so the child waits for a MERGE. Slice the contract (types,
tool names, event shapes) into its own small ticket so both sides can proceed.

**Branch naming**: the branch is the ticket title after sanitization:
lowercase, Cyrillic is transliterated, ALL characters except letters and digits
(spaces, `: , ( ) / ' " …`) are replaced with a single hyphen, edge hyphens
are trimmed, slug length ≤ 40. Example: the title `Add API endpoint (v2): auth`
→ `ticket/T-02-01-add-api-endpoint-v2-auth`. Do NOT invent the format yourself —
the simplest option is to not fill in `branch` at all: `validate-graph` will generate the
canonical name from the title, and an explicitly provided one it will validate.

Make sure `files_modified` and `requirements` are filled in every plan —
empty ones fail Gate 2 (an error, not a warning): without `files_modified` there is
neither a guarantee that "independent tickets do not conflict" nor an executor scope. `depends_on`
being empty is legal only for the root ticket. If the planner left the fields
empty — fill them from the plan content.

**`depends_on` is the backbone of the cascade, not just ordering.** In delivery (epic-stacked)
dependencies determine where a PR is directed: the root ticket (empty
`depends_on`) → PR into the phase epic branch; a dependent one → cascaded PR into the branch of the
primary parent (the deepest dependency of the same phase), WITHOUT waiting for merge. So
set dependencies deliberately and precisely: an extra dependency needlessly serializes the flow,
a missing one gives the executor an incomplete base. `validate-graph` will itself compute the epic
(`epic/<phase-dir>`), the primary parent, and `pr_base`; multiple dependencies of the same
phase (diamond) it will flag as a warning — linearize the chain where possible.

**Ordering without a code dependency is not a `depends_on`.** Linearize only
if the child needs every parent's code at once — a sequencing preference
alone is not a reason to add the edge. `validate-graph.cjs` warns when a
same-phase dependency "shares no files_modified" with its parent; read that
warning as a prompt to re-check the edge, not as a Gate 2 error, since a real
import dependency (the child's code importing something the parent
introduces) legitimately shares no files and may still trigger it correctly.

## Step 4 — Gate 2

Gate 2 is a MECHANICAL check, not a judgment. It passes if and only if
`validate-graph.cjs` finished with exit 0 and `.planning/graph/tickets.json` is
freshly written. Do not report decomposition success without this.

1. `node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/validate-graph.cjs`
2. Errors (cycle, file conflict, empty files_modified/requirements,
   high-risk without checkpoint) → fix the frontmatter/slicing and retry. A file
   conflict is more honestly resolved by a dependency or re-slicing than by extending
   files_modified. Gate 2 also applies the delivery host's own verification
   admission to every PLAN not yet merged. Ordinary verification commands run in
   the OS sandbox without allowlist approval. Explicit repository entries may
   select host execution only for exact argv. Quoted inline code and explicit
   `bash -c` / `sh -c` are supported. Unquoted shell operators fail Gate 2: put
   pipelines and compound commands inside an explicit shell command. Do not ask
   the user to approve new sandbox commands or widen host permissions to make a
   failing check pass. Do not export to Jira until Gate 2 passes.
   The same delivery preflight runs when decomposition is sealed and at Gate 2:
   each executable PLAN must fit 64 KiB of UTF-8 and be deliverable with its
   verified digest. Do not admit a plan that executor delivery will reject.
   For a repair, write a short self-contained PLAN covering current PR findings,
   exact permitted files/functions, preserved requirements, relevant failed
   approaches, verification and completion criteria. Keep planning history and
   future-task specifications in a separate reference. Deliver only the required
   contract excerpts with their source and SHA-256; automatically including the
   full reference beside a shortened PLAN does not narrow the task. Independently
   check finding coverage and retained requirements, then rerun normal admission.
3. OK → show the user a summary for approval:
   - the phase epic branch (`tickets.json.epics`) — where the whole phase integrates;
   - a table of tickets: id / title / wave / depends_on / pr_base (epic or parent
     branch) / risk;
   - a proposed ticket → existing Jira issue mapping derived from keys named in
     the investigation's `PROBLEM.md` or intake material. Show this mapping beside
     the ticket set and ask the user to approve the mapping with that set;
   - who is high-risk and will wait for a human;
   - how many waves and what will run in parallel; any diamond warnings of the graph;
   - the ADR's `Architecture level` and its estimate beside the actual ticket
     count and files. When the set clearly exceeds the estimate (for example
     more than 1.5× the tickets), say so and name the tickets that do not trace
     to a locked decision, so the user can cut them before approving.
     Also name, per ticket, any plan that adds a module, state file, command, config key or contract that no requirement and no ADR decision names, labelled `untraced-mechanism`: architecture review and the integrator block such a mechanism after delivery, so cutting it here is cheaper.

   **Then ask which risk classes are pre-authorized.** Every "approve this merge?"
   that arrives at 3am is a decision that could have been made right here, with
   the table already in front of the reader. Ask by CLASS, one question
   (AskUserQuestion, in the user's language), naming the tickets it covers —
   "medium-risk: T-03, T-07 — pre-authorize their merges?". Ask only about classes
   that actually contain tickets with `human_checkpoint: merge` or `true`: a ticket that
   would never stop has nothing to authorize, so asking about it is a question
   with no consequence.

   State the chosen `human_checkpoint` value and its consequence beside each
   ticket at Gate 2: `review` waits for a human head approval before the guard
   merges into the epic; `merge` waits for a human merge and is the mode for
   external-dependency holds; `true` means `merge`. Only then ask about
   pre-authorization, which records the person's separate plan-time approval.

   Say plainly what a yes changes. Those `merge` tickets stop waiting for a
   person: the guard merges them itself once they clear every other merge gate,
   and their children cascade behind them instead of sitting behind an open checkpoint. It
   does NOT reach the phase epic's own merge into the integration branch — that
   boundary is never crossed unattended, whatever is pre-authorized underneath it.
   A no changes nothing at all: those tickets reach green, they wait, and the
   morning front offers them.

   **Record per ticket, never by class.** For each ticket in an approved class,
   write `delivery.preauthorized: true` into ITS plan frontmatter, then re-run
   `validate-graph.cjs` so `tickets.json` carries the field — the same write-back
   pattern Step 5 uses for `delivery.jira`. The plan file is the source of truth
   and the thing that survives the session; a class recorded only in config could
   never say which ticket a person actually looked at. If the set then changes
   (Step 4.4), ask again after the re-slice: a flag written against a ticket that
   has since been split or renumbered records an approval of something nobody saw.

   **The default is no pre-authorization.** A declined class, a skipped question,
   an unanswered one — each leaves the frontmatter untouched, requires no
   re-validation, and leaves the conveyor behaving exactly as it does today.
   Silence is not consent.

   **Then ask once for the inputs the tickets need.** Read the plans for what a
   ticket needs from a person that the repository does not hold: environment
   variables or secrets, accounts and access scopes, files or data a person
   supplies, and approvals (for example a vendor or security sign-off).

   - Ask one question (`AskUserQuestion`, in the user's language) that lists
     every such item by name with the tickets that need it, and ask the user to
     confirm that each will be available when the run starts. Ask nothing about
     a ticket that needs nothing. If nothing is needed, say so in one line and
     do not ask.
   - Record, in the plan of each ticket that needs it, an `## Inputs` section
     with one bullet per item: the name in backticks, what it is for, and a
     presence check, a read-only command that exits zero when the item is
     present and prints nothing that could contain a value
     (`test -n "${NAME:-}"`, `test -f <path>`). Record
     a name and a presence check, never a value. There is
     no new frontmatter key and no change to `tickets.json`.
   - Never ask for a value. If the user pastes a secret, do not store it, do
     not repeat it back, and tell them to set it in their own environment.
   - After writing the sections, re-run `validate-graph.cjs`, as the
     pre-authorization write-back does, and ask again after a re-slice
     (Step 4.4) for the tickets whose plans changed.
4. The user wants changes ("split T-03 into two") → targeted edit of the plans →
   back to Step 4.1.
5. Approval → proceed to Step 5 (Jira export), then state the next step:
   `/shipyard:deliver` (can be right away or a week later — deliver will do a
   cold start itself).

## Step 5 — Export tickets to Jira (English)

After Gate 2 passes AND the user approves the set, project the validated graph
into Jira. This is a **projection, not the source of truth** (§5.35): PLAN files
remain canonical, deliver never reads Jira, and Gate 2 never depends on it.
**All Jira content — epic and issue summaries, descriptions, comments — is
written in ENGLISH**, regardless of the conversation language (it is a shipped
artifact, per delivery-rules).

The ticket → existing Jira issue mapping proposed at Gate 2 comes from Jira keys
named in the investigation's `PROBLEM.md` or intake material. After the user
approves the mapping, record each approved key with
`node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/jira-export.cjs record <T-NN-MM> <KEY>`.
Then re-run `validate-graph.cjs` so `tickets.json` carries those authoritative
keys before planning the export.

**Export is automatic — no hand-written config required.** Run it by default on
every decomposition, resolving everything yourself. It is skipped ONLY when:
- `.planning/config.json` → `pipeline.jira.enabled` is explicitly `false`, OR
- no Jira/Atlassian MCP is connected at runtime (nothing to export to).
In both cases skip with a one-line note. A Jira error never blocks or fails
decomposition (Gate 2 already passed) — report it and continue.

**Auto-resolve the project (once per repo, then persisted).** Config is a CACHE
you fill in, not a precondition the user must author. Resolution order:
1. `.planning/config.json` → `pipeline.jira.project` if already set → use it.
2. Else infer from the repo: scan recent PR titles, branch names, and any prior
   `delivery.jira` keys for a dominant `[A-Z]+-\d+` project prefix (e.g. `MYD`);
   a single clear winner → use it.
3. Else `getVisibleJiraProjects`: exactly one visible → use it; several →
   AskUserQuestion ONCE (in the user's language) to pick.
4. **Persist** the resolved `{ enabled: true, project, issue_type, epic_issue_type }`
   back into `.planning/config.json` → `pipeline.jira` (merge, don't clobber other
   keys) so every later run is non-interactive.
Defaults when unset: `issue_type: "Task"`, `epic_issue_type: "Epic"` — but first
confirm the type exists via project issue-type metadata
(`getJiraProjectIssueTypesMetadata`); if the project has no Epic type, skip epics
and fall back to a `Task` (or the project's default) issue type rather than failing.

The `pipeline.jira` block, once persisted, looks like:

```json
{
  "pipeline": {
    "jira": {
      "enabled": true,
      "project": "MYD",              // auto-resolved & cached; edit to override
      "issue_type": "Task",
      "epic_issue_type": "Epic"      // set null to skip per-phase epics
    }
  }
}
```

**Epic key (optional).** By default an epic's Jira key is the first ticket's key
(`delivery.jira`) and an epic branch carries it as `feat/<KEY>-<slug>`. To give an
epic its own Jira issue, map the phase in `.planning/config.json`:
`"delivery_pipeline": { "epic_jira": { "1": "MYD-100", "02-billing": "MYD-200" } }`
(keys are a phase number, `1` and `01` alike, or the phase directory name; invalid
entries warn and are skipped). A configured key sets the epic's `jira` in
`tickets.json`, its branch name and the epic PR title, and the export looks the
epic up by that key and never creates it. Unset phases keep the default.

**Tooling.** Use whatever Jira/Atlassian MCP is connected at runtime (e.g.
Atlassian Rovo: `getVisibleJiraProjects`, `getJiraProjectIssueTypesMetadata`,
`searchJiraIssuesUsingJql`, `createJiraIssue`, `editJiraIssue`, `createIssueLink`,
`getIssueLinkTypes`). No Jira MCP available → skip with a note; do not hand-roll
REST calls.

**Identity is namespaced by repository.** Ticket ids restart at `T-01-01` in
every repository, so two repositories exporting to the same Jira project must
never find-and-update each other's issue. Derive `<owner>` and `<repo>` once
per run from `gh repo view --json nameWithOwner --jq .nameWithOwner` (a raw
`owner/repo` string, not the JSON object `--json` alone would return); split
it on `/`, lowercase each half, sanitize to label-safe characters, and pass
them as `--repo <owner>/<repo>` below.

**Procedure — run the deterministic plan, then execute it verbatim.** The
export content, the repo-namespaced labels, and the `is blocked by` link
direction are computed once by a script instead of being worked out ad hoc
per run:

1. Run `node ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/jira-export.cjs plan --repo
   <owner>/<repo> --project <KEY> --phase <N> [--issue-type <t>] [--epic-issue-type
   <t|none>] --json` (`--phase` limits the plan to the decomposed phase; omit it
   only to re-export the whole graph; it reads `tickets.json` for the validated graph and
   returns the ordered steps — parents before their links — with content,
   labels and link direction already resolved).
2. Execute each step of that plan verbatim through the connected Jira MCP
   (see Tooling above): search, create or update an issue exactly as the
   step instructs, resolving the link type whose inward description reads
   `is blocked by` (`getIssueLinkTypes`) before calling `createIssueLink`.
   Do not reinterpret, reorder, skip or add a step the plan did not emit.
   Apply these recorded-key rules to an issue step whose lookup has
   `kind: key`:
   - A recorded key is looked up by key directly; accept only an issue whose
     returned key exactly matches it.
   - Never create an issue for a recorded key. An unknown key (missing or
     mismatched) refuses that ticket: stop its export and report the refusal.
   - If the issue has the step's shipyard label, update only the fields listed in
     `labelled_only_fields` (`summary` and `description`).
   - If the issue is unlabelled, only transition and comment; leave its summary
     and description unchanged.
   An epic step whose lookup has `kind: key` follows the same rules; its key comes
   from `delivery_pipeline.epic_jira` (below), never from a ticket.
   For steps without a recorded key, run each `lookup` entry's `jql` in order.
   On a `primary` hit, update only when its `Source of truth` line equals
   `requires_source_of_truth` exactly (same repository, same path;
   `accepts_unprefixed` is the bare-path spelling). When it names a different path
   or repository (`on_foreign: refuse`), the issue belongs to another graph: refuse
   that step — never update it and never create a duplicate — and report both
   pointers with the remedy (record the intended key with `jira-export.cjs record`,
   or set `delivery_pipeline.epic_jira` for an epic, or export the other graph
   separately). A hit with no `Source of truth` line at all is updated
   (`on_absent: update`), and the report notes it. On a fallback entry, apply
   `on_match` only when the hit's `Source of truth` line names
   this repository (matching `requires_source_of_truth`) or carries no prefix
   (matching `accepts_unprefixed`). On a `migrate` match, add `add_label`, replace
   the pointer line with `pointer`, and post the comment `label migrated`. Never
   update an issue whose source-of-truth line names another repository, or has
   none — skip it and move to the next entry. Create an issue only when the step
   says `on_no_match: create`. Stop and report to the user when one entry's
   `jql` returns more than one issue.
3. For each issue the plan created or found (not a refused step), run `node
   ${SHIPYARD_SCRIPTS:-${CLAUDE_PLUGIN_ROOT}/scripts}/jira-export.cjs record <T-NN-MM> <KEY>` —
   this writes `delivery.jira: <KEY>` back into that ticket's plan
   frontmatter.
4. Re-run `validate-graph.cjs` so `tickets.json` carries the `jira` field.
5. Report a compact map to the user (ticket-id → Jira key, epic key) in the
   user's language.

## Rules

- Do not write product code — only plans and frontmatter.
- Every ticket after you is a self-sufficient contract for a fresh-context executor:
  Goal, Context reads, Scope, Out of scope, Acceptance criteria, Test strategy,
  Verification commands.
