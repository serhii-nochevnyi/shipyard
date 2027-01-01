# Requirements: shipyard

<!-- shipyard:gsd-sync generated; sync-version: 1; source fingerprint: a99a4d0dd18bcbad1af564d58863e3a32913f6bd2e6fc30370a315ea615b821a -->

**Defined:** 2026-09-10
**Core Value:** Keep delivery decisions truthful, resumable, and synchronized between the Shipyard conveyor and native GSD workflows.

## v1 Requirements

### Delivery and workflow integrity
- [ ] **REQ-01**: A failure is identified by a normalized SIGNATURE (error class + test/job id + file), not by an attempt counter, so the policy can tell progress from repetition.
- [ ] **REQ-02**: A ticket has a third terminal outcome besides green and human: `plan_defect`, reached mechanically from K distinct signatures without progress. It blocks the ticket and lets the cascade continue.
- [ ] **REQ-03**: A job that fails intermittently on an unchanged tree is a FLAKE: quarantined, and its attempts are not charged against the budget.
- [ ] **REQ-04**: The actionable front is ORDERED by unblocking power (descendants in the DAG) and CI length, so an unattended run does not narrow to one item.
- [ ] **REQ-05**: A fixer receives the prior attempts for its ticket (signature, hypothesis, outcome) as INPUT, so a fresh subagent cannot re-propose a fix that already failed, without polluting its context.
- [ ] **REQ-06**: Risk classes are pre-authorized at decomposition time, so a runtime interruption at 3am becomes a design-time decision. Anything not pre-authorized is deferred to the morning front rather than blocking.
- [ ] **REQ-07**: Degenerate green is detected on the diff (weakened assertion, skip, rewritten snapshot, raised timeout, `any`/`@ts-ignore`, swallowed catch, narrowed matcher) and REPORTED as a `gate_status:` trailer. Reporting first, blocking only once field data shows the false-positive rate.
- [ ] **REQ-08**: A park is described to the human by the STORE that owns it, so a new park kind cannot be rendered with another kind's lifting rule.
- [ ] **REQ-09**: A guard that rejects an unusable value checks the VALUE, not the shape of the argument list around it.
- [ ] **REQ-10**: Every script sharing the `--graph` spelling shares its parsing, including the refusal to swallow a following flag as the value.
- [ ] **REQ-11**: A lock is held from the instant it exists, so a writer still announcing itself is never mistaken for a dead one.
- [ ] **REQ-12**: A test that cannot fail is a defect: the harness must fail an asynchronous test that throws, rather than reporting it green.
- [ ] **REQ-13**: A ticket handed to an agent is VISIBLE as dispatched: the front reports it as waiting rather than offering it again, and the record expires by itself so a killed run cannot hide work from the next one.
- [ ] **REQ-14**: The backlog states what is true now. An entry describing a defect that has since been fixed is the same class of error the programme exists to remove: prose asserting a state the code does not have.
- [ ] **REQ-15**: A dispatch or escalation record is lifted only by a fact its OWNER moves: a guard's output for a dispatch, a human's fields for a park — never by CI tallies.
- [ ] **REQ-16**: The stop gate blocks every stop a cascade needs (one per round, under a cap), and never blocks a session for a run that has ended or for a dispatch that outlived a plausible launch.
- [ ] **REQ-17**: Check state has ONE vocabulary, read from gh's own `bucket`; anything unclassified is pending, never green.
- [ ] **REQ-18**: Every wait the guard imposes is a bucket the front reports and an owner the loop can dispatch: `waiting.parent` exists, and a moved base is a `base-merge` duty with a workflow flag.
- [ ] **REQ-19**: A gate verdict is bound to the head it judged; a trailer for a head that is no longer the PR's is absent for duty, merge and front alike.
- [ ] **REQ-20**: Merge verifies what the cache cannot know: no reported checks is not green, the merged head is pinned, the stack is the phase's own, children are retargeted from live PR data.
- [ ] **REQ-21**: Review feedback is the CURRENT state (comments since the last push, last verdict per reviewer), and `CHANGES_REQUESTED` with nothing to resolve belongs to a person, not to a fixer.
- [ ] **REQ-22**: `plan_defect` requires K distinct signatures with no green between them, `unknown` never counts, and the attempt counter survives the session.
- [ ] **REQ-23**: The CI waiter distinguishes a stalled pipeline from an unreachable `gh`, clears only the settled ticket's record, and sizes its window from the observed CI.
- [ ] **REQ-24**: Prose names only what the scripts implement: no instruction sanctions a wait, a bucket or an order of operations the code does not have.
- [ ] **REQ-25**: Every writer of `delivery-front.json` writes the SAME front: a resync must carry the dispatch overlay, so the board and the stop gate never read work in flight as actionable between one `mark` and the next.
- [x] **REQ-26**: The host setup and smokes pin the runtimes the conveyor is tested on: Claude Code with Fable 5.1/Opus 5 aliases, and a measured Codex/GSD installation.
- [x] **REQ-27**: A Codex agent carries EFFORT, not a model baked from a catalog that can be stale; a `model =` line appears only when the user's GSD remap names one, resolved through GSD's resolver.
- [x] **REQ-28**: Prose names the runtimes as they are: the Agent tool's accepted values, `opus` = Opus 5 and its version floor, `fable` = Fable 5.1 and its consent hazard, the conveyor's `gate_status:` PR trailer vs GSD's `gate-status:` commit trailer.
- [ ] **REQ-29**: One ownership matcher decides Gate 2 overlap, the scope gate and base-merge conflict resolution; ambiguous declarations are rejected and an uncertain owner never authorizes a mechanical resolution.
- [ ] **REQ-30**: A corrupt configuration permits no mutation: merge, duty, escalation and retarget refuse on an unparseable config and name the file.
- [ ] **REQ-31**: Readiness needs positive evidence: an epic comparison that failed is `unknown`, not `landed`; availability and path reachability are checked in both integration modes.
- [ ] **REQ-32**: Worktree gc removes only a worktree PROVEN landed by delivery state; a clean local-only branch is reported and kept.
- [ ] **REQ-33**: A lock is released only by its owner and taken over atomically; a delivery-state snapshot is never overwritten by an older observation.
- [ ] **REQ-34**: The Codex config merge produces valid TOML for every valid input, detecting headers by grammar and re-parsing before it replaces the file.
- [ ] **REQ-35**: GSD tuning merges the delivery-rules skill into `agent_skills` and preserves every foreign entry; a missing `~/.gsd/` is created.
- [ ] **REQ-36**: Jira idempotency keys are namespaced by repository so two repositories exporting the same ticket id never select one issue.
- [ ] **REQ-37**: Workflow scripts validate `args` before dispatching: malformed input throws, an empty list returns empty, every ticket yields one result.
- [ ] **REQ-38**: "Left behind" is decided by the ticket's own phase having landed without it, never by phase-number arithmetic.
- [ ] **REQ-39**: An unavailable check reading (gh error, malformed JSON) is a state of its own, distinct from an observed empty list, and never green.
- [x] **REQ-40**: No role that writes code or renders a judgement is dispatched below `opus`; `pr-sentinel` and `drift-check` stay on `sonnet` because neither's answer is the gate, and no built-in path reaches `haiku`. Depth is expressed by EFFORT keyed on the role and its signals, not on the tier; a configured effort override must not silently disable the signature escalation it outranks; and **every signal a row is keyed on is passed by the dispatch, with an absent signal never resolving upward.** *(Amended 2026-09-08: the universal floor is retired for those two roles, and effort is chosen for the work rather than for the price — output is 12–19% of a model line, so an effort step moves ~3% of a run against ~2.5× for a tier step. ADR-005 D2.)*
- [x] **REQ-41**: `fable` is a ceiling the conveyor reaches mechanically (window pressure, exhausted repair depth, contested judgment) and never by default, the integrator included; it is never emitted where the runtime would resolve it to Fable 5. *(Amended 2026-09-08: the integrator's standing exception is withdrawn — its measured run was 291k tokens against a 1M window at 2× the price, so it earns `fable` through the window route like every other role.)*
- [x] **REQ-45**: Every dispatch records the model and the effort it ran at, so the ladder can be revised on evidence instead of judgement.
- [x] **REQ-42**: A wave is cut to a concurrency the session can afford: the front reports capacity, the loop dispatches no more than that, and a front held back by the cap is never a fixpoint.
- [ ] **REQ-43**: Whether a ticket needs a drift check is COMPUTED against the base the ticket is cut from, not judged against the integration branch.
- [ ] **REQ-44**: A workflow returns a reference to a document, not the document: what the orchestrator forwards but never reads must not enter its context.
- [ ] **REQ-46**: The concurrency cap counts AGENTS, and the three mechanisms that read capacity give one answer: a capacity-full board must not have the front, `ci-wait` and the stop gate ordering three incompatible things at once.
- [ ] **REQ-47**: An architecture verdict survives a head move it provably covers — equal head trees AND equal base trees — and the trailer records the base it judged, as a tree sha rather than a branch name.
- [ ] **REQ-48**: A child's PR base is chosen for where the merge LANDS, and after any ticket merge the ticket's own declared files are asserted reachable from its epic.
- [ ] **REQ-49**: An epic learns what landed under it, and a worktree is cut from the base the board named: `origin/<base>` is measured, a reused branch reports its distance, and a bare epic name never resolves to a stale local ref.
- [ ] **REQ-50**: The journal records what was APPLIED, not what was intended: the `dispatch` event has one writer, `--reason` comes from the resolver, and one sha format throughout.
- [ ] **REQ-51**: The front says when it is behind the world, and one dispatch carries one base: a mixed-base cascade round is never judged against a single `baseRef`.
- [ ] **REQ-52**: A guard asserts a SWEEP rather than a list of known homes, fails on more than one match per file, and every wiring line the board depends on is asserted by something.
- [ ] **REQ-53**: No reader takes defaults from a config that does not parse, the shared numeric rule rejects a non-integer, and no ADR asserts what a later amendment retired.
- [ ] **REQ-54**: The concurrency cap counts DISTINCT agents: two live guards are two, one guard over many PRs is one, and time of dispatch is not an identity.
- [ ] **REQ-55**: A signature's history is a set with adjacency, not a count, so `repeat` is reachable whenever the same failure recurs at a moved head; and `repeat_exhausted` means the depth was APPLIED, not merely decided.
- [ ] **REQ-56**: Judgment follows one procedure — measure, resolve, dispatch, record — on the background path and the inline one alike, asserted by a contract test over both entry points.
- [ ] **REQ-57**: A model floor is measured against what is EFFECTIVE: after the last remap, against the agent files actually registered, and including an explicit environment pin.
- [ ] **REQ-58**: An installer owns what it wrote: an old manifest reconciled against the new one, only its own files removed, proven by a two-stage smoke.
- [ ] **REQ-59**: Every reader has a writer or a recorded decision, and a mechanism shipped with no caller is a finding rather than a surprise.
- [ ] **REQ-60**: "Is this worktree dirty" asks about TRACKED content, and a declared path that cannot exist is warned about at decomposition time.
- [ ] **REQ-61**: A clean exit is not evidence of a coherent result: a merge that duplicated a definition is caught, and a metric never credits one actor's act to another.
- [x] **REQ-62**: The tracker projection is driven off the OWNED journal, not off live state, and a watermark makes each status change reach the tracker exactly once and only ever forwards.
- [x] **REQ-63**: The status map names the tracker's TARGET STATUS, never a transition name, and it is a declared knob whose empty default means the projection is off.
- [x] **REQ-64**: Deciding what to project is a pure function of three local files: no network, no credential, no stub.
- [x] **REQ-65**: A transition is performed by ID, and a target the workflow cannot reach from the current status is a report naming what WAS offered — never an error and never a block.
- [x] **REQ-66**: The watermark advances only on evidence: a record that cannot name the transition id it used is refused, and the journal event is owned.
- [x] **REQ-67**: The projection is outside the tick rate and invisible to the stop gate: a pending one is neither actionable nor a reason to block.
- [x] **REQ-68**: A mechanism this repository cannot exercise says so: CI proves the planner, the refusal, the wiring and the negative pin, and the witnessed mutation is owed by the proving ground.
- [x] **REQ-69**: Only the `execute` transition is gated, so "worked on" means by someone outside this conveyor and a resumed run can always continue its own ticket.
- [x] **REQ-70**: An externally prepared ticket is not deliverable: it enters through investigate from a cold start, and the import shortcut that manufactured a plan from a tracker description is gone.
- [x] **REQ-71**: "To Do" is a declared knob whose empty default means the gate is off, matched on the tracker's own status name.
- [x] **REQ-72**: "Not worked on" is status plus assignee from the default response, never the changelog, which cannot be paged and reports a truncated history as complete.
- [x] **REQ-73**: The selection gate fails CLOSED: an unreadable tracker parks the ticket rather than authorising it, and the park carries the tracker's own words.
- [x] **REQ-74**: A direct instruction is the ticket NAMED, never a set, and the bypass is journalled so an overridden rule can be told from one that never fired.
- [x] **REQ-75**: The read cache is its own store with its own expiry, never merged with the projection watermark that expires by a different rule.
- [x] **REQ-76**: A repository is RESOLVED in order: configured, then discovered, then asked for — cloning is the last resort, never the first move.
- [x] **REQ-77**: Discovery matches on the remote origin, never on a directory name, over declared roots only, and reports ambiguity instead of picking.
- [x] **REQ-78**: A clone happens only when a person answers; an unattended run parks the repo rather than writing into somebody's filesystem.
- [x] **REQ-79**: The clone destination obeys the same nesting rule the config validator already enforces, checked against the resolved path.
- [x] **REQ-80**: The clone protocol mirrors the PROJECT's origin, not the `gh` CLI's configured preference.
- [x] **REQ-81**: The clone is full: no depth, no single-branch, because base resolution needs `refs/remotes/origin/<base>` and falls back silently.
- [x] **REQ-82**: Resolution is idempotent and refuses rather than clobbers: a path whose origin does not match is a refusal, never an overwrite.
- [x] **REQ-83**: A resolved checkout is written back to config so nobody is asked twice, and any failure parks the ticket without stopping the board.
- [x] **REQ-84**: *Cross-cutting, and it belongs to ADR-006's 2026-09-10 amendment rather than to ADR-010:* where a claim can be checked, it is checked and the command is named — carried into every file an agent reads, into the Workflow prompt builders that bypass those files, asserted by a sweep, and refusable by arch-review.
- [x] **REQ-85**: Usage is deduplicated by provider, attributed with coverage, and separated from observed subscription windows; missing counters are unknown.
- [x] **REQ-86**: Backlog items are discoverable across local notes and GSD 999.x, with stable identities and evidence-backed lifecycle transitions.
- [x] **REQ-87**: All eight roles reconcile requested routing with launch and runtime evidence, distinguishing unsupported capability from missing proof.
- [x] **REQ-88**: Expected reviewers are explicit; disabling one does not disable another or turn unavailable review into completed review.
- [x] **REQ-89**: Advisor usage and effective policy are visible separately, and a trial cannot silently alter global host settings.
- [x] **REQ-90**: Unchanged observations do not require repeated model turns; deterministic waiting remains bounded, recoverable and subordinate to live gates.
- [x] **REQ-91**: Role boundaries return bounded summaries and complete referenced evidence; selected backlog and required policy remain available.
- [x] **REQ-92**: Context rotation transfers durable state with one acknowledged owner, only at a safe boundary and on a supported runtime.
- [x] **REQ-93**: Review progress has evidence and signatures; resource budgets do not replace the retry backstop or fabricate a plan defect.
- [x] **REQ-94**: Model-axis escalation requires verified capability and a completed attempt; unknown effort never becomes applied depth, and role floors persist.
- [x] **REQ-95**: A manual-merge verdict carry proves ancestry, head tree, base tree and current PR identity; missing proof requires fresh review.
- [x] **REQ-96**: Participating projects count distinct nested agents through owned leases, report coverage, and never interpret store failure as unlimited capacity.
- [x] **REQ-97**: Each optimization has a versioned baseline, quality and recovery gates, rollback, and a report that feeds evidence into the next backlog decision.
- [x] **REQ-98**: Shipyard publishes one deterministic native-GSD projection from the validated plan and delivery graph; no second execution authority is hand-maintained.
- [x] **REQ-99**: The projection materializes the canonical STATE, REQUIREMENTS, plan summary, UAT, and verification artifacts with explicit ownership and source fingerprints.
- [x] **REQ-100**: A plan or phase is marked complete only from positive delivery, integration, and verification evidence; missing evidence remains visible and non-green.
- [x] **REQ-101**: Planning, delivery, verification, and ship boundaries run a blocking synchronization/check gate for Shipyard projects and remain inert for ordinary GSD projects.
- [x] **REQ-102**: Synchronization is local-only, atomic, idempotent, and checkable without mutation, with deterministic refusal on conflicting files or ambiguous plan/ticket identity.
- [x] **REQ-103**: Claude and Codex consume the same canonical synchronizer through generated/bundled installer surfaces, with smoke coverage for both.
- [x] **REQ-104**: Sentinel stack guards accept the observed PR branch recorded for a validated ticket when GitHub's live branch name differs from the canonical graph slug, while preserving same-phase and checkpoint boundaries.
- [x] **REQ-105**: The delivery policy defines one versioned, role-scoped model ladder with explicit model, effort, and escalation signals for research, decomposition, execution, sentinel, integration, drift, architecture review, CI-fix, and review-fix.
- [x] **REQ-106**: Codex resolves the versioned ladder's approved native model IDs and efforts, generates/registers every required static variant, and fails closed on unavailable, stale, missing, or conflicting model configuration.
- [x] **REQ-107**: Claude Code consumes the canonical role/escalation decision via its native palette, and both runtime adapters reject unsupported or implicit model/effort application.
- [x] **REQ-108**: Every routed dispatch, including decomposition and dynamic executor paths, passes through one mandatory resolve → validate → launch boundary; inline fallback, parent-session inheritance, and conflicting GSD or per-role overrides cannot bypass the selected model.
- [x] **REQ-109**: Repair escalation is evidence-backed (`Luna/max` → `Sol/medium` → `Astra/medium`), judgement escalation retains all fired signals, fixed Luna roles are not globally promoted, and missing prior application evidence prevents escalation.
- [x] **REQ-110**: Dispatch telemetry records policy fingerprint, logical rung, requested/applied/observed model and effort, runtime, backend, agent or launch identity, signals, and receipt; negative tests prove enforcement on both runtimes and preserve Claude palette files/configuration.
- [ ] **REQ-111**: Every autonomous run has an immutable scoped identity covering repository, phase, ticket, worktree, runtime, dispatch, lease, and state revision; stop and resume decisions never read a global newest board.
- [ ] **REQ-112**: A runtime-neutral controller persists leases, wake conditions, retries, checkpoints, idempotency, and technical availability, and resumes a run without duplicate ownership or duplicate delivery effects.
- [x] **REQ-113**: Claude and Codex adapters consume the same control contract but remain provider-pure, carrying explicit runtime-native model and effort values with no parent-session inheritance or cross-provider fallback.
- [x] **REQ-114**: A shipped Claude Code delivery entrypoint applies the resolved model and effort with bounded edit/Bash permissions and positive application evidence; unavailable or unsupported hosts refuse before dispatch is counted.
- [x] **REQ-115**: Shipped Codex dynamic and generated-agent delivery paths apply the resolver-selected model and reasoning effort and produce positive runtime evidence; synthetic fixtures cannot satisfy the live-runtime acceptance gate.
- [x] **REQ-116**: A dispatch receipt joins requested, applied, observed, runtime, model, effort, policy, launch identity, and usage status, and distinguishes unsupported from unknown evidence without inferring success.
- [ ] **REQ-117**: Graph reachability is proven from live origin and parent-epic state before worktree creation or reuse; landed parents refresh child bases and stale or ambiguous ancestry remains retryable pending work.
- [ ] **REQ-118**: CI, review, quota, lease, and host readiness waits are bounded deterministic states owned by the same run, while technical unavailability is retried automatically and human checkpoints are limited to authorization or policy decisions.
- [ ] **REQ-119**: Runtime, account, role, model, effort, token, quality, recovery, and outcome facts are joinable per run and provider, with complete attribution required before a cost or ladder treatment is accepted.
- [x] **REQ-120**: Each runtime has capability probes, an explicitly enabled live proving-ground smoke, negative enforcement tests, versioned compatibility rollback, and preserved receipts; one runtime's evidence cannot mark the other green or block its independent rollout.
- [x] **REQ-121**: Codex routing uses native `gpt-6-luna` and `gpt-6-sol` IDs throughout policy, generated agents, capability metadata, and receipts; the executor base remains Luna/max and only approved signals promote it to Sol.
- [x] **REQ-122**: Claude Opus routing requests `claude-opus-5-5` with the existing Claude effort policy; credentials stay Anthropic-only and applied model/effort evidence is scoped to the launched assistant session.
- [x] **REQ-123**: Claude OAuth and Codex ChatGPT login are detected through each native CLI's status command; subscription auth is sufficient, API-key environment variables are not required, and credentials never cross providers.
- [ ] **REQ-125**: Host refusals keep their codes, exit status and fail-closed behaviour and add a plain-language hint with a remedy from one code-to-hint map shared by the Claude and Codex hosts; investigate and decompose relay it in the user's language.
- [ ] **REQ-126**: Decompose bootstraps a minimal GSD project from the accepted ADR when config.json, ROADMAP.md or REQUIREMENTS.md is missing: one phase per ADR, one requirement per ADR decision, missing files only, plain-language refusal for an ADR without decisions; investigate needs only .planning/investigations/.
- [ ] **REQ-127**: The stop gate enforces a front only in a session that deliver armed with a per-session marker keyed by session_id; a missing, unreadable or foreign marker allows the stop, and cross-worktree discovery stays for armed sessions.
- [ ] **REQ-128**: The auto-route hook routes research-needing work to /shipyard:investigate through /shipyard:route, stays silent for task-notification turns and expanded slash commands, injects on unparseable input, and the Codex AGENTS.md block and make doctor follow it.
- [ ] **REQ-129**: Shipyard ships templates/adr/ADR.md, adr-ingest.cjs has a no-write --check mode, and Gate 1 fails when the new ADR does not pass it.
- [ ] **REQ-130**: A script builds a deterministic Jira export plan from tickets.json (content, repo-namespaced labels, explicit is-blocked-by direction) that the agent executes through MCP; keys are recorded by script and no network code or credential enters the conveyor.
- [ ] **REQ-131**: Ordering without a code dependency is not depends_on: decompose and delivery-rules prose adopt the validator condition, and validate-graph warns when a same-phase dependency shares no files_modified with its parent.
- [ ] **REQ-132**: Decompose passes --skip-ui to /gsd-plan-phase only when the ADR declares "UI design: none".
- [ ] **REQ-133**: Decompose warns once, without blocking, when .planning/ is not tracked by git, naming the consequence for delivery worktrees and the remedy.
- [ ] **REQ-134**: gsd-tune names the missing configuration file and the command that creates it, keeping exit code 2 and its prefix.
- [ ] **REQ-135**: Research handbacks receive their 500-character summary bound at launch and are bounded or refused deterministically with a message naming the line and length before the trusted consumer seals them.
- [ ] **REQ-136**: Phase 40 builds the delivery seams (captured fixtures, dispatch entry point, sentinel preflight) before the point fixes and gates every release on a live round.
- [ ] **REQ-137**: Registered producer-consumer boundaries are tested against fixtures captured from real producers by a manual scrubbed make target that records the CLI version; a contract test refuses inline shapes for those boundaries.
- [ ] **REQ-138**: One deterministic front-to-dispatch entry point for Claude and Codex builds host requests from the graph (branch from the graph, plan path from the canonical project graph with the plan content delivered by the host under a verified digest, ticket type never forwarded as signals.type), launches detached and offers status and wait through a dispatch wait kind.
- [ ] **REQ-139**: The host writes an in-flight record with pid and TTL at launch that the stop gate honours and that fails closed on process exit or expiry, while the durable dispatch mark still follows the verified receipt.
- [ ] **REQ-140**: A sentinel preflight fetches and fast-forwards each PR's base ref in the checkout of the repository that owns the PR and runs and commits state-sync, or refuses naming the exact command; a failed fetch is a refusal.
- [ ] **REQ-141**: make test-live runs one real research, decompose, executor and sentinel round per runtime on an in-repo fixture project with each role's base rung of its runtime grid, and the release script refuses without a fresh passing live receipt.
- [ ] **REQ-142**: Target-project PRs carry no conveyor or GSD internals: neutral branches stored in the graph, titles in the repository's configured convention (Conventional Commits by default), bodies without ticket, phase, ADR or plan identifiers, untracked .planning/, and a publish-time PR hygiene gate; the Shipyard repository is exempt.
- [ ] **REQ-143**: Ticket-to-PR matching uses the exact head branch plus the PR number recorded in delivery state at creation; the title and ticket-prefix fallback remains only for legacy PRs.
- [ ] **REQ-144**: A supported dogfood mode runs hosts from a worktree through a separate install root, stamps receipts with host source sha and dirty flag, is refused for merges into a target default branch, and doctor reports an installed cache matching no release.
- [ ] **REQ-145**: The runtime-file digest pin is refreshed only by a make target and a commit trailer that CI verifies.
- [ ] **REQ-146**: Research keeps valid lines sealed, names the failed line and its real cause, and re-dispatches only that line; the fan-out stays failed until all four lines are sealed.
- [ ] **REQ-147**: One shared sealer produces research-result and decomposition-result envelopes with an artifact index for Claude and Codex research and decompose hosts.
- [ ] **REQ-148**: The Codex GSD researcher writes only its contained artifact path, and Codex child tasks are passed by file path plus a digest the host verifies.
- [ ] **REQ-149**: Remaining phase-40 point fixes: the Codex config refusal names the config fix; gsd-tune for Codex writes no Claude-only keys; investigate and decompose prose explain the out-of-repo host state directory; doctor reads the Codex agents manifest. Header-free state YAML and pre-push target resolution moved to REQ-157 in phase 41.
- [ ] **REQ-150**: Unit fixtures that create git repositories are hermetic against global commit signing and fixed /tmp paths.
- [ ] **REQ-151**: Complete-prompt/first-response measurement and installed T-39-17 verification preserve governing constraints.
- [ ] **REQ-152**: Bounded durable handoff uses existing ownership, artifact and gate contracts without repeated or orphaned work.
- [ ] **REQ-153**: Installed stop-gate/waker behavior suppresses foreign and unchanged model wakeups while preserving owner transitions.
- [ ] **REQ-154**: Authenticated completed-execution candidates resume trusted finalization idempotently without stale verification or automatic executor replay.
- [ ] **REQ-155**: GSD projection fingerprints use governing local inputs and dependency edges while preserving aggregate invalidation and consistency checks.
- [ ] **REQ-156**: Existing usage reporting joins deduplicated parent/child and recovery usage to verified outcomes with honest unknowns, comparable cohorts and quality/readiness gates. ADR-011 was accepted for implementation on 2026-09-10. T-32-01/02 are the initial isolated tooling slice; subsequent packages remain subject to decomposition and rollout gates. Existing model floors remain unchanged.
- [ ] **REQ-157**: Delivery-state YAML is header-free and deterministic, and pre-push gates resolve the actual git target, refusing an unresolvable named worktree with an actionable remedy.
- [ ] **REQ-159**: Executor work is verified host-side: the trusted host runs only plan-declared, allow-listed verification commands outside the agent sandbox, records the result as finalization evidence and finalizes only on pass, on both runtimes, without widening the sandbox or changing the receipt shape.
- [ ] **REQ-160**: The merge gate refuses a head not covered by the conveyor (executor or fixer receipt with trusted finalization, journalled base-merge, or declared remedy commit) for PRs opened after release, naming the command that brings a commit under the conveyor; earlier PRs are journalled as legacy.
- [ ] **REQ-161**: A conform verdict carries across a base-merge when the ticket's own patch is identical and every other path equals the new base, posting the merge-gate status; any other difference re-owes arch-review.
- [ ] **REQ-162**: human_checkpoint distinguishes review (human approval, then the guard merges into the epic) from merge (the human merges); true keeps meaning merge and preauthorized keeps working.
- [ ] **REQ-163**: Target repositories declare extra allowed comment markers per owner/repo in trusted project configuration, and a changed line whose pre-image was already a comment is not an addition.
- [ ] **REQ-164**: Pre-existing Jira issues are bound by key: decompose proposes the mapping, Gate 2 approves it, a recorded key is authoritative (never create, refuse unknown), and unlabelled issues are only transitioned and commented.
- [ ] **REQ-165**: Only operator-declared repository remedy workflows run before a human escalation, bounded and journalled, and their commits are a declared link of the merge gate's chain.
- [ ] **REQ-166**: One exported definition of the conveyor's scratch files is used by the role host, finalizer, Codex delivery host, base-merge and gc; other untracked files still block the role host, and its status read survives large output.
- [ ] **REQ-167**: A stale approval from a declared bot does not block a merge when the target branch requires no review or a fresh human approval exists; otherwise the guard re-requests review once and escalates with the command.
- [ ] **REQ-168**: A cancelled check superseded by a newer run is ignored and a lone cancelled run gets one journalled rerun that is never green; one Claude ci-wait call returns within 540 s with the window budget accumulated across calls.
- [ ] **REQ-169**: pipeline.gsd_sync is honoured as a deprecated alias with a visible warning, decompose writes ROADMAP in the shape gsd-sync reads, and a phase absent from ROADMAP yields one summarised warning instead of a per-plan block.
- [ ] **REQ-170**: publish-gate resolves the base from the ticket's recorded base and the repository's origin/HEAD before the origin/main fallback, the pre-push hook passes the ticket, and an unresolved base still refuses.
- [ ] **REQ-171**: Reachability checks ask bounded questions: run-reachability uses O(1)-output git forms with a large maxBuffer, and sentinel epic reachability compares declared paths through local git with a path-scoped fallback that still refuses truncation.
- [ ] **REQ-172**: deliver-dispatch builds research, decomposition, arch-review, ci-fix and review-fix requests that round-trip through each host's exported validator, with Codex parity or a named reason.
- [ ] **REQ-173**: state-sync lists PRs by ticket head and open state instead of a bulk all-state listing and skips tickets whose merge into a landed epic is recorded immutably, with --full re-deriving everything.
- [ ] **REQ-174**: An arch-review finding of unknown type is kept as an informational note with its original type and never changes the verdict; violations and incomplete blocking findings still fail.
- [ ] **REQ-175**: Phase 43 tickets start once their graph dependencies (including cross-phase ones on pending phase-40/42 tickets) have landed; every fix carries unit or fixture tests that fail on base, and before/after measurements come from a later operator proving-ground rerun.
- [ ] **REQ-176**: The usage reader parses quota records the hosts already save (Claude rate_limit_event in host transcripts, Codex token_count.rate_limits) into one whitelisted observation envelope, without changing either runtime host, starting a process or making a call.
- [ ] **REQ-177**: A reversible Claude statusline wrapper with its own installer entry point records the parent session's rate limits: stdin is buffered once and forwarded byte-identical, renderer output and exit are unchanged, and uninstall restores only owned settings.
- [ ] **REQ-178**: The observation envelope keeps provider, account label, bucket id, window, reset, per-source normalized used percentage, source, freshness and concurrency; it never maps primary/secondary by position or sums across provider, account or bucket, and a reset, decrease, label change or unknown concurrency is a discontinuity or inconclusive.
- [ ] **REQ-179**: Idle Codex baselines and the Codex parent session are recorded as unverified; phase 44 adds no app-server client, daemon, model turn, account mutation, API key or limit-reset operation.
- [ ] **REQ-180**: Per-account samples live in private host state under ~/.local/state/shipyard/<runtime>/subscription/ (0600 files, 0700 directories, bounded retention); tracked reports carry only derived per-outcome and per-cohort values, and no prompt, transcript excerpt or credential is stored.
- [ ] **REQ-181**: An account is identified by an operator-declared local label per runtime home; a missing label makes the observation unattributed, and e-mail, user id, credits and plan_type are never stored.
- [ ] **REQ-182**: Rotation advice compares model, effort, policy hash and instruction digest (a mismatch is unknown), records one shadow decision per recommendation and source-state fingerprint, separates resume, fork, compaction and fresh start with full handoff costs, and keeps automatic transfer disabled.
- [ ] **REQ-183**: A versioned effort-experiment schema and report define eligibility, metrics that count failed, repair, escalation and abandoned work, and a promotion rule that is always a recorded human decision above the 20-completion / 95% / seven-day floor, with no resolver, policy, config or dispatch change and nothing active.
- [ ] **REQ-184**: Each phase-44 item records installed, behaviourally verified and efficiency-measured states separately, reports say inconclusive until matched cohorts exist, and no acceptance criterion contains a savings percentage.
- [ ] **REQ-185**: An armed Stop-gate marker binds the realpath of the delivery board chosen at arm time; while bound, the hook reads only that board with no newest-wins fallback, a missing or changed binding allows with a remedy and never selects another board, and a legacy unbound marker refuses at most once per turn and never after the resync window.
- [ ] **REQ-186**: `stop-gate-arm.cjs disarm` removes only the caller's own marker, and a two-armed-session fixture plus the installed copied Claude hook bundle prove that each session decides from its own board, verified at a human checkpoint.
- [ ] **REQ-187**: The provenance record carries the owning checkout, and the doctor reports another checkout's dogfood cache as foreign without an error exit, while a release cache that matches no tag stays an error.
- [ ] **REQ-188**: Dogfood installs default to a dedicated per-checkout runtime home, an explicit home still wins, and a dogfood source aimed at the shared default Codex home is refused.
- [ ] **REQ-189**: The codex-decompose-host native-child lease test, the session-handoff successor race and the dispatch-boundary cross-process reservation use injected clocks or explicit barriers, pass 50 consecutive runs, and still fail when their guard is removed.
- [ ] **REQ-190**: `usage-report` counts Codex host-stream `turn.completed.usage` records as summed per-session usage, counts a thread once across stream and rollout schemas, and never fabricates a timestamp, model or effort.
- [ ] **REQ-191**: A planning-tree writer lease bound to owner, base revision and a monotonic fencing token is held by both decompose hosts from launch to seal; a second writer is refused before launch, a fenced or foreign-edited seal is refused with path and writer evidence, and crash recovery is explicit and bounded.
- [ ] **REQ-192**: A completed researcher, planner or checker whose host timed out or died is recovered into its one original receipt from the durable reservation, authenticated transcripts and launch-time artifact snapshot without relaunch; missing, incomplete, altered or still-live evidence refuses, and no receipt is synthesized.
- [ ] **REQ-193**: Codex decomposition can run detached with a record the existing `deliver-dispatch.cjs wait` blocks on unchanged, and parent wait and child model usage are attributed separately and reported inconclusive until matched cohorts exist.
- [ ] **REQ-194**: An advisory, shadow-only run/phase admission ledger on `capacity-lease.cjs` reserves launches atomically against a constructor budget, always admits verification and checkpoint capacity, reports unknown quota instead of a percentage, and adds no config key or launch wiring.
- [ ] **REQ-195**: A Claude drift-check verdict rejected as fresh with moved findings gets exactly one repair dispatch in the same round with the validation error as data; a second invalid result refuses with both errors and both dispatch ids.
- [ ] **REQ-196**: The capture scrubber replaces Codex account identifiers with stable placeholders before session-id replacement, live captures run in a git-initialised scratch directory, and the fixture scan rejects any leaked account id without rewriting committed fixtures.
- [ ] **REQ-204**: An operator command `phase-code-review.cjs extend --phase N --pr P --reason "…" --confirm extend-review-round` writes one private record outside the worktree, bound to repository, PR, live head and base commit, with operator identity, time and a bounded reason; one record grants exactly one extra round (ADR-035 R-1, R-3).
- [ ] **REQ-205**: The extension claim is exactly that a role-hosted child cannot grant itself an extension (existing sandbox plus a refusal under host-child markers) while the same-user orchestrating session acting on the operator's word is trusted; no signature and no cryptographic human-only claim is made (ADR-035 R-2).
- [ ] **REQ-206**: The effective review limit is `ROUND_CAP` plus the valid records, clamped to a total of 5, with consumption derived from the authenticated verdict history and never from a stored flag; a record for another PR, base or unrelated head is void and does not count (ADR-035 R-4).
- [ ] **REQ-207**: Seal validation, result normalization and the replay-depth bound use the absolute ceiling of 5 instead of the per-PR limit, and the S1 and S4 spikes establish the replay and rollback behaviour of a round-4 verdict before the limit changes (ADR-035 R-5, R-10).
- [ ] **REQ-208**: An extended round is always a delta from the last counted verdict and refuses rather than falling back to a full review when no delta is possible; `repairAllowed` stays true only for rounds 1 and 2 (ADR-035 R-6).
- [ ] **REQ-209**: An extended round is visible in the sealed verdict, the `<!-- code-review -->` comment and the `code-review` commit status as `round N of 3, extended by <operator> at <time>: <reason>`; the gate trailer is unchanged; the `limit` refusal carries named hints for the extend command and `report`, and every text offering `report` says it applies to the whole project until switched back (ADR-035 R-7, R-13, R-14).
- [ ] **REQ-210**: `references/code-review.md` states rounds 1-5 with a fourth round only on a human record, and the one-time reset of verdicts sealed before the edit is accepted and stated in the release notes (ADR-035 R-8).
- [ ] **REQ-211**: Fixes pushed between two reviews cost one round, a record voided by a head move costs nothing, the ceiling of 5 is final, and each delivery PR reports net lines including tests and names an offsetting deletion (ADR-035 R-11, R-12, R-15).
- [ ] **REQ-212**: The change ships as `1.0.0-rc.5` on `epic/harness-simplification` with the version bumped by the six-file pattern of commit `749604b9` as the last PR of the epic after the Codex package is regenerated, and no tag or release without the operator (ADR-035 R-9).
- [ ] **REQ-235**: Models: the Claude grid uses `claude-sonnet-5-6` and `claude-opus-5-6` with the same efforts per role. The policy becomes `adr-014.v10`, and `adr-014.v9` is retired. Work recorded under v9 is rerun, as ADR-014's amendment of 2026-10-29 says; the older rollout rule of ADR-024 does not apply. (ADR-040 R-1).
- [ ] **REQ-236**: Prompts: `commands/deliver.md` tells the orchestrator near its top to re-read the section of its current step after compaction. The file is not split. (ADR-040 R-2).
- [ ] **REQ-237**: Cleanup: runtime prompts carry no Shipyard project history. The one commit rule is that the executor leaves changes uncommitted and the host commits. The unused `row.critical` reads and the duplicated architecture-review preamble are removed. (ADR-040 R-3).
- [ ] **REQ-238**: Portions: a script reports a portion review as owed when the unreviewed epic diff nears one review session. It runs in the background as a delta of the epic with the existing `code-review` role, and never blocks a ticket merge. (ADR-040 R-4).
- [ ] **REQ-239**: Rounds: only a `needs-fix` verdict of a final code review spends the limit of three. Spend is counted apart from the delta lineage. Automatic repair follows the first and second such verdict; the third goes to the human. One `extend` record still grants one more round, up to five. (ADR-040 R-5).
- [ ] **REQ-240**: Ceiling: at most eight complete final code reviews run per epic, passes and extended rounds included. After two `incomplete` reviews of one head, or at the ceiling, the work goes to the human. (ADR-040 R-6).
- [ ] **REQ-241**: Readiness: an epic becomes ready only with a complete code review of its head, in `report` mode too. Without one it stays draft and the human may merge it in GitHub. (ADR-040 R-7).
- [ ] **REQ-242**: Bots: Shipyard has no CodeRabbit or Copilot integration. It requests no reviewer bot on any PR and keeps no bot-specific rule, command or text. An unresolved thread is handled the same way whoever wrote it, and a bot account never counts as a human approval. Requests recorded before the upgrade stay readable and settle without a new request. (ADR-040 R-8).
- [ ] **REQ-243**: One batch: code review, integrator and architecture review judge the same head, and their findings are repaired together. The epic is not refreshed while they run. (ADR-040 R-9).
- [ ] **REQ-244**: Complexity: a new module, state file, command, config key or contract that no requirement or ADR decision names is a blocker. Other complexity remarks are warnings. (ADR-040 R-10).
- [ ] **REQ-245**: Repairs: a fix inside the phase's files that changes no ADR decision becomes a ticket in the same run after the mechanical part of Gate 2, without a human approval. One module collects these fixes from every source. (ADR-040 R-11).
- [ ] **REQ-246**: Decision check: the reviewer names the ADR decisions a fix touches and whether it changes them, and a script checks that they exist. The ADR template gives every decision a label such as `R-1`, and `adr-ingest.cjs` returns the labels. A changed decision, an unsure reviewer or an ADR without labels goes to the human. The field is added to the sealed finding under the existing contract id, as `review_extension` was in phase 54. (ADR-040 R-12).
- [ ] **REQ-247**: File scope: a script may add up to three exact files to a ticket when no unfinished ticket owns them and none is protected. The record stays outside the plan and graph digests and is read through the one ownership matcher. (ADR-040 R-13).
- [ ] **REQ-248**: Shared CI cause: the same known failure on the base, or on two tickets whose changes do not touch the failing file, gets one repair. The other tickets wait; their own windows and receipts do not change. (ADR-040 R-14).
- [ ] **REQ-249**: Epic CI: the checks of the epic PR are recorded and must be green for readiness. A red epic PR and a shared cause are repaired by an automatic ticket within `max_attempts`, which alone may touch a lock file or CI configuration outside the phase. (ADR-040 R-15).
- [ ] **REQ-250**: Gate 2 inputs: decomposition asks once for the access, inputs and approvals the tickets need. It records a name and a presence check, never a value. (ADR-040 R-16).
- [ ] **REQ-251**: Run scope: a ticket outside the run is filtered and listed in the summary, never parked or escalated. (ADR-040 R-17).
- [ ] **REQ-252**: Template: a new investigation gets `RESEARCH-CONTRACT.md` from a template. (ADR-040 R-18).
- [ ] **REQ-253**: Order: models and prompts first, then reviews, then repairs and stops. All reviewer reference edits ship in one release. (ADR-040 R-19).
- [ ] **REQ-254**: Lineage bound: seal validation, normalization and replay share one absolute bound of 32 complete code reviews per epic, in place of five. Portions stop at 24, so the eight final reviews always fit. A spike proves the bound before the change. (ADR-040 R-20).
- [ ] **REQ-255**: Release evidence: before the release each changed Claude pair has a dispatch receipt whose requested, applied and observed model and effort agree: Sonnet at low, medium, high and xhigh, and Opus at high. (ADR-040 R-21).
- [ ] **REQ-256**: pdf-review: in a repository connected through `.revmux/pdf-review.json`, the conveyor runs the installed `pdf-review:run` skill once per epic PR, without asking, after the internal reviews pass on its head. The findings enter the one repair path of R-11 and R-12. A script reports the review as owed until its result is on the PR, and the epic stays draft while it is owed. When the skill cannot run or its result is degraded, the work goes to the human. The label `pdf-review:skip` on the epic PR opts out. A red pdf-review check is an owed review, never a CI failure to repair. Ticket PRs keep `pdf-review:skip`. (ADR-040 R-22).

### Phase 59: sandbox opt-in and unattended defects (ADR-041)

- [ ] **REQ-257**: Opt-in: a project grants a repository named cache reads, loopback TCP and unix sockets by an entry keyed `owner/repo`. The entry is read from the project root, is never inherited from `default` and is never given to read-only roles. When set it is part of the pinned allow-list digest, so access cannot widen between dispatch and verification; when unset it is omitted from normalized config and digests, and both sandboxes behave as before (ADR-041 R-1).
- [ ] **REQ-258**: Both layers: the grant applies to the Claude executor settings, the Codex permission profile and the host verification sandbox. Because the host verifier redirects `HOME`, a cache grant also sets the tool's cache environment, such as `COREPACK_HOME`, for wrapped commands as well as direct ones. This amends the no-widening rule of ADR-020 for opted-in repositories only (ADR-041 R-2).
- [ ] **REQ-259**: Limits: outbound network stays denied. A read entry must be a directory below a tool cache root: the home directory, `~/.cache` and other whole cache roots, and credential files or directories are refused. A Codex launch with a grant sets the network proxy feature and refuses to run when the effective sandbox allows outbound access (ADR-041 R-3).
- [ ] **REQ-260**: Sockets: unix sockets are granted only under the worktree and a temporary directory created for that run, which the host sets as `TMPDIR` for Codex and `CLAUDE_CODE_TMPDIR` for Claude, short enough for the socket path limit. The shared runtime temporary directory is not granted. On Linux a socket grant is refused with a reason; cache reads and loopback on Linux are accepted only with a CI fixture that proves them (ADR-041 R-4).
- [ ] **REQ-261**: Loopback reach: a loopback grant may reach other local services. The verification record names the grant in an optional field that is omitted without a grant, and the README says what is reachable (ADR-041 R-5).
- [ ] **REQ-262**: Output: a failed verification keeps stdout and stderr in private host files referenced by the recorded hashes, at most 1 MiB each, pruned after 14 days on the next write. Output never enters the record (ADR-041 R-6).
- [ ] **REQ-263**: Excerpt: redaction is extended to the secret shapes it misses today, and only then does the repair executor receive a redacted excerpt of at most 2 KiB, labelled as data. Kept output is never copied to a public surface (ADR-041 R-7).
- [ ] **REQ-264**: Large review: a plan body left out of a code review packet stays as path and digest, the reviewer is required to read the file, and the sealer accepts the omission only when the digest verifies. A packet still over the bound after omission is refused before launch on both runtimes (ADR-041 R-8).
- [ ] **REQ-265**: Decision ids: in architecture review an id written as code with no record is reported as unresolved. A plain reference to a missing record still refuses (ADR-041 R-9).
- [ ] **REQ-266**: (deferred from phase 59 to a follow-up, 2026-12-27) Base merge: the base is verified against the remote tip, a claim is settled when nothing was published, and a leftover `AUTO_MERGE` with no merge in progress no longer blocks. Declared merge conflicts stay with a human (former ADR-041 R-10).
- [ ] **REQ-267**: Epic PR: the printed command to open an epic PR is one that succeeds for that phase. Its base check accepts a reported base commit that trails the remote tip of the base branch and refuses one outside the tip's history. (ADR-041 R-11).
- [ ] **REQ-268**: Public name: the public review status and comment no longer name the operator. The stored extension record keeps it. This amends R-7 of ADR-035 (ADR-041 R-12).
- [ ] **REQ-269**: Acceptance: before decomposition the operator's list is frozen outside this repository with at least one cache command for each of the four repositories and one socket or listen command for each repository where that cause was observed. Before release the operator runs the list on the real host from a dogfood install with the opt-in set (ADR-041 R-13).
- [ ] **REQ-270**: Verifier writes: the host verification sandbox may write anywhere in the worktree except Git data and installed dependencies, where only cache folders are writable. A command that changes the scoped source tree still fails. This amends ADR-020 and ADR-041 R-2 for the verification sandbox only.
- [ ] **REQ-271**: Verifier environment: verification keeps passing only `PATH`, `LANG`, `LC_ALL` and the sandbox and grant variables, and a test pins it.
- [ ] **REQ-272**: Executor limits: the executor is told which verification commands the host runs, and a sandbox denial is not a reason to report `blocked`.
- [ ] **REQ-273**: Time limits: the run lease is renewed or recovered by its own owner before the verification limit is raised, and the limit then covers this repository's slowest test file. A takeover by another owner still fences the previous one.
- [ ] **REQ-274**: Base merge: the base check expects the remote tip, a leftover `AUTO_MERGE` without a merge does not stop the run, and a claim with nothing published is settled.
- [ ] **REQ-275**: Publication and planning state: a child of a merged parent can be published, the projection never unchecks a finished requirement or rewrites the record of a merged plan without new facts, and graph validation keeps the branch names already recorded.
- [ ] **REQ-276**: Installer: the `codex plugin list` limit covers a cold profile.
- [ ] **REQ-277**: Verdicts: the final phase code review returns `met`, `not met` or `not verifiable` with evidence for every acceptance criterion of every merged ticket. Every final review, delta included, judges every criterion. A missing verdict makes the review `incomplete` under the existing counters, so the host never accepts a `pass` without all verdicts.
- [ ] **REQ-278**: Blocking: `not met` blocks on its own, without a file and line. This amends ADR-032 for criterion verdicts only. A wrong or impossible `not met` is answered through the existing disagreement record and then by a person; no command is added.
- [ ] **REQ-279**: Live check: only a criterion that can be judged from the diff may block. A criterion that needs a command run or a stand is `not verifiable`, is sealed into the review result and is posted in the epic pull request comment. Plan verification commands stay checked by the host.
- [ ] **REQ-280**: Reach: the gate applies to phase code review of epic phases with `code_review: hold`. In `report` mode verdicts are shown and nothing is held. Under `direct-to-main` there is no gate. For epic phases the integrator keeps only the check of behaviour that spans tickets; under `direct-to-main` it keeps its full acceptance sweep.
- [ ] **REQ-281**: Criteria: a repair plan states a criterion that can be checked, never a reference to its Goal, and Gate 2 refuses a plan with no listed criterion.
- [ ] **REQ-282**: Source: the source of criteria is the requirements held in the repository. Gate 2 checks that every requirement of the phase is in a plan and that plan criteria cite their requirement ids. An external story is first recorded as a requirement.
- [ ] **REQ-283**: Migration: the new review and Gate 2 rules apply only to phases with no delivered ticket.
- [ ] **REQ-284**: Secrets: the redaction shapes named by the phase 59 reviews are closed, and the kept failure output is denied to every Codex launch and to the Claude tools.
- [ ] **REQ-285**: Cloud-managed Codex policy: where the outbound check can detect it, a grant is refused. Where it cannot, the grant applies, the host warns, records the fact and the README states the limit.
- [ ] **REQ-286**: Documentation: the README states the grant refusals, and where raw output is kept and that it is unredacted.
- [ ] **REQ-287**: Linux sockets: ADR-041 R-4 is restated: a Linux socket grant is refused in its sockets with a warning, not in the launch. No code changes.
- [ ] **REQ-288**: Provider notice: in the Codex stream an `error` record followed by a completed turn is recovered. `turn.failed`, a non-zero exit and a stream with no completed turn stay fatal. No retry and no provider switch is added. The cause is reproduced with a fixture first; a fixture that disproves the record order returns to the operator with the captured stream.
- [ ] **REQ-289**: Heredocs: the comment scanner does not read a heredoc body as comments, and cleanup never deletes inside an ambiguous region. The cause is reproduced with a test first; a cause that does not reproduce is closed with that result.
- [ ] **REQ-290**: Cleanup before sealing: both runtimes remove cleanable comments before verification and signing. The amend-and-republish instruction is removed. A finding that needs judgement goes into the existing single retry of the executor or fixer, and only a repeat refuses. REQ-289 lands first.
- [ ] **REQ-291**: Executor rule: every executor and fixer prompt on both runtimes states the comment policy.
- [ ] **REQ-292**: Moved base: when the base moves after work was done, the host merges the new base, reruns the plan verification and reseals. Work is not discarded and no gate accepts an unverified base. A merge conflict goes to a person. This replaces ADR-039's rejection of merging the live base before publication, because verification now runs on the merged tree. The loss of work in a fix round is reproduced with a test first.
- [ ] **REQ-293**: Resolved conflict: the base merge continues a conflict that a person resolved, runs the plan verification on the resolved tree before pushing and settles its claim.
- [ ] **REQ-294**: Generated files: a repository names its generated paths and their rebuild command in the `generated_files` project key, keyed by `owner/repo`. A merge conflict confined to those paths is resolved by running that command, never by taking one side. The command runs under the same admission and sandbox as plan verification commands, and a change outside the declared paths refuses.
- [ ] **REQ-295**: Coverage: a merge commit made under REQ-292, REQ-293 or REQ-294 is a covered link only when the host journals it and plan verification passed on its resulting tree. Review verdicts are not carried to the new head unless the existing identical-patch rule holds.
- [ ] **REQ-296**: Repair signing: the repair path passes the verified tree to the commit finalizer.
- [ ] **REQ-297**: Admission: a plan command that is a strict prefix or extension of a configured host command is refused at Gate 2 and at assignment. A command that matches no entry of a non-empty allow-list is reported as a warning. A failing host verification shows its redacted output in the refusal. The refusal applies only to phases with no delivered ticket.
- [ ] **REQ-298**: Scratch files: an untracked out-of-scope file that appears during a sandboxed verification command is moved aside and never deleted.
- [ ] **REQ-299**: Checker verdict: `issues_found` whose findings are all informational counts as `pass`, and the reported verdict stays sealed. A warning or a blocker still stops. The reported denial of plan-checker tools is reproduced first and its result is recorded.

## Out of Scope

| Feature | Reason |
|---|---|
| External tracker or GitHub mutation | The projection is local-only. |
| Historical evidence fabrication | Missing or failed integration remains visible. |

## Traceability

| Requirement | Phase | Status |
|---|---|---|
| REQ-01 | Phase 20 | In Progress |
| REQ-02 | Phase 20 | In Progress |
| REQ-03 | Phase 20 | In Progress |
| REQ-04 | Phase 20 | In Progress |
| REQ-05 | Phase 20 | In Progress |
| REQ-06 | Phase 21 | In Progress |
| REQ-07 | Phase 21 | In Progress |
| REQ-08 | Phase 22 | In Progress |
| REQ-09 | Phase 22 | In Progress |
| REQ-10 | Phase 22 | In Progress |
| REQ-11 | Phase 22 | In Progress |
| REQ-12 | Phase 22 | In Progress |
| REQ-13 | Phase 23 | In Progress |
| REQ-14 | Phase 23 | In Progress |
| REQ-15 | Phase 24 | Blocked |
| REQ-16 | Phase 24 | Blocked |
| REQ-17 | Phase 24 | Blocked |
| REQ-18 | Phase 24 | Blocked |
| REQ-19 | Phase 24 | Blocked |
| REQ-20 | Phase 24 | Blocked |
| REQ-21 | Phase 24 | Blocked |
| REQ-22 | Phase 24 | Blocked |
| REQ-23 | Phase 24 | Blocked |
| REQ-24 | Phase 24 | Blocked |
| REQ-25 | Phase 24 | Blocked |
| REQ-26 | Phase 25 | Complete |
| REQ-27 | Phase 25 | Complete |
| REQ-28 | Phase 25 | Complete |
| REQ-29 | Phase 26 | Blocked |
| REQ-30 | Phase 26 | Blocked |
| REQ-31 | Phase 26 | Blocked |
| REQ-32 | Phase 26 | Blocked |
| REQ-33 | Phase 26 | Blocked |
| REQ-34 | Phase 26 | Blocked |
| REQ-35 | Phase 26 | Blocked |
| REQ-36 | Phase 26 | Blocked |
| REQ-37 | Phase 26 | Blocked |
| REQ-38 | Phase 26 | Blocked |
| REQ-39 | Phase 26 | Blocked |
| REQ-40 | Phase 25 | Complete |
| REQ-41 | Phase 25 | Complete |
| REQ-45 | Phase 25 | Complete |
| REQ-42 | Phase 25 | Complete |
| REQ-43 | Unmapped | Pending |
| REQ-44 | Unmapped | Pending |
| REQ-46 | Phase 27 | Blocked |
| REQ-47 | Phase 27 | Blocked |
| REQ-48 | Phase 27 | Blocked |
| REQ-49 | Phase 27 | Blocked |
| REQ-50 | Phase 27 | Blocked |
| REQ-51 | Phase 27 | Blocked |
| REQ-52 | Phase 27 | Blocked |
| REQ-53 | Phase 27 | Blocked |
| REQ-54 | Phase 28 | Blocked |
| REQ-55 | Phase 28 | Blocked |
| REQ-56 | Phase 28 | Blocked |
| REQ-57 | Phase 28 | Blocked |
| REQ-58 | Phase 28 | Blocked |
| REQ-59 | Phase 28 | Blocked |
| REQ-60 | Phase 28 | Blocked |
| REQ-61 | Phase 28 | Blocked |
| REQ-62 | Phase 29 | Complete |
| REQ-63 | Phase 29 | Complete |
| REQ-64 | Phase 29 | Complete |
| REQ-65 | Phase 29 | Complete |
| REQ-66 | Phase 29 | Complete |
| REQ-67 | Phase 29 | Complete |
| REQ-68 | Phase 29 | Complete |
| REQ-69 | Phase 31 | Complete |
| REQ-70 | Phase 31 | Complete |
| REQ-71 | Phase 31 | Complete |
| REQ-72 | Phase 31 | Complete |
| REQ-73 | Phase 31 | Complete |
| REQ-74 | Phase 31 | Complete |
| REQ-75 | Phase 31 | Complete |
| REQ-76 | Phase 30 | Complete |
| REQ-77 | Phase 30 | Complete |
| REQ-78 | Phase 30 | Complete |
| REQ-79 | Phase 30 | Complete |
| REQ-80 | Phase 30 | Complete |
| REQ-81 | Phase 30 | Complete |
| REQ-82 | Phase 30 | Complete |
| REQ-83 | Phase 30 | Complete |
| REQ-84 | Phase 30 | Complete |
| REQ-85 | Phase 32 | Complete |
| REQ-86 | Phase 32 | Complete |
| REQ-87 | Phase 32 | Complete |
| REQ-88 | Phase 32 | Complete |
| REQ-89 | Phase 32 | Complete |
| REQ-90 | Phase 33 | Complete |
| REQ-91 | Phase 33 | Complete |
| REQ-92 | Phase 33 | Complete |
| REQ-93 | Phase 34 | Complete |
| REQ-94 | Phase 34 | Complete |
| REQ-95 | Phase 34 | Complete |
| REQ-96 | Phase 34 | Complete |
| REQ-97 | Phase 34 | Complete |
| REQ-98 | Phase 35 | Complete |
| REQ-99 | Phase 35 | Complete |
| REQ-100 | Phase 35 | Complete |
| REQ-101 | Phase 35 | Complete |
| REQ-102 | Phase 35 | Complete |
| REQ-103 | Phase 35 | Complete |
| REQ-104 | Phase 30 | Complete |
| REQ-105 | Phase 36 | Complete |
| REQ-106 | Phase 38 | Complete |
| REQ-107 | Phase 38 | Complete |
| REQ-108 | Phase 36 | Complete |
| REQ-109 | Phase 36 | Complete |
| REQ-110 | Phase 36 | Complete |
| REQ-111 | Phase 37 | In Progress |
| REQ-112 | Phase 37 | In Progress |
| REQ-113 | Phase 38 | Complete |
| REQ-114 | Phase 38 | Complete |
| REQ-115 | Phase 38 | Complete |
| REQ-116 | Phase 38 | Complete |
| REQ-117 | Phase 37 | In Progress |
| REQ-118 | Phase 37 | In Progress |
| REQ-119 | Phase 37 | In Progress |
| REQ-120 | Phase 38 | Complete |
| REQ-121 | Phase 38 | Complete |
| REQ-122 | Phase 38 | Complete |
| REQ-123 | Phase 38 | Complete |
| REQ-125 | Phase 39 | Blocked |
| REQ-126 | Phase 39 | Blocked |
| REQ-127 | Phase 39 | Blocked |
| REQ-128 | Phase 39 | Blocked |
| REQ-129 | Phase 39 | Blocked |
| REQ-130 | Phase 39 | Blocked |
| REQ-131 | Phase 39 | Blocked |
| REQ-132 | Phase 39 | Blocked |
| REQ-133 | Phase 39 | Blocked |
| REQ-134 | Phase 39 | Blocked |
| REQ-135 | Phase 39 | Blocked |
| REQ-136 | Phase 40 | In Progress |
| REQ-137 | Phase 40 | In Progress |
| REQ-138 | Phase 40 | In Progress |
| REQ-139 | Phase 40 | In Progress |
| REQ-140 | Phase 40 | In Progress |
| REQ-141 | Phase 40 | In Progress |
| REQ-142 | Phase 40 | In Progress |
| REQ-143 | Phase 40 | In Progress |
| REQ-144 | Phase 40 | In Progress |
| REQ-145 | Phase 40 | In Progress |
| REQ-146 | Phase 40 | In Progress |
| REQ-147 | Phase 40 | In Progress |
| REQ-148 | Phase 40 | In Progress |
| REQ-149 | Phase 40 | In Progress |
| REQ-150 | Phase 40 | In Progress |
| REQ-151 | Phase 41 | Blocked |
| REQ-152 | Phase 41 | Blocked |
| REQ-153 | Phase 41 | Blocked |
| REQ-154 | Phase 41 | Blocked |
| REQ-155 | Phase 41 | Blocked |
| REQ-156 | Phase 41 | Blocked |
| REQ-157 | Phase 41 | Blocked |
| REQ-159 | Phase 43 | In Progress |
| REQ-160 | Phase 43 | In Progress |
| REQ-161 | Phase 43 | In Progress |
| REQ-162 | Phase 43 | In Progress |
| REQ-163 | Phase 43 | In Progress |
| REQ-164 | Phase 43 | In Progress |
| REQ-165 | Phase 43 | In Progress |
| REQ-166 | Phase 43 | In Progress |
| REQ-167 | Phase 43 | In Progress |
| REQ-168 | Phase 43 | In Progress |
| REQ-169 | Phase 43 | In Progress |
| REQ-170 | Phase 43 | In Progress |
| REQ-171 | Phase 43 | In Progress |
| REQ-172 | Phase 43 | In Progress |
| REQ-173 | Phase 43 | In Progress |
| REQ-174 | Phase 43 | In Progress |
| REQ-175 | Phase 43 | In Progress |
| REQ-176 | Phase 44 | In Progress |
| REQ-177 | Phase 44 | In Progress |
| REQ-178 | Phase 44 | In Progress |
| REQ-179 | Phase 44 | In Progress |
| REQ-180 | Phase 44 | In Progress |
| REQ-181 | Phase 44 | In Progress |
| REQ-182 | Phase 44 | In Progress |
| REQ-183 | Phase 44 | In Progress |
| REQ-184 | Phase 44 | In Progress |
| REQ-185 | Phase 45 | Blocked |
| REQ-186 | Phase 45 | Blocked |
| REQ-187 | Phase 45 | Blocked |
| REQ-188 | Phase 45 | Blocked |
| REQ-189 | Phase 45 | Blocked |
| REQ-190 | Phase 45 | Blocked |
| REQ-191 | Phase 45 | Blocked |
| REQ-192 | Phase 45 | Blocked |
| REQ-193 | Phase 47 | In Progress |
| REQ-194 | Phase 45 | Blocked |
| REQ-195 | Phase 45 | Blocked |
| REQ-196 | Phase 45 | Blocked |
| REQ-204 | Phase 54 | Pending |
| REQ-205 | Phase 54 | Pending |
| REQ-206 | Phase 54 | Pending |
| REQ-207 | Phase 54 | Pending |
| REQ-208 | Phase 54 | Pending |
| REQ-209 | Phase 54 | Pending |
| REQ-210 | Phase 54 | Pending |
| REQ-211 | Phase 54 | Pending |
| REQ-212 | Phase 54 | Pending |
| REQ-235 | Phase 58 | Pending |
| REQ-236 | Phase 58 | Pending |
| REQ-237 | Phase 58 | Pending |
| REQ-238 | Phase 58 | Pending |
| REQ-239 | Phase 58 | Pending |
| REQ-240 | Phase 58 | Pending |
| REQ-241 | Phase 58 | Pending |
| REQ-242 | Phase 58 | Pending |
| REQ-243 | Phase 58 | Pending |
| REQ-244 | Phase 58 | Pending |
| REQ-245 | Phase 58 | Pending |
| REQ-246 | Phase 58 | Pending |
| REQ-247 | Phase 58 | Pending |
| REQ-248 | Phase 58 | Pending |
| REQ-249 | Phase 58 | Pending |
| REQ-250 | Phase 58 | Pending |
| REQ-251 | Phase 58 | Pending |
| REQ-252 | Phase 58 | Pending |
| REQ-253 | Phase 58 | Pending |
| REQ-254 | Phase 58 | Pending |
| REQ-255 | Phase 58 | Pending |
| REQ-256 | Phase 58 | Pending |
| REQ-257 | Phase 59 | Pending |
| REQ-258 | Phase 59 | Pending |
| REQ-259 | Phase 59 | Pending |
| REQ-260 | Phase 59 | Pending |
| REQ-261 | Phase 59 | Pending |
| REQ-262 | Phase 59 | Pending |
| REQ-263 | Phase 59 | Pending |
| REQ-264 | Phase 59 | Pending |
| REQ-265 | Phase 59 | Pending |
| REQ-266 | Follow-up | Deferred |
| REQ-267 | Phase 59 | Pending |
| REQ-268 | Phase 59 | Pending |
| REQ-269 | Phase 59 | Pending |
| REQ-270 | Phase 60 | Pending |
| REQ-271 | Phase 60 | Pending |
| REQ-272 | Phase 60 | Pending |
| REQ-273 | Phase 60 | Pending |
| REQ-274 | Phase 60 | Pending |
| REQ-275 | Phase 60 | Pending |
| REQ-276 | Phase 60 | Pending |
| REQ-277 | Phase 61 | Pending |
| REQ-278 | Phase 61 | Pending |
| REQ-279 | Phase 61 | Pending |
| REQ-280 | Phase 61 | Pending |
| REQ-281 | Phase 61 | Pending |
| REQ-282 | Phase 61 | Pending |
| REQ-283 | Phase 61 | Pending |
| REQ-284 | Phase 61 | Pending |
| REQ-285 | Phase 61 | Pending |
| REQ-286 | Phase 61 | Pending |
| REQ-287 | Phase 61 | Pending |
| REQ-288 | Phase 62 | Pending |
| REQ-289 | Phase 62 | Pending |
| REQ-290 | Phase 62 | Pending |
| REQ-291 | Phase 62 | Pending |
| REQ-292 | Phase 62 | Pending |
| REQ-293 | Phase 62 | Pending |
| REQ-294 | Phase 62 | Pending |
| REQ-295 | Phase 62 | Pending |
| REQ-296 | Phase 62 | Pending |
| REQ-297 | Phase 62 | Pending |
| REQ-298 | Phase 62 | Pending |
| REQ-299 | Phase 62 | Pending |

**Coverage:**
- v1 requirements: 268 total
- Mapped to phases: 265
- Unmapped: 3 ⚠️

---
*Requirements generated by Shipyard GSD synchronization.*
