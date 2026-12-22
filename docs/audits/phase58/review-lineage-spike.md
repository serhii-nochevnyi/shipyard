# Code-review lineage spike: a carried lineage of 32 (REQ-254, D-20)

A carried lineage of 32 sealed code reviews seals and authenticates on both the Claude and the Codex runtime when the three lineage sites share a bound of 32, and review 33 is refused at the normalize and seal sites. The replay guard is not a refusal site for a warm read; it only bites on a cold read of 33 records, and then it unauthenticates 32 of them. Reading a lineage of 32 costs about 4.0 s and 478 `git` processes, linear in depth. A fourth review that is not a spent round is refused for lacking an extension unless the extension check is also moved.

Baseline commit: `25b0e80bf25492a05f4845224d4cf980dc8a5ce7` (`epic/58-cover-every-epic-with-review-and-repair-it-unattended`). Node `v24.21.0`, darwin. Probe: `tests/unit/review-lineage-spike.test.cjs`, which copies `plugins/delivery-pipeline` and `tests/fixtures/code-review` into a temporary directory, patches the copies, and seals real rounds through the fixture in child `node` processes. It changed nothing under `plugins/`, `capabilities/` or `tests/fixtures/` (the test asserts `git status --porcelain` is empty for those paths before and after). HOME, `os.homedir`, `CODEX_HOME`, the XDG variables, `TMPDIR` and `GIT_CONFIG_GLOBAL` of every child are inside the temporary directory, so the real `~/.local/state/shipyard` is not touched.

## Patches

Each target must occur exactly once in the scratch copy or the probe throws.

| Site | File and line at baseline | Target text | Replacement |
|---|---|---|---|
| normalize | `code-review-core.cjs:270` (`normalizeResult`) | `round > ROUND_CEILING \|\| !['full', 'delta']` | `round > 32 \|\| !['full', 'delta']` |
| seal | `role-artifact.cjs:3259` (`codeReviewResultData`) | `result.review_round > core.ROUND_CEILING` | `result.review_round > 32` |
| replay | `role-artifact.cjs:3304` (`authenticatedCodeReviewRecord`) | `lineage.active.size >= require('./code-review-core.cjs').ROUND_CEILING` | `lineage.active.size >= 32` |
| extension | `code-review-core.cjs:51` (`validateReviewExtension`, null branch) | `    if (round > ROUND_CAP) fail('INVALID_RESULT', 'invalid review extension');` followed by its newline | removed |

Variants: A is the unpatched copy (ceiling 5). B patches normalize, seal and replay to 32. C is B plus the extension patch, so a review above the third needs no extension (the spend-slot behaviour the later ticket builds). D patches normalize and seal to 64 and replay to 32, to show what the replay guard does alone; it ran on the Claude runtime only.

Lineage: round 1 is a full review with one blocking finding; round n > 1 is a delta that carries that finding with disposition `unresolved`. Each round is a new commit and adds one merged fix ticket. The Codex runs use `retainPlanningInput(..., { runtime: 'codex' })`. Where a review needs an extension, the probe passes the fixture's `EXTENSION`; in variant C and in `B-without-extension` it passes `null`.

## Outcomes per variant (identical on Claude and Codex)

"auth" is the `answer_authenticated` flag of every verdict from `priorCodeReviewVerdicts` after the attempt. "current" is `currentCodeReviewVerdict` at the new head.

| Variant | Lineage | Outcome |
|---|---|---|
| A | rounds 1-5, extension on 4 and 5 | all five sealed, 5 of 5 auth; round 6 refused at `input`: `INVALID_RESULT invalid review round or scope`; forcing `review_round: 6` onto the sealed round 5 input is refused at `seal`: `INVALID_RESULT invalid code-review round, scope or prior_head` |
| B, no extension | rounds 1-3, then 4 with `null` | rounds 1-3 sealed (3 of 3 auth); round 4 refused at `input`: `INVALID_RESULT invalid review extension` |
| B, extension | rounds 1-7, extension from 4 | all seven sealed, 7 of 7 auth, current round 7 `needs-fix` with an extension; rounds 1-3 carry none, rounds 4-7 carry one |
| C | rounds 1-33, no extension | rounds 1-32 sealed; depth 7, 24 and 32 each `total == authenticated` (flags all `1`), current round equals depth, no extension; round 33 refused at `input`: `INVALID_RESULT invalid review round or scope`; forcing `review_round: 33` onto the sealed round 32 input is refused at `seal`: `INVALID_RESULT invalid code-review round, scope or prior_head` |
| C, cold read | catalogue reversed (newest first), fresh process | 32 records, 32 authenticated, 478 `git` processes, 3.9 s (Claude) and 4.1 s (Codex) |
| D (Claude) | rounds 1-34 | rounds 1-33 sealed, 33 of 33 auth on the warm read; round 34 refused at `seal`: `REVIEW_NATIVE_INVALID original carried findings lack authenticated sealed source lineage` |
| D, cold read | catalogue reversed, fresh process | 33 records, **1** authenticated (`1` then 32 zeros), 493 `git` processes, 3.8 s |

Real output (Claude, round 32 and the refused round 33 of variant C):

```text
{"round":32,"stage":"sealed","history":{"total":32,"authenticated":32,"firstUnauthenticated":null,"flags":"11111111111111111111111111111111"},"current":{"round":32,"verdict":"needs-fix","extension":false},"review_extension":false,"cost":{"records":32,"authenticated":32,"git":478,"ms":4023}}
{"round":33,"code":"INVALID_RESULT","message":"invalid review round or scope","stage":"input","history":{"total":32,"authenticated":32,"firstUnauthenticated":null},"current":null}
{"forced":{"review_round":33,"stage":"seal","code":"INVALID_RESULT","message":"invalid code-review round, scope or prior_head"}}
```

## Seal-time lineage arithmetic

Read from the seal entry point at baseline:

- `sealJudgment` (`role-artifact.cjs:4205`) calls `judgmentResultData` (`:4217`), which reaches `codeReviewResultData` and the round check at `:3259` (seal site), then `assertCodeReviewLineage` (`:4218`, `:3226`). That calls `priorCodeReviewVerdicts` (`:3229`, `:3369`) with a fresh replay state; it reads the catalogue oldest first, so each record's predecessor is already memoized and the recursion stays one level deep.
- `sealJudgment` then calls `authenticateCodeReviewAnswer` without a state (`:4239`), which creates a fresh `codeReviewReplayState()` (`:2993`). Its `authenticateCarriedCodeReviewFindings` (`:3157`, `:3021`) replays the predecessor with `authenticatedCodeReviewRecord` (`:3051`) and no memo. The predecessor, round n-1, enters with `active.size` 0 and authenticates its own predecessor at `:3359`, and so on down to round 1.
- Round 1 is entered with `active.size == n-2`. The guard at `:3304` refuses when `active.size >= B`, so a round n seals only if `n-2 < B`, that is `n <= B+1`. The sealing record itself is not in `active`.
- A cold read of n records (newest first) enters round 1 with `active.size == n-1`, so it authenticates only while `n-1 < B`, that is `n <= B`.

Probe confirmation with `B = 32` at the replay site and 64 at the other two (variant D): round 33 sealed (`n-2 = 31 < 32`), round 34 was refused (`n-2 = 32`). The cold read of 33 records authenticated only round 1: round 33's chain reaches round 1 with `active.size == 32`, the guard throws inside the replay of round 2, `answer_authenticated` becomes false for round 2, and each later round needs its predecessor authenticated, so rounds 2 to 33 all fail.

## Cost of reading a lineage

One `priorCodeReviewVerdicts` call in a fresh child process; `git` calls counted by wrapping `child_process.execFileSync` before the plugin loads (every `git` call in the reader goes through it, so the count is complete for this path).

| Depth | Claude: wall time | Claude: `git` processes | Codex: wall time | Codex: `git` processes |
|---|---|---|---|---|
| 8 | 966 ms | 118 | 1026 ms | 118 |
| 16 | 1933 ms | 238 | 2044 ms | 238 |
| 32 | 4023 ms | 478 | 4000 ms | 478 |

Growth is linear: the `git` count is `15n - 2` at all three depths and the wall time is about 125 ms per record. A lineage of 32 costs about four seconds and 478 `git` processes on every uncached read; each seal reads the lineage in `assertCodeReviewLineage` and replays the predecessor chain in the carried-findings check (not timed separately), and the probe's per-round history call took 4.0 s at depth 32.

## Findings carried forward

1. A lineage of 32 seals and authenticates at all three sites on both runtimes, so the bound of 32 holds. No lineage was found that fails to seal or authenticate at depth 32 on either runtime.
2. The three sites must land in one ticket. Review 33 is refused at normalize (`code-review-core.cjs:270`) and at seal (`role-artifact.cjs:3259`). The replay guard (`:3304`) is slack by one at seal time (`n <= B+1`) and exact on a cold read (`n <= B`); a lineage of 33 under a guard of 32 passes a warm read and then loses authentication of rounds 2 to 33 on a cold read. Normalize and seal must therefore stay at 32 whenever the guard is 32.
3. The extension check moves from the lineage round to the spend slot. With only the three bounds raised (variant B), a fourth lineage review that is not a spent round is refused: `INVALID_RESULT invalid review extension` (`code-review-core.cjs:51`), at normalize and again at seal (`role-artifact.cjs:3264`). Variant C seals depths 7, 24 and 32 once the check does not apply above the third review.
4. `ROUND_CEILING` has four more readers than the three lineage sites: `code-review-core.cjs:431` (`roundLookup` limit) and `phase-code-review.cjs:134`, `:304` and `:553`. The probe patched the three sites by text, not the constant, so those four still read 5. Changing the constant would also change them; the bound ticket must decide that deliberately.
5. Cost limit: reading a lineage is linear at about 15 `git` processes and 125 ms per record, 478 processes and about 4 s at 32, repeated on each status read and at least once per seal. It is not worse than linear, so it is not a reason to lower the bound, but the slot ticket should not add a further full replay per round.
