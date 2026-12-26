# Research

Base `f6adb8543` (v1.3.0). Four sealed lines, dispatched on `claude-sonnet-5-5`/`xhigh` with verified
application receipts. Full evidence: `research/system-state.md`, `research/alternatives.md`,
`research/constraints.md`, `research/risks.md`. Paths are relative to `plugins/delivery-pipeline/`.

## Current system state

No audit item was refuted. Corrections and additions to the audit:

- **Rounds (M4).** One list, `countableVerdicts` (`scripts/code-review-core.cjs:374`), is at once the delta
  lineage, the round number, the spend and the repair gate. Dropping `pass` from it would break delta
  coverage. Sealing (`scripts/role-artifact.cjs:3259`), lineage (`:3050`) and replay (`:3304`) also use the number.
- **Report mode (M3).** Four consumers use `evaluateGate().ok`: `scripts/deliver-dispatch.cjs:1748,2819`,
  `scripts/epic-runtime.cjs:916` and the CLI gate. `report` is also the documented exit at `limit` and `incomplete`.
- **Bot requests (M3).** The publish ledger requires its `reinit` stage to complete. `scripts/reviewers.cjs:789-793`
  already has an early return that requests nothing and still completes the stage.
- **Commit rule (M1).** The live path is "do not commit": the Claude host passes `hostFinalizesCommit: true`
  (`scripts/claude-delivery-host.cjs:94`). "Commit atomically" survives in `SKILL.md:259`, `commands/deliver.md:974`
  and a default hint in `workflows/executors.mjs:213`.
- **`row.critical` (M1).** No graph writer. Read in four scripts. The `critical` policy signal itself is live.
- **`R8 INCOMPLETE` (M1)** is pinned by `tests/unit/deliver-builders-contract.test.cjs:107`.
- **Epic CI (M7).** `scripts/front.cjs:1880` builds wait targets from tickets only; no reader of epic PR checks exists.
- **Reviews in the phase (M3).** The Claude code-review host accepts an open draft epic PR and does not require
  all tickets merged. The Codex host was not checked. Sentinel, front and state-sync never read the phase
  code review, so an early review cannot block the stack.

## Constraints

- **Policy version.** `adr-014.v10` is required, with `adr-014.v9` added to `RETIRED_POLICY_VERSIONS`
  (`scripts/run-store.cjs:272`). Records under v9 are not migrated; their work is rerun, on both runtimes.
- **No new role.** A new role would change both model grids. Reuse `code-review`, `integrator`, `arch-review`.
- **References.** An edit to `code-review.md`, `arch-review.md` or `integrator.md` re-owes sealed verdicts once.
  All such edits belong in one release.
- **File scope.** One matcher, `scripts/path-owner.cjs`, decides ownership in seven consumers. Plan and graph
  digests must stay exact, so an extension means a new attempt or a side record.
- **CI signatures.** Per-ticket windows and receipts stay per ticket; only the repair work can be shared.
- **Decisions in scripts.** A decision that decides whether work continues belongs in a script (`.planning/ROADMAP.md:10`).
- **Amendments needed:** ADR-014 (ids, v10), ADR-032 (review order, reviews during the phase, `report`),
  ADR-035 (what spends a round). ADR-021, 033, 036 and 038 bind but need no change. ADR-039 is only proposed.
- **Delivery.** Generated mirror, digest pin with its trailer, comment policy, and fresh live receipts for both
  runtimes at the released tree.

## Checks made after the lines, by the orchestrating session

The research sandbox could not start `claude` and had no network.

- **Models and efforts.** On Claude Code 2.1.355 on 2026-12-22, one session per grid pair was run and its transcript
  read. Observed model and effort equal the request for `claude-sonnet-5-6` at `low`, `medium`, `high` and `xhigh`
  and for `claude-opus-5-6` at `high`. These probes are not dispatch receipts; the release still needs those.
- **Policy identity.** On a scratch copy with the 5-6 ids, the hash changes. With `adr-014.v9` kept, a recorded v9
  policy resolves to a hash conflict, which the store does not drop. With `adr-014.v10`, v9 becomes unsupported,
  which the store drops once v9 is retired. The full store read was not executed.
- **Compaction.** Claude Code documentation (`code.claude.com/docs/en/skills`, read through Context7): after
  auto-compaction the most recent invocation of each skill is re-attached with its first 5,000 tokens. No observed
  failure was searched for.
- **Incomplete reviews.** The four `incomplete` reviews of the 20k-line phase state their own cause: production code
  was read in full, test and doc diffs were only sampled.

## Domain and prior art

- Commit `43254ef89` is the template for the model swap: 38 files, +254/−253, about 13 production lines.
- Phase 54 (round extension) calibrates review-core changes: 16 tickets, production +369/−122, tests +2266/−361.
