#!/usr/bin/env node
'use strict';

// failure-signature.cjs — what a CI failure IS, and what its history means.
//
//   failure-signature.cjs compute [--log <file>] [--job <name>] [--json]      [--graph <dir>]
//   failure-signature.cjs verdict <ticket> --signature <sig> --head <sha>
//                                 [--k <n>] [--json]                          [--graph <dir>]
//   failure-signature.cjs rerun   <ticket> --signature <sig> --head <sha>
//                                 --outcome green|red [--job <name>]          [--graph <dir>]
//   failure-signature.cjs lift    <ticket> --signature <sig>                  [--graph <dir>]
//
// Why this exists (ADR-001, D1 and D3). The repair policy read an attempt COUNT:
// `attempt >= 2 → opus`. That is "try harder", and the loss it produces is the
// same wrong hypothesis re-tried by three models in sequence — phase 19's
// T-19-05 spent four attempts and three escalations on ONE deterministically
// failing job. A count cannot tell progress from repetition, and it cannot see
// the third case at all: the same job failing on an unchanged tree, which is
// instability rather than a defect and must not be charged as an attempt.
//
// So a failure is identified by a normalized SIGNATURE — error class + test/job
// id + file, hashed — and the policy reads that signature's HISTORY:
//
//   nothing on record     → first; the opening attempt, strategy `fix`
//   a DIFFERENT signature
//   already on record     → progress; hold the tier, continue
//   seen again, moved head→ repeat; change STRATEGY, not tier (T-20-02) — WHATEVER
//                          appeared in between (ADR-007 D2)
//   a THIRD time, and a
//   round on record spent
//   the depth            → repeat_exhausted; the deeper effort has been spent on
//                          this failure already, so the next rung is the ceiling
//                          MODEL (ADR-005 D4's second route) or a human. Without
//                          that record it is `repeat` again
//   same at the same HEAD→ flake_candidate; re-run the job once before dispatching
//   K distinct, no green → plan_defect; a person in the morning, not now (T-20-03)
//
// Five properties are load-bearing, and each is pinned by a test:
//
//  1. NORMALIZATION BEFORE EXTRACTION. Two prints of one failure differ by
//     timestamps, ANSI colour, durations, line:column suffixes and the absolute
//     prefix of whichever checkout produced them. Any of those reaching the hash
//     makes every re-run look like "progress", and the policy never notices it is
//     repeating itself — the exact defect being replaced, rebuilt from noise.
//
//  2. `compute` NEVER FAILS. An unparseable log, an empty log, a `--log` file
//     that is not there: all yield a degraded (`unknown`) signature and exit 0.
//     Same ethos as state-sync treating `gh pr checks` exit codes as data — a
//     babysit round that aborts at 3am costs more than a coarse signature does.
//     It also needs no ticket graph: the fixer that computes a signature stands
//     in a WORKTREE, which has no `.planning/` at all.
//
//  3. THE WINDOW, NOT THE WHOLE HISTORY. `plan_defect` reads "K distinct
//     signatures with NO green between them" — the line above, which this file
//     asserted from the day it was written while `computeVerdict` counted every
//     signature the ticket had ever journalled. Three failures, each FIXED and
//     each followed by a green, therefore parked a healthy ticket as a plan
//     defect on the third. A green RESETS the set — ADR-002 D8 says "a green or
//     a merge" and names no event, so `isGreen` below owns the list, and every
//     entry in it is a shape some writer actually appends: a `merge`, an
//     `attempt … outcome=green`, and a `flake` — what `rerun --outcome green`
//     records when the one-shot re-run PASSED — until a `flake_lift` withdraws
//     it. And a failure nobody could READ is excluded from it outright: an
//     `unknown-…` signature is one fact about the log, not a second fact about
//     the plan.
//
//  4. THE JOURNAL IS THE RECORD. The quarantine has no store of its own (D2's
//     "no new subsystem", applied one decision over): `flake`, `flake_rerun` and
//     `flake_lift` events in delivery-log.jsonl are the state, read back in
//     journal order so the last word wins. The commands that write them run from
//     worktrees too, hence `--graph` in ANY position and the refusal when it is
//     absent — drift-record's rule, and for its reason: a record written beside
//     no ticket graph is not misplaced, it is unreadable.
//
//  5. RECURRENCE, NOT ADJACENCY — AND EXHAUSTION MEANS THE DEPTH WAS SPENT
//     (ADR-007 D2). The history is a SET with adjacency, not a count. `seen` was
//     already a count of the signature's occurrences in the window, but the test
//     that chose the verdict read only the LAST pair, so `A → B → A` came out
//     `progress` — a failure the ticket had already attempted, read as novel. And
//     `repeat` is the only verdict whose strategy is `rethink`, so the ladder
//     skipped thinking again entirely and went from `progress` to the state that
//     opens the ceiling model and then hands the ticket to a person: measured on
//     four real forty-character heads at `--k 3` as
//     `first → progress → progress → repeat_exhausted`, with two distinct
//     signatures keeping the k-rule from intervening either.
//     The mirror of that fix is what `repeat_exhausted` is now allowed to CLAIM.
//     It says the deeper effort has already been spent on this exact failure, so
//     it must be read off the record rather than off the count: a prior round
//     carrying this signature, and not the first one (that round ran under `fix`),
//     whose `effort_applied` names a real level. `unknown`, `unsupported` and an absent field are
//     both NOT evidence — absent proof reads as not-yet-spent, which keeps the
//     failure direction on rethinking once more rather than escalating early.
//     The level itself is not compared against a ladder here: the runtimes
//     disagree about what the deeper rung IS (`max` on the Workflow path, `high`
//     on the flat Codex axis), and re-deriving it would mean reading the config
//     this file deliberately does not read. What the row records is what the round
//     carried.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withLock, lockDirFor } = require(path.join(__dirname, 'lock.cjs'));
// One vocabulary for a depth, shared with the other writer of it
// (`dispatch-record.cjs`'s `--effort-applied`) and with the resolver that returns
// it. Re-listing the levels here would be a copy that goes stale, and this one is
// load-bearing: a level this file does not recognise is not evidence, so a
// divergence would silently stop the ceiling from ever opening. Requiring the
// module runs nothing — its config read is inside its own `require.main` guard —
// so `compute`, which must work in a worktree with no project at all, is
// untouched.
const { EFFORTS } = require(path.join(__dirname, 'pipeline-config.cjs'));

// The pinned enum. T-20-02's ladder and T-20-06's loop switch on these literals,
// so a synonym or an eighth word is a silent no-op in whatever reads it.
const VERDICTS = ['first', 'progress', 'repeat', 'repeat_exhausted', 'flake_candidate', 'flake', 'plan_defect'];

const DEFAULT_K = 3; // the same default T-20-02 declares as pipeline.plan_defect_signatures

// How many PRIOR attempts carrying this signature bring the current failure to
// the threshold of "exhausted". `seen` counts priors only — the verdict is
// computed BEFORE the round it is about is journalled (deliver.md a2 runs before
// step d) — so two priors plus the failure in hand is the same failure a THIRD
// time:
//
//   1st  → first            strategy `fix`
//   2nd  → repeat           strategy `rethink`, and the effort deepens to `max`
//   3rd  → repeat_exhausted IF a round on record spent that depth on this exact
//                           signature: the deepest thinking has already failed on
//                           it, so the next rung is the ceiling model (ADR-005
//                           D4 R2) and after that a human, never a third model at
//                           the same depth.
//                           With no such record it is `repeat` again — the count
//                           is the THRESHOLD and the record is the EVIDENCE, and
//                           this rung spends a person's attention, so it is not
//                           reached on an unproven claim (ADR-007 D2).
const EXHAUSTED_PRIOR_REPEATS = 2;

// What proves that a `rethink` was DISPATCHED at the deeper effort, and not only
// decided on. `effort` is what the resolver returned; `effort_applied` is what the
// spawn could actually carry, and only the Workflow path can carry one — so the
// honest Agent-path row says `unsupported`, `unknown` or says nothing, and none
// of those is proof.
const UNMEASURED_EFFORTS = new Set(['unknown', 'unsupported']);
const isAppliedEffort = (level) => typeof level === 'string'
  && !UNMEASURED_EFFORTS.has(level) && EFFORTS.includes(level);

function numberField(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function resourceState(events = [], budgets = {}) {
  const tokenBudget = numberField(budgets.tokenBudget ?? budgets.tokens ?? budgets.token_budget);
  const timeBudget = numberField(budgets.timeBudgetMs ?? budgets.time_ms ?? budgets.time_budget_ms);
  const capacityBudget = numberField(budgets.capacityBudget ?? budgets.capacity ?? budgets.capacity_budget);
  const budget = { tokens: tokenBudget, time_ms: timeBudget, capacity: capacityBudget };
  const used = { tokens: 0, time_ms: 0, capacity: 0 };
  const seen = { tokens: false, time_ms: false, capacity: false };
  let invalid = false;
  let explicitExhausted = false;
  for (const event of Array.isArray(events) ? events : []) {
    const resource = event && event.resource && typeof event.resource === 'object' ? event.resource : event;
    if (resource && ['exhausted', 'budget_exhausted', 'resource_exhausted'].includes(resource.resource_status)) {
      explicitExhausted = true;
    }
    const tokenValues = [resource && resource.tokens_used, resource && resource.tokens,
      resource && resource.input_tokens !== undefined && resource.output_tokens !== undefined
        ? Number(resource.input_tokens) + Number(resource.output_tokens) : undefined];
    const timeValues = [resource && resource.time_ms, resource && resource.elapsed_ms, resource && resource.duration_ms];
    const capacityValues = [resource && resource.capacity_used, resource && resource.capacity];
    for (const [key, values] of [['tokens', tokenValues], ['time_ms', timeValues], ['capacity', capacityValues]]) {
      const value = values.find((item) => item !== undefined && item !== null && item !== '');
      if (value === undefined) continue;
      const parsed = numberField(value);
      if (!Number.isFinite(parsed) || parsed < 0) { invalid = true; continue; }
      used[key] += parsed;
      seen[key] = true;
    }
  }
  const budgetKnown = Object.values(budget).some((value) => Number.isFinite(value) && value >= 0);
  const usageKnown = Object.values(seen).some(Boolean);
  const badBudget = Object.values(budget).some((value) => Number.isNaN(value) || (value !== null && value < 0));
  const exhausted = explicitExhausted || Object.entries(budget).some(([key, value]) =>
    Number.isFinite(value) && value >= 0 && seen[key] && used[key] >= value);
  return {
    schema_version: 'shipyard.resource-state.v1',
    state: invalid || badBudget ? 'invalid' : exhausted ? 'exhausted' : !budgetKnown || !usageKnown ? 'unknown' : 'available',
    checkpoint: exhausted && !invalid && !badBudget,
    verdict_eligible: !invalid && !badBudget,
    budget,
    used,
    coverage: { budget_known: budgetKnown, usage_known: usageKnown, invalid: invalid || badBudget },
  };
}

// A failure nobody could read SAYS SO IN ITS SIGNATURE. The k-rule reads nothing
// but signature strings back out of the journal — no `error_class` is recorded
// there — so the fact has to travel in the shape, or the exclusion below can
// never fire on a real record. The hash stays inside the prefix: "unknown in the
// unit job" and "unknown in the build job" are still two different things to
// re-run, which is the discrimination property 2 above is about.
// The bare word is accepted too: it is what a hand-written or pre-prefix record
// carries, and reading it as a real signature is the bug, not the record.
const UNKNOWN_PREFIX = 'unknown-';
const isUnknownSignature = (sig) =>
  sig === 'unknown' || String(sig == null ? '' : sig).startsWith(UNKNOWN_PREFIX);

// ── which graph does this invocation belong to ──────────────────────────────
// Same resolution and the same flag spelling as drift-record.cjs / log-event.cjs
// — one convention for "which project owns this record", so a caller who learns
// it once is right everywhere. Stripped from ANY position: a flag only tolerated
// at the end is a trap for the caller who puts it first.
const ARGV_ALL = process.argv.slice(2);
const GRAPH_FLAG_AT = ARGV_ALL.indexOf('--graph');
// A `--graph` with no value — at the end, or immediately followed by another
// flag — must not read as "explicit". Before this check it did: GRAPH_EXPLICIT
// only tested flag PRESENCE, so `--graph` alone resolved to `path.resolve('')`
// (the cwd) and skipped requireGraph()'s refusal entirely — a fixer's worktree
// cwd would then silently become the graph dir, exactly the class of bug the
// refusal exists to prevent, just reached by a different door.
if (GRAPH_FLAG_AT !== -1) {
  const val = ARGV_ALL[GRAPH_FLAG_AT + 1];
  if (val === undefined || val.startsWith('--')) {
    usage(`--graph needs a directory value (got ${val === undefined ? 'nothing' : `the flag "${val}"`}) — refusing to guess and land in the wrong project's journal`);
  }
}
const GRAPH_EXPLICIT = GRAPH_FLAG_AT !== -1 || !!process.env.SHIPYARD_GRAPH_DIR;
const GRAPH_DIR = GRAPH_FLAG_AT !== -1
  ? path.resolve(ARGV_ALL[GRAPH_FLAG_AT + 1])
  : (process.env.SHIPYARD_GRAPH_DIR
    ? path.resolve(process.env.SHIPYARD_GRAPH_DIR)
    : require('./graph-dir.cjs').resolveGraphDir().dir);
// Guarded on the -1 case deliberately: `i !== GRAPH_FLAG_AT + 1` with no flag
// present reads as `i !== 0` and eats the SUBCOMMAND.
const ARGV = GRAPH_FLAG_AT === -1
  ? ARGV_ALL
  : ARGV_ALL.filter((_, i) => i !== GRAPH_FLAG_AT && i !== GRAPH_FLAG_AT + 1);
const JOURNAL = path.join(GRAPH_DIR, 'delivery-log.jsonl');
// The lock belongs beside the JOURNAL, never at cwd: a lock taken at a worktree
// cwd serializes nothing, which is how six concurrent marks became five records.
const LOCK_ROOT = path.resolve(GRAPH_DIR, '..', '..');

function fail(msg) {
  process.stderr.write(`failure-signature: ${msg}\n`);
  process.exit(1);
}

function usage(msg) {
  process.stderr.write(`failure-signature: ${msg}\n`);
  process.exit(2);
}

// ── normalization ───────────────────────────────────────────────────────────

// CSI sequences first: colour codes wrap timestamps, paths and class names, so
// nothing else matches reliably until they are gone.
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;

// The segments a repo-relative path can plausibly START at. Deliberately
// conservative: `app` is NOT here, because GitHub's checkout path is
// /home/runner/work/<repo>/<repo>/… — anchoring on a repo name would make the
// runner's copy (`app/app/src/x.ts`) and a developer's (`app/src/x.ts`) two
// different files, i.e. two signatures for one failure.
const ANCHORS = new Set([
  'src', 'source', 'lib', 'pkg', 'internal', 'cmd', 'packages', 'plugins',
  'scripts', 'tests', 'test', 'spec', 'specs', 'e2e', 'integration',
]);

// An absolute path is machine-specific; the same failure prints a different one
// in CI and locally. Cut it down to the first anchored segment, else to the
// basename — both are stable across checkouts, which is the only property the
// signature needs.
function relativize(p) {
  const segs = p.split('/').filter(Boolean);
  const at = segs.findIndex((s) => ANCHORS.has(s));
  if (at !== -1) return segs.slice(at).join('/');
  return segs.length ? segs[segs.length - 1] : p;
}

function normalize(text) {
  return String(text == null ? '' : text)
    .replace(ANSI, '')
    .replace(/\r/g, '')
    // ISO timestamps, then bare clock times.
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '')
    // line:column suffixes — on a file token first, then the bare form a
    // module-ish frame leaves behind (node:internal/…:95:5).
    .replace(/([\w./@+-]+\.[A-Za-z0-9]+):\d+(?::\d+)?/g, '$1')
    .replace(/:\d+:\d+\b/g, '')
    // absolute paths → repo-relative
    .replace(/(^|[\s(<'"`=])(\/[^\s)<>'"`:]+)/g, (_m, pre, p) => pre + relativize(p))
    // durations: 12.3s, (345 ms), 0.00s
    .replace(/\(?\b\d+(?:[.,]\d+)?\s?(?:ms|ns|us|s|sec|secs|seconds)\b\)?/g, '')
    // hex addresses / object ids
    .replace(/\b0x[0-9a-fA-F]+\b/g, '');
}

const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// PRIORITY order, not first-line order. A jest log prints `FAIL src/x.test.ts`
// before the `TypeError` that actually failed it; classifying on whichever
// marker appears first would collapse a TypeError and an AssertionError in the
// same test into one signature, and D1 loses exactly the discrimination it is
// for.
function errorClass(text) {
  const named = /\b([A-Z][A-Za-z0-9_]*(?:Error|Exception|Failure))\b/.exec(text);
  if (named) return named[1];
  if (/^\s*--- FAIL:/m.test(text)) return 'go-test-fail';
  if (/^\s*not ok\b/m.test(text)) return 'tap-not-ok';
  if (/\bFAILED\b/.test(text) || /(^|\s)FAIL\b/m.test(text)) return 'test-failed';
  const exit = /\bexit(?:ed)?\s+(?:code|status)[: ]*(\d+)/i.exec(text)
    || /\bexit code[: ]*(\d+)/i.exec(text);
  if (exit && exit[1] !== '0') return `exit-${exit[1]}`;
  return 'unknown';
}

// The failing test, most specific form first. `--job` is the floor: a log with no
// test identifier at all (a build step, an install) is still identified by the
// check that produced it.
function testId(text, job) {
  const go = /^\s*--- FAIL:\s+(\S+)/m.exec(text);
  if (go) return tidy(go[1]);
  const tap = /^\s*not ok\s+(?:\d+\s*)?(?:-\s*)?(.+)$/m.exec(text);
  if (tap) return tidy(tap[1]);
  const bullet = /^\s*[✕×✗]\s+(.+)$/m.exec(text);
  if (bullet) return tidy(bullet[1]);
  // jest's failure block header. `● Console` and `● Test suite failed to run`
  // are headings, not test names.
  for (const m of text.matchAll(/^\s*●\s+(.+)$/gm)) {
    const name = tidy(m[1]);
    if (name && !/^Console\b/.test(name)) return name;
  }
  const fail = /^\s*FAIL\s+(\S+)/m.exec(text);
  if (fail) return tidy(fail[1]);
  return tidy(job);
}

const FILE_RE = /(?:^|[\s(<'"`=:[])((?:[\w.@+-]+\/)*[\w.@+-]+\.(?:ts|tsx|js|jsx|cjs|mjs|go|py|rb|rs|java|kt|kts|php|cs|c|cc|cpp|h|hpp|swift|scala|sh|bash|sql|vue|svelte|tf|yml|yaml))\b/;

function failingFile(text) {
  const m = FILE_RE.exec(text);
  return m ? m[1] : '';
}

/**
 * A CI failure log in, one stable identity out. Never throws, never rejects an
 * input: an unrecognizable log is `unknown` + whatever the job was called, which
 * still distinguishes two different checks from each other.
 */
function computeSignature(rawLog, job = '') {
  const text = normalize(rawLog);
  const error_class = errorClass(text);
  const test_id = testId(text, job);
  const file = failingFile(text);
  const digest = crypto.createHash('sha256')
    .update(`${error_class}\n${test_id}\n${file}`)
    .digest('hex')
    .slice(0, 16);
  // Only the degraded case changes shape, so every signature already sitting in
  // a journal still matches the one this computes today.
  const signature = error_class === 'unknown' ? `${UNKNOWN_PREFIX}${digest}` : digest;
  return { signature, error_class, test_id, file };
}

// ── the journal, and the verdict read from it ───────────────────────────────

function readJournal(ticket) {
  let raw;
  try {
    raw = fs.readFileSync(JOURNAL, 'utf8');
  } catch {
    return []; // no journal yet is a fresh ticket, not a failure
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // a torn line is skipped, never fatal
    if (!e || typeof e !== 'object') continue;
    if (e.ticket !== ticket) continue;
    out.push(e);
  }
  return out;
}

// What PROVES a green for this ticket, i.e. that the failures before it were
// fixed. ADR-002 D8 says "a green or a merge" and names no event, so this list is
// the file's own — and every entry has to be a shape some writer actually
// appends: `merge`, the strongest form and the only one the conveyor writes
// today; `attempt … outcome=green`, a round that came back clean; and `flake`,
// which is what `rerun --outcome green` records when the one-shot re-run PASSED,
// i.e. that job going green.
//
// It read `flake_rerun … outcome=green` first, and no permitted path can produce
// that record: `rerun --outcome red` is the only writer of `flake_rerun` and
// always writes `outcome: 'red'`, while log-event.cjs lists the event under
// OWNED_BY_SCRIPTS and refuses a hand-written one. So the third reset was dead by
// construction — the prose claimed it fired and nothing could ever fire it.
//
// A `flake` counts only while it STANDS. `flake_lift` says the signature "counts
// as a real failure again", which withdraws the excuse and with it the green: a
// lifted quarantine that still emptied the window would leave the very failure
// it put back on the board reading `first` with `seen: 0` instead of `repeat`,
// blinding the change-strategy consumer.
//
// The caller has already filtered to one ticket's events, so a neighbour's merge
// cannot reset this ticket's window.
function isGreen(e, i, lastLiftAt) {
  if (e.event === 'merge') return true;
  if (e.event === 'attempt') return e.outcome === 'green';
  if (e.event === 'flake') {
    const lift = lastLiftAt.get(e.signature);
    return lift === undefined || lift < i;
  }
  return false;
}

/**
 * One verdict from the pinned enum, by the rules in ADR-001 D1/D3 — in THIS
 * order, because the order is the design:
 *
 *   1. quarantined (a `flake` with no later `flake_lift`) → flake
 *   2. the same signature at the same HEAD, not yet disproved by a red re-run
 *      → flake_candidate (the tree did not move; re-run before dispatching)
 *   3. k distinct signatures, current one included → plan_defect
 *   4. nothing on record → first
 *   5. seen anywhere in the window → repeat (change strategy, hold the tier), or
 *      repeat_exhausted once `seen` has reached EXHAUSTED_PRIOR_REPEATS AND
 *      `depth_spent` shows a rethink round actually applied the deeper effort to
 *      this signature — the same failure a third time, after the depth was spent
 *   6. otherwise → progress
 *
 * Events are read in JOURNAL order, not by `ts`: the journal is append-only and
 * two events in the same second are ordered by their lines, not their clocks.
 *
 * `seen` is how many prior attempts carried THIS signature — the number the
 * "seen again → change strategy" consumer reads; `distinct` is the breadth the
 * k-rule reads; `depth_spent` is whether the record proves a rethink already ran
 * at the deeper effort on it. All three are measured over the WINDOW: the failures
 * since the last green, because that is what "with no green between them" means.
 */
function computeVerdict(events, { signature, head, k = DEFAULT_K }) {
  let lastFlake = -1;
  let lastLift = -1;
  let lastSame = -1;          // most recent prior attempt carrying THIS signature
  let lastGreen = -1;         // the newest event proving the failures before it were fixed
  const priorAttempts = [];   // { at, signature, effortApplied } per signed prior attempt

  // A `flake_lift` retracts the green its `flake` recorded, so the lifts have to
  // be known BEFORE the greens are read — one pass ahead of the main one, rather
  // than a second lookup per event.
  const lastLiftAt = new Map();
  events.forEach((e, i) => {
    if (e.event === 'flake_lift' && typeof e.signature === 'string') lastLiftAt.set(e.signature, i);
  });

  events.forEach((e, i) => {
    if (e.event === 'flake' && e.signature === signature) lastFlake = i;
    else if (e.event === 'flake_lift' && e.signature === signature) lastLift = i;
    else if (e.event === 'attempt' && typeof e.signature === 'string' && e.signature) {
      // Attempt events from before this phase carry no `signature` key at all.
      // That reads as "no signature recorded", never as an error.
      priorAttempts.push({ at: i, signature: e.signature, effortApplied: e.effort_applied });
      if (e.signature === signature) lastSame = i;
    }
    if (isGreen(e, i, lastLiftAt)) lastGreen = i;
  });

  // The window is "since the last green", not "the whole journal minus greens":
  // three distinct failures AFTER a green are still a plan defect.
  const priorWindow = priorAttempts.filter((a) => a.at > lastGreen);
  const priorSignatures = priorWindow.map((a) => a.signature);

  // `lastSame` is deliberately NOT windowed. The candidate rule asks whether the
  // TREE moved, and a green in between makes "same signature, same head" the
  // definition of a flake rather than an excuse to dispatch a fixer at one.
  const distinct = new Set(
    [...priorSignatures, signature].filter((s) => !isUnknownSignature(s))
  ).size;
  const seen = priorSignatures.filter((s) => s === signature).length;

  // Did a round in this window actually SPEND the deeper effort on this
  // signature? Journal order, this signature only, and the FIRST occurrence
  // dropped: that round was dispatched under `first`/`progress`, whose strategy is
  // `fix`, so its depth proves a round ran and not that the ladder's deeper rung
  // was ever reached. Every later occurrence was dispatched under `repeat`, i.e.
  // `rethink`, so its own recorded depth is the depth that rethink carried.
  // Windowed like everything else here: a rethink spent on a failure that was
  // then FIXED says nothing about the failure that came back after the green.
  const depth_spent = priorWindow
    .filter((a) => a.signature === signature)
    .slice(1)
    .some((a) => isAppliedEffort(a.effortApplied));

  const base = { signature, head, distinct, k, seen, depth_spent };

  if (lastFlake !== -1 && lastFlake > lastLift) return { verdict: 'flake', ...base };

  if (lastSame !== -1 && head && events[lastSame].head === head) {
    // A red re-run at this exact (signature, head) already proved the failure
    // deterministic — without this the loop orbits flake_candidate forever.
    const disproved = events.some((e, i) => i > lastSame
      && e.event === 'flake_rerun'
      && e.signature === signature
      && e.head === head
      && e.outcome === 'red');
    if (!disproved) return { verdict: 'flake_candidate', ...base };
  }

  if (distinct >= k) return { verdict: 'plan_defect', ...base };
  if (!priorSignatures.length) return { verdict: 'first', ...base };
  if (seen > 0) {
    // RECURRENCE, not adjacency (ADR-007 D2). The question this verdict answers
    // is "has this exact failure already been attempted", and a different failure
    // in between does not make it novel — `priorSignatures[last] === signature`
    // asked the narrower question and made `repeat`, the only `rethink` rung,
    // unreachable the moment two signatures alternated.
    //
    // `seen` is already the number the caller needs and `depth_spent` is the
    // evidence; the split is here rather than at the call site so the journal
    // stays the single source and every consumer reads one word instead of
    // re-deriving a threshold.
    const exhausted = seen >= EXHAUSTED_PRIOR_REPEATS && depth_spent;
    return { verdict: exhausted ? 'repeat_exhausted' : 'repeat', ...base };
  }
  return { verdict: 'progress', ...base };
}

// One act, one locked section, the same shape as escalation-record's park: the
// journal IS the quarantine, so an append that escaped the lock is a lost
// verdict, not merely a lost metric.
function journalAppend(entry) {
  fs.mkdirSync(GRAPH_DIR, { recursive: true });
  withLock(lockDirFor(LOCK_ROOT), 'failure-signature', () => {
    fs.appendFileSync(JOURNAL, JSON.stringify(entry) + '\n');
  }, { label: 'failure-signature' });
}

const CAUSE_FILE = 'ci-causes.json';
const CAUSE_SCHEMA = 'shipyard.ci-causes.v1';
const CAUSE_MAX = 64;
const CAUSE_TICKETS_MAX = 64;
const CAUSE_SIG = /^[0-9a-f]{16}$/;
const CAUSE_HEAD = /^[0-9a-fA-F]{7,64}$/;
const CAUSE_TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CAUSE_FILE_MAX = 512;
const CAUSE_ERROR_CLASS_MAX = 64;
const CAUSE_ROWS_MAX_BYTES = 8 * 1024 * 1024;

function touches(declarations, file) {
  const pathOwner = require('./path-owner.cjs');
  return (declarations || []).some((d) => pathOwner.parse(d).error || pathOwner.owns(d, file));
}

function sharedCause({ signature, file, declared, others, base }) {
  if (!signature || isUnknownSignature(signature)) return { shared: false, reason: 'unknown_signature', with: [] };
  if (base) return { shared: true, reason: 'base', with: [] };
  if (!file) return { shared: false, reason: 'no_file', with: [] };
  if (touches(declared, file)) return { shared: false, reason: 'touches_file', with: [] };
  const siblings = (others || []).filter((o) => !touches(o.declared, file)).map((o) => o.ticket).sort();
  return siblings.length
    ? { shared: true, reason: 'siblings', with: siblings }
    : { shared: false, reason: 'single', with: [] };
}

function readCauses(graphDir) {
  const file = path.join(graphDir, CAUSE_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw new Error(`${CAUSE_FILE} cannot be read (${file}): ${e.message}`);
  }
  const bad = (why) => new Error(`${CAUSE_FILE} is invalid (${file}): ${why}`);
  let doc;
  try { doc = JSON.parse(raw); } catch (e) { throw bad(`not JSON: ${e.message}`); }
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(doc) || doc.schema !== CAUSE_SCHEMA) throw bad(`schema must be ${CAUSE_SCHEMA}`);
  if (!isObj(doc.causes)) throw bad('causes must be an object');
  const sigs = Object.keys(doc.causes);
  if (sigs.length > CAUSE_MAX) throw bad(`more than ${CAUSE_MAX} causes`);
  for (const sig of sigs) {
    if (!CAUSE_SIG.test(sig)) throw bad(`signature ${JSON.stringify(sig)} is not 16 lowercase hex digits`);
    const c = doc.causes[sig];
    if (!isObj(c)) throw bad(`${sig} must be an object`);
    if (typeof c.file !== 'string' || c.file.length > CAUSE_FILE_MAX) throw bad(`${sig}.file must be a string of at most 512 characters`);
    if (typeof c.error_class !== 'string' || c.error_class.length > CAUSE_ERROR_CLASS_MAX) throw bad(`${sig}.error_class must be a string of at most 64 characters`);
    if (c.base !== null) {
      if (!isObj(c.base) || !Number.isInteger(c.base.pr) || c.base.pr < 1) throw bad(`${sig}.base.pr must be a positive integer`);
      if (typeof c.base.head !== 'string' || !CAUSE_HEAD.test(c.base.head)) throw bad(`${sig}.base.head is not a commit sha`);
    }
    if (!isObj(c.tickets)) throw bad(`${sig}.tickets must be an object`);
    const ids = Object.keys(c.tickets);
    if (ids.length > CAUSE_TICKETS_MAX) throw bad(`${sig} lists more than ${CAUSE_TICKETS_MAX} tickets`);
    for (const id of ids) {
      const t = c.tickets[id];
      if (!CAUSE_TICKET.test(id)) throw bad(`${sig} has an invalid ticket id ${JSON.stringify(id)}`);
      if (!isObj(t) || typeof t.head !== 'string' || !CAUSE_HEAD.test(t.head)) throw bad(`${sig}.${id}.head is not a commit sha`);
      if (typeof t.at !== 'string' || Number.isNaN(Date.parse(t.at))) throw bad(`${sig}.${id}.at is not a date`);
    }
    const r = c.repair;
    if (!isObj(r)) throw bad(`${sig}.repair must be an object`);
    if (!Number.isInteger(r.attempts) || r.attempts < 0 || r.attempts > 1000) throw bad(`${sig}.repair.attempts must be an integer from 0 to 1000`);
    if (!Array.isArray(r.tickets) || r.tickets.length > 16 || !r.tickets.every((id) => typeof id === 'string' && CAUSE_TICKET.test(id))) {
      throw bad(`${sig}.repair.tickets must list at most 16 ticket ids`);
    }
  }
  return doc.causes;
}

function checkCauseRequest({ ticket, head, file, error_class: errorClass, base }) {
  const refuse = (field, why) => new Error(`${CAUSE_FILE}: ${field} ${why}`);
  const absent = (v) => v === undefined || v === null || v === '';
  if (!absent(ticket) && !(typeof ticket === 'string' && CAUSE_TICKET.test(ticket))) throw refuse('ticket', 'must be a ticket id');
  if (!absent(ticket) && !(typeof head === 'string' && CAUSE_HEAD.test(head))) throw refuse('head', 'must be a commit sha of 7 to 64 hex digits');
  if (!absent(file) && !(typeof file === 'string' && file.length <= CAUSE_FILE_MAX)) throw refuse('file', `must be a string of at most ${CAUSE_FILE_MAX} characters`);
  if (!absent(errorClass) && !(typeof errorClass === 'string' && errorClass.length <= CAUSE_ERROR_CLASS_MAX)) {
    throw refuse('error_class', `must be a string of at most ${CAUSE_ERROR_CLASS_MAX} characters`);
  }
  if (base !== undefined && base !== null) {
    if (typeof base !== 'object' || Array.isArray(base)) throw refuse('base', 'must be an object');
    if (!Number.isInteger(base.pr) || base.pr < 1) throw refuse('base.pr', 'must be a positive integer');
    if (typeof base.head !== 'string' || !CAUSE_HEAD.test(base.head)) throw refuse('base.head', 'must be a commit sha of 7 to 64 hex digits');
  }
}

function recordCause(graphDir, { signature, ticket, head, file, error_class: errorClass, base }) {
  if (!signature || isUnknownSignature(signature) || !CAUSE_SIG.test(signature)) {
    throw new Error(`${CAUSE_FILE}: ${JSON.stringify(signature)} is not a known signature and cannot be recorded`);
  }
  checkCauseRequest({ ticket, head, file, error_class: errorClass, base });
  const { writeAtomic } = require('./lock.cjs');
  const target = path.join(graphDir, CAUSE_FILE);
  return withLock(lockDirFor(path.resolve(graphDir, '..', '..')), 'ci-causes', () => {
    const causes = readCauses(graphDir);
    let changed = false;
    let cause = causes[signature];
    if (!cause) {
      if (Object.keys(causes).length >= CAUSE_MAX) throw new Error(`${CAUSE_FILE} already holds ${CAUSE_MAX} causes`);
      cause = { file: '', error_class: '', base: null, tickets: {}, repair: { attempts: 0, tickets: [] } };
      causes[signature] = cause;
      changed = true;
    }
    if (file && file !== cause.file) { cause.file = file; changed = true; }
    if (errorClass && errorClass !== cause.error_class) { cause.error_class = errorClass; changed = true; }
    if (base && (!cause.base || cause.base.pr !== base.pr || cause.base.head !== base.head)) {
      cause.base = { pr: base.pr, head: base.head };
      changed = true;
    }
    if (ticket && (!cause.tickets[ticket] || cause.tickets[ticket].head !== head)) {
      if (!cause.tickets[ticket] && Object.keys(cause.tickets).length >= CAUSE_TICKETS_MAX) {
        throw new Error(`${CAUSE_FILE}: ${signature} already lists ${CAUSE_TICKETS_MAX} tickets`);
      }
      cause.tickets[ticket] = { head, at: new Date().toISOString() };
      changed = true;
    }
    if (changed) {
      fs.mkdirSync(graphDir, { recursive: true });
      writeAtomic(target, JSON.stringify({ schema: CAUSE_SCHEMA, causes }, null, 2) + '\n');
    }
    return cause;
  }, { label: 'ci-causes' });
}

const REPAIR_ATTEMPTS_MAX = 1000;
const REPAIR_TICKETS_MAX = 16;

function recordRepair(graphDir, { signature, ticket }) {
  if (typeof signature !== 'string' || !CAUSE_SIG.test(signature)) {
    throw new Error(`${CAUSE_FILE}: ${JSON.stringify(signature)} is not a known signature and no repair can be counted for it`);
  }
  if (typeof ticket !== 'string' || !CAUSE_TICKET.test(ticket)) {
    throw new Error(`${CAUSE_FILE}: ${JSON.stringify(ticket)} is not a ticket id`);
  }
  const { writeAtomic } = require('./lock.cjs');
  const target = path.join(graphDir, CAUSE_FILE);
  return withLock(lockDirFor(path.resolve(graphDir, '..', '..')), 'ci-causes', () => {
    const causes = readCauses(graphDir);
    const cause = causes[signature];
    if (!cause) throw new Error(`${CAUSE_FILE}: ${signature} has no recorded cause, so no repair can be counted for it`);
    const { repair } = cause;
    // @invariant: a repair id is counted once per cause; the list is a bounded window and attempts is the total.
    if (!repair.tickets.includes(ticket)) {
      if (repair.attempts >= REPAIR_ATTEMPTS_MAX) throw new Error(`${CAUSE_FILE}: ${signature} already counts ${REPAIR_ATTEMPTS_MAX} repair attempts`);
      repair.attempts += 1;
      repair.tickets.push(ticket);
      if (repair.tickets.length > REPAIR_TICKETS_MAX) repair.tickets.shift();
      writeAtomic(target, JSON.stringify({ schema: CAUSE_SCHEMA, causes }, null, 2) + '\n');
    }
    return { attempts: repair.attempts, tickets: [...repair.tickets] };
  }, { label: 'ci-causes' });
}

function clearBase(graphDir, { head }) {
  if (head !== null && !(typeof head === 'string' && CAUSE_HEAD.test(head))) {
    throw new Error(`${CAUSE_FILE}: ${JSON.stringify(head)} is neither null nor a commit sha`);
  }
  const { writeAtomic } = require('./lock.cjs');
  const target = path.join(graphDir, CAUSE_FILE);
  return withLock(lockDirFor(path.resolve(graphDir, '..', '..')), 'ci-causes', () => {
    const causes = readCauses(graphDir);
    const cleared = [];
    for (const [signature, cause] of Object.entries(causes)) {
      if (cause.base === null) continue;
      if (head !== null && cause.base.head.toLowerCase() === head.toLowerCase()) continue;
      cause.base = null;
      cleared.push(signature);
    }
    if (cleared.length) writeAtomic(target, JSON.stringify({ schema: CAUSE_SCHEMA, causes }, null, 2) + '\n');
    return cleared.sort();
  }, { label: 'ci-causes' });
}

function causeOthers(cause, self, rows, graphDir) {
  const { declaredFiles } = require('./graph-dir.cjs');
  return Object.keys(cause.tickets).filter((id) => id !== self && rows[id])
    .map((id) => ({ ticket: id, declared: declaredFiles(rows[id], id, graphDir) }));
}

function causeHolds(graphDir, tickets) {
  const { declaredFiles } = require('./graph-dir.cjs');
  const rows = tickets || {};
  const causes = readCauses(graphDir);
  const best = {};
  for (const [signature, cause] of Object.entries(causes)) {
    for (const id of Object.keys(cause.tickets)) {
      if (!rows[id]) continue;
      const got = sharedCause({
        signature, file: cause.file, declared: declaredFiles(rows[id], id, graphDir),
        others: causeOthers(cause, id, rows, graphDir), base: cause.base !== null,
      });
      if (!got.shared) continue;
      const entry = { signature, reason: got.reason, head: cause.tickets[id].head,
        at: cause.tickets[id].at, repair: cause.repair.tickets.at(-1) ?? null };
      const prior = best[id];
      const later = prior && (Date.parse(entry.at) > Date.parse(prior.at)
        || (entry.at === prior.at && entry.signature < prior.signature));
      if (!prior || later) best[id] = entry;
    }
  }
  const out = {};
  for (const [id, e] of Object.entries(best)) {
    out[id] = { signature: e.signature, reason: e.reason, head: e.head, repair: e.repair };
  }
  return out;
}

function readTicketRows(graphDir) {
  const file = path.join(graphDir, 'tickets.json');
  let stat;
  try { stat = fs.statSync(file); } catch { return {}; }
  if (!stat.isFile() || stat.size > CAUSE_ROWS_MAX_BYTES) return {};
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && doc.tickets && typeof doc.tickets === 'object' ? doc.tickets : {};
  } catch { return {}; }
}

function readBoardRows(graphDir) {
  const file = path.join(graphDir, 'delivery-state.json');
  let stat;
  try { stat = fs.statSync(file); } catch { return {}; }
  if (!stat.isFile() || stat.size > CAUSE_ROWS_MAX_BYTES) return {};
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
  } catch { return {}; }
}

function parkedSet(graphDir, board, parked) {
  const out = new Set();
  const list = parked instanceof Set ? [...parked] : (Array.isArray(parked) ? parked : []);
  for (const id of list) out.add(id);
  const root = path.resolve(graphDir, '..', '..');
  const { activeParks } = require('./escalation-record.cjs');
  const { activeDrift } = require('./drift-record.cjs');
  for (const id of Object.keys(activeParks(root, board) || {})) out.add(id);
  for (const id of Object.keys(activeDrift(root) || {})) out.add(id);
  return out;
}

function decideCause({ graphDir, signature, ticket, parked }) {
  if (!signature || isUnknownSignature(signature)) {
    return { shared: false, reason: 'unknown_signature', with: [], file: '', repair: null };
  }
  const { declaredFiles } = require('./graph-dir.cjs');
  const cause = readCauses(graphDir)[signature];
  if (!cause) return { shared: false, reason: 'single', with: [], file: '', repair: null };
  const rows = readTicketRows(graphDir);
  const got = sharedCause({
    signature, file: cause.file, declared: declaredFiles(rows[ticket], ticket, graphDir),
    others: causeOthers(cause, ticket, rows, graphDir), base: cause.base !== null,
  });
  const repair = cause.repair.tickets.at(-1) ?? null;
  if (got.shared) {
    const { repairIsLive } = require('./parent-moving.cjs');
    const board = readBoardRows(graphDir);
    const live = repairIsLive(repair, {
      self: ticket, tickets: rows, state: board, parked: parkedSet(graphDir, board, parked),
    });
    if (!live) return { shared: false, reason: 'no_live_repair', with: [], file: cause.file, repair };
  }
  return { ...got, file: cause.file, repair };
}

function parkedFlag(flags) {
  return typeof flags.parked === 'string'
    ? flags.parked.split(',').map((x) => x.trim()).filter(Boolean) : [];
}

// ── CLI ─────────────────────────────────────────────────────────────────────

// The value-taking flags are enumerated rather than inferred: a generic
// `--key value` parser eats the token after `--json` and silently loses a
// positional argument.
const VALUE_FLAGS = new Set(['--log', '--job', '--signature', '--head', '--outcome', '--k',
  '--file', '--error-class', '--base-pr', '--base-head', '--parked']);

function parseArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') { flags.json = true; continue; }
    if (VALUE_FLAGS.has(a)) {
      const val = args[i + 1];
      if (val === undefined || val.startsWith('--')) {
        usage(`${a} needs a value (got ${val === undefined ? 'nothing' : `the flag "${val}"`})`);
      }
      flags[a.slice(2)] = val;
      i++;
      continue;
    }
    if (a.startsWith('--')) usage(`unknown flag ${a}`);
    positional.push(a);
  }
  return { flags, positional };
}

// Only the subcommands that TOUCH the journal need a graph. `compute` is read-in
// / write-out and is called from ticket worktrees, so the guard must not reach
// it — a verbatim copy of drift-record's placement would break it in its primary
// habitat.
function requireGraph() {
  if (GRAPH_EXPLICIT || fs.existsSync(path.join(GRAPH_DIR, 'tickets.json'))) return;
  fail(
    `no ticket graph at ${GRAPH_DIR} — refusing to read or write a flake record nothing will see.\n` +
    '  The babysit loop reads the PROJECT\'s journal; one written in a worktree is silently ignored,\n' +
    '  so the same failure is charged as a fresh attempt on every round.\n' +
    '  Run this from the conveyor project, or pass --graph <project>/.planning/graph\n' +
    '  (or set SHIPYARD_GRAPH_DIR) — which is what a fixer standing in a worktree must do.'
  );
}

function readLog(flags) {
  if (flags.log) {
    try {
      return fs.readFileSync(flags.log, 'utf8');
    } catch (e) {
      // Degraded data, never a stopped round: a missing temp file at 3am must
      // still produce a signature the loop can compare.
      process.stderr.write(`failure-signature: cannot read ${flags.log} (${e.code || e.message}) — signing a degraded failure\n`);
      return '';
    }
  }
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

if (require.main === module) {
  const { flags, positional } = parseArgs(ARGV);
  const [cmd, ticket] = positional;

  if (cmd === 'compute') {
    const got = computeSignature(readLog(flags), flags.job || '');
    console.log(flags.json ? JSON.stringify(got) : got.signature);
    process.exit(0);
  }

  if (cmd === 'verdict') {
    if (!ticket) usage('usage: failure-signature.cjs verdict <ticket> --signature <sig> --head <sha> [--k <n>] [--parked T,T] [--json]');
    if (!flags.signature) usage('verdict needs --signature <sig> — compute it first');
    if (!flags.head) usage('verdict needs --head <sha>: "same failure, unchanged tree" is the flake test');
    const k = Number(flags.k);
    requireGraph();
    const got = computeVerdict(readJournal(ticket), {
      signature: flags.signature,
      head: flags.head,
      k: Number.isFinite(k) && k > 0 ? k : DEFAULT_K,
    });
    // The one place a verdict withholds a rung the count alone would have given,
    // so it is also the one place that has to SAY SO. Silence here reads as a
    // broken ladder: the operator sees a signature at the threshold, no ceiling
    // route, and nothing to distinguish "the depth was never spent" from "the
    // rung stopped working". stderr, because stdout is parsed.
    if (got.verdict === 'repeat' && got.seen >= EXHAUSTED_PRIOR_REPEATS && !got.depth_spent) {
      process.stderr.write(
        `failure-signature: ${ticket}/${got.signature} is at the exhaustion threshold (seen=${got.seen}) but no prior round\n` +
        `  records an \`effort_applied\` level, so \`repeat_exhausted\` would be an unproven claim — reading \`repeat\`\n` +
        '  and rethinking again rather than opening the ceiling and then escalating.\n' +
        `  Record the depth on the round that carries it: \`log-event.cjs attempt … effort_applied=<${EFFORTS.join('|')}>\`\n` +
        '  on the Workflow path, or `effort_applied=unknown|unsupported` where the spawn could carry no usable effort.\n'
      );
    }
    let sharedCause = { shared: false, reason: 'record_unreadable', with: [], file: '', repair: null };
    try {
      sharedCause = decideCause({ graphDir: GRAPH_DIR, signature: flags.signature, ticket, parked: parkedFlag(flags) });
    } catch (e) {
      process.stderr.write(`failure-signature: ${e.message}\n`);
    }
    console.log(flags.json ? JSON.stringify({ ...got, shared_cause: sharedCause }) : got.verdict);
    process.exit(0);
  }

  if (cmd === 'rerun') {
    if (!ticket) usage('usage: failure-signature.cjs rerun <ticket> --signature <sig> --head <sha> --outcome green|red [--job <name>]');
    if (!flags.signature) usage('rerun needs --signature <sig>');
    if (!flags.head) usage('rerun needs --head <sha> — a re-run at a different head proves nothing about this one');
    if (flags.outcome !== 'green' && flags.outcome !== 'red') {
      usage('rerun needs --outcome green|red — the one-shot re-run either passed or it did not');
    }
    requireGraph();
    const ts = new Date().toISOString();
    if (flags.outcome === 'green') {
      // The quarantine IS this line — there is no store to also update.
      journalAppend({
        ts, event: 'flake', ticket, signature: flags.signature, head: flags.head,
        job: flags.job || '', by: 'failure-signature',
      });
      console.log(`${ticket}: ${flags.signature} quarantined as a flake — it is not charged as an attempt until \`lift\``);
    } else {
      journalAppend({
        ts, event: 'flake_rerun', ticket, signature: flags.signature, head: flags.head,
        outcome: 'red', by: 'failure-signature',
      });
      console.log(`${ticket}: ${flags.signature} failed again at the same head — deterministic, the next verdict reads it as \`repeat\` (or \`repeat_exhausted\` if it is the third time AND a round on record spent the deeper effort on it)`);
    }
    process.exit(0);
  }

  if (cmd === 'lift') {
    if (!ticket) usage('usage: failure-signature.cjs lift <ticket> --signature <sig>');
    if (!flags.signature) usage('lift needs --signature <sig>');
    requireGraph();
    journalAppend({
      ts: new Date().toISOString(), event: 'flake_lift', ticket,
      signature: flags.signature, by: 'failure-signature',
    });
    console.log(`${ticket}: quarantine lifted for ${flags.signature} — it counts as a real failure again`);
    process.exit(0);
  }

  if (cmd === 'cause') {
    if (!ticket) usage('usage: failure-signature.cjs cause <ticket> --signature <sig> --head <sha> [--file <path>] [--error-class <word>] [--base-pr <n> --base-head <sha>] [--parked T,T] [--json]');
    if (!flags.signature) usage('cause needs --signature <sig>');
    if (!flags.head) usage('cause needs --head <sha>');
    const hasPr = flags['base-pr'] !== undefined;
    const hasBaseHead = flags['base-head'] !== undefined;
    if (hasPr !== hasBaseHead) usage('cause needs --base-pr and --base-head together');
    let base;
    if (hasPr) {
      if (!/^[0-9]+$/.test(flags['base-pr']) || !Number.isSafeInteger(Number(flags['base-pr'])) || Number(flags['base-pr']) < 1) {
        usage('--base-pr must be a positive integer');
      }
      if (!CAUSE_HEAD.test(flags['base-head'])) usage('--base-head must be a commit sha of 7 to 64 hex digits');
      base = { pr: Number(flags['base-pr']), head: flags['base-head'] };
    }
    requireGraph();
    try {
      if (!isUnknownSignature(flags.signature)) {
        recordCause(GRAPH_DIR, {
          signature: flags.signature, ticket, head: flags.head, file: flags.file,
          error_class: flags['error-class'],
          base,
        });
      }
      const got = decideCause({ graphDir: GRAPH_DIR, signature: flags.signature, ticket, parked: parkedFlag(flags) });
      const out = { ticket, signature: flags.signature, shared: got.shared, reason: got.reason,
        with: got.with, file: got.file, repair: got.repair };
      console.log(flags.json ? JSON.stringify(out) : (got.shared ? 'shared' : 'single'));
    } catch (e) {
      fail(e.message);
    }
    process.exit(0);
  }

  usage('usage: failure-signature.cjs <compute|verdict|rerun|lift|cause> … [--graph <dir>]');
}

module.exports = {
  CAUSE_FILE, CAUSE_SCHEMA, CAUSE_MAX, CAUSE_TICKETS_MAX,
  sharedCause, readCauses, recordCause, recordRepair, clearBase, decideCause, causeHolds,
  computeSignature, computeVerdict, normalize, relativize,
  isUnknownSignature, UNKNOWN_PREFIX, VERDICTS, DEFAULT_K,
  EXHAUSTED_PRIOR_REPEATS, UNMEASURED_EFFORTS,
  resourceState, parkedSet,
};
