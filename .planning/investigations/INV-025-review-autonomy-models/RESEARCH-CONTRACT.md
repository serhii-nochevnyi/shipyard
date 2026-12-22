# Research contract

Base: `f6adb8543` (v1.3.0). Paths are relative to `plugins/delivery-pipeline/` unless they start
with another root. Research is read-only: run no delivery, no live round and no pdf-review.

## Items and audit evidence

Line numbers are the audit's; verify each before relying on it. An item may be rejected when the
evidence does not hold.

- **6 Compaction.** `commands/deliver.md` is 132 KB, 2053 lines; Step 0 starts at line 551. Claude
  Code documentation says a skill keeps its first 5,000 tokens after compaction (about 326 lines).
  No observed failure was searched for. Preferred fix: one instruction near the top.
- **9 Prompt debris.** T-47-05/08/16 text in `commands/deliver.md:64`, `skills/delivery-rules/SKILL.md:44`,
  `references/arch-review.md:40`, `references/pr-sentinel.md:39`; also `commands/investigate.md:239`,
  `commands/deliver.md:1882`. "leave changes uncommitted" (`SKILL.md:50`, `deliver.md:70`) against
  "Atomic commits" (`SKILL.md:259`, `deliver.md:974`). `scripts/deliver-dispatch.cjs:117` reads
  `row.critical`, which `validate-graph.cjs` never writes.
- **1 No ticket review.** `references/integrator.md:3` says individual PRs were reviewed. Of 94
  ticket PRs merged into epics from 2026-12-05 to 2026-12-21 in one target project, 7 had a bot
  review, 57 a quota refusal, 24 were skipped by bot settings, 6 had another bot comment.
  The merge gate is `scripts/sentinel.cjs:2157-2242`.
- **2 Report mode.** `scripts/phase-code-review.cjs:204` returns ok for any state in `report`;
  `scripts/deliver-dispatch.cjs:1757` relies on it for epic readiness.
- **3 Rounds.** `scripts/code-review-core.cjs:374,413` count every complete verdict. One phase spent
  three rounds on three `pass` verdicts. ADR-032 and ADR-035 set the present rule.
- **4 Serial reviews.** `commands/deliver.md:1814,2012`: any push re-owes code review, integration and
  architecture review in turn. One phase ran the integrator 8 times, another 4 times.
- **A Portioned review.** One 20k-line phase got four `incomplete` full reviews in a row because
  tests and docs were only sampled; three of them still found blockers.
- **B Bot quota.** 46 marked Shipyard requests on ticket PRs were followed by 32 quota refusals.
- **C Complexity.** No review role prompt names over-engineering; the architecture level is only
  informational at Gate 2 (`commands/decompose.md:646`).
- **5 Repairs.** `commands/deliver.md:1797,1995` send every fix through decompose Step 4 and a human.
- **7 Shared CI cause.** `scripts/failure-signature.cjs:382` filters by ticket. One advisory caused 12
  escalations on 12 tickets; about 17 of 175 escalations were not caused by the diff.
- **8 Epic CI.** `scripts/state-sync.cjs:1074` reads checks of ticket PRs;
  `scripts/deliver-dispatch.cjs:1738-1761` checks reviews only. Code reading only, no incident.
- **D File scope.** `scripts/scope-gate.cjs`. Two tickets stopped because a mandated change broke
  tests outside `files_modified`.
- **E External inputs.** At least 10 tickets of two phases stopped on access or approvals that were
  knowable at Gate 2.
- **F Run scope.** About 20 escalations only recorded that a ticket was not in this run.
- **G Models.** Active pins of the 5-5 ids: `scripts/runtime-adapters.cjs:23-24`,
  `scripts/auto-route.cjs:21-22`, `commands/deliver.md:278`, `README.md`, `CLAUDE.md`,
  `docs/gsd_multilevel_delivery_pipeline.md`, about 40 test files and captured fixtures. Policy version
  `adr-014.v9` in `scripts/model-policy-internal.cjs:26` and `scripts/runtime-adapters.cjs:28`.

## Questions per line

- **system-state:** confirm or refute every item above against the code; for each, name every
  production consumer and test that a fix touches; how the current review, repair and scope paths
  join; what can be deleted.
- **alternatives:** for M1-M8 the smallest change that meets it, then larger ones, with estimated
  production files and lines added and removed. Prefer deletion. Say what each new mechanism
  replaces, and which items make others unnecessary.
- **constraints:** rules from ADR-014, 021, 032, 033, 035, 036, 038, 039 that bind or must be amended;
  whether the model swap needs a new policy version, what happens to recorded dispatches, receipts
  and unfinished runs, which efforts the 5-6 ids support on the installed Claude Code; Codex parity;
  generated package, digest pin, live fixtures and release rules.
- **risks:** how each fix can fail in a long unattended run: unbounded repair loops once `pass` is
  free, a self-approved scope extension, portioned reviews that miss cross-ticket defects, a
  wrongly shared CI cause, stale verdicts after a batch fix, and a mixed-version upgrade.
