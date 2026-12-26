---
status: closed
closed: 2026-12-22
adr: .planning/architecture/ADR-040-review-coverage-and-unattended-repair.md
---

# Problem

## What we are solving

An audit of Shipyard v1.3.0 (`origin/main` `f6adb8543`) found that the delivery loop is now
autonomous, but its quality control is weaker than its own prompts assume, and several
remaining stops do not need a human. The Claude model grid also names superseded models.
This investigation decides how to fix all of it in one phase with the least new machinery.
The evidence and the item list are in `RESEARCH-CONTRACT.md`.

## For whom

The operator who runs `/shipyard:deliver` for hours unattended on real projects, and the
human who merges the epic into the default branch and relies on its reviews.

## Current pain

- Ticket code reaches the epic on green CI alone; most ticket PRs get no review at all.
- The phase review arrives once, late, on a very large diff, and `report` mode accepts an epic
  on which it never ran.
- Passing reviews spend the round limit, and every push restarts three sequential reviews.
- Each `needs-fix` leaves the loop for a human, however small the fix is.
- One shared CI cause parks many tickets one by one; a slightly narrow file list stops a ticket.
- After context compaction the orchestrator keeps only the start of `deliver.md`.
- Runtime prompts carry contradictions and obligations from Shipyard's own past phases.

## What success will be

### Must (minimum acceptable outcome)

- M1 Prompts: after compaction the orchestrator re-reads its current step; Shipyard project
  history, dead signals and contradictory commit rules are gone from runtime prompts.
- M2 Models: the Claude grid uses `claude-opus-5-6` and `claude-sonnet-5-6` in place of
  `claude-opus-5-5` and `claude-sonnet-5-5` everywhere they are active.
- M3 Review coverage: epic code is reviewed in portions during the phase without blocking the
  stack; an epic never becomes ready without a complete review of its head, `report` included;
  reviewer bots are not asked on ticket-to-epic PRs; no prompt claims a review that did not run.
- M4 Review rounds: only a `needs-fix` verdict spends the round limit.
- M5 One batch: the final reviews judge the same head and their findings are fixed together.
- M6 Small fixes: a `needs-fix` inside the phase's files and the ADR's decisions is repaired in
  the same run, without a second Gate 2.
- M7 Fewer needless stops: one shared CI cause gives one repair; a narrow, conflict-free file
  list extension does not stop a ticket; external inputs and approvals are collected at Gate 2;
  the run's scope is a filter, not a set of escalations; epic PR CI has an owner.
- M8 Complexity control: a review role looks for mechanisms that trace to no requirement or
  decision.

### Nice to have (would justify a larger option only if the human asks for it)

- The phase removes more production lines than it adds.
- A new investigation gets its `RESEARCH-CONTRACT.md` from a template instead of by hand.

## What is definitely out of scope

- The Codex grid and the Fable ceiling.
- Splitting `deliver.md` into several files.
- Blocking a ticket merge on a bot review; one PR never blocks the stack.
- Automatic merge of an epic into the default branch.
- Weakening the comment policy, model/effort receipts, post-run scope check, head-sha binding,
  ADR and plan digests, Gate 2, the plan checker or the live round.
- New contract ids or protocol versions beyond the model-policy version, if that one is needed.
