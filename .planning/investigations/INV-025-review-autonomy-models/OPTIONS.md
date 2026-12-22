# Options

Sizes are estimates from `research/alternatives.md`. They exclude the generated mirror and tests unless named.

## Option 0 — Do nothing

Fails every Must criterion.

## Option A — Minimal

The smallest change per criterion inside existing scripts and prompts. No new script, durable file, config key
or contract id.

- **M1:** one instruction near the top of `commands/deliver.md`; delete the history text; one commit rule.
- **M2:** new ids, `adr-014.v10`, v9 retired.
- **M3:** `report` accepts any verdict but needs a complete review of the head; `reinit` asks no bot on a
  ticket-to-epic PR; `deliver.md` tells the orchestrator to run a delta code review after a portion of merges; the
  integrator prompt stops claiming a review.
- **M4:** spend is counted separately from lineage. One total ceiling on complete reviews per epic PR, taken from the
  same sealed history, bounds free passes. It also bounds M6, because each repair moves the head and
  owes a new code review.
- **M5:** the three reviews run on one head; Step 5 merges their findings into one fix set.
- **M6:** `fix-tickets` marks a fix whose files the phase already owns; it gets a plan and the mechanical part of
  Gate 2 without a human. Architecture review of the repaired head guards the ADR decisions.
- **M7:** a signature already under repair on another ticket makes this ticket wait; `scope-gate` can say that an
  outside path is extendable; Gate 2 asks about external inputs; out-of-scope tickets are listed, not parked; epic PR
  checks are recorded and gate readiness.
- **M8:** one rule in the integrator and architecture review prompts.

## Option B — Balanced

Option A, plus scripts in place of prompt duties: a computed `portion_owed` duty, and one new `phase-repair.cjs` that
collects findings from all three reviews, epic CI and shared causes and keeps a repair counter.

## Option C — Full

Option B, plus ADR decision ids checked before a repair, a durable CI-cause record, a durable scope-extension
ledger, removal of the duplicated architecture-review preamble, and the `RESEARCH-CONTRACT.md` template. Research
expected the decision ids to need a new contract id. A later check found they do not: T-54-08 added a sealed field
under the same id.

## Comparison

| | A — Minimal | B — Balanced | C — Full |
|---|---|---|---|
| Production files touched (estimate) | 24–27 | 26–30 | 33–40 |
| Production lines added / removed (estimate) | +300–540 / −80–140 | +600–1000 / −140–250 | +970–1650 / −310–550 |
| Test lines (estimate) | +1000–1800 / −300–500 | A plus 600–1000 | B plus 900–1500 |
| New state, contracts, schemas, commands, config keys | 1 state field, 2 flags, 1 output field | A plus 1 script, 1 counter, 1 duty, 0–1 key | B plus 2 durable files, 1 sealed field |
| Tickets (estimate) | 13–18 | 21–30 | 33–50 |
| Must criteria met (list any that fail) | all | all | all |
| What it adds over the previous level | — | scripts enforce what A leaves to prompts | check of ADR decisions before a repair; durable records |
| Later upgrade to the next level without rework | yes | partly: decision ids change sealed schemas | — |
| Risks | a skipped portion makes the final review larger | one more module to maintain | a new sealed field, longest phase |
| What it forecloses | nothing | nothing | nothing |

Attachable to any option: removal of the duplicated preamble (about −110 to −150 lines, one ticket) and the
`RESEARCH-CONTRACT.md` template (about +35 lines, one ticket).

## Sufficiency check

Minimal is sufficient: yes. Limits of that answer:

- M3: the portion trigger is prompt text. The guarantee is the readiness gate, which needs a complete review.
- M6: a repair that breaks an ADR decision is found after it reaches the epic, not before.
- M7: collecting external inputs and listing out-of-scope tickets are prompt changes; only a run can prove them.

Balanced adds no Must criterion. Full adds one only if M6 is read as "detect a changed decision before the repair".
No option removes more production lines than it adds.
