# Phase 61: Criterion gate in phase review and secret handling - Research

**Researched:** 2026-12-30
**Domain:** Shipyard delivery plugin (Node.js host scripts, reviewer references, Gate 2, sandbox and redaction)
**Confidence:** HIGH for current-code facts; MEDIUM for the design recommendations; LOW for what Codex exposes of cloud-managed policy at run time
**Base checked:** `main` at `48dd58282` (v1.6.0) plus the phase 61 planning commit `0bc91f0e9`. All line numbers below are from this tree.

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

- **D-01** (ADR-042 R-1, REQ-277): Verdicts: the final phase code review returns `met`, `not met` or `not verifiable` with evidence for every acceptance criterion of every merged ticket. Every final review, delta included, judges every criterion. A missing verdict makes the review `incomplete` under the existing counters, so the host never accepts a `pass` without all verdicts.
- **D-02** (ADR-042 R-2, REQ-278): Blocking: `not met` blocks on its own, without a file and line. This amends ADR-032 for criterion verdicts only. A wrong or impossible `not met` is answered through the existing disagreement record and then by a person; no command is added.
- **D-03** (ADR-042 R-3, REQ-279): Live check: only a criterion that can be judged from the diff may block. A criterion that needs a command run or a stand is `not verifiable`, is sealed into the review result and is posted in the epic pull request comment. Plan verification commands stay checked by the host.
- **D-04** (ADR-042 R-4, REQ-280): Reach: the gate applies to phase code review of epic phases with `code_review: hold`. In `report` mode verdicts are shown and nothing is held. Under `direct-to-main` there is no gate. For epic phases the integrator keeps only the check of behaviour that spans tickets; under `direct-to-main` it keeps its full acceptance sweep.
- **D-05** (ADR-042 R-5, REQ-281): Criteria: a repair plan states a criterion that can be checked, never a reference to its Goal, and Gate 2 refuses a plan with no listed criterion.
- **D-06** (ADR-042 R-6, REQ-282): Source: the source of criteria is the requirements held in the repository. Gate 2 checks that every requirement of the phase is in a plan and that plan criteria cite their requirement ids. An external story is first recorded as a requirement.
- **D-07** (ADR-042 R-7, REQ-283): Migration: the new review and Gate 2 rules apply only to phases with no delivered ticket.
- **D-08** (ADR-042 R-15, REQ-284): Secrets: the redaction shapes named by the phase 59 reviews are closed, and the kept failure output is denied to every Codex launch and to the Claude tools.
- **D-09** (ADR-042 R-16, REQ-285): Cloud-managed Codex policy: where the outbound check can detect it, a grant is refused. Where it cannot, the grant applies, the host warns, records the fact and the README states the limit.
- **D-10** (ADR-042 R-17, REQ-286): Documentation: the README states the grant refusals, and where raw output is kept and that it is unredacted.
- **D-11** (ADR-042 R-18, REQ-287): Linux sockets: ADR-041 R-4 is restated: a Linux socket grant is refused in its sockets with a warning, not in the launch. No code changes.

**Planning mode**

- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: at most 15 tickets including one release ticket.
  A plan, module, state file, command, config key or contract that no decision needs is out of scope.
- Both runtimes (Claude and Codex) enforce the same criterion gate.
- D-04 and D-07 are entry conditions of the gate: the change that makes a missing or `not met` verdict hold an epic must
  not land before the rules that limit where it applies.
- A repair plan admitted by the conveyor must itself pass the gate (D-05), so a repair never loops on its own criterion.
- D-09 starts with a check of what the outbound check can see; the plan covers both outcomes.
- D-11 changes no code; record it in the documentation only.
- Add a dependency only when the child needs the parent's code or edits the same file.
- The release ticket bumps the version, regenerates `plugins/shipyard/` and writes `docs/releases`. It does not tag.
- A change to packaged plugin files is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`; list those
  mirror files in the plan that changes their source.
- Verification commands name the existing test files that pin the changed behaviour, including exact deny lists and
  launch argument tests. A command that needs the host sandbox or runs longer than 600 s must say so in the plan.
- Plans name no target repository, user or machine path.

### Claude's Discretion

CONTEXT.md has no discretion section.

### Deferred Ideas (OUT OF SCOPE)

- Carry-forward of criterion verdicts between rounds, a scripted copy of source criteria, a story-to-verdict manifest.
- A new operator command that retires a criterion, and any new review packet input such as verification receipts.
- Reading Jira or PRD stories at decomposition.
- Conveyor defects found while phase 60 was delivered: a later investigation.
- Removing the second Codex verification runner or duplicated helpers, and flaky-test cleanup.
</user_constraints>

<phase_requirements>
## Phase Requirements

Text of each requirement equals the decision of the same row above. [VERIFIED: .planning/REQUIREMENTS.md:259-269]

| ID | Short name | Research support |
|----|------------|------------------|
| REQ-277 | Verdicts | Pattern 2; `code-review-core.cjs` `normalizeFinal`, both hosts, `role-artifact.cjs` replay |
| REQ-278 | Blocking | Pattern 3; host-made BLOCKER finding, disagreement targets |
| REQ-279 | Live check | Pattern 4; `references/code-review.md`, `findingsComment`, PR hygiene pitfall |
| REQ-280 | Reach | Pattern 5; `evaluateGate`, `prepareIntegrator`, `references/integrator.md` |
| REQ-281 | Criteria | Pattern 6; `phase-repair.cjs` `renderPlan`, `validate-graph.cjs` |
| REQ-282 | Source | Pattern 6; `validate-graph.cjs`, `parsePhaseRequirements`, `decompose.md` |
| REQ-283 | Migration | Pattern 1; durable stamp in `tickets.json` |
| REQ-284 | Secrets | "D-08 evidence"; `command-runner.cjs`, `claude-runtime-host.cjs`, `codex-runtime-host.cjs` |
| REQ-285 | Cloud policy | "D-09 evidence"; `codex-runtime-host.cjs`, `codex-dispatch-adapter.cjs` |
| REQ-286 | Documentation | "D-10 and D-11 content"; `README.md` |
| REQ-287 | Linux sockets | "D-10 and D-11 content"; ADR-041, `README.md` |
</phase_requirements>

## Summary

Both runtimes already give the final reviewer every plan's criteria (`plan_acceptance` in the sealed packet), and one shared normalizer (`code-review-core.cjs` `normalizeFinal`) decides the verdict for both hosts and for the sealed-result replay. So the gate is one new result field (`criteria`) checked in that normalizer. No new packet input, command or state file is needed. [VERIFIED: codebase reads below]

Three facts change the plan compared with the INV-027 research. First, at final review time every ticket is merged, so D-07 ("no delivered ticket") cannot be evaluated by the review; it must be recorded before the first delivery. The smallest durable place is the tracked `.planning/graph/tickets.json`, written by Gate 2. Second, Gate 2 runs at the start of every delivery before `delivery-state.json` is rebuilt, and that file is gitignored, so a naive test would refuse old phases in a fresh checkout. Third, the epic PR comment is refused as a whole when it contains internal identifiers in repositories where PR hygiene applies, which threatens D-03.

For secrets, all shapes in INV-027's `redaction-shapes` item were executed against v1.6.0 and are still readable. The Claude tool rules miss the kept-output store, and two of the three Codex hosts do not deny it; both Codex gaps close with one line in the shared launcher. For D-09, the installed Codex CLI (0.180.0) has an `enterpriseManaged` config layer source in its app-server protocol, but the outbound check runs with an empty private `CODEX_HOME`, so whether it can see that layer is unknown and needs the spike.

**Primary recommendation:** Build in this order: (1) Gate 2 rules plus the per-phase stamp and the repair-plan criterion; (2) integrator narrowing keyed on the same stamp; (3) verdict normalization, blocking and publication on both runtimes; secrets and documentation tickets are independent of 1-3 except for shared files.

## Architectural Responsibility Map

| Capability | Primary Tier | Secondary Tier | Rationale |
|------------|-------------|----------------|-----------|
| Which phases are gated (D-07) | Gate 2 (`validate-graph.cjs`) | Tracked graph file | Runs before any delivery; already preserves recorded values across runs |
| Criteria existence and tracing (D-05, D-06) | Gate 2 | Planner instruction (`decompose.md`) | Computable from plan files and ROADMAP |
| Judging a criterion (D-01, D-03) | Reviewer model (`references/code-review.md`) | - | Only the model can read the diff against a sentence |
| Completeness and blocking of verdicts (D-01, D-02) | Host normalizer (`code-review-core.cjs`) | Sealer replay (`role-artifact.cjs`) | Computable; one function serves both runtimes |
| Holding the epic (D-04) | `phase-code-review.cjs` | epic runtime, gate trailer | Already reads `verdict` and `blocking_count` |
| Kept-output denial (D-08) | Runtime launchers | - | Sandbox and tool rules are built there |
| Redaction (D-08) | `command-runner.cjs` `redact` | - | Single redaction function |
| Cloud policy detection (D-09) | `codex-runtime-host.cjs` outbound check | dispatch adapter | The check and its evidence live there |

## Project Constraints (from CLAUDE.md)

No `.claude/CLAUDE.md` exists; these come from the root `CLAUDE.md`. [VERIFIED: CLAUDE.md:1-141]

- `plugins/delivery-pipeline/` is canonical. Never edit `plugins/shipyard` `host/` copies; regenerate with `make package-shipyard-codex`. A ticket that changes the packaged file set regenerates it.
- Deterministic scripts own computable decisions; "When adding a rule, add a focused unit or fixture test with it."
- Run `make test-fast` after each edit. `tests/smoke/docs-smoke.sh` is the contract for the documented host workflow.
- Shell scripts keep `set -euo pipefail`. Generated state stays in `.planning`. Preserve unrelated worktree changes.
- Update `README.md` when the supported command or installation flow changes.
- Change the runtime-file digest pin only with `make refresh-runtime-digests` and its trailer. The pinned files are `claude-dispatch-adapter.cjs` and `runtime-adapters.cjs` [VERIFIED: tests/unit/runtime-file-digests.json:2-5]; this phase needs neither.
- Model and effort selection goes through the resolve, validate, launch, receipt boundary (ADR-014 v10). This phase changes no selection.

## Standard Stack

No new libraries, services or packages. The phase is Node.js standard library code and Markdown inside the existing plugin.

| Need | Use | Where |
|------|-----|-------|
| Criteria parsing | `planAcceptanceCriteria(plan)` | `frontmatter.cjs:330-336` |
| Requirement line parsing | `parsePhaseRequirements(cleanRoadmap, n)` | `gsd-sync.cjs:410-418` (not exported; `parseRoadmap` is) |
| Verdict normalization | `normalizeFinal` / `normalizeResult` | `code-review-core.cjs:297-415` |
| Line identity for disagreements | `lineIdentity`, `parseDisagreements` | `code-review-core.cjs:643-662` |
| Tests | `node --test`, bash smoke scripts | `tests/unit`, `tests/smoke` |

**Installation:** none.

## Package Legitimacy Audit

No external package is installed by this phase. Packages removed: none. Packages flagged: none.

## Architecture Patterns

### System Architecture Diagram

```
ROADMAP "**Requirements**" + PLAN criteria
        |
        v
Gate 2 validate-graph ---- refuses (new phases): no criterion / id not cited / requirement in no plan
        |                  records per phase: gate applies (only while nothing is delivered; sticky)
        v
tracked tickets.json
        |                                             |
        v                                             v
final code review packet                       integrator packet
(plan_acceptance + gate flag)                  (sweep = cross-ticket | full)
        |
        v
reviewer returns criteria[] ---> normalizeFinal (both hosts + sealer replay)
        |                         |- missing verdict -> incomplete
        |                         |- "not met" -> host BLOCKER finding (unless disputed)
        |                         '- "not verifiable" -> sealed live-check list
        v
sealed verdict -> phase-code-review: status / gate (hold blocks, report shows)
        |-> commit status
        |-> epic PR comment (hygiene-safe criterion list)
        '-> repair admission -> phase-repair plan (criterion cites REQ ids) -> Gate 2
```

### Component Responsibilities (files per decision)

Source paths are under `plugins/delivery-pipeline/`. Each changed source has a mirror at `plugins/shipyard/host/plugins/delivery-pipeline/<same path>`; `decompose.md` and `deliver.md` also feed `plugins/shipyard/skills/shipyard-{decompose,deliver}/SKILL.md`. [VERIFIED: `git ls-files plugins/shipyard`]

| Decision | Claude side | Codex side | Shared | Pinning tests (`tests/`) |
|----------|-------------|------------|--------|--------------------------|
| D-01 | `scripts/claude-role-host.cjs`: `roleOutputSchema('code-review')` :1171-1180, `validateResult` :1242-1260, `makePrompt` :1041 | `scripts/codex-code-review-context.cjs`: `collect` :176-191, `prepare` prompt :270-283, `finish` :462-464 | `scripts/code-review-core.cjs`, `scripts/role-artifact.cjs` (`codeReviewResultData` :3267-3330, `authenticateCodeReviewAnswer` :3169-3206, `priorCodeReviewVerdicts` :3417-3423), `references/code-review.md` | `unit/code-review-core`, `code-review-parts`, `claude-role-host`, `codex-code-review-context`, `role-artifact`, `judgment-artifacts`, `judgment-contract` (:612-624 pins reference wording), `review-cascade-contract`, `decision-reference-contract` (parses the reference's example JSON) |
| D-02 | - | - | `code-review-core.cjs` (`disagreementTargets`, `parseDisagreements`, carry), `phase-code-review.cjs` (`fixTickets` :251-263, `originalLocator` :309-350) | `unit/code-review-core`, `phase-code-review` |
| D-03 | - | - | `references/code-review.md`, `phase-code-review.cjs` (`statusDescription` :288-307, `findingsComment` :352-387, publish :655-683) | `unit/phase-code-review-publish`, `pr-hygiene` |
| D-04 | `claude-role-host.cjs` `prepareIntegrator` :750-793 | reuses `prepareIntegratorContext` :795-798 (`codex-code-review-context.cjs:309`) | `references/integrator.md` :60-62, `phase-code-review.cjs` `evaluateGate` :235-249 | `unit/integrator-reference`, `complexity-rule-contract`, `decision-reference-contract`, `claude-integrator-parts`, `codex-integrator-parts`, `phase-code-review` |
| D-05 | - | - | `scripts/phase-repair.cjs` `renderPlan` :435-446, `scripts/validate-graph.cjs` | `unit/phase-repair`, `smoke/graph-validator-smoke.sh` |
| D-06 | - | - | `validate-graph.cjs` (:416-427 and a new phase-level check), `gsd-sync.cjs` (export the parser), `commands/decompose.md` :469-489 | `smoke/graph-validator-smoke.sh`, `unit/gate2-inputs-contract`, `smoke/docs-smoke.sh` |
| D-07 | `claude-role-host.cjs` `launchFor` :632-646 | `codex-code-review-context.cjs` :187-199 | `validate-graph.cjs` `view.epics` :738-740 | every Gate 2 fixture (see Pitfall 3) |

### Pattern 1: Gate applicability is recorded by Gate 2, not computed at review time (D-07)

**Why:** final review runs only when every ticket is merged: `finalSet` is `ticketSet.every(... entry.evidence.status === 'merged')` [VERIFIED: code-review-core.cjs:469-472]. At that moment "no delivered ticket" is false for every phase.

**Recommended:**
1. In `validate-graph.cjs`, for each epic compute "has a delivered ticket". If none, set a boolean on `view.epics[phase]` (name is the planner's choice, e.g. `criterion_gate`). If the previous view already carried it, keep it. `previousView` is already read for branch names [VERIFIED: validate-graph.cjs:119-129] and `view.epics[phase]` is built from an explicit field list `{ branch: e.branch, base: e.base, repos: e.repos, phaseDir: e.phaseDir, jira: e.jira }` [VERIFIED: validate-graph.cjs:739], so the field must be added there.
2. Apply the new Gate 2 refusals (D-05, D-06) only when the phase is gated.
3. Both hosts put the flag into the code-review `role_context` and integrator `role_context`, so replay reads it from the sealed packet.

`tickets.json` is tracked: `.gitignore` has `.planning/graph/*`, `!.planning/graph/tickets.json` and the comment "Only the ticket graph is a tracked input." [VERIFIED: .gitignore:9-13]

"Delivered" must not rest on `delivery-state.json` alone. It is gitignored, and `deliver.md` runs `validate-graph.cjs` before `state-sync.cjs` rebuilds it [VERIFIED: commands/deliver.md:656-667]. Treat a ticket as delivered when either holds: delivery-state status `merged`; or a tracked recorded-merge `*-SUMMARY.md` next to the plan (`gsd-sync.cjs` `recordedMerge` :662-679 accepts a summary only if it is exactly what `renderSummary` writes). `recordedMerge` is not exported today. Limit: with `delivery_pipeline.gsd_sync: false` no summaries are written, so in a fresh checkout an old delivered phase has no local evidence; the plan should test this case and the release note should name it.

### Pattern 2: `criteria[]` in the final result, checked by one normalizer (D-01)

- Expected set: for each entry of `plan_acceptance` whose ticket is merged in `ticket_set`, one key per criterion, `{ticket, index}` with `index` the 1-based position in `planAcceptanceCriteria` output. Both hosts already build `plan_acceptance` for all phase rows of the repository [VERIFIED: claude-role-host.cjs:616-634, codex-code-review-context.cjs:176-191].
- Verdict strings: `met`, `not met`, `not verifiable` exactly as D-01 writes them. Each entry carries bounded evidence.
- Required only for a final review of a gated phase. Portion reviews (`portion: !core.finalSet(...)`) never carry it.
- A missing entry sets `review_completeness: 'incomplete'` and adds a limitation naming the key. Unknown or duplicate keys are a refusal. The existing counter then gives one retry on the head: `INCOMPLETE_BOUND = 2` [VERIFIED: code-review-core.cjs:6-15, 480-485].
- Trap: today a claimed verdict that differs from the computed one throws `JUDGMENT_OUTCOME_MISMATCH` [VERIFIED: code-review-core.cjs:409-410]. A model that omits a criterion and claims `pass` must end as `incomplete`, not as a thrown refusal.
- Only the final session returns `criteria`; part reviewers see only their paths. The final reads code with git.
- Replay: `authenticateCodeReviewAnswer` rebuilds `options` from `context = packet.role_context` [VERIFIED: role-artifact.cjs:3169-3187], so pass the expected set and flag from that context there, identically to the live hosts.
- Add `criteria` to the Claude output schema and to both prompts, to `codeReviewResultData` output, and to the fixed field list of `priorCodeReviewVerdicts`; otherwise publication never sees it. Keep it out of the envelope (`ENVELOPE_MAX_BYTES = 8192` [VERIFIED: role-artifact.cjs:29]).

### Pattern 3: `not met` becomes a host-made BLOCKER (D-02)

The model gives no path or line. The host creates one finding per `not met`, so every existing consumer (`blocking_count`, `evaluateGate`, `fixTickets`, comment, sealer checks) keeps working.

- `rule`: a kebab-case label such as `criterion-not-met`; `id` derived from ticket and index.
- `path` = the plan file, `line_text` = the criterion's list line, `occurrence` = its position among equal lines. This is the key the existing disagreement record needs: entry keys are `path`, `line_text`, `occurrence`, `reason`, `recorded_by`, nothing else [VERIFIED: code-review-core.cjs:652-659]. No schema change and no new command.
- Compute this identity from the packet's plan text, not only from `git` at the head: `createSourceReader` reads tracked blobs [VERIFIED: code-review-core.cjs:117-133], and a target repository may not track `.planning`.
- The model supplies a fix ticket with a `not met` (title, scope, files, depends_on). Without one, `fixTickets` returns nothing for it (`severity === 'BLOCKER' && finding.blocking`, then reads `finding.fix_ticket`) [VERIFIED: phase-code-review.cjs:256-262] and an unattended run stops for a person.
- A recorded disagreement on a criterion makes that finding non-blocking; the verdict stays `not met` in the sealed list. `parseDisagreements` throws `DISPOSITION_TARGET_UNKNOWN` for a target that no prior finding holds, so criterion identities must be targets.
- Exclude these host-made findings from the prior-BLOCKER disposition protocol: every final review judges the criterion again (D-01), and today `resolved` plus a returned match throws [VERIFIED: code-review-core.cjs:384-388].
- Do not route them through the model-finding demotion: a model BLOCKER without `file`/`line` becomes a WARNING [VERIFIED: code-review-core.cjs:342-344].

### Pattern 4: Judging rules in the reference (D-03)

`references/code-review.md` must say: judge each criterion against the epic diff; `not verifiable` when it needs a command run or a stand, and also when it speaks about one ticket's own diff ("only these files change"), because the reviewer sees the whole epic. A criterion with no implementing code is `not met`. Plan verification commands stay with the host.

Publication: add a "needs a live check" list and the unmet criteria to `findingsComment` within its 60000-character bound, and count unmet criteria in the status description.

### Pattern 5: Reach and the integrator (D-04)

- `report` needs no new branch: `ok` is true for any complete current review in report mode [VERIFIED: phase-code-review.cjs:238-242].
- `direct-to-main` needs none for code review: it runs only on an epic PR.
- The integrator needs one. Its packet carries no mode today [VERIFIED: claude-role-host.cjs:771-781]. Add one field to `role_context` in `prepareIntegrator`: narrowed sweep only when `integration_mode` is `epic-stacked` (config values `'epic-stacked'` and `direct-to-main` [VERIFIED: pipeline-config.cjs:570]) **and** the phase is gated. Otherwise keep the full sweep, or old epic phases lose their only per-ticket check (D-07).
- Current step 3 text to replace: "Acceptance sweep: for every ticket, is each acceptance criterion actually satisfied in merged code (not just claimed in the PR body)? Spot-verify with the ticket's verification commands where cheap." [VERIFIED: references/integrator.md:60-62]

### Pattern 6: Gate 2 and repair plans (D-05, D-06)

Gate 2, gated phases only:
1. `planAcceptanceCriteria(content).length === 0` is an error.
2. Every id in the plan's `requirements` appears as a whole token in at least one criterion (see Open Question 1).
3. Every id on the phase's ROADMAP `**Requirements**:` line is in some plan's `requirements`. No ROADMAP, no line, or no heading means nothing to check.

`parsePhaseRequirements` matches `^###\s+Phase\s+N\s*:` and one line `\*\*Requirements\*\*\s*:` [VERIFIED: gsd-sync.cjs:410-418]. Export it rather than write a second parser.

`decompose.md` must tell the planner to cite ids in criteria and to record an external story as a requirement. Its current comment allows "add a REQ entry to ROADMAP, or use the tracker id" [VERIFIED: commands/decompose.md:471-473], and the Gate 2 message says "(or the external tracker id for imported plans)" [VERIFIED: validate-graph.cjs:420]; reword both for D-06.

Repair plan, today: `'## Acceptance criteria', '', '- Every file listed in Scope is changed as the Goal describes, and no other file is changed.'` [VERIFIED: phase-repair.cjs:443]. It references the Goal and its second half is false against an epic diff. The new criterion must cite the plan's `requirements` (already computed :480-482), or Gate 2 refuses the repair and it is held as `validation_failed`. See Open Question 2 for its wording. The invariant there: "reviewer text is block-quoted, so it can never open a plan section, a command or a criterion." [VERIFIED: phase-repair.cjs:426] D-13 makes one exception to the block-quoting: the cleaned fix title sits inside the host sentence.

### Recommended ticket slicing (by file contention)

1. Gate 2: criteria rules, stamp, fixtures, `decompose.md`.
2. Repair-plan criterion (depends on 1: same rules).
3. Integrator narrowing (depends on 1: needs the stamp).
4. Normalizer: `criteria`, completeness, host BLOCKER, disagreement targets (depends on 1).
5. Both hosts' packets, schema, prompts and the reference text (depends on 4). Land the reference edit once.
6. Sealer replay and projections (depends on 4; must merge with or before 5, or sealed results fail replay).
7. Publication: status, comment, hygiene (depends on 6).
8. Redaction shapes. 9. Claude tool deny rules. 10. Codex launcher denial. 11. D-09 spike and outcome. 12. README, ADR-041 note (depends on 11). 13. Release.

`role-artifact.cjs`, `claude-role-host.cjs` and `codex-code-review-context.cjs` are shared by 3-6; `codex-runtime-host.cjs` by 10 and 11.

### Anti-Patterns to Avoid

- **A separate criterion store or command:** out of scope. The sealed result and the disagreement file are enough.
- **Carrying `met` forward on delta reviews:** deferred by CONTEXT.
- **Gating on `delivery-state.json` at review time:** always false (Pattern 1).
- **Echoing criterion text in model output:** phase 58 has 285 criteria; keys plus evidence only.
- **One runtime first:** both must enforce the same gate; the normalizer and sealer are shared.

## Don't Hand-Roll

| Problem | Don't Build | Use Instead | Why |
|---------|-------------|-------------|-----|
| Criteria extraction | A second Markdown parser | `planAcceptanceCriteria` | Gate 2 and the packet must see the same list |
| ROADMAP requirement parsing | A new regex | `parsePhaseRequirements` | Same source of truth as the projection |
| Dispute of a `not met` | A new file or command | `code-review-disagreements.json` | D-02 |
| Blocking channel | A second hold flag | BLOCKER finding and `blocking_count` | Gate, status, sealer and repair already read it |
| Retry of a missing verdict | A format retry | existing `incomplete` counter | DECISIONS rejected a separate retry |
| Kept-output path | A literal path | `keptOutputDenyPath()` | Resolves symlinked ancestors, works when absent |

## D-08 evidence

### Secret shapes still readable on v1.6.0

Each was run through `require('plugins/delivery-pipeline/scripts/command-runner.cjs').redact` with a fake value; the value stayed readable. [VERIFIED: probe run this session]

| Group | Shapes (V = secret value) |
|-------|---------------------------|
| Escaped JSON | `{\"password\":\"V\"}`, `{\"client_secret\": \"V\"}`, `{\"apiKey\":\"V\"}`, `{\"authorization\":\"Basic V\"}`, `{\"set-cookie\":\"sid=V; Path=/\"}`, and the double-escaped `{\\\"password\\\":\\\"V\\\"}` |
| `rawHeaders` pairs | `[ 'Authorization', 'Basic V', ... ]`, `["x-api-key","V"]`, `[ 'cookie', 'sid=V' ]`, `['Proxy-Authorization','Basic V']`, the same across several lines. Only `Bearer V` is caught, and it leaves a broken quote |
| Flags | `--secret-key V`, `--credentials V`, `--credential V` (also in `displayCommand` argv) |
| Colon fields | `secret_key:`, `aws_access_key:`, `aws_secret_access_key:`, `private_key:`, `credentials:`, `db_passwd:`, `token_value:`, `secret-key:`, `{"secret_key":"V"}`, `{"secret-access-key":"V"}`, `{'secret_key': 'V'}`, `secret_key: "V"` |

Already redacted: `--secret-key=V`, `--password V`, `client_secret: V`, `x-api-key: V`.

Cause in code [VERIFIED: command-runner.cjs:32-54, 67-71, 99-119]:
- `SECRET_FLAG_NAME` = `'--[\\w-]*?(?:password|passwd|token|secret|api[-_]?key|(?:access|private)[-_]?key|authorization|cookie)'` has neither `secret[-_]?key` as a whole-flag ending nor `credentials?`.
- `ENV_FIELD` handles `:` for UPPERCASE names only; `redactCamelField` returns early unless `/[a-z][A-Z]/.test(name)`.
- No pattern reads `\"` quoting or an array pair.

Keep unchanged (negative tests; all unchanged today): `primary_key: id`, `sort_key: created_at`, `cache_key: abc`, `key: value`, `token_count: 12`, `max_tokens: 4096`, `--keys-file path`, `--credential-helper osxkeychain`, `monkey: banana`, `['content-type', 'text/plain']`, plus the list in `command-runner.test.cjs:927-937`.

Constraint: "every pattern here must stay linear on large untrusted text" [VERIFIED: command-runner.cjs:99]. Extend the adversarial megabyte inputs (`command-runner.test.cjs:949-964`) with the new prefixes (`\"`, `['`, `secret_key:`). `redactArgv` uses `SECRET_FLAG`, so fix the flag name once. Test file: `tests/unit/command-runner.test.cjs`; the excerpt consumer is `tests/unit/host-verification.test.cjs`.

The list comes from INV-027 RESEARCH-CONTRACT `redaction-shapes`; no other in-repository text of the phase 59 review wording names more shapes.

### Launch paths and the kept store

Store: `path.join(os.homedir(), '.local', 'state', 'shipyard', 'verification-output')` [VERIFIED: command-runner.cjs:441-443].

| Launch path | Today | Evidence | Change |
|-------------|-------|----------|--------|
| Claude, every launch (delivery, role, decompose, investigation) through `createClaudeCliLauncher` | Bash sandbox denies it; Read/Edit/Write/Glob/Grep rules do not | `denyRead: [archiveAuthority, keptOutput], denyWrite: [archiveAuthority, publications, keptOutput]`; `deny` lists only `evidenceGlob, archiveGlob` (+`publicationsGlob`) [VERIFIED: claude-runtime-host.cjs:818-838] | Add a kept-output glob to the `deny` list for all five tools |
| Codex delivery host | Denied | `additionalProtectedPaths: [stateRoot, roleArtifact.archiveAuthorityDirectory(scope.worktree), keptOutputDenyPath(),` [VERIFIED: codex-delivery-host.cjs:4757] | none |
| Codex decompose host | **Not denied** | `createCodexRuntimeHost` at `codex-decompose-host.cjs:492` passes no protected path | central fix |
| `codex-agent.cjs` | **Not denied** | `createCodexRuntimeHost` at :247 passes none | central fix |
| Host verification sandbox | Denied | `command-runner.cjs:661-662` | none |

Central fix, one place: `const hostProtectedPaths = normalizeProtectedPaths([archiveAuthority, ...(options.additionalProtectedPaths || [])]);` [VERIFIED: codex-runtime-host.cjs:1400]. Add `keptOutputDenyPath()` to that array. `normalizeProtectedPaths` removes duplicates [VERIFIED: codex-runtime-host.cjs:1065-1067], which matters because the dispatch adapter refuses duplicate `protected_paths` [VERIFIED: codex-dispatch-adapter.cjs:166].

Tests: Claude `unit/claude-runtime-host.test.cjs` (:300-313), `unit/codex-arch-review-context.test.cjs` (:954-965 pins exact Claude `denyRead`/`denyWrite` and deny globs), `unit/claude-role-host.test.cjs`; Codex `unit/codex-runtime-host.test.cjs`, `codex-delivery-host.test.cjs` (:589-590), `codex-decompose-host.test.cjs`, `codex-agent.test.cjs`, `codex-dispatch-adapter.test.cjs`.

## D-09 evidence

- The check: a direct probe, a proxy probe, then `config/read {includeLayers: true}` and `configRequirements/read` over `codex app-server`; any failure is `SANDBOX_OUTBOUND_UNVERIFIED` [VERIFIED: codex-runtime-host.cjs:1261-1302, 1362-1384]. It runs only when a grant applies (:1532-1540), which is macOS `workspace-write` only (:1467-1468).
- It runs with a private empty home: `const checkEnv = { ...env, CODEX_HOME: home };` [VERIFIED: codex-runtime-host.cjs:1367-1368].
- Codex CLI 0.180.0 app-server schema: `ConfigReadResponse` has `layers`, and a layer source `enterpriseManaged` (fields `id`, `name`) is described as "Enterprise-managed config layer delivered by the cloud config bundle." `configRequirements/read` answers carry no source field. [VERIFIED: `codex app-server generate-json-schema --experimental`, codex-cli 0.180.0]
- Unknown: whether an app-server without a sign-in loads the cloud bundle. It probably does not, because the bundle is tied to the account. [ASSUMED]

Spike, then one of two outcomes:
1. **Visible to the check:** `settingsRefusal` (:1327-1360) returns a reason when `layers` holds an `enterpriseManaged` entry (decide whether any entry refuses, not only a network one; D-09 says "where the outbound check can detect it, a grant is refused"). Name the cause and the operator step.
2. **Not visible:** warn at each granted Codex launch, record the fact, document it. The evidence object is an exact allow list: `'profile', 'base_profile', 'protected_paths', 'read_only_protected_paths', 'evidence_write_path', 'write_paths', 'grant'`, and `grant` must have exactly 3 keys [VERIFIED: codex-dispatch-adapter.cjs:148-160]. A new field must be added to that list and tested there (`unit/codex-dispatch-adapter.test.cjs`, `codex-runtime-host.test.cjs`).

A missing `enterpriseManaged` layer is not proof of no cloud policy unless the spike shows the check would have seen it. Older Codex versions may not report this source. [ASSUMED]

## D-10 and D-11 content

README section "Per-repository sandbox grants" is `README.md:836-892`. It already states cache-read refusals, the Linux behaviour and "Outbound network access stays denied." It lacks the following. [VERIFIED: README.md:836-892]

| Add | Code source |
|-----|-------------|
| A grant with automatic approval is refused: `'a sandbox grant cannot be combined with automatic approval'` | codex-runtime-host.cjs:1471 |
| A Codex launch with a grant is refused when outbound access is not proven denied (`SANDBOX_OUTBOUND_UNVERIFIED`) | codex-runtime-host.cjs:1383 |
| A granted read path that overlaps a protected signer path is refused | codex-runtime-host.cjs:1502-1503 |
| The same repository named twice is refused | executor-sandbox.cjs:234 |
| Failed verification output is kept in `~/.local/state/shipyard/verification-output`, unredacted, private to the account, at most 1 MiB per stream, pruned after 14 days at the next write; only the repair excerpt is redacted and only for known shapes | command-runner.cjs:424, 441-443; host-verification.cjs:15, 69-109 |
| The cloud-managed limit or refusal (D-09) | spike |

`docs-smoke.sh` refuses these words in the README: `docker container kubernetes k8s dockerfile compose image entrypoint` [VERIFIED: tests/smoke/docs-smoke.sh:15-19].

D-11: ADR-041 R-4 says "On Linux a socket grant is refused with a reason" [VERIFIED: ADR-041:29]. The code warns "Linux has no socket grant" and continues; on non-macOS the executor layers get no part of the grant and the verifier layer drops only the sockets [VERIFIED: executor-sandbox.cjs:239-248]. Restate as a dated note under R-4 in ADR-041, keeping the original line, and keep the README paragraph at :876-879. No code or test change.

## Common Pitfalls

### Pitfall 1: The gate is never active, or active on old phases
**What goes wrong:** computed at review time it is off everywhere; computed from a missing `delivery-state.json` it is on for old phases and Gate 2 stops delivery.
**Avoid:** Pattern 1. Test: final review of a gated phase with all tickets merged; fresh checkout with no delivery-state and a delivered phase.

### Pitfall 2: The hygiene screen drops the whole epic comment
**What goes wrong:** `INTERNAL_LEAK_RULES` refuse `T-NN-NN`, `Ticket:`, `Phase N`, `ADR-N`, `PLAN.md`, `ticket/`, `epic/`, `.planning/`, `.shipyard/`, `gate_status:` and the words `shipyard|gsd|conveyor` [VERIFIED: pr-hygiene.cjs:210-222]; one match refuses the comment [VERIFIED: phase-code-review.cjs:676-683]. Criterion text and plan paths hit these.
**Avoid:** screen each criterion line; replace a failing one with a neutral ordinal entry; never print the plan path or ticket id in the comment when hygiene applies. Give the disagreement locator through local `status` output instead. Repositories exempt from hygiene keep full text. Test with hygiene on.

### Pitfall 3: Every Gate 2 fixture breaks
**What goes wrong:** the smoke helper writes plans with only `## Goal` [VERIFIED: tests/smoke/graph-validator-smoke.sh:28-51].
**Avoid:** fresh fixtures have no delivered ticket, so they are gated. The D-05/D-06 ticket updates fixtures in the files that run `validate-graph.cjs`: `unit/{validate-graph-epic-jira,rc55-exact-plan-paths,plan-delivery,phase-repair,phase-code-review,jira-export,independent-phase-graph,independent-epic-package,gate2-inputs-contract,front,drift-needed,adr-bootstrap}.test.cjs`, `smoke/{graph-validator-smoke,codex-shipyard-smoke}.sh`, `live/live-round.sh`. Which of them really fail is found by running them.

### Pitfall 4: Verdicts do not fit the bounds
**What goes wrong:** results are capped: `RESULT_MAX_BYTES = 128 * 1024`, `findings` at 128 [VERIFIED: code-review-core.cjs:15, 306-307, 395]. Phase 60 had 145 criteria, phase 58 had 285.
**Avoid:** give `criteria` its own bound well above 128, bound evidence per entry (about 200-300 bytes), echo no criterion text, cap how many host BLOCKERs can be made (the 128-finding limit still applies; overflow must not turn into a `pass`).

### Pitfall 5: Sealed results stop replaying
**What goes wrong:** `authenticateCodeReviewAnswer` compares `stable(expected)` with the sealed result [VERIFIED: role-artifact.cjs:3200-3201]; an input the live host used but replay lacks breaks every new verdict.
**Avoid:** all inputs of the criterion check come from the sealed packet. Ship normalizer, hosts and sealer so no release state has one without the other.

### Pitfall 6: The upgrade resets rounds and can block the next review
**What goes wrong:** editing `references/code-review.md` changes the contract digest, sealed verdicts of open epics are skipped, rounds return to zero, and an existing disagreement file then fails with `DISPOSITION_TARGET_UNKNOWN` (INV-027 RISKS R8).
**Avoid:** edit the reference in one release only (already an ADR consequence). The release note states the reset and the manual step: remove stale disagreement entries. The conveyor itself should be upgraded between epics (RISKS R27).

### Pitfall 7: Old undelivered phases are refused at their next delivery
**What goes wrong:** D-07 gates a phase decomposed before the upgrade with nothing merged; its criteria cite no ids.
**Avoid:** expected by the decision. Make the Gate 2 message say what to add, and say it in the release note. It will be the common case: of 2028 criteria in this repository's 389 plans only 10 cite a `REQ-` id, and 5 plans list none. [VERIFIED: count over `.planning/phases` with `planAcceptanceCriteria`]

## Code Examples

```javascript
// Expected keys from the sealed packet (live hosts and replay use the same call)
const merged = new Set(context.ticket_set
  .filter(entry => entry.evidence?.status === 'merged').map(entry => entry.id));
const expected = context.plan_acceptance.filter(plan => merged.has(plan.id))
  .flatMap(plan => plan.acceptance.map((text, at) => ({ ticket: plan.id, index: at + 1, path: plan.path, text })));
```

```javascript
// claude-runtime-host.cjs, next to archiveGlob
const keptOutputGlob = `//${keptOutput.split(path.sep).filter(Boolean).join('/')}/**`;

// codex-runtime-host.cjs:1400
const hostProtectedPaths = normalizeProtectedPaths([archiveAuthority,
  require('./command-runner.cjs').keptOutputDenyPath(), ...(options.additionalProtectedPaths || [])]);
```

These are sketches built on values quoted above; names of new variables are free.

## State of the Art

| Old (INV-027, v1.5.0) | Current tree (v1.6.0) | Impact |
|-----------------------|-----------------------|--------|
| Line numbers of v1.5.0 | Phase 60 changed 40+ files, including `validate-graph.cjs` (keeps recorded branch names) | Use the lines here |
| Gate applies to "phases with no delivered ticket", mechanism open | `previousView` preservation exists and can carry a stamp | No new state file |
| "Whether a cloud layer is readable is unknown" | Protocol 0.180.0 names an `enterpriseManaged` layer | Spike has a concrete thing to look for |

## Runtime State Inventory

Not a rename phase. State that survives the upgrade and matters:

| Category | Item | Action |
|----------|------|--------|
| Stored data | Sealed review verdicts of open epics; `code-review-disagreements.json` | Owed again; release note (Pitfall 6) |
| Stored data | `tickets.json` without the new flag | First Gate 2 run sets it for undelivered phases |
| Live service config | None found | - |
| OS-registered state | None found | - |
| Secrets/env vars | None renamed | - |
| Build artifacts | `plugins/shipyard/` mirror and installed bundles | `make package-shipyard-codex`; reinstall |

## Environment Availability

| Dependency | Required By | Available | Version | Fallback |
|------------|------------|-----------|---------|----------|
| Node.js | all tickets | yes | used by probes this session | - |
| Codex CLI | D-09 spike | yes | 0.180.0 | document as not detectable |
| Claude CLI | live checks only | not visible in this sandboxed shell | - | unit tests |
| An enterprise-managed Codex account | proving D-09 detection | not available here | - | D-09 "cannot detect" branch; state what was not tried |
| `ctx7` | docs lookup | no | - | protocol schema from the installed CLI |

**Missing with no fallback:** none for the code. Positive detection of a cloud policy cannot be proven without a managed account.

## Validation Architecture

### Test Framework

| Property | Value |
|----------|-------|
| Framework | `node --test` and bash smoke scripts |
| Config file | none (`tests/unit/run.sh`, `Makefile`) |
| Quick run command | `node --test tests/unit/<file>.test.cjs` |
| Full suite command | `make test-fast` (may exceed 600 s; say so in a plan that uses it) |

Several host test files run in the `host` profile of the project's `verification_commands`; copy the exact allow-listed argv groups from `.planning/config.json` into plans.

### Phase Requirements to Test Map

| Req | Behaviour | Type | Command | File exists? |
|-----|-----------|------|---------|--------------|
| REQ-277 | missing verdict is `incomplete`; no `pass` without all | unit | `node --test tests/unit/code-review-core.test.cjs` | yes |
| REQ-277 | both hosts send and require `criteria`; replay matches | unit (host) | `claude-role-host`, `codex-code-review-context`, `role-artifact` tests | yes |
| REQ-278 | `not met` blocks with no file/line; disagreement releases it | unit | `code-review-core`, `phase-code-review` tests | yes |
| REQ-279 | `not verifiable` sealed, published, never blocks; hygiene on | unit (host) | `phase-code-review-publish` test | yes |
| REQ-280 | report holds nothing; integrator sweep by mode and flag | unit | `phase-code-review`, `claude-integrator-parts`, `integrator-reference` tests | yes |
| REQ-281 | repair plan passes Gate 2; empty criteria refused | unit + smoke | `phase-repair` test, `bash tests/smoke/graph-validator-smoke.sh` | yes |
| REQ-282 | uncovered requirement and uncited id refused | smoke | `bash tests/smoke/graph-validator-smoke.sh` | yes |
| REQ-283 | delivered phase keeps old rules in Gate 2, review and integrator | unit + smoke | as above | yes |
| REQ-284 | each shape redacted, negatives unchanged, linear time, deny lists | unit | `command-runner`, `claude-runtime-host`, `codex-runtime-host` tests | yes |
| REQ-285 | layer refuses, or warn and record | unit | `codex-runtime-host`, `codex-dispatch-adapter` tests | yes |
| REQ-286, 287 | README statements | smoke | `bash tests/smoke/docs-smoke.sh` | yes (add assertions) |

### Sampling Rate
- Per task commit: the changed test file.
- Per wave merge: `make test-fast`.
- Phase gate: `make test` before `/gsd-verify-work`.

### Wave 0 Gaps
None: every behaviour has an existing test file to extend.

## Security Domain

ASVS level 1 (project config).

| ASVS Category | Applies | Standard Control |
|---------------|---------|------------------|
| V2 Authentication | no | - |
| V3 Session Management | no | - |
| V4 Access Control | yes | sandbox and tool deny rules (D-08) |
| V5 Input Validation | yes | bounded, exact-shape checks of model output (`criteria`), plan text treated as data |
| V6 Cryptography | no new use | existing SHA-256 digests only |
| V7 Error handling and logging | yes | redaction before any excerpt or diagnostic |

| Threat pattern | STRIDE | Mitigation |
|----------------|--------|------------|
| Model claims `pass` while omitting criteria | Tampering | host computes the expected set from the sealed packet |
| Criterion or evidence text injects Markdown or instructions into the PR comment or a repair plan | Tampering | clean to one bounded line; block-quote; hygiene screen |
| Secret in kept output read by a model tool | Information disclosure | deny rules on every launch path |
| Secret survives redaction into a repair prompt | Information disclosure | shape tests; documented as known-shapes only |
| Cloud policy allows outbound access under a grant | Elevation of privilege | refuse when detected; otherwise warn, record, document |
| Catastrophic backtracking in new patterns | Denial of service | linear patterns, megabyte adversarial test |

## Assumptions Log

| # | Claim | Section | Risk if Wrong |
|---|-------|---------|---------------|
| A1 | An app-server with an empty `CODEX_HOME` does not load the cloud config bundle | D-09 evidence | If it does, detection is simple. The spike settles it (Open Question 4) |
| A2 | Older Codex versions do not report `enterpriseManaged` | D-09 evidence | A false "no policy"; README states the version checked |
| A3 | "Plan criteria cite their requirement ids" means each plan id is cited by some criterion | Pattern 6 | None: confirmed by D-12 |
| A4 | "Delivered ticket" means merged | Pattern 1 | None: confirmed by D-14 |

## Open Questions

1. **Must every criterion carry a requirement id, or must each requirement id of a plan be cited by some criterion?** RESOLVED (D-12): each requirement id of a plan is cited by at least one of its acceptance criteria; a criterion without an id is allowed.
   - What we know: D-06 says "plan criteria cite their requirement ids". INV-027 RESEARCH RV3 words it as a plan whose criteria "do not cite each of its requirement ids".
   - What's unclear: whether a criterion with no id is allowed.
   - Recommendation: each id of the plan is cited by at least one criterion; a criterion without an id is allowed. This refuses fewer correct plans.

2. **What text may a host-written repair-plan criterion carry?** RESOLVED (D-13): a fixed host sentence with the plan's requirement ids and one cleaned, length-bounded line, the fix title (no control characters, markup or newlines); when cleaning leaves nothing, the sentence names the listed files instead.
   - What we know: D-05 forbids a reference to the Goal. `phase-repair.cjs` states that reviewer text can never open a criterion. INV-027 RV2 says a sanitized title needs a human ruling.
   - What's unclear: without finding text the criterion can only speak about files or "the reported failure", which lives in the Goal.
   - Recommendation: a fixed host sentence with the requirement ids that embeds one cleaned, length-bounded line, the fix title (control characters, markup and newlines removed; `<` and backticks neutralized), for example `REQ-n: the change "<title>" is present in the diff.` If cleaning leaves nothing, name the files instead: `REQ-n: the listed files carry the change.`

3. **Is a phase with open ticket PRs and nothing merged a "phase with no delivered ticket"?** RESOLVED (D-14): yes. A delivered ticket is a merged ticket, so such a phase gets the new rules; the release notes tell the operator to upgrade between epics.
   - What we know: D-07's word is "delivered"; the graph statuses are `pending`, `branched`, `pr-open`, `merged` [VERIFIED: gsd-sync.cjs:585-588].
   - What's unclear: such a phase would meet the new Gate 2 refusals in mid-delivery.
   - Recommendation: merged only, as the word says; the release note tells the operator to upgrade between epics.

4. **If only a signed-in app-server can see the cloud layer, may the outbound check use the user's Codex sign-in?** RESOLVED (D-15): no. The check keeps its private empty `CODEX_HOME`; a policy layer it cannot see counts as not detectable: warn, record, document.
   - What we know: the check deliberately runs with a private empty `CODEX_HOME`.
   - What's unclear: with that isolation, the "refuse" branch of D-09 may never fire.
   - Recommendation: keep the isolation. Treat a layer the isolated check cannot see as not detectable: warn, record, document.

## Sources

### Primary (HIGH confidence)
- Current tree files read this session: `code-review-core.cjs`, `claude-role-host.cjs`, `codex-code-review-context.cjs`, `role-artifact.cjs`, `phase-code-review.cjs`, `phase-repair.cjs`, `validate-graph.cjs`, `frontmatter.cjs`, `gsd-sync.cjs`, `pr-hygiene.cjs`, `command-runner.cjs`, `host-verification.cjs`, `claude-runtime-host.cjs`, `codex-runtime-host.cjs`, `codex-dispatch-adapter.cjs`, `executor-sandbox.cjs`, `references/code-review.md`, `references/integrator.md`, `commands/deliver.md`, `commands/decompose.md`, `README.md`, `.gitignore`, `CLAUDE.md`, ADR-041.
- `codex app-server generate-json-schema --experimental` (codex-cli 0.180.0).
- Redaction probe with `node` against `command-runner.cjs`.

### Secondary (MEDIUM confidence)
- INV-027 `RESEARCH.md`, `RISKS.md`, `RESEARCH-CONTRACT.md`, `DECISIONS.md`; ADR-042; `docs/releases/v1.5.0.md`; phase 59 `INTEGRATION.md`.

### Tertiary (LOW confidence)
- Behaviour of cloud-managed Codex policy at run time: no source opened.

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH - no new dependency.
- Architecture: MEDIUM - the integration points are verified; the stamp, host-made BLOCKER and comment screening are designs not yet run.
- Pitfalls: HIGH for hygiene, delivery-state, bounds and replay (read in code); MEDIUM for fixture breadth.

**Research date:** 2026-12-30
**Valid until:** 2027-01-29, or until the next change to the files above; 7 days for the Codex protocol fact.
