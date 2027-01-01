# Roadmap: shipyard

## Overview

The conveyor reaches green reliably. What it does not yet do is survive a night
unattended: a run either stops for a person or spends its budget repeating the
same wrong fix. This milestone closes that gap, in the order that buys the most
safety first.

The programme behind it is one rule, stated in two places: **a decision that can
differ between runtimes, or that decides whether work continues, belongs in a
script — not in a prompt.** Every requirement below is an instance of it.

## Requirements

- **REQ-01** — A failure is identified by a normalized SIGNATURE (error class +
  test/job id + file), not by an attempt counter, so the policy can tell progress
  from repetition.
- **REQ-02** — A ticket has a third terminal outcome besides green and
  human: `plan_defect`, reached mechanically from K distinct signatures without
  progress. It blocks the ticket and lets the cascade continue.
- **REQ-03** — A job that fails intermittently on an unchanged tree is a FLAKE:
  quarantined, and its attempts are not charged against the budget.
- **REQ-04** — The actionable front is ORDERED by unblocking power (descendants
  in the DAG) and CI length, so an unattended run does not narrow to one item.
- **REQ-05** — A fixer receives the prior attempts for its ticket (signature,
  hypothesis, outcome) as INPUT, so a fresh subagent cannot re-propose a fix that
  already failed, without polluting its context.
- **REQ-06** — Risk classes are pre-authorized at decomposition time, so a
  runtime interruption at 3am becomes a design-time decision. Anything not
  pre-authorized is deferred to the morning front rather than blocking.
- **REQ-07** — Degenerate green is detected on the diff (weakened assertion,
  skip, rewritten snapshot, raised timeout, `any`/`@ts-ignore`, swallowed catch,
  narrowed matcher) and REPORTED as a `gate_status:` trailer. Reporting first,
  blocking only once field data shows the false-positive rate.

- **REQ-08** — A park is described to the human by the STORE that owns it, so a
  new park kind cannot be rendered with another kind's lifting rule.
- **REQ-09** — A guard that rejects an unusable value checks the VALUE, not the
  shape of the argument list around it.
- **REQ-10** — Every script sharing the `--graph` spelling shares its parsing,
  including the refusal to swallow a following flag as the value.
- **REQ-11** — A lock is held from the instant it exists, so a writer still
  announcing itself is never mistaken for a dead one.
- **REQ-12** — A test that cannot fail is a defect: the harness must fail an
  asynchronous test that throws, rather than reporting it green.

- **REQ-13** — A ticket handed to an agent is VISIBLE as dispatched: the front
  reports it as waiting rather than offering it again, and the record expires by
  itself so a killed run cannot hide work from the next one.
- **REQ-14** — The backlog states what is true now. An entry describing a defect
  that has since been fixed is the same class of error the programme exists to
  remove: prose asserting a state the code does not have.

- **REQ-15** — A dispatch or escalation record is lifted only by a fact its
  OWNER moves: a guard's output for a dispatch, a human's fields for a park —
  never by CI tallies.
- **REQ-16** — The stop gate blocks every stop a cascade needs (one per round,
  under a cap), and never blocks a session for a run that has ended or for a
  dispatch that outlived a plausible launch.
- **REQ-17** — Check state has ONE vocabulary, read from gh's own `bucket`;
  anything unclassified is pending, never green.
- **REQ-18** — Every wait the guard imposes is a bucket the front reports and an
  owner the loop can dispatch: `waiting.parent` exists, and a moved base is a
  `base-merge` duty with a workflow flag.
- **REQ-19** — A gate verdict is bound to the head it judged; a trailer for a
  head that is no longer the PR's is absent for duty, merge and front alike.
- **REQ-20** — Merge verifies what the cache cannot know: no reported checks is
  not green, the merged head is pinned, the stack is the phase's own, children
  are retargeted from live PR data.
- **REQ-21** — Review feedback is the CURRENT state (comments since the last
  push, last verdict per reviewer), and `CHANGES_REQUESTED` with nothing to
  resolve belongs to a person, not to a fixer.
- **REQ-22** — `plan_defect` requires K distinct signatures with no green between
  them, `unknown` never counts, and the attempt counter survives the session.
- **REQ-23** — The CI waiter distinguishes a stalled pipeline from an unreachable
  `gh`, clears only the settled ticket's record, and sizes its window from the
  observed CI.
- **REQ-24** — Prose names only what the scripts implement: no instruction
  sanctions a wait, a bucket or an order of operations the code does not have.
- **REQ-25** — Every writer of `delivery-front.json` writes the SAME front: a
  resync must carry the dispatch overlay, so the board and the stop gate never
  read work in flight as actionable between one `mark` and the next.

- **REQ-26** — The host setup and smokes pin the runtimes the conveyor is tested
  on: Claude Code with Fable 5.1/Opus 5 aliases, and a measured Codex/GSD
  installation.
- **REQ-27** — A Codex agent carries EFFORT, not a model baked from a catalog
  that can be stale; a `model =` line appears only when the user's GSD remap
  names one, resolved through GSD's resolver.
- **REQ-28** — Prose names the runtimes as they are: the Agent tool's accepted
  values, `opus` = Opus 5 and its version floor, `fable` = Fable 5.1 and its
  consent hazard, the conveyor's `gate_status:` PR trailer vs GSD's
  `gate-status:` commit trailer.
- **REQ-29** — One ownership matcher decides Gate 2 overlap, the scope gate and
  base-merge conflict resolution; ambiguous declarations are rejected and an
  uncertain owner never authorizes a mechanical resolution.
- **REQ-30** — A corrupt configuration permits no mutation: merge, duty,
  escalation and retarget refuse on an unparseable config and name the file.
- **REQ-31** — Readiness needs positive evidence: an epic comparison that failed
  is `unknown`, not `landed`; availability and path reachability are checked in
  both integration modes.
- **REQ-32** — Worktree gc removes only a worktree PROVEN landed by delivery
  state; a clean local-only branch is reported and kept.
- **REQ-33** — A lock is released only by its owner and taken over atomically;
  a delivery-state snapshot is never overwritten by an older observation.
- **REQ-34** — The Codex config merge produces valid TOML for every valid input,
  detecting headers by grammar and re-parsing before it replaces the file.
- **REQ-35** — GSD tuning merges the delivery-rules skill into `agent_skills`
  and preserves every foreign entry; a missing `~/.gsd/` is created.
- **REQ-36** — Jira idempotency keys are namespaced by repository so two
  repositories exporting the same ticket id never select one issue.
- **REQ-37** — Workflow scripts validate `args` before dispatching: malformed
  input throws, an empty list returns empty, every ticket yields one result.
- **REQ-38** — "Left behind" is decided by the ticket's own phase having landed
  without it, never by phase-number arithmetic.
- **REQ-39** — An unavailable check reading (gh error, malformed JSON) is a
  state of its own, distinct from an observed empty list, and never green.
- **REQ-40** — No role that writes code or renders a judgement is dispatched
  below `opus`; `pr-sentinel` and `drift-check` stay on `sonnet` because
  neither's answer is the gate, and no built-in path reaches `haiku`. Depth is
  expressed by EFFORT keyed on the role and its signals, not on the tier; a
  configured effort override must not silently disable the signature escalation
  it outranks; and **every signal a row is keyed on is passed by the dispatch,
  with an absent signal never resolving upward.** *(Amended 2026-09-08: the
  universal floor is retired for those two roles, and effort is chosen for the
  work rather than for the price — output is 12–19% of a model line, so an
  effort step moves ~3% of a run against ~2.5× for a tier step. ADR-005 D2.)*
- **REQ-41** — `fable` is a ceiling the conveyor reaches mechanically (window
  pressure, exhausted repair depth, contested judgment) and never by default,
  the integrator included; it is never emitted where the runtime would
  resolve it to Fable 5. *(Amended 2026-09-08: the integrator's standing
  exception is withdrawn — its measured run was 291k tokens against a 1M window
  at 2× the price, so it earns `fable` through the window route like every other
  role.)*
- **REQ-45** — Every dispatch records the model and the effort it ran at, so
  the ladder can be revised on evidence instead of judgement.
- **REQ-42** — A wave is cut to a concurrency the session can afford: the front
  reports capacity, the loop dispatches no more than that, and a front held back
  by the cap is never a fixpoint.
- **REQ-43** — Whether a ticket needs a drift check is COMPUTED against the base
  the ticket is cut from, not judged against the integration branch.
- **REQ-44** — A workflow returns a reference to a document, not the document:
  what the orchestrator forwards but never reads must not enter its context.
- **REQ-46** — The concurrency cap counts AGENTS, and the three mechanisms that
  read capacity give one answer: a capacity-full board must not have the front,
  `ci-wait` and the stop gate ordering three incompatible things at once.
- **REQ-47** — An architecture verdict survives a head move it provably covers —
  equal head trees AND equal base trees — and the trailer records the base it
  judged, as a tree sha rather than a branch name.
- **REQ-48** — A child's PR base is chosen for where the merge LANDS, and after
  any ticket merge the ticket's own declared files are asserted reachable from
  its epic.
- **REQ-49** — An epic learns what landed under it, and a worktree is cut from
  the base the board named: `origin/<base>` is measured, a reused branch reports
  its distance, and a bare epic name never resolves to a stale local ref.
- **REQ-50** — The journal records what was APPLIED, not what was intended: the
  `dispatch` event has one writer, `--reason` comes from the resolver, and one
  sha format throughout.
- **REQ-51** — The front says when it is behind the world, and one dispatch
  carries one base: a mixed-base cascade round is never judged against a single
  `baseRef`.
- **REQ-52** — A guard asserts a SWEEP rather than a list of known homes, fails
  on more than one match per file, and every wiring line the board depends on is
  asserted by something.
- **REQ-53** — No reader takes defaults from a config that does not parse, the
  shared numeric rule rejects a non-integer, and no ADR asserts what a later
  amendment retired.

- **REQ-54** — The concurrency cap counts DISTINCT agents: two live guards are
  two, one guard over many PRs is one, and time of dispatch is not an identity.
- **REQ-55** — A signature's history is a set with adjacency, not a count, so
  `repeat` is reachable whenever the same failure recurs at a moved head; and
  `repeat_exhausted` means the depth was APPLIED, not merely decided.
- **REQ-56** — Judgment follows one procedure — measure, resolve, dispatch,
  record — on the background path and the inline one alike, asserted by a
  contract test over both entry points.
- **REQ-57** — A model floor is measured against what is EFFECTIVE: after the
  last remap, against the agent files actually registered, and including an
  explicit environment pin.
- **REQ-58** — An installer owns what it wrote: an old manifest reconciled
  against the new one, only its own files removed, proven by a two-stage smoke.
- **REQ-59** — Every reader has a writer or a recorded decision, and a mechanism
  shipped with no caller is a finding rather than a surprise.
- **REQ-60** — "Is this worktree dirty" asks about TRACKED content, and a
  declared path that cannot exist is warned about at decomposition time.
- **REQ-61** — A clean exit is not evidence of a coherent result: a merge that
  duplicated a definition is caught, and a metric never credits one actor's act
  to another.

- **REQ-62** — The tracker projection is driven off the OWNED journal, not off
  live state, and a watermark makes each status change reach the tracker exactly
  once and only ever forwards.
- **REQ-63** — The status map names the tracker's TARGET STATUS, never a
  transition name, and it is a declared knob whose empty default means the
  projection is off.
- **REQ-64** — Deciding what to project is a pure function of three local files:
  no network, no credential, no stub.
- **REQ-65** — A transition is performed by ID, and a target the workflow cannot
  reach from the current status is a report naming what WAS offered — never an
  error and never a block.
- **REQ-66** — The watermark advances only on evidence: a record that cannot
  name the transition id it used is refused, and the journal event is owned.
- **REQ-67** — The projection is outside the tick rate and invisible to the stop
  gate: a pending one is neither actionable nor a reason to block.
- **REQ-68** — A mechanism this repository cannot exercise says so: CI proves the
  planner, the refusal, the wiring and the negative pin, and the witnessed
  mutation is owed by the proving ground.
- **REQ-69** — Only the `execute` transition is gated, so "worked on" means by
  someone outside this conveyor and a resumed run can always continue its own
  ticket.
- **REQ-70** — An externally prepared ticket is not deliverable: it enters
  through investigate from a cold start, and the import shortcut that
  manufactured a plan from a tracker description is gone.
- **REQ-71** — "To Do" is a declared knob whose empty default means the gate is
  off, matched on the tracker's own status name.
- **REQ-72** — "Not worked on" is status plus assignee from the default
  response, never the changelog, which cannot be paged and reports a truncated
  history as complete.
- **REQ-73** — The selection gate fails CLOSED: an unreadable tracker parks the
  ticket rather than authorising it, and the park carries the tracker's own
  words.
- **REQ-74** — A direct instruction is the ticket NAMED, never a set, and the
  bypass is journalled so an overridden rule can be told from one that never
  fired.
- **REQ-75** — The read cache is its own store with its own expiry, never merged
  with the projection watermark that expires by a different rule.
- **REQ-76** — A repository is RESOLVED in order: configured, then discovered,
  then asked for — cloning is the last resort, never the first move.
- **REQ-77** — Discovery matches on the remote origin, never on a directory
  name, over declared roots only, and reports ambiguity instead of picking.
- **REQ-78** — A clone happens only when a person answers; an unattended run
  parks the repo rather than writing into somebody's filesystem.
- **REQ-79** — The clone destination obeys the same nesting rule the config
  validator already enforces, checked against the resolved path.
- **REQ-80** — The clone protocol mirrors the PROJECT's origin, not the `gh`
  CLI's configured preference.
- **REQ-81** — The clone is full: no depth, no single-branch, because base
  resolution needs `refs/remotes/origin/<base>` and falls back silently.
- **REQ-82** — Resolution is idempotent and refuses rather than clobbers: a
  path whose origin does not match is a refusal, never an overwrite.
- **REQ-83** — A resolved checkout is written back to config so nobody is asked
  twice, and any failure parks the ticket without stopping the board.
- **REQ-84** — *Cross-cutting, and it belongs to ADR-006's 2026-09-10 amendment
  rather than to ADR-010:* where a claim can be checked, it is checked and the
  command is named — carried into every file an agent reads, into the Workflow
  prompt builders that bypass those files, asserted by a sweep, and refusable by
  arch-review.

- **REQ-85** — Usage is deduplicated by provider, attributed with coverage, and
  separated from observed subscription windows; missing counters are unknown.
- **REQ-86** — Backlog items are discoverable across local notes and GSD 999.x,
  with stable identities and evidence-backed lifecycle transitions.
- **REQ-87** — All eight roles reconcile requested routing with launch and runtime
  evidence, distinguishing unsupported capability from missing proof.
- **REQ-88** — Expected reviewers are explicit; disabling one does not disable
  another or turn unavailable review into completed review.
- **REQ-89** — Advisor usage and effective policy are visible separately, and a
  trial cannot silently alter global host settings.
- **REQ-90** — Unchanged observations do not require repeated model turns;
  deterministic waiting remains bounded, recoverable and subordinate to live gates.
- **REQ-91** — Role boundaries return bounded summaries and complete referenced
  evidence; selected backlog and required policy remain available.
- **REQ-92** — Context rotation transfers durable state with one acknowledged
  owner, only at a safe boundary and on a supported runtime.
- **REQ-93** — Review progress has evidence and signatures; resource budgets do
  not replace the retry backstop or fabricate a plan defect.
- **REQ-94** — Model-axis escalation requires verified capability and a completed
  attempt; unknown effort never becomes applied depth, and role floors persist.
- **REQ-95** — A manual-merge verdict carry proves ancestry, head tree, base tree
  and current PR identity; missing proof requires fresh review.
- **REQ-96** — Participating projects count distinct nested agents through owned
  leases, report coverage, and never interpret store failure as unlimited capacity.
- **REQ-97** — Each optimization has a versioned baseline, quality and recovery
  gates, rollback, and a report that feeds evidence into the next backlog decision.
- **REQ-98** — Shipyard publishes one deterministic native-GSD projection from
  the validated plan and delivery graph; no second execution authority is
  hand-maintained.
- **REQ-99** — The projection materializes the canonical STATE, REQUIREMENTS,
  plan summary, UAT, and verification artifacts with explicit ownership and
  source fingerprints.
- **REQ-100** — A plan or phase is marked complete only from positive delivery,
  integration, and verification evidence; missing evidence remains visible and
  non-green.
- **REQ-101** — Planning, delivery, verification, and ship boundaries run a
  blocking synchronization/check gate for Shipyard projects and remain inert
  for ordinary GSD projects.
- **REQ-102** — Synchronization is local-only, atomic, idempotent, and
  checkable without mutation, with deterministic refusal on conflicting files
  or ambiguous plan/ticket identity.
- **REQ-103** — Claude and Codex consume the same canonical synchronizer through
  generated/bundled installer surfaces, with smoke coverage for both.
- **REQ-104** — Sentinel stack guards accept the observed PR branch recorded for
  a validated ticket when GitHub's live branch name differs from the canonical
  graph slug, while preserving same-phase and checkpoint boundaries.
- **REQ-105** — The delivery policy defines one versioned, role-scoped model
  ladder with explicit model, effort, and escalation signals for research,
  decomposition, execution, sentinel, integration, drift, architecture review,
  CI-fix, and review-fix.
- **REQ-106** — Codex resolves the versioned ladder's approved native model IDs
  and efforts, generates/registers every required static variant, and fails
  closed on unavailable, stale, missing, or conflicting model configuration.
- **REQ-107** — Claude Code consumes the canonical role/escalation decision via
  its native palette, and both runtime adapters reject unsupported or implicit
  model/effort application.
- **REQ-108** — Every routed dispatch, including decomposition and dynamic
  executor paths, passes through one mandatory resolve → validate → launch
  boundary; inline fallback, parent-session inheritance, and conflicting GSD or
  per-role overrides cannot bypass the selected model.
- **REQ-109** — Repair escalation is evidence-backed (`Luna/max` →
  `Sol/medium` → `Astra/medium`), judgement escalation retains all fired
  signals, fixed Luna roles are not globally promoted, and missing prior
  application evidence prevents escalation.
- **REQ-110** — Dispatch telemetry records policy fingerprint, logical rung,
  requested/applied/observed model and effort, runtime, backend, agent or launch
  identity, signals, and receipt; negative tests prove enforcement on both
  runtimes and preserve Claude palette files/configuration.

- **REQ-111** — Every autonomous run has an immutable scoped identity covering
  repository, phase, ticket, worktree, runtime, dispatch, lease, and state
  revision; stop and resume decisions never read a global newest board.
- **REQ-112** — A runtime-neutral controller persists leases, wake conditions,
  retries, checkpoints, idempotency, and technical availability, and resumes a
  run without duplicate ownership or duplicate delivery effects.
- **REQ-113** — Claude and Codex adapters consume the same control contract but
  remain provider-pure, carrying explicit runtime-native model and effort values
  with no parent-session inheritance or cross-provider fallback.
- **REQ-114** — A shipped Claude Code delivery entrypoint applies the resolved
  model and effort with bounded edit/Bash permissions and positive application
  evidence; unavailable or unsupported hosts refuse before dispatch is counted.
- **REQ-115** — Shipped Codex dynamic and generated-agent delivery paths apply
  the resolver-selected model and reasoning effort and produce positive runtime
  evidence; synthetic fixtures cannot satisfy the live-runtime acceptance gate.
- **REQ-116** — A dispatch receipt joins requested, applied, observed, runtime,
  model, effort, policy, launch identity, and usage status, and distinguishes
  unsupported from unknown evidence without inferring success.
- **REQ-117** — Graph reachability is proven from live origin and parent-epic
  state before worktree creation or reuse; landed parents refresh child bases and
  stale or ambiguous ancestry remains retryable pending work.
- **REQ-118** — CI, review, quota, lease, and host readiness waits are bounded
  deterministic states owned by the same run, while technical unavailability is
  retried automatically and human checkpoints are limited to authorization or
  policy decisions.
- **REQ-119** — Runtime, account, role, model, effort, token, quality, recovery,
  and outcome facts are joinable per run and provider, with complete attribution
  required before a cost or ladder treatment is accepted.
- **REQ-120** — Each runtime has capability probes, an explicitly enabled live
  proving-ground smoke, negative enforcement tests, versioned compatibility
  rollback, and preserved receipts; one runtime's evidence cannot mark the
  other green or block its independent rollout.
- **REQ-121** — Codex routing uses native `gpt-6-luna` and `gpt-6-sol` IDs
  throughout policy, generated agents, capability metadata, and receipts; the
  executor base remains Luna/max and only approved signals promote it to Sol.
- **REQ-122** — Claude Opus routing requests `claude-opus-5-5` with the existing
  Claude effort policy; credentials stay Anthropic-only and applied
  model/effort evidence is scoped to the launched assistant session.
- **REQ-123** — Claude OAuth and Codex ChatGPT login are detected through each
  native CLI's status command; subscription auth is sufficient, API-key
  environment variables are not required, and credentials never cross providers.
- **REQ-125** — Host refusals keep their codes, exit status and fail-closed behaviour and add a plain-language hint with a remedy from one code-to-hint map shared by the Claude and Codex hosts; investigate and decompose relay it in the user's language.
- **REQ-126** — Decompose bootstraps a minimal GSD project from the accepted ADR when config.json, ROADMAP.md or REQUIREMENTS.md is missing: one phase per ADR, one requirement per ADR decision, missing files only, plain-language refusal for an ADR without decisions; investigate needs only .planning/investigations/.
- **REQ-127** — The stop gate enforces a front only in a session that deliver armed with a per-session marker keyed by session_id; a missing, unreadable or foreign marker allows the stop, and cross-worktree discovery stays for armed sessions.
- **REQ-128** — The auto-route hook routes research-needing work to /shipyard:investigate through /shipyard:route, stays silent for task-notification turns and expanded slash commands, injects on unparseable input, and the Codex AGENTS.md block and make doctor follow it.
- **REQ-129** — Shipyard ships templates/adr/ADR.md, adr-ingest.cjs has a no-write --check mode, and Gate 1 fails when the new ADR does not pass it.
- **REQ-130** — A script builds a deterministic Jira export plan from tickets.json (content, repo-namespaced labels, explicit is-blocked-by direction) that the agent executes through MCP; keys are recorded by script and no network code or credential enters the conveyor.
- **REQ-131** — Ordering without a code dependency is not depends_on: decompose and delivery-rules prose adopt the validator condition, and validate-graph warns when a same-phase dependency shares no files_modified with its parent.
- **REQ-132** — Decompose passes --skip-ui to /gsd-plan-phase only when the ADR declares "UI design: none".
- **REQ-133** — Decompose warns once, without blocking, when .planning/ is not tracked by git, naming the consequence for delivery worktrees and the remedy.
- **REQ-134** — gsd-tune names the missing configuration file and the command that creates it, keeping exit code 2 and its prefix.
- **REQ-135** — Research handbacks receive their 500-character summary bound at launch and are bounded or refused deterministically with a message naming the line and length before the trusted consumer seals them.
- **REQ-136** — Phase 40 builds the delivery seams (captured fixtures, dispatch entry point, sentinel preflight) before the point fixes and gates every release on a live round.
- **REQ-137** — Registered producer-consumer boundaries are tested against fixtures captured from real producers by a manual scrubbed make target that records the CLI version; a contract test refuses inline shapes for those boundaries.
- **REQ-138** — One deterministic front-to-dispatch entry point for Claude and Codex builds host requests from the graph (branch from the graph, plan path from the canonical project graph with the plan content delivered by the host under a verified digest, ticket type never forwarded as signals.type), launches detached and offers status and wait through a dispatch wait kind.
- **REQ-139** — The host writes an in-flight record with pid and TTL at launch that the stop gate honours and that fails closed on process exit or expiry, while the durable dispatch mark still follows the verified receipt.
- **REQ-140** — A sentinel preflight fetches and fast-forwards each PR's base ref in the checkout of the repository that owns the PR and runs and commits state-sync, or refuses naming the exact command; a failed fetch is a refusal.
- **REQ-141** — make test-live runs one real research, decompose, executor and sentinel round per runtime on an in-repo fixture project with each role's base rung of its runtime grid, and the release script refuses without a fresh passing live receipt.
- **REQ-142** — Target-project PRs carry no conveyor or GSD internals: neutral branches stored in the graph, titles in the repository's configured convention (Conventional Commits by default), bodies without ticket, phase, ADR or plan identifiers, untracked .planning/, and a publish-time PR hygiene gate; the Shipyard repository is exempt.
- **REQ-143** — Ticket-to-PR matching uses the exact head branch plus the PR number recorded in delivery state at creation; the title and ticket-prefix fallback remains only for legacy PRs.
- **REQ-144** — A supported dogfood mode runs hosts from a worktree through a separate install root, stamps receipts with host source sha and dirty flag, is refused for merges into a target default branch, and doctor reports an installed cache matching no release.
- **REQ-145** — The runtime-file digest pin is refreshed only by a make target and a commit trailer that CI verifies.
- **REQ-146** — Research keeps valid lines sealed, names the failed line and its real cause, and re-dispatches only that line; the fan-out stays failed until all four lines are sealed.
- **REQ-147** — One shared sealer produces research-result and decomposition-result envelopes with an artifact index for Claude and Codex research and decompose hosts.
- **REQ-148** — The Codex GSD researcher writes only its contained artifact path, and Codex child tasks are passed by file path plus a digest the host verifies.
- **REQ-149** — Remaining phase-40 point fixes: the Codex config refusal names the config fix; gsd-tune for Codex writes no Claude-only keys; investigate and decompose prose explain the out-of-repo host state directory; doctor reads the Codex agents manifest. Header-free state YAML and pre-push target resolution moved to REQ-157 in phase 41.
- **REQ-150** — Unit fixtures that create git repositories are hermetic against global commit signing and fixed /tmp paths.

- **REQ-151** — Complete-prompt/first-response measurement and installed T-39-17 verification preserve governing constraints.
- **REQ-152** — Bounded durable handoff uses existing ownership, artifact and gate contracts without repeated or orphaned work.
- **REQ-153** — Installed stop-gate/waker behavior suppresses foreign and unchanged model wakeups while preserving owner transitions.
- **REQ-154** — Authenticated completed-execution candidates resume trusted finalization idempotently without stale verification or automatic executor replay.
- **REQ-155** — GSD projection fingerprints use governing local inputs and dependency edges while preserving aggregate invalidation and consistency checks.
- **REQ-156** — Existing usage reporting joins deduplicated parent/child and recovery usage to verified outcomes with honest unknowns, comparable cohorts and quality/readiness gates. ADR-011 was accepted for implementation on 2026-09-10. T-32-01/02 are the initial isolated tooling slice; subsequent packages remain subject to decomposition and rollout gates. Existing model floors remain unchanged.
- **REQ-157** — Delivery-state YAML is header-free and deterministic, and pre-push gates resolve the actual git target, refusing an unresolvable named worktree with an actionable remedy.
- **REQ-159** — Executor work is verified host-side: the trusted host runs only plan-declared, allow-listed verification commands outside the agent sandbox, records the result as finalization evidence and finalizes only on pass, on both runtimes, without widening the sandbox or changing the receipt shape.
- **REQ-160** — The merge gate refuses a head not covered by the conveyor (executor or fixer receipt with trusted finalization, journalled base-merge, or declared remedy commit) for PRs opened after release, naming the command that brings a commit under the conveyor; earlier PRs are journalled as legacy.
- **REQ-161** — A conform verdict carries across a base-merge when the ticket's own patch is identical and every other path equals the new base, posting the merge-gate status; any other difference re-owes arch-review.
- **REQ-162** — human_checkpoint distinguishes review (human approval, then the guard merges into the epic) from merge (the human merges); true keeps meaning merge and preauthorized keeps working.
- **REQ-163** — Target repositories declare extra allowed comment markers per owner/repo in trusted project configuration, and a changed line whose pre-image was already a comment is not an addition.
- **REQ-164** — Pre-existing Jira issues are bound by key: decompose proposes the mapping, Gate 2 approves it, a recorded key is authoritative (never create, refuse unknown), and unlabelled issues are only transitioned and commented.
- **REQ-165** — Only operator-declared repository remedy workflows run before a human escalation, bounded and journalled, and their commits are a declared link of the merge gate's chain.
- **REQ-166** — One exported definition of the conveyor's scratch files is used by the role host, finalizer, Codex delivery host, base-merge and gc; other untracked files still block the role host, and its status read survives large output.
- **REQ-167** — A stale approval from a declared bot does not block a merge when the target branch requires no review or a fresh human approval exists; otherwise the guard re-requests review once and escalates with the command.
- **REQ-168** — A cancelled check superseded by a newer run is ignored and a lone cancelled run gets one journalled rerun that is never green; one Claude ci-wait call returns within 540 s with the window budget accumulated across calls.
- **REQ-169** — pipeline.gsd_sync is honoured as a deprecated alias with a visible warning, decompose writes ROADMAP in the shape gsd-sync reads, and a phase absent from ROADMAP yields one summarised warning instead of a per-plan block.
- **REQ-170** — publish-gate resolves the base from the ticket's recorded base and the repository's origin/HEAD before the origin/main fallback, the pre-push hook passes the ticket, and an unresolved base still refuses.
- **REQ-171** — Reachability checks ask bounded questions: run-reachability uses O(1)-output git forms with a large maxBuffer, and sentinel epic reachability compares declared paths through local git with a path-scoped fallback that still refuses truncation.
- **REQ-172** — deliver-dispatch builds research, decomposition, arch-review, ci-fix and review-fix requests that round-trip through each host's exported validator, with Codex parity or a named reason.
- **REQ-173** — state-sync lists PRs by ticket head and open state instead of a bulk all-state listing and skips tickets whose merge into a landed epic is recorded immutably, with --full re-deriving everything.
- **REQ-174** — An arch-review finding of unknown type is kept as an informational note with its original type and never changes the verdict; violations and incomplete blocking findings still fail.
- **REQ-175** — Phase 43 tickets start once their graph dependencies (including cross-phase ones on pending phase-40/42 tickets) have landed; every fix carries unit or fixture tests that fail on base, and before/after measurements come from a later operator proving-ground rerun.
- **REQ-176** — The usage reader parses quota records the hosts already save (Claude rate_limit_event in host transcripts, Codex token_count.rate_limits) into one whitelisted observation envelope, without changing either runtime host, starting a process or making a call.
- **REQ-177** — A reversible Claude statusline wrapper with its own installer entry point records the parent session's rate limits: stdin is buffered once and forwarded byte-identical, renderer output and exit are unchanged, and uninstall restores only owned settings.
- **REQ-178** — The observation envelope keeps provider, account label, bucket id, window, reset, per-source normalized used percentage, source, freshness and concurrency; it never maps primary/secondary by position or sums across provider, account or bucket, and a reset, decrease, label change or unknown concurrency is a discontinuity or inconclusive.
- **REQ-179** — Idle Codex baselines and the Codex parent session are recorded as unverified; phase 44 adds no app-server client, daemon, model turn, account mutation, API key or limit-reset operation.
- **REQ-180** — Per-account samples live in private host state under ~/.local/state/shipyard/<runtime>/subscription/ (0600 files, 0700 directories, bounded retention); tracked reports carry only derived per-outcome and per-cohort values, and no prompt, transcript excerpt or credential is stored.
- **REQ-181** — An account is identified by an operator-declared local label per runtime home; a missing label makes the observation unattributed, and e-mail, user id, credits and plan_type are never stored.
- **REQ-182** — Rotation advice compares model, effort, policy hash and instruction digest (a mismatch is unknown), records one shadow decision per recommendation and source-state fingerprint, separates resume, fork, compaction and fresh start with full handoff costs, and keeps automatic transfer disabled.
- **REQ-183** — A versioned effort-experiment schema and report define eligibility, metrics that count failed, repair, escalation and abandoned work, and a promotion rule that is always a recorded human decision above the 20-completion / 95% / seven-day floor, with no resolver, policy, config or dispatch change and nothing active.
- **REQ-184** — Each phase-44 item records installed, behaviourally verified and efficiency-measured states separately, reports say inconclusive until matched cohorts exist, and no acceptance criterion contains a savings percentage.
- **REQ-185** — An armed Stop-gate marker binds the realpath of the delivery board chosen at arm time; while bound, the hook reads only that board with no newest-wins fallback, a missing or changed binding allows with a remedy and never selects another board, and a legacy unbound marker refuses at most once per turn and never after the resync window.
- **REQ-186** — `stop-gate-arm.cjs disarm` removes only the caller's own marker, and a two-armed-session fixture plus the installed copied Claude hook bundle prove that each session decides from its own board, verified at a human checkpoint.
- **REQ-187** — The provenance record carries the owning checkout, and the doctor reports another checkout's dogfood cache as foreign without an error exit, while a release cache that matches no tag stays an error.
- **REQ-188** — Dogfood installs default to a dedicated per-checkout runtime home, an explicit home still wins, and a dogfood source aimed at the shared default Codex home is refused.
- **REQ-189** — The codex-decompose-host native-child lease test, the session-handoff successor race and the dispatch-boundary cross-process reservation use injected clocks or explicit barriers, pass 50 consecutive runs, and still fail when their guard is removed.
- **REQ-190** — `usage-report` counts Codex host-stream `turn.completed.usage` records as summed per-session usage, counts a thread once across stream and rollout schemas, and never fabricates a timestamp, model or effort.
- **REQ-191** — A planning-tree writer lease bound to owner, base revision and a monotonic fencing token is held by both decompose hosts from launch to seal; a second writer is refused before launch, a fenced or foreign-edited seal is refused with path and writer evidence, and crash recovery is explicit and bounded.
- **REQ-192** — A completed researcher, planner or checker whose host timed out or died is recovered into its one original receipt from the durable reservation, authenticated transcripts and launch-time artifact snapshot without relaunch; missing, incomplete, altered or still-live evidence refuses, and no receipt is synthesized.
- **REQ-193** — Codex decomposition can run detached with a record the existing `deliver-dispatch.cjs wait` blocks on unchanged, and parent wait and child model usage are attributed separately and reported inconclusive until matched cohorts exist.
- **REQ-194** — An advisory, shadow-only run/phase admission ledger on `capacity-lease.cjs` reserves launches atomically against a constructor budget, always admits verification and checkpoint capacity, reports unknown quota instead of a percentage, and adds no config key or launch wiring.
- **REQ-195** — A Claude drift-check verdict rejected as fresh with moved findings gets exactly one repair dispatch in the same round with the validation error as data; a second invalid result refuses with both errors and both dispatch ids.
- **REQ-196** — The capture scrubber replaces Codex account identifiers with stable placeholders before session-id replacement, live captures run in a git-initialised scratch directory, and the fixture scan rejects any leaked account id without rewriting committed fixtures.

## Phases

### Phase 20: Autonomy of the drive-to-green loop

**Requirements**: REQ-01, REQ-02, REQ-03, REQ-04, REQ-05

The night-survival core. REQ-01 and REQ-02 are one unit — a signature without a
verdict is telemetry, a verdict without a signature is unreachable. REQ-03 rides
with them because a flake charged as an attempt is the fastest way to burn a
budget on someone else's instability. REQ-04 and REQ-05 are independent and
cheap.

### Phase 21: Verdicts a human would have made anyway

**Requirements**: REQ-06, REQ-07

Deferred deliberately. REQ-07 is the largest value in the programme and the only
item that can be WRONG about correct work, so it ships as a report and earns its
blocking status with evidence. REQ-06 needs phase 20 first: pre-authorization is
only worth having once the night reliably reaches morning.

### Phase 22: Close what phase 20 left open

**Requirements**: REQ-08, REQ-09, REQ-10, REQ-11, REQ-12

Repair debt surfaced BY delivering phase 20 — five defects the run found in
code phase 20 touched or stood next to, all recorded in
`.planning/backlog/phase-20-followups.md` and re-verified against the merged
epic before being planned. Sequenced BEFORE phase 21 despite the higher number:
21 ships a judgement (REQ-07) that must not be built on a harness which cannot
fail a test, nor on a park message that states its own opposite.

Two of the five are worse than they were reported. The renderer contradiction
(REQ-08) is a rule stated backwards to the one person who has to act on it. And
the harness (REQ-12) does not merely have vacuous tests: `test(name, fn)` calls
`fn()` inside a `try`, so ANY asynchronous body reports green before its
assertions run — proven with two async tests asserting `1 === 2`, both of which
print a tick. Today that hides exactly two cases, and both pass once made to run;
the value is closing the class before the next async test is written.

### Phase 23: The board tells the truth about itself

**Requirements**: REQ-13, REQ-14

Housekeeping with one real defect in it. The conveyor's own board has been
lying in two directions, and both were measured rather than suspected.

The front cannot see "dispatched", so it re-offers work already in flight —
five times in a single session, across BOTH owners, every one verified live
before being reported. That is not an occasional annoyance: the documented
protocol says "post the guard and do NOT wait", so the front is wrong by
construction on every healthy run, and the stop gate's blocks stop meaning
anything. A gate whose blocks are usually false gets switched off, which this
repository has done twice already.

The backlog lies the other way: six of its seven phase-20 entries describe
defects that phases 21 and 22 fixed. A reader trusting it would re-do finished
work — and the entry claiming this repository has no CI is now read by a
repository that gained CI two releases ago.

### Phase 24: The conveyor stops interrupting itself

**Requirements**: REQ-15, REQ-16, REQ-17, REQ-18, REQ-19, REQ-20, REQ-21, REQ-22, REQ-23, REQ-24, REQ-25

Decomposed from ADR-002. Phases 20–23 added the mechanisms a night needs; a
full read of the result found that the interruptions left are mechanisms
DISAGREEING about one fact, or deciding from the wrong datum. Three stores
expire against a hash of the CI tallies, so every finished check lifts a
guard's dispatch and every retarget lifts a human's park (REQ-15). The stop
gate blocks once per turn where a cascade needs once per round, and reads
journal events of any age (REQ-16). The guard says `wait-parent`, the front
says `finalize`, and the waiter refuses to wait (REQ-18). Three hand-written
check-state lists let `ACTION_REQUIRED` and `STARTUP_FAILURE` read as green
(REQ-17), no checks at all is green (REQ-20), and a conform verdict outlives
the diff it judged (REQ-19). `plan_defect` fires on three sequentially FIXED
failures because the "no green" clause exists only in a comment (REQ-22).

Everything crossing `sentinel.cjs`/`front.cjs` lands as one stacked chain —
those two files are the seam every finding touches; the stores, the stop gate
and the CI waiter land beside it. Every ticket carries a unit test that fails
on the current code.

Found while delivering this phase (REQ-25, T-24-11): `state-sync.cjs` writes
`delivery-front.json` WITHOUT the dispatch overlay that `front.cjs` and
`dispatch-record.cjs` apply, so every resync while agents hold tickets turns
the board back into `execute: …, finalize: …` until the next `mark` rewrites it
— measured on the first wave of this very phase, with four tickets out.

### Phase 25: The conveyor follows the models it runs on

**Requirements**: REQ-26, REQ-27, REQ-28, REQ-40, REQ-41, REQ-42, REQ-45

Decomposed from ADR-003. Three things moved under the conveyor within a
fortnight — Claude Code's aliases (Opus 5 at 2.1.219, Fable 5.1 at 2.1.255, the
Agent tool accepting full ids), Codex's `gpt-6-astra`, gsd-core 1.13.0 — and the
repository records none of them: the host setup pins Claude Code 2.1.200 and
gsd-core 1.7.0, the Codex generator bakes `gpt-5.6-terra` into all seven agents
over the user's newer default, and four documents state a tool constraint that
no longer exists. The pins ticket runs now; the two prose/generator tickets
wait for phase 24's epic, because they edit files phase 24 owns.

T-25-04 was added on 2026-09-07 from ADR-005, after the releases made the
ladder's own justification stale: `fable` was chosen for the judges because
"the 1M window is what distinguishes their work", and Sonnet 5 now has that
window natively while Anthropic positions Fable 5.1 as the step AFTER Opus 5 at
higher effort falls short. The decision taken was to raise the floor to `opus`,
express depth as effort, and make `fable` something the conveyor earns.

### Phase 26: Positive evidence before a mutation

**Requirements**: REQ-29, REQ-30, REQ-31, REQ-32, REQ-33, REQ-34, REQ-35, REQ-36, REQ-37, REQ-38, REQ-39

Decomposed from ADR-004, the external audit of 2026-09-07. Eleven of its
twenty-eight findings were already phase 24's and were folded into its unstarted
tickets; the seventeen left share one shape — a mutation that proceeds on the
ABSENCE of a signal where it needs the PRESENCE of one: a glob stump owning the
wrong files and base-merge overwriting a ticket's own change on that basis, a
corrupt config defaulting to auto-merge, a failed epic comparison reading as
landed, gc deleting a committed-but-unpushed worktree, a stale lock holder
removing its successor's lock, an installer writing invalid TOML, tuning
deleting a project's skills, Jira labels colliding across repositories,
workflow input errors returning an empty success, and "left behind" decided by
phase arithmetic. Six tickets touch nothing phases 24/25 own and run at once;
five wait for phase 24's epic as one chain.

### Phase 27: The conveyor measures its own state

**Requirements**: REQ-46, REQ-47, REQ-48, REQ-49, REQ-50, REQ-51, REQ-52, REQ-53

Decomposed from ADR-006, which extends ADR-004's principle from the work the
conveyor JUDGES to the records it keeps ABOUT ITSELF. Every item was found by
running the conveyor, most of them more than once and several by its own
reviewers correcting the orchestrator: a branch name read instead of a ticket
status, a sha instead of a tree, an intent instead of an application, a count
instead of a set, a list of homes instead of a sweep. Eight tickets, and the
order is load-bearing rather than a preference — T-27-01 first because this
phase's own delivery runs under the cap it fixes, T-27-02 second because every
later ticket pays the re-review cost it removes, T-27-08 last because it sweeps
files the earlier tickets touch. Six of the eight are one chain, and the reason
is Gate 2's contested-path rule rather than a preference: `deliver.md` is touched
by five of them, `front.cjs` by three and `pipeline-config.cjs` by two, while a
cascade gives a child only its PRIMARY parent's work — the diamond-child gap
ADR-006 parks — so a single-parent spine is what keeps the last ticket's base
complete. T-27-02 and T-27-07 share no file with that chain and run as their own
roots beside T-27-01, which puts the phase's largest saving in the first wave.

### Phase 28: A mechanism nobody connected is not a mechanism

**Requirements**: REQ-54, REQ-55, REQ-56, REQ-57, REQ-58, REQ-59, REQ-60, REQ-61

Decomposed from ADR-007, which extends ADR-006 one layer inward: from facts the
conveyor asserts without measuring, to mechanisms it builds and never wires.
Three families. ADR-006's own closing shape returns twice — `repeat` unreachable
when signatures alternate, and two guards counted as one agent, the second
introduced BY phase 27's fix and turning the cap's error direction from
under-dispatch to over-dispatch. Nine readers with no writers, the headline
being phase 27's own D2, which shipped complete and inert because a deferral
addressed to a phase was nobody's `files_modified` line. And the installed Codex
bundle predating three phases entirely, with `AGENT_CARDINALITY` absent from the
`front.cjs` the Codex skill actually executes. Eight tickets: T-28-01 first
because its error direction is over-dispatch and the phase is dispatched under
it, T-28-02 second because it governs how this phase's own repair rounds
escalate; T-28-04 and T-28-05 are one family and gate the bundle regeneration
that follows the phase. Five run as roots — the contested-path rule forces only
two short chains, not phase 27's spine.

### Phase 29: The tracker is a projection, and a projection is driven

**Requirements**: REQ-62, REQ-63, REQ-64, REQ-65, REQ-66, REQ-67, REQ-68

Decomposed from ADR-008, which turns `delivery-rules` §11 from a rule about
DIRECTION into a rule about MAINTENANCE. §11 settled who wins in a disagreement
between Jira and the plans; it never said whether the projection is kept
current, and measured rather than recalled, it is not: zero tracker calls exist
anywhere in `scripts/` or `workflows/`, and the tracker is touched at exactly
one moment — decompose's Step 5 — after which the conveyor never speaks to it
again. So this phase does not fix an oversight; it REVERSES a default that two
files state deliberately, which is why the empty map that means "off" is the
default and why nothing here may block a merge. Everything hard is already
solved: `state-sync` has journalled an owned, append-only `status_change` with
`from`/`to`/`ts` since long before anyone wanted a consumer, and this project
alone holds 205 of them. What is missing is a consumer, a map, and one honest
account of who is allowed to fail. Seven tickets, two roots, depth six. The
spine is forced by data rather than by preference — the planner needs both the
map and the store, and a diamond child would get only its primary parent's work,
which is the gap ADR-006 parks. The two roots are the ones that genuinely owe
nothing: T-29-01, the negative pin, deliberately FIRST so it is already red for
whoever writes the acting half, and T-29-02, the config knob. Then
T-29-03..T-29-05 build one script in three passes (store, planner, recorder),
sharing a file and therefore ordered; T-29-06 is the only checkpoint in the
phase, because it is the first instruction in this repository that tells an
agent to write to an external system; T-29-07 is last because it pins what the
others built. The uncomfortable fact is stated in the ADR rather than discovered
later: `pipeline.jira.enabled: false` here and all 69 tickets carry a null key,
so this repository ships a mechanism it cannot run, and the witnessed mutation
is owed by the proving ground.

### Phase 30: A ticket you cannot reach is not deliverable

**Requirements**: REQ-76, REQ-77, REQ-78, REQ-79, REQ-80, REQ-81, REQ-82, REQ-83, REQ-84, REQ-104

Decomposed from ADR-010. Today a ticket whose files live in a sibling
repository with no configured checkout is a dead end with a good error message:
`state-sync.cjs:1034` says exactly what is missing and the tickets stay
visible, blocked and nobody's. This makes the checkout something the conveyor
RESOLVES rather than a precondition the operator satisfies by hand — but
cloning is the LAST step, not the first. A repository the operator already has
is one with its own branches and stashes; a second copy beside it is two
checkouts that diverge with the work in only one. So the order is configured →
discovered by ORIGIN (never by directory name, over declared roots only) →
asked, with an unattended run taking the parked branch because silence is not
consent to write into somebody's filesystem. Two decisions come from
measurements taken while writing the ADR: the clone protocol follows the
PROJECT's origin rather than the `gh` CLI's preference, because on this very
host they disagree (gh says https, origin is ssh); and the clone is FULL, no
depth and no single-branch, because `graph-dir.cjs:104` resolves every base
through `refs/remotes/origin/<base>` and falls back to the bare name silently —
the false success this repository has already been bitten by. The destination
obeys the nesting rule `pipeline-config.cjs:575-585` already enforces, checked
against the resolved path, because a checkout inside the project takes GSD's
project resolution with it. Eight tickets, plus one that rides at the HEAD of the
phase and belongs to none of ADR-010's decisions: T-30-01 delivers ADR-006's
2026-09-10 amendment — *where a claim can be checked, check it and name what you
ran; a hypothesis is for what cannot be measured yet* — into
`delivery-rules/SKILL.md` as rule zero on both lists, into all seven
`references/*.md`, into the three Workflow prompt builders (which bypass every
skill document, and which need three DIFFERENT edits because only
`executors.mjs` has a `rulesHint` default at all), behind a `source-contract`
sweep so dropping it from one file names that file, and as one new arch-review
criterion: a claim about an existing mechanism with no command named is a
`violation`. It rides here because it is cross-cutting and blocks nothing, and
it is delivered by the conveyor rather than hand-edited because a rule about
verification that arrived unverified would be its own counter-example. Nine
ADR-010 tickets plus T-30-10, which repairs the sentinel's observed branch identity;
the phase cannot start until phase 29's epic lands, and it
contests less than phase 31 does.

### Phase 31: Not every ticket is available work

**Requirements**: REQ-69, REQ-70, REQ-71, REQ-72, REQ-73, REQ-74, REQ-75

Decomposed from ADR-009, which answers two operator rules that are one subject
from two sides — what evidence entitles a ticket to be taken into work. One is
about who HOLDS it (only To Do and unassigned; anything else by direct
instruction), the other about who DESIGNED it (an externally prepared ticket
goes through investigate from a cold start). Most of the machinery already
exists and was found rather than invented: `front.cjs:761` is the single line
where a ticket is taken into work, the four durable stores are one debugged
park pattern, `status` and `assignee` both arrive free in `getJiraIssue`'s
default field set, and provenance needs no tracker call at all — a ticket is
ours iff a Gate-2-accepted plan stands behind it. So the second rule is not a
missing feature but a shortcut to delete: `deliver.md:810-816` offers to
manufacture a PLAN.md out of a Jira description, deriving `files_modified` and
`depends_on` "from the content" — the two fields every parallel-safety
guarantee in this system is computed from, and the one path by which unexamined
work reaches a worktree. T-30-01 goes FIRST because it closes that hole and
depends on nothing. The gate's failure direction is deliberately the OPPOSITE
of ADR-008's: a tracker error must never block a merge, but it must block a
start, because an unanswered question is not a yes. The phase cannot begin
until phase 29's epic lands — it edits `pipeline-config.cjs`, `front.cjs` and
`deliver.md`, all of which phase 29 tickets own. It also runs AFTER phase 30
rather than before it, and the reason is an argument rather than a preference:
a ticket that passes this eligibility gate but has no local checkout is parked
either way, so the gate cannot be exercised until reachability is solved.

### Phase 32: Measure usage and make the backlog actionable

**Status**: initial tooling slice in progress (ADR-011)
**Requirements**: REQ-85, REQ-86, REQ-87, REQ-88, REQ-89

Waves 0–1 of [ADR-011-ROLLOUT](architecture/ADR-011-ROLLOUT.md): establish a
prospective baseline and current-source backlog inventory, then reconcile actual
routing and make reviewer/advisor policy observable. Preserve existing model
floors. Read-only baseline collection may precede phase 31; shared source edits
follow existing phase ownership and landing. OPT-01–05 are decomposition inputs,
not executable tickets. The phase exits with coverage and unknowns reported,
not with an invented subscription-savings percentage.

### Phase 33: Reduce orchestration context and transfer sessions safely

**Status**: planned (ADR-011)
**Requirements**: REQ-90, REQ-91, REQ-92
**Plans:** 9 plans

Plans (serialized T-33-01 through T-33-09):

- [ ] 33-01-PLAN.md — Durable CI/review transition delivery
- [ ] 33-02-PLAN.md — Validated bounded executor evidence
- [ ] 33-03-PLAN.md — Complete repair and drift artifacts
- [ ] 33-04-PLAN.md — Architecture, sentinel and integration judgments
- [ ] 33-05-PLAN.md — Research and decomposition handbacks
- [ ] 33-06-PLAN.md — Targeted policy and backlog context
- [ ] 33-07-PLAN.md — Independent treatment measurement
- [ ] 33-08-PLAN.md — Fenced checkpoint and manual resume
- [ ] 33-09-PLAN.md — Recommendations and unproven-automation refusal

Waves 2–3 of [ADR-011-ROLLOUT](architecture/ADR-011-ROLLOUT.md), after phase 32:
OPT-06–08 move unchanged observations into deterministic waiting, extend bounded
artifact outputs and implement recoverable context handoff. Checkpoint/manual
resume precedes automatic rotation. Each treatment is evaluated separately;
Workflow and mandatory quality gates remain. Unsupported automatic transfer
stays in recommendation mode rather than interrupting a live session.

### Phase 34: Improve convergence and tune from measured outcomes

**Status**: complete (ADR-011)
**Requirements**: REQ-93, REQ-94, REQ-95, REQ-96, REQ-97

**Plans:** 5 plans

Plans (serialized T-34-01 through T-34-05):

- [x] 34-01-PLAN.md — Review progress and resource budgets
- [x] 34-02-PLAN.md — Capability-aware model-axis escalation
- [x] 34-03-PLAN.md — Proven verdict carry
- [x] 34-04-PLAN.md — Account-scoped capacity leases
- [x] 34-05-PLAN.md — Versioned optimization evidence and backlog intake

Waves 4–5 of [ADR-011-ROLLOUT](architecture/ADR-011-ROLLOUT.md), after phase 33:
OPT-09–13 add review-aware progress, evidenced model-axis escalation, verified
manual-merge carry, shared participating-agent admission and experiment reports.
Apply one behavioral treatment at a time and retain failed/interrupted runs in
accounting. Quality regressions roll back the affected treatment and create a
linked backlog item. Model-floor changes require a separate ADR amendment.

### Phase 35: Close the GSD and Shipyard workflow loop

**Status**: planned (ADR-013)
**Requirements**: REQ-98, REQ-99, REQ-100, REQ-101, REQ-102, REQ-103

Shipyard remains the execution authority while publishing a deterministic native
GSD read model. The phase adds the projection generator, evidence-based phase
artifacts, lifecycle gates, cross-runtime packaging, and a reviewed bootstrap of
this repository's missing GSD state. It must not rewrite historical integration
findings or turn a merged ticket count into a false phase pass.

### Phase 36: Enforce the runtime model ladder

**Status**: planned (ADR-014)
**Requirements**: REQ-105, REQ-106, REQ-107, REQ-108, REQ-109, REQ-110

Implement [ADR-014](architecture/ADR-014-mandatory-runtime-model-ladder.md):
one canonical role/escalation policy, Codex concrete model palette, Claude
adapter preservation, mandatory launch enforcement, evidence-backed repair and
judgement escalation, and complete application telemetry. Deliver in dependency
order so the resolver exists before generators and callers consume it; the
existing Claude palette is a read-only compatibility surface.

### Phase 37: Run the autonomous dual-runtime control plane

**Status**: implementation merged; runtime delivery follow-up planned (ADR-015)
**Requirements**: REQ-111, REQ-112, REQ-113, REQ-114, REQ-115, REQ-116, REQ-117, REQ-118, REQ-119, REQ-120

Prepare and implement the shared run controller, scoped durable state,
provider-pure Claude and Codex adapters, live proving-ground coverage, graph
reachability refresh, deterministic continuation, and usage/effectiveness
observability. The original implementation landed in PR #186. A subsequent
review found that the model IDs and production delivery hosts still need to be
connected; those corrections remain open and are tracked separately in Phase 38.

### Phase 38: Restore the native model ladder in delivery

**Status**: in progress (ADR-014, ADR-015)
**Requirements**: REQ-106, REQ-107, REQ-113, REQ-114, REQ-115, REQ-116, REQ-120, REQ-121, REQ-122, REQ-123, REQ-124

Correct the runtime model identifiers and connect both providers' production
delivery hosts. Prove model, effort, and typed GSD agent application from
session-bound native evidence; keep worker commits and plugin-reference reads
inside trusted host boundaries. Route commands through provider-pure hosts,
detect subscription authentication through the native CLIs, and keep rollout
independent per provider. Preserve the Luna/max Codex baseline, effort tiers,
promotion signals, and historical receipts.

### Phase 39: Remove conveyor session friction

**Status**: planned (ADR-016)
**Requirements**: REQ-125, REQ-126, REQ-127, REQ-128, REQ-129, REQ-130, REQ-131, REQ-132, REQ-133, REQ-134, REQ-135

Implement [ADR-016](architecture/ADR-016-conveyor-session-friction.md): make host
refusals explainable, bootstrap a minimal GSD project from an ADR, arm the stop
gate only from deliver, route research through investigate, validate ADRs at
Gate 1, plan Jira export deterministically, keep ordering out of depends_on,
skip the UI gate on an explicit ADR marker, warn on untracked planning, clarify
gsd-tune, and bound research handbacks at launch.

### Phase 40: Build delivery seams and clean target-project PRs

**Status**: planned (ADR-017)
**Requirements**: REQ-136, REQ-137, REQ-138, REQ-139, REQ-140, REQ-141, REQ-142, REQ-143, REQ-144, REQ-145, REQ-146, REQ-147, REQ-148, REQ-149, REQ-150

Implement [ADR-017](architecture/ADR-017-delivery-seams-and-pr-hygiene.md): capture
boundary fixtures from real producers, give deliver one deterministic dispatch
entry point with an in-flight record and wait, establish sentinel preconditions,
gate releases on a live round, repair the Codex investigate and decompose loops,
support a provenance-stamped dogfood mode, and keep conveyor internals out of
target-project PRs.

### Phase 41: Reduce pipeline subscription overhead

**Status**: eight ticket plans (T-41-01–08) are materialized locally; structural checks, Gate 2, GSD projections and final independent plan checker pass. Final integration uses the standard post-merge epic gate; see [planning result](phases/41-reduce-pipeline-subscription-overhead/PLANNING-RESULT.md).
**Goal**: reduce avoidable context processing and repeated model work while preserving verified outcomes.
**Depends on**: Phase 39
**Requirements**: REQ-151, REQ-152, REQ-153, REQ-154, REQ-155, REQ-156, REQ-157
**Acceptance**: P41-A–F in [phase context](phases/41-reduce-pipeline-subscription-overhead/CONTEXT.md)
**Delivery order**: after phase 39 release, before phase 40

Use the 2026-09-25 Claude-session measurements to reduce oversized parent
context, false stop-hook wakeups and repeat execution after finalization
failures. Preserve the agreed local GSD projection fingerprints and orchestrator
compaction work. Verify installed T-39-03/T-39-17 behavior, measure complete
launch inputs and end-to-end outcomes, and retain independent review and model
policy. Reconcile shared-file ownership with phase 40 before materializing
tickets; do not repeat its provenance/schema work or phase 39 packet fixes.

### Phase 42: Resume trusted finalization without executor replay

**Status**: one ticket plan (T-42-01), split from T-41-04 on 2026-09-25 by operator decision; plan text inherited from the checker-approved phase-41 plan.
**Goal**: completed executor work survives finalization failure and resumes through an authenticated candidate without a second executor launch.
**Depends on**: Phase 41
**Requirements**: REQ-158
**Delivery order**: after phase 41, before phase 40

The OS-sandboxed trusted verification runner needs a host where real sandbox denial tests run; a sandboxed executor cannot exercise them.

### Phase 43: Target-project delivery at scale

**Status**: planned (ADR-020)
**Requirements**: REQ-159, REQ-160, REQ-161, REQ-162, REQ-163, REQ-164, REQ-165, REQ-166, REQ-167, REQ-168, REQ-169, REQ-170, REQ-171, REQ-172, REQ-173, REQ-174, REQ-175
**Depends on**: Phase 41 (released); per-ticket cross-phase dependencies on phases 40 and 42
**Delivery order**: in parallel with phases 40 and 42 as tickets become ready (user decision 2026-09-26)

Implement [ADR-020](architecture/ADR-020-target-project-delivery-at-scale.md) from
[INV-007](investigations/INV-007-target-project-scale/): host-side verification and a
receipt-gated merge, verdict carry across sibling base-merges, review/merge checkpoints,
repository-declared comment markers, Jira binding by key, declared remedy workflows, a shared
scratch set, and the point fixes found on the pdffiller proving ground.

### Phase 44: Optimize subscription efficiency per runtime

**Status**: delivered (first pass, T-44-01..08, #342, released in 0.68.0). The second-pass items P44-B, P44-C, P44-E and P44-F moved to phase 45 (workstream C) on 2026-09-28
**Goal**: reduce avoidable subscription consumption per verified completion on Claude Code and Codex through provider-specific observation, exact-input reuse, required-instruction coverage, measured rotation advice, research fact indexing, typed checkpoint reasons, and separately gated effort experiments.
**Depends on**: Phases 40, 41 and 42 (merged)
**Requirements**: REQ-176, REQ-177, REQ-178, REQ-179, REQ-180, REQ-181, REQ-182, REQ-183, REQ-184

Implement the first pass of [ADR-021](architecture/ADR-021-subscription-efficiency-per-runtime.md) from
[INV-009](investigations/INV-009-runtime-subscription-efficiency/): passive quota observation from the
transcripts the hosts already save plus a reversible Claude statusline wrapper, comparable rotation
advice with shadow decisions, and a versioned effort-experiment protocol. No production model-policy
change, experiment or provider scheduler is activated.

### Phase 45: Close residual pipeline efficiency gaps

**Status**: INV-008 closed with ADR-023 (plus ADR-021 for C1–C4 and ADR-022 for review timing); typed decomposition pending
**Goal**: correct armed Stop-gate session/board ownership, make stacked delivery reliable on target projects, and remove repeated planning-role launches and routine delivery model work left outside phase 44, with native receipts and independent gates intact.
**Depends on**: package-specific — S1 uses phase-39 arming and phase-41 scoped-run contracts; R packages build on the phase-40 delivery seams and ADR-020 (phase 43); C packages are planned after the phase-43 epic merges (ADR-021); P/D packages use phase-40/42/44 contracts where their own work packages require them.
**Requirements**: REQ-185, REQ-186, REQ-187, REQ-188, REQ-189, REQ-190, REQ-191, REQ-192, REQ-193, REQ-194, REQ-195, REQ-196 (first pass); the remaining phase-local packages (R1–R8 and R10–R18 parts, P3, P5, D1–D4, D6, C1–C4) get global IDs in the second pass
**Plans**: 15 plans (14 first-pass implementation plans plus release preparation 45-15); see [phase context](phases/45-close-residual-pipeline-efficiency-gaps/CONTEXT.md), [work packages](phases/45-close-residual-pipeline-efficiency-gaps/WORK-PACKAGES.md) and the [phase-40 delivery findings](investigations/INV-008-residual-pipeline-efficiency/intake/phase40-delivery-findings.md)

First-pass plans (correctness-first under ADR-023; no file overlaps any phase-43 `files_modified`):

- [ ] 45-01-PLAN.md — S1 armed Stop gate binds its board, legacy bound, disarm, installed hook (high risk, human checkpoint)
- [ ] 45-02-PLAN.md — R16 doctor reports a foreign dogfood cache as foreign
- [ ] 45-03-PLAN.md — R16 dedicated dogfood runtime home by default
- [ ] 45-04-PLAN.md — R9 codex-decompose-host lease clock and heartbeat
- [ ] 45-05-PLAN.md — R9 session-handoff and dispatch-boundary barriers
- [ ] 45-06-PLAN.md — R13/N48 usage-report counts turn.completed.usage
- [ ] 45-07-PLAN.md — P1 planning writer lease module
- [ ] 45-08-PLAN.md — P1 lease held by both decompose hosts
- [ ] 45-09-PLAN.md — P2 Codex judgment-role recovery (high risk, human checkpoint)
- [ ] 45-10-PLAN.md — P2 Claude judgment-role recovery (high risk, human checkpoint)
- [ ] 45-11-PLAN.md — P4 detached Codex decomposition with a blocking wait
- [ ] 45-12-PLAN.md — D5 advisory admission ledger
- [ ] 45-13-PLAN.md — R6 one bounded drift-check repair
- [ ] 45-14-PLAN.md — R8 capture scrubber for account ids
- [ ] 45-15-PLAN.md — Package the first-pass release after all 14 implementation tickets merge

S1 is a separate high-risk correctness fix with its own ticket and human checkpoint. This is a queued scope, not an executable ticket graph or approval to activate model-policy experiments.

REQ-193 has an approved first-pass contribution here; its full completion belongs to queued Phase 47 after phase-43 caller ownership clears. Retain its unchecked status until production caller attribution is verified.

### Phase 46: Refresh the native runtime model ladder

**Status**: planned; accepted ADR-024 and authenticated INV-011 Gate 1; no executable plans
**Goal**: adopt the operator-selected GPT-6.1 Sol and pinned Sonnet 5.5 native role matrix with verified application, coherent generated roles, preserved historical evidence and reviewable installation provenance.
**Requirements**: P46-A, P46-B, P46-C, P46-D, P46-E (phase-local requirements mapped to ADR-024 decision bullets)
**Depends on**: no blanket phase-43/45 completion dependency; exact file ownership and any necessary cross-phase dependencies must be established by authenticated decomposition
**Plans**: 0; authenticated decomposition from accepted [ADR-024](architecture/ADR-024-model-ladder-refresh.md) and [INV-011](investigations/INV-011-model-ladder-refresh/PROBLEM.md)

- **P46-A** — exact Codex native ladder and pinned model identity.
- **P46-B** — exact Claude native ladder and supported model/effort application.
- **P46-C** — coherent policy/adapters/generated roles, exact observed application and historical receipt integrity.
- **P46-D** — isolated installation provenance, documented migration and rollback; existing D6 outer coordination activation deferred.
- **P46-E** — scoped regression evidence and independent review without unmeasured quota claims or duplicate experiment infrastructure.

Native-role policy changes are authorized for investigation and implementation after their gates. Preserve active phase-43/45 work. Outer coordination activation stays with its existing ADR-023 D6 owner seam.


<!-- shipyard:gsd-sync:begin -->
## Shipyard synchronization (generated)

- Source fingerprint: `a0789f7d47e74f92b21418d4f378b48cbc9736bd1f09c24002fdfee8e07fa043`
- Plans merged: 405/405
- Phases verified: 12/34
- Current phase: 20

| Phase | Plans | Merged | Verification |
|---|---:|---:|---|
| 20 — Autonomy of the drive-to-green loop | 6 | 6 | pending |
| 21 — Verdicts a human would have made anyway | 5 | 5 | pending |
| 22 — Close what phase 20 left open | 5 | 5 | pending |
| 23 — The board tells the truth about itself | 3 | 3 | pending |
| 24 — The conveyor stops interrupting itself | 11 | 11 | gaps_found |
| 25 — The conveyor follows the models it runs on | 6 | 6 | passed |
| 26 — Positive evidence before a mutation | 15 | 15 | gaps_found |
| 27 — The conveyor measures its own state | 9 | 9 | gaps_found |
| 28 — A mechanism nobody connected is not a mechanism | 9 | 9 | gaps_found |
| 29 — The tracker is a projection, and a projection is driven | 8 | 8 | passed |
| 30 — A ticket you cannot reach is not deliverable | 10 | 10 | passed |
| 31 — Not every ticket is available work | 7 | 7 | passed |
| 32 — Measure usage and make the backlog actionable | 7 | 7 | passed |
| 33 — Reduce orchestration context and transfer sessions safely | 9 | 9 | passed |
| 34 — Improve convergence and tune from measured outcomes | 5 | 5 | passed |
| 35 — Close the GSD and Shipyard workflow loop | 3 | 3 | passed |
| 36 — Enforce the runtime model ladder | 12 | 12 | passed |
| 37 — Run the autonomous dual-runtime control plane | 8 | 8 | pending |
| 38 — Restore the native model ladder in delivery | 8 | 8 | passed |
| 39 — Remove conveyor session friction | 17 | 17 | gaps_found |
| 40 — Build delivery seams and clean target-project PRs | 27 | 27 | pending |
| 41 — Reduce pipeline subscription overhead | 9 | 9 | gaps_found |
| 42 — Resume trusted finalization without executor replay | 3 | 3 | gaps_found |
| 43 — Target-project delivery at scale | 19 | 19 | pending |
| 44 — Optimize subscription efficiency per runtime | 8 | 8 | pending |
| 45 — Close residual pipeline efficiency gaps | 18 | 18 | gaps_found |
| 46 — Refresh the native runtime model ladder | 6 | 6 | gaps_found |
| 47 — Complete deferred decomposition wait attribution | 0 | 0 | pending |
| 50 — Make launch and upgrade reliable | 29 | 29 | pending |
| 54 — Let an operator grant one more code-review round | 15 | 15 | pending |
| 58 — Cover every epic with review and repair it unattended | 62 | 62 | pending |
| 59 — Sandbox opt-in and unattended delivery defects | 14 | 14 | passed |
| 60 — Unattended delivery without manual repair | 16 | 16 | passed |
| 61 — Criterion gate in phase review and secret handling | 16 | 16 | pending |

<!-- shipyard:gsd-sync:end -->

### Phase 47: Complete deferred decomposition wait attribution

**Status**: queued; no executable plans or implementation authorized by this entry
**Goal**: close the production-caller portion of REQ-193 deferred by phase 45 CONTEXT.md D-01, with real parent wait and child model attribution and unchanged receipt/review quality gates.
**Requirements**: REQ-193 (full completion ownership; phase 45 contributes the approved first-pass host mechanism)
**Depends on**: phase 43 caller ownership cleared and phase 45 source merged; establish exact ticket dependencies during decomposition
**Plans**: 0; plan against the then-current source before execution

Plans:

- [ ] TBD — integrate the actual decomposition parent with blocking wait and measured parent wait_poll evidence; verify both actor rows in a real detached run.

The original REQ-193 definition is unchanged and remains open until this phase verifies it. Phase-45 first-pass delivery and release preparation do not constitute full REQ-193 acceptance. Phase 46 already belongs to the independent native model-ladder workstream; this queued phase does not activate or alter that work.

### Phase 50: Make launch and upgrade reliable

**Status**: operator-approved scope from accepted ADR-030 (INV-017 Gate 1, 2026-10-15); authenticated decomposition in progress; no executable plans or accepted ticket graph yet
**Goal**: after install or upgrade an ordinary command works in an existing project on both runtimes with no manual `export`, no history cleanup and no knowledge of internal host commands, through one shared environment resolver, host-side preflight, automatic adoption of legacy provenance as historical/unverified, one subject contract and a hermetic installed-package acceptance core.
**Requirements**: REQ-197, REQ-198, REQ-199, REQ-200, REQ-201, REQ-202, REQ-203
**Depends on**: none declared; establish exact ticket dependencies during decomposition against the then-current source (`v0.72.2`)
**Plans**: 0; plan against the then-current source before execution

Plans:

- [ ] TBD — decomposed from ADR-030 decisions L-1…L-11 under the `fine` granularity and `--tdd`.

### Phase 54: Let an operator grant one more code-review round

**Status**: operator-approved scope from accepted ADR-035 (INV-021 Gate 1, 2026-11-02); decomposition in progress; no executable plans or accepted ticket graph yet
**Goal**: the phase code review can run a round beyond the third only on a head-bound record written by the operator, with one round per record and a total ceiling of 5, a delta-only extended round that never auto-repairs, derived consumption, absolute ceilings in seal and replay, visibility in the PR comment and the code-review status, named refusal hints, project-wide `report` wording, a one-time accepted reset through the reviewer reference edit, and the release `1.0.0-rc.3`, all on `epic/harness-simplification`.
**Requirements**: REQ-204, REQ-205, REQ-206, REQ-207, REQ-208, REQ-209, REQ-210, REQ-211, REQ-212
**Depends on**: none declared; establish exact ticket dependencies during decomposition against `epic/harness-simplification` at `749604b9` (1.0.0-rc.2)
**Plans**: 0; plan against the then-current source before execution

Plans:

- [ ] TBD — decomposed from ADR-035 decisions R-1…R-15 under the `fine` granularity and `--tdd`; first ticket is the S1/S4 spikes, last ticket is the `1.0.0-rc.5` version bump (rc.3 was released without this phase; rc.4 carries the arch-review base fix HS-48).

### Phase 58: Cover every epic with review and repair it unattended

**Status**: operator-approved scope from accepted ADR-040 (INV-025 Gate 1, 2026-12-22); decomposition in progress
**Goal**: the Claude grid runs on the 5.6 models and runtime prompts hold no history or contradictions; no epic becomes ready without a complete code review of its head; the final reviews run as one bounded batch; and repairs inside the phase's files and ADR decisions, shared CI causes and narrow scope gaps no longer stop an unattended run.
**Requirements**: REQ-235, REQ-236, REQ-237, REQ-238, REQ-239, REQ-240, REQ-241, REQ-242, REQ-243, REQ-244, REQ-245, REQ-246, REQ-247, REQ-248, REQ-249, REQ-250, REQ-251, REQ-252, REQ-253, REQ-254, REQ-255, REQ-256
**Depends on**: none declared; establish exact ticket dependencies during decomposition against `main` at `f6adb8543` (v1.3.0)
**Plans**: 0; plan against the then-current source before execution

Plans:

- [ ] TBD — decomposed from ADR-040 decisions R-1…R-22 under the `fine` granularity and `--tdd`; order: models and prompts, then reviews, then repairs and stops.

### Phase 59: Sandbox opt-in and unattended delivery defects

**Status**: operator-approved scope from accepted ADR-041 (INV-026 Gate 1, 2026-12-26); decomposition in progress
**Goal**: a repository can opt in to the sandbox access its verification needs; failed output is kept; a large review is not refused after the model ran; and the printed epic pull request command succeeds (base merge repair is deferred to a follow-up).
**Requirements**: REQ-257, REQ-258, REQ-259, REQ-260, REQ-261, REQ-262, REQ-263, REQ-264, REQ-265, REQ-267, REQ-268, REQ-269
**Depends on**: none declared; base `main` at `468adb688` (v1.4.0)
**Plans**: 13 plans; at most 15

Plans:

- [ ] 59-01-PLAN.md — keep the operator name out of public review text
- [ ] 59-02-PLAN.md — report code-quoted record ids without a record as unresolved
- [ ] 59-04-PLAN.md — print an epic pull request command that succeeds
- [ ] 59-05-PLAN.md — seal large code reviews that omit plan bodies
- [ ] 59-06-PLAN.md — add the per-repository sandbox grant config and resolver
- [ ] 59-07-PLAN.md — apply the sandbox grant to Claude executor launches
- [ ] 59-08-PLAN.md — apply the sandbox grant to Codex launches and prove outbound stays denied
- [ ] 59-09-PLAN.md — apply the sandbox grant to the host verification sandbox
- [ ] 59-10-PLAN.md — pin the grant in digests and records and document its reach
- [ ] 59-11-PLAN.md — keep the output of failed verification in private host files
- [ ] 59-12-PLAN.md — redact more secret shapes and build a bounded failure excerpt
- [ ] 59-13-PLAN.md — give the repair executor a labelled excerpt of the failed output
- [ ] 59-14-PLAN.md — record the operator acceptance run from a dogfood install

### Phase 60: Unattended delivery without manual repair

**Status**: operator-approved scope from accepted ADR-042 (INV-027 Gate 1, 2026-12-28), first of two phases (R-19)
**Goal**: cache-class verification passes on the host, a sandbox limit does not end a ticket, and delivery needs no manual git, publish or planning-state repair.
**Requirements**: REQ-270, REQ-271, REQ-272, REQ-273, REQ-274, REQ-275, REQ-276
**Depends on**: none declared; base `main` at `64b036844` (v1.5.0)
**Plans**: 15 plans

Plans:

- [ ] 60-01-PLAN.md — repair from the remote base tip and clear a stale auto-merge ref
- [ ] 60-02-PLAN.md — settle a base repair claim that published nothing
- [ ] 60-03-PLAN.md — let a run owner recover its own expired lease after verification
- [ ] 60-04-PLAN.md — raise the verification time limit to one hour
- [ ] 60-05-PLAN.md — add a writable worktree with protected paths to the verification sandbox
- [ ] 60-06-PLAN.md — let host verification write in the worktree around git data and dependencies
- [ ] 60-07-PLAN.md — give the legacy codex verifier the same write policy and pin the verifier environment
- [ ] 60-08-PLAN.md — tell claude executors which checks the host runs after them
- [ ] 60-09-PLAN.md — tell codex executors that a sandbox limit is not a blocked result
- [ ] 60-10-PLAN.md — publish a child whose parent was squash merged
- [ ] 60-11-PLAN.md — keep finished requirements and merged plan records in the planning projection
- [ ] 60-12-PLAN.md — keep recorded branch names when the graph is validated again
- [ ] 60-13-PLAN.md — let the codex plugin list cover a cold profile
- [ ] 60-15-PLAN.md — release abandoned repair claims from Sentinel, admission and restart
- [ ] 60-14-PLAN.md — release shipyard 1.6.0 with unattended delivery fixes

### Phase 61: Criterion gate in phase review and secret handling

**Status**: operator-approved scope from accepted ADR-042 (INV-027 Gate 1, 2026-12-28), second of two phases (R-19)
**Goal**: the final phase code review judges every acceptance criterion of every merged ticket and a criterion that is not met stops the epic, plans carry criteria traced to requirements, and the known secret-handling gaps are closed.
**Requirements**: REQ-277, REQ-278, REQ-279, REQ-280, REQ-281, REQ-282, REQ-283, REQ-284, REQ-285, REQ-286, REQ-287
**Depends on**: none declared; base `main` at `48dd58282` (v1.6.0)
**Plans**: 15 plans

Plans:
- [ ] 61-01-PLAN.md — write a checkable criterion into every repair plan
- [ ] 61-02-PLAN.md — record in the graph which phases get the criterion rules and bound their criteria lists
- [ ] 61-15-PLAN.md — state cited criteria in the validator test fixtures
- [ ] 61-03-PLAN.md — refuse plans without listed and traceable criteria
- [ ] 61-04-PLAN.md — judge listed criteria in the shared review normalizer
- [ ] 61-05-PLAN.md — replay and project sealed criterion verdicts and state the reviewer rules
- [ ] 61-06-PLAN.md — publish unmet and live-check criteria on the epic pull request
- [ ] 61-07-PLAN.md — require criterion verdicts from the final review on both runtimes
- [ ] 61-08-PLAN.md — narrow the epic integrator to behaviour that spans tickets
- [ ] 61-09-PLAN.md — redact the secret shapes still readable in failure excerpts
- [ ] 61-10-PLAN.md — deny the Claude file tools access to kept failure output
- [ ] 61-11-PLAN.md — deny kept failure output to every Codex launch
- [ ] 61-12-PLAN.md — refuse or record cloud-managed Codex policy on sandbox grants
- [ ] 61-13-PLAN.md — document grant refusals, kept output and the known sandbox limits
- [ ] 61-14-PLAN.md — release version 1.7.0 with the criterion gate and secret handling

### Phase 62: Runs survive changed heads, provider notices and verification admission

**Status**: operator-approved scope from accepted ADR-043 (INV-028 Gate 1, 2027-01-01), first of two phases (R-20)
**Goal**: a recovered provider notice, a removed comment, a moved base, a resolved or generated conflict and a near-miss verification command no longer stop an unattended run or discard finished work, and an informational checker verdict passes.
**Requirements**: REQ-288, REQ-289, REQ-290, REQ-291, REQ-292, REQ-293, REQ-294, REQ-295, REQ-296, REQ-297, REQ-298, REQ-299
**Depends on**: none declared; base `main` at `55d8c89ae` (v1.7.0)
**Plans**: to be planned
