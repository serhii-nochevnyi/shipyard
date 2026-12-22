# Portion review spike: a code review of a partly merged epic

Baseline commit: `25b0e80bf25492a05f4845224d4cf980dc8a5ce7` (Node v24.21.0).

Both hosts prepare a code review of an open epic PR whose ticket set mixes merged and unmerged tickets. Neither refuses on ticket state. An enrolled epic is different: its aggregate PR does not exist until every member has merged, so it has no portion to review.

## Probes

- `tests/unit/portion-review-spike-claude.test.cjs` drives `prepareCodeReview` through the Claude host (`claude-role-host.cjs:582`).
- `tests/unit/portion-review-spike-codex.test.cjs` drives `collect` through `codex-code-review-context.cjs` (`:85`, via `context.prepare`).
- `tests/unit/portion-review-spike.test.cjs` reads the enrolled coordinator (`epic-runtime.cjs`).

Each fixture has four tickets on one epic branch with `evidence.status` varied per case, an OPEN PR on `epic/38-...` against `main`, and a head equal to the worktree head.

## Claude host: `prepareCodeReview`

| Case | PR draft | Ticket statuses | Result |
|---|---|---|---|
| all merged | yes | merged, merged, merged, merged | accepted, launched once |
| half merged | yes | merged, merged, pr-open, pr-open | accepted, launched once |
| none merged | yes | pr-open x4 | accepted, launched once |
| missing status | yes | absent, merged, absent, merged | accepted, launched once |
| half merged | no | merged, merged, pr-open, pr-open | accepted, launched once |

## Codex host: `collect`

| Case | PR draft | Ticket statuses | Result |
|---|---|---|---|
| all merged | yes | merged x4 | accepted; binding carries merged x4 |
| half merged | yes | merged, merged, pr-open, pr-open | accepted; binding carries those statuses |
| none merged | yes | pr-open x4 | accepted; binding carries pr-open x4 |
| missing status | yes | absent, merged, absent, merged | accepted; binding carries null, merged, null, merged |
| half merged | no | merged, merged, pr-open, pr-open | accepted; binding carries those statuses |

## Enrolled coordinator

- `epic-runtime.cjs:940` (inside `verifyAggregate`, `:933`) throws `aggregate_membership_unsettled` unless every member is `merged`.
- `epic-runtime.cjs:1720` plans the aggregate create or ready action only when every member is `merged`.
- The runtime exports no aggregate verifier, so the probe asserts the refusal from source text and does not run it.
- Only `epic-runner.cjs` and `epic-runtime.cjs` contain `aggregate_create`.

An enrolled epic therefore has no aggregate PR while any member is unmerged, gets no portion review, and its final reviews still run in parts.

## Findings carried forward

- Keep in both prepares: OPEN state, boolean draft flag, head equal to the worktree head, `baseRefOid` as 40 hex, and the architecture-target requirement (`claude-role-host.cjs:588-596`, `codex-code-review-context.cjs:118-125`).
- No prepare refusal names ticket state today. The ticket set is bound through `phaseBinding` (`architecture-target.cjs:63-70`) with `evidence.status` copied as found, so a portion needs no relaxation to be prepared. It needs a rule that derives final or portion from the retained ticket set.
- The subject digest includes ticket statuses, so a portion subject changes whenever a ticket merges; a portion verdict cannot be mistaken for a final one by digest alone.
- The draft flag does not influence either prepare.
- A portion applies to non-enrolled epics only; an enrolled epic gets none.
- Each host ticket deletes its own probe (`portion-review-spike-claude`, `portion-review-spike-codex`); the portion-owed ticket deletes `portion-review-spike.test.cjs`.
