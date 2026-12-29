# Options

Sizes are estimates from the `alternatives` line (production lines, without tests and the generated mirror). Calibration: phase 59, 15 tickets, 18 files, +1335/-157 production and +4138 test lines. Item codes are defined in `research/alternatives.md`, section 3.

## Option A — Minimal

A verdict per criterion in the final phase code review with a host gate (RV1); no vacuous criteria (RV2); Gate 2 checks that source requirements reach plan criteria (RV3); writable caches and temporary files for the verifier (VS1); the executor is told which commands the host runs (VS3); longer verification limit after lease renewal (VS4, AU3); the run-stopping repairs AU1-AU6; redaction shapes, kept-store protection, cloud-policy handling and README (SE1-SE4); ADR wording for Linux sockets.

Verifier write variants (a question for the human): VS1-a worktree writable by default with `.git` and `node_modules` denied except caches; VS1-b the same behind a `sandbox_grants` field; VS1-c verification in a disposable copy of the worktree (+60 to +150 lines).

## Option B — Balanced

A plus: criterion carry-forward between rounds, scripted copy of source criteria and constraints, disposable-copy verification, asynchronous verification, one shared helper set and removal of the legacy Codex runner, plan-command filtering, the Codex comment rule, sentinel observations from the host, a redaction tokenizer, flaky-test cleanup.

## Option C — Full

B plus: a story-to-verdict traceability manifest, one verification runner and one publication and repair path for both runtimes, overlay verification with a preflight of plan commands, removal or redesign of the planning projection.

## Comparison

| | A — Minimal | B — Balanced | C — Full |
|---|---|---|---|
| Production files touched (estimate) | 23-25 | 30-36 | 40-55 |
| Production lines added / removed (estimate) | +290-700 / -25-70 | +700-1400 / -200-450 | +1800-3500 / -500-1200 |
| New state, contracts, schemas, commands, config keys | 1 result field, 1 sealed live-check list; 0-1 config key | 2-3 contracts, 1-2 keys | 1-2 schemas, 1 state |
| Tickets (estimate) | 19-25, two phases | 30-36, three phases | 40-55, three to four phases |
| Must criteria met (list any that fail) | all, under C1-C4 | same | same |
| What it adds over the previous level | — | Nice-to-have and robustness only | no Must |
| Later upgrade to the next level without rework | yes; VS1-a would be replaced by a copy (25-70 lines) | yes | — |
| Risks | unsatisfiable criterion gate; ignored-file writes | exceeds the two-phase limit | large change to publish and repair paths |
| What it forecloses | nothing | nothing | nothing |

Proposed split of A: phase 1 (unattended runs: VS1, VS3, VS4, AU1-AU6; 12 work tickets and a release), phase 2 (wrong `pass` and secrets: RV1-RV3, SE1-SE4; 9 work tickets and a release). Listed separately: configuration alone covers only known slow commands and exact host commands; doing nothing fails every review and security criterion.

## Sufficiency check

Minimal is sufficient: yes, on paper (not reproduced), under four conditions. C1: a writable verifier worktree is not a "default widening", otherwise variant VS1-b or VS1-c. C2: a "source story" is a requirement held in the repository, otherwise the source text must first be brought in. C3: the Codex cloud-managed policy question is answered, or refusing every Codex grant is accepted. C4: the criterion gate lives in phase code review, so it does not exist under `direct-to-main`.

B and C add no Must criterion.
