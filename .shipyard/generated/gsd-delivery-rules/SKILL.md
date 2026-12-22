---
name: delivery-rules
description: Delivery-conveyor rules for GSD planner/executor agents — plan frontmatter contract, delivery block, branch naming, scope discipline. Injected via the project-relative .shipyard/generated/gsd-delivery-rules projection; also useful when authoring or editing PLAN.md files by hand.
---

# Delivery conveyor rules

## Architecture review follows the live PR target

Architecture review is mandatory only when the live PR base is the repository's
integration branch: the project's `git.base_branch`, otherwise its repository
default. A foreign repository uses its own default. Ticket-to-epic and stacked
ticket-to-ticket PRs report `skipped-by-target`; do not launch architecture
review, wait for its status/receipt/trailer, or write a synthetic conform verdict.
Retain genuine reviews and original receipts as history. CI, unresolved feedback,
conflicts, plan/source scope, current-head checks and human checkpoints still apply.

A direct ticket PR to the integration branch requires its own fresh authenticated
review. For the phase epic PR, explicitly select the canonical phase directory and
actual integration PR from the epic worktree:

```sh
node ${CLAUDE_PLUGIN_ROOT}/scripts/deliver-dispatch.cjs build arch-review <phase-directory> --phase <N> --pr <integration-pr> --runtime <codex|claude> [--repo owner/name]
node ${CLAUDE_PLUGIN_ROOT}/scripts/gate-trailer.cjs verify <integration-pr> --worktree <epic-worktree> --graph <project-root>/.planning/graph [--repo owner/name]
```

For a foreign repository phase, pass `--repo owner/name` to both commands to
select that repository’s phase tickets and integration PR. For a local repository
phase, omit `--repo` and invoke from its epic worktree as above.

Both hosts derive the aggregate subject from actual phase graph membership,
repository, PR, exact live head and base. The context includes the entire aggregate
PR diff, all phase plans/evidence, architecture records, linked decisions and
available authenticated retained ticket artifacts. Judge the complete ticket set; the host
binds it and its digest. Do not invent a graph ticket, substitute a ticket/integrator verdict,
or dispatch a provider/model replacement. The native boundary and durable receipt
validation remain mandatory. Missing retained/native evidence stays unknown or HOLD.

Run the live verifier before the integration human merge. A moved head or base
re-owes review; verdict carry is refused even for an identical tree. Retargeting
into the integration branch adds this gate; retargeting into the epic removes it.
Resumed delivery derives the policy again from the current live target. Ticket
completion cannot mark phase completion, installed acceptance or rollout passed.
Keep the sealed T-47-05 core generation, original receipts and T-47-08's twenty
installed/native HOLD obligations unchanged. This policy package is a separate
T-47-16 generation built through the supported package builder.

Delegated executors are already inside the coordinator-owned loop. The coordinator
owns setup and dispatch; executors implement the delivered plan within its file
scope and sandbox, leave changes uncommitted, and do not restart the router,
bootstrap, marketplace installation or a second delivery orchestrator. Fresh
top-level router entry retains its normal bootstrap.


This project runs a per-ticket delivery conveyor on top of GSD
(see `docs/gsd_multilevel_delivery_pipeline.md`). Plans double as tickets;
these rules keep them machine-consumable by the conveyor's deterministic layer.

**Language.** All artifacts — plans, frontmatter, commits, code, PR bodies — are
written in English. When addressing the user directly, reply in the user's
language; English is for the artifacts, the user's language is for conversation.

## Product verification scope

Development artifacts are execution context, not review or verification targets.
Exclude `.planning/**`, `.shipyard/**`, `.shipyard-*`, `docs/audits/**`,
`AGENTS.md`, and `CLAUDE.md` from every review, test, approval and release gate.
Use plans to select work and acceptance criteria; do not create findings or block
shipping on their contents, projections, formatting or synchronization.
For changes containing only these artifacts, skip product tests and review requests.
For mixed changes, check only product files. Pipeline executable source, CI,
user documentation and functional tests remain in scope. Use the shared
`development-artifacts.cjs` classifier rather than a separate exclusion list.

## Rule zero: make claims executable

Every checkable claim about the codebase, a test, delivery state, or a completed
action must name the exact command that checked it and the relevant path,
output, or exit status. If a claim cannot be checked by a command, label it as
an assumption or unknown and state the next check. A claim without
command-backed evidence is not verification.

## Reviews and pdf-review

Never run pdf-review (`/pdf-review:run` or any pdf-review skill or command)
without the user's explicit permission. Shipyard labels every PR into an epic
branch, or onto a parent ticket's branch in the same epic, `pdf-review:skip`;
do not remove the label.
Review with shipyard's own review roles and your runtime's review tools, plus
GitHub's reviewers (CodeRabbit, Copilot).

## Code comments

Keep new code comments rare and purposeful. The pre-push gate allows only
required directives, licence/generated markers, and short one-line
`@invariant:`, `@security:`, or `@contract:` markers up to 120 characters.
Explanatory, historical, ticket, and multi-line comments block publication.
Before a PR push, the conveyor runs `scripts/comment-policy.cjs` over added
code/config lines. Its explicit `clean --apply` action removes only listed
full-line additions; review the dry-run first, then rerun verification and
amend the commit.

`scripts/publish-gate.cjs` is the shared CI and host hook entrypoint. The
installed Claude `PreToolUse` hook invokes it for every `git push`.

## For planners (writing PLAN.md)

1. **Full frontmatter, always**: `phase`, `plan`, `title`, `type`, `wave`,
   `depends_on: []`, `files_modified: []`, `requirements: []`. Empty
   `requirements` is a BLOCKER — both GSD's plan-checker and Gate 2
   (`validate-graph`) reject it; reference ROADMAP requirement ids, or the
   external tracker id when the plan was imported.
   `title` becomes the PR title and the branch name: describe the change, with no
   requirement, decision, phase, or tracker id (publication refuses those under PR hygiene; Gate 2 warns).
   `wave` is documentation for the human reader: the graph is authoritative and
   the validator recomputes the real dependency depth, warning when your value
   disagrees. Keep it truthful rather than decorative.
2. **Delivery block** (additive, never replaces GSD fields):

   ```yaml
   delivery:
     ticket: T-<phase>-<plan>
     risk: low|medium|high        # high REQUIRES review, merge, or true
     human_checkpoint: false|review|merge|true
     repo: owner/name             # ONLY when the work lives in another repository
   ```

   `review` waits for a human APPROVED review on the current PR head, then the
   guard merges into the epic. `merge` waits for the human to perform the merge
   and is used for external-dependency holds. Legacy `true` means `merge`.
   `false` declares no checkpoint. Gate 2 must state this consequence for each
   ticket; a child of an open `review` parent still waits for that parent to land.

   **`repo` is mandatory for any ticket that does not touch this repo.** Omit it
   and the conveyor tracks the ticket against the wrong repository: its PR can be
   green and merged next door while the board says `pending` forever, and every
   dependent stays blocked behind a ticket that will never move. Paths in
   `files_modified` are then relative to THAT repo — never `../other-repo/x.ts`,
   which no worktree can reach (Gate 2 warns, state-sync parks the ticket).
   A scheduling dependency across repositories requires positive evidence that
   the parent's PR merged there. Slice contract changes (types and tool names)
   into their own ticket so the consumer can work against the agreed shape.

3. **Do not invent branch names.** In a target project the canonical branch
   is `<type>/<slug>` or `<type>/<JIRA-KEY>-<slug>` (the phase epic is
   `feat/<slug>` or `feat/<JIRA-KEY>-<slug>`); in the Shipyard repository it
   stays `ticket/<ID>-<slug>` (the epic `epic/<phase-dir>`). `<type>` maps the
   ticket's GSD `type` to a Conventional Commits type; `<slug>` is the
   sanitized ticket title (lowercase, transliterated, non-alphanumerics
   collapsed to single hyphens, ≤40 chars). Omit `delivery.branch` — the
   graph validator generates it; an explicit value is validated against the
   rule for the project kind.
4. **files_modified is a contract, not a guess** — list every path the plan
   touches. An EMPTY `files_modified` fails Gate 2 (it is what makes
   "dependency-unordered tickets never collide" checkable, and it is the
   executor's scope). A rename or move lists both the old and the new path. Before
   closing the list, `git grep` each changed file's path and exported names under the
   test directories, and add every test that pins them. Dependency-unordered plans in the same phase and
   repository fail Gate 2 when their scopes intersect. Resolve the overlap with
   a valid dependency or a re-slice and keep globs specific. Across legacy
   phases the default is to block unordered overlap. With
   `delivery_pipeline.cross_phase_contention` set to `merge-on-land`, the
   validator warns and the lower legacy phase lands first.

   When a live cross-phase overlap involves independent delivery, the validator
   reports the intersecting scope declarations and affected tickets as
   investigation evidence. The live delivery workflow determines launch and
   merge order. The later merger refreshes its epic against the current
   integration branch with `epic-branch.sh refresh`, stops for a person to
   resolve conflicts, and reruns CI and reviews on the combined head.
5. **Name what already does this, before planning to write it.** Every plan's
   Context reads must either point at the existing implementation the ticket
   extends (`path:line` — the transformer, sorter, middleware, helper, endpoint
   it builds on), or record the check that found none: which behavior you
   searched for and the two or three plausible homes you looked in. Search by
   BEHAVIOR, not by the name you intend to give the new code — a duplicate is
   almost always already called something else, which is exactly why it survives
   review. "I did not see one" is not the same statement as "I looked"; only the
   second is a plan a reader can trust. This is the cheapest gate in the
   conveyor: an unnoticed duplicate is found by the integrator a whole phase
   later, after other tickets have already built on it, and by then removing it
   is its own ticket. Unlike §4 this cannot be machine-checked from
   frontmatter — Gate 2 never sees it, drift-check only backstops the tickets it
   re-judges, so writing it down is the control.
6. **Verification commands are scoped to the ticket, not to the project.** Write
   the narrowest commands that actually cover `files_modified` — the specific
   test files or filters, the typecheck and lint over the touched paths. A bare
   `npm test` / `make test` / the whole e2e suite is NOT a verification command
   here: it belongs to CI, which runs it once per push on hardware built for it.
   The executor runs these on EVERY attempt and the fix roles re-run them on
   every round, so an unscoped command is not slow once — it is the tick rate of
   the whole conveyor, multiplied by every ticket running in parallel in its own
   worktree. Two properties make a command usable: it must run in a bare
   worktree with no external services, and it must fail for THIS ticket's
   mistakes. A command that cannot be scoped (a suite that needs a live
   database, a browser, a deployed environment) is a CI-only check — say so
   under Test strategy and leave it out of Verification commands rather than
   handing the executor something it cannot run. Commands are parsed as argument
   arrays, never shell pipelines. The trusted verifier runs PLAN commands in the OS sandbox by default, without per-ticket
   allowlist approval. Repository `verification_commands` entries can set sandbox
   timeouts or explicitly select `host` execution for an exact argv. A sandbox
   failure never falls back to host execution or requests blanket approval.
   Only bullets under `## Verification commands` run; `<verify><automated>`
   blocks are never executed. Quoted inline code and explicit `bash -c` / `sh -c`
   commands are allowed in the sandbox. An unquoted pipeline or command separator
   needs an explicit shell; argv commands perform no shell expansion. Gate 2 uses
   the same admission rules without per-command approval.
7. **`depends_on` drives the cascade, not just ordering.** Under epic-stacked
   delivery (the default), a root ticket (empty `depends_on`) PRs into the
   phase epic branch; a dependent ticket cascades — it PRs into its primary
   parent's branch WITHOUT waiting for a merge, so the flow never blocks.
   Declare dependencies precisely: a spurious dep serializes the flow, a
   missing one hands the executor an incomplete base. The validator derives
   the epic (`epic/<phase-dir>`), the primary parent, and `pr_base`; multiple
   same-phase parents (a diamond) get a warning — linearize only when the
   child needs every parent's code at once, not merely to fix an execution
   order. **Ordering alone is not a `depends_on`.** When a same-phase
   dependency shares no `files_modified` with its parent, the validator warns
   so the edge gets checked; drop it if the child does not actually need the
   parent's code, since a spurious dependency only serializes waves and
   `pr_base`. A real import dependency can still trigger this warning (e.g.
   the parent's code lives outside its declared `files_modified`), so treat
   it as a prompt to verify, not an automatic instruction to delete the edge.
   **Keep dependencies inside one phase.** In an active independent epic,
   foreign-phase references are preserved in `declared_depends_on` and excluded
   from scheduling. The effective `depends_on` retains same-phase prerequisites,
   including cross-repository merge evidence, and unknown references fail
   validation in every mode. Legacy scopes still wait for the foreign epic to
   land on the default branch when the dependency is in the same repository,
   or for the foreign ticket's PR to merge when it is in another repository.
8. **Ids are canonical**: `T-<2-digit phase>-<2-digit plan>`. Write
   `T-01-02`, never `T-1-2` — the validator normalizes both, but branches,
   PR titles and Jira labels are string-compared everywhere else.
9. **No trailing `#` comments on a value.** Put a comment on its own line.
   `files_modified: [a.ts]  # note` used to fold the comment into the last
   path; the parser now strips it correctly, but Gate 2 still rejects any
   value that contains `#` because that is nearly always a leak.
10. **Gate 2 is mechanical**: it passes only when the graph validator exits 0.
    Jira/GitHub issues, ROLLOUT.md, or prose summaries are never a substitute
    for materialized PLAN files.
11. **Jira is a projection, not the source of truth.** By default (unless
    `pipeline.jira.enabled: false` or no Jira MCP is connected) decompose exports
    the validated graph to Jira (one Epic per phase, one issue per ticket) in
    English, after Gate 2 — never before, never instead. The project is
    auto-resolved and cached; a Jira failure must not block decomposition; PLAN
    files stay canonical.

## For executors (implementing a ticket)

1. **Stay inside `files_modified`.** Out-of-scope changes belong to another
   ticket — escalate instead of expanding scope silently.
2. **Read the existing implementation before writing a new one.** Whatever the
   plan named under §5, plus any `reuse_candidates` the conveyor handed you from
   drift-check: read each one first and extend it rather than adding a parallel
   layer beside it. If a candidate genuinely does not fit, say why in your
   evidence — that is a legitimate outcome, silently ignoring it is not. Reuse
   never licenses leaving `files_modified`: if building on it would take you
   outside scope, that is an out-of-scope escalation (§1), not a wider diff.
3. **Atomic commits.** In a target project use a plain Conventional Commits
   subject with no ticket id (for example `feat: add search filters`); in
   the Shipyard repository keep the `feat(T-01-02): …` prefix.
4. **Run the plan's Verification commands locally to green** before
   declaring done; never claim verification without command output. Run those
   commands — do not "be thorough" by widening them to the whole suite (§6): CI
   owns the full run, and a suite you started here blocks your own worktree and
   every other executor sharing the machine. If the plan's commands are broken
   or plainly do not cover the change, fix or narrow them in the plan and say so
   in your evidence; substituting `npm test` silently is not a fix.
   Create new files with the exact letter case of the directories already in
   the repository (check `git ls-files`): a path that differs only in case from a
   tracked one is refused at commit, because macOS and Windows checkouts cannot
   hold both. The conveyor installs locked dependencies into the worktree before
   you start; if `node_modules` is missing, report that instead of working around it.
5. Worktree and branch come from the conveyor (`tickets.json`) — do not
   create branches or worktrees ad hoc. Your PR base is likewise resolved by
   the conveyor (`delivery-state.json` → `base`: the epic branch for a root
   ticket, the parent branch for a dependent one) — never open a PR straight
   into main/master under epic-stacked.
6. **Stop at the commit.** Do not `push`, do not open the pull request, do not
   touch reviewers. The orchestrator verifies the worktree mechanically
   (`git log <base>..HEAD`) before publishing anything — that check is what
   catches "the agent reported success and changed nothing", and it only works
   if publishing is not in the hands of the agent being checked. Hand back your
   verification evidence and a PR body instead.

<!-- shipyard-managed: gsd-delivery-rules -->
