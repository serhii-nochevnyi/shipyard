#!/usr/bin/env node
'use strict';

// ci-wait.cjs — the one legitimate way for the conveyor to wait.
//
//   ci-wait.cjs [--graph <dir>] [--run-id <id>] [--timeout <s>] [--interval <s>] [--json]
//
// ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
// The babysit loop is not a loop. It is driven by agent-completion wake-ups: an
// agent finishes, the session is re-invoked, it does a round, it stops. That is
// the right design and it costs nothing while agents work. It has one hole, and
// it is structural: WHEN THE ONLY THING LEFT IS WAITING, NOTHING WILL EVER WAKE
// THE SESSION AGAIN. The front says so honestly — waiting on CI is "not a
// fixpoint, and not a reason to block" — and the stop gate honours it. So the run
// stops, correctly, and never comes back.
//
// Measured on the pdffiller proving ground. The operator asked, in three words,
// for the phase to be merged. A stacked cascade turns that into one CI round PER
// TICKET: the sentinel squashes a child into the epic, GitHub retargets the
// grandchild, the squash has rewritten history so the grandchild goes DIRTY,
// base-merge fixes it, the push re-runs 17 checks. Four tickets, four serialized
// waits. The run survived none of them: it merged one ticket, resolved one
// conflict, stopped to wait — and sat there with the next PR green, conform and
// ready, until a person came back. "Merge everything" needed three wake-ups that
// do not exist in the system.
//
// ── WHY WAITING IN THE FOREGROUND IS CORRECT HERE, AND WAS NOT BEFORE ────────
// This repo removed `gh pr checks --watch` for good reason: a run that blocks on
// one PR's checks stops driving every other ticket, which is the defect front.cjs
// was written to fix. That reasoning is about OPPORTUNITY COST, and it evaporates
// exactly when the board has nothing else to offer. If the front is empty but for
// `waiting.ci`, there is no other work to serialize against — and blocking means
// the TURN NEVER ENDS, so no wake-up is needed at all. The hole closes itself.
//
// The distinction has to be MECHANICAL, or the old defect walks back in the first
// time someone runs this at the wrong moment. Hence: this script REFUSES to wait
// whenever the board holds work THE RUN MAY TAKE, and says what to do instead.
// Under `--json` a refusal is data (`waited: false` + `refusal`), because the
// caller is a loop, not a person.
//
// "May take" is the board's own answer and not this script's guess: `capacity`
// (front.cjs) says how many agents the run is allowed to hold and how many are
// out. When `free` is 0 the actionable items are beyond the cap — there is no
// free wake-up in taking them, because they cannot be taken — so naming them as
// "work to do first" is advice to breach the very gate that computed them, and
// the three mechanisms that read capacity would disagree about one board
// (ADR-006 D1). A cap of 0 is the same fact for a different reason: no policy
// could be read, so nothing may be dispatched at all. The wait mutates nothing,
// and the escalation it may earn is withheld by the config rule below exactly as
// before.
//
// ── WHAT THE FOREGROUND WAIT DOES *NOT* COVER ────────────────────────────────
// "The turn never ends, so nothing has to wake it" is only true WHILE THIS SCRIPT
// IS RUNNING, and that leaves the same rule this repo keeps learning about:
// something has to make the loop call it. Left as prose in deliver.md, that is a
// rule which gets skipped — the exact class of failure the stop gate exists for.
// So the gate now refuses a stop whose board holds nothing but `waiting.ci` and
// names this script. Two mechanisms, one hole.
//
// A stop gate can only refuse once per turn, though, so the pair still has to
// TERMINATE, and it must not do so by leaving a stuck pipeline unattended. That is
// what the wait record below is for: three consecutive timeouts in which one
// ticket's own pipeline did not move (45m at the default window, longer where
// the front's `ci_estimates` size it up) is a pipeline that is not going to
// settle, and the honest end of that is a person, not more patience. So this
// script ESCALATES itself at that point — and because an escalation park drops
// the ticket from the front (`front.cjs` reads `activeParks`), the CI bucket
// empties and the gate goes quiet through the rule it already had. The loop
// terminates structurally rather than by a special case.
//
// It also refuses when tickets are `waiting.dispatched`: an agent completion is a
// wake-up the runtime gives for free and gives sooner. Waiting on CI while an
// agent works would only add latency to a round that was already going to happen.
//
// ── EXITS ────────────────────────────────────────────────────────────────────
//   0  something settled, or the timeout passed — either way, go round again
//   3  refused: the board has work, or there is nothing to wait for
//   2  usage
// Never anything else: a waiter that dies noisily teaches the loop to stop
// calling it, and then the hole is back.

const callStartedAt = Date.now();
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { armGroupDeadline, deadlineError, diagnostic, runBounded, runScoped, scopedChildActive,
  timeoutFromEnv, withDeadlineLock } = require(path.join(__dirname, 'command-runner.cjs'));
let activeSharedLockDeadline = Number.POSITIVE_INFINITY;
let scopedLockBudget = false;
let publicationReadLockMs = 0;
const lockModule = require(path.join(__dirname, 'lock.cjs'));
const { withLock, lockDirFor, writeAtomic, epicProcessLockDir } = lockModule;
const sharedWithLock = lockModule.withLock;
if (require.main === module) lockModule.withLock = (dir, name, fn, options = {}) => {
  const waitLock = ['wait-events', 'state', 'run-waker-events'].includes(name);
  const epicLock = scopedLockBudget && ['runs', 'repository-effects'].includes(name);
  if ((!waitLock && !epicLock) || !Number.isFinite(activeSharedLockDeadline)) {
    return sharedWithLock(dir, name, fn, options);
  }
  if (scopedLockBudget) {
    return withDeadlineLock(dir, name, activeSharedLockDeadline, () => {
      const start = process.hrtime.bigint();
      try { return fn(); }
      finally {
        if (name === 'state') publicationReadLockMs += Number(process.hrtime.bigint() - start) / 1e6;
      }
    }, options);
  }
  const remaining = remainingTimeoutMs(DEFAULT_LOCK_WAIT_MS, activeSharedLockDeadline, LOCK_TAIL_RESERVE_MS);
  if (remaining <= 0) throw new Error('wait call deadline reached before shared lock');
  const waitMs = Number.isFinite(options.waitMs) ? Math.min(options.waitMs, remaining) : remaining;
  return sharedWithLock(dir, name, fn, { ...options, waitMs });
};
// The state-moved rule, taken from the store that already owns it. Never
// reimplemented: two stores that expire against the same subject must not come to
// disagree about what "the PR moved" means.
const { fingerprint } = require(path.join(__dirname, 'escalation-record.cjs'));
const { classify, CHECK_FIELDS } = require(path.join(__dirname, 'check-state.cjs'));
const { loadConfig } = require(path.join(__dirname, 'pipeline-config.cjs'));
const waitEvents = require(path.join(__dirname, 'wait-events.cjs'));
const runWaker = require(path.join(__dirname, 'run-waker.cjs'));
const { authenticateEpicObserver, readEpicView, requiresEpicBinding, epicWaitTargets, updateEpicWait, maintainEpicWaitLease } = require('./front.cjs');
const { createRepositoryEffectStore, digest, epicKey } = require('./run-store.cjs');
const { bindRemotePrTarget, canonicalRef, createRunController, effectProcessPresent } = require('./run-controller.cjs');
const { REPO_SLUG } = require('./repo-resolve.cjs');
const { runScopedStateSync } = require('./state-sync.cjs');

const GH_TIMEOUT_MS = timeoutFromEnv('SHIPYARD_GH_TIMEOUT_MS', 60_000, 5 * 60_000);
const INTERNAL_COMMAND_TIMEOUT_MS = timeoutFromEnv('SHIPYARD_INTERNAL_COMMAND_TIMEOUT_MS', 30_000, 5 * 60_000);
const DEFAULT_LOCK_WAIT_MS = 60_000;
const LOCK_TAIL_RESERVE_MS = 500;
const RECONCILE_INTERVAL_MS = 60_000;

function remainingTimeoutMs(limit, deadlineAt, marginMs = 25) {
  const remaining = Math.floor(deadlineAt - Date.now() - marginMs);
  return remaining > 0 ? Math.min(limit, remaining) : 0;
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 1;
}

function rerunSubmitterStopped({ submitter_pid, runner }) {
  return (submitter_pid === undefined || validPid(submitter_pid) && !effectProcessPresent(submitter_pid))
    && (runner === undefined || runner === null || validPid(runner.pid) && validPid(runner.group)
      && !effectProcessPresent(runner.pid) && !effectProcessPresent(-runner.group));
}

function rerunWasUnsubmitted(entry) {
  return typeof entry.reservation_id === 'string' && validPid(entry.submitter_pid)
    && Object.hasOwn(entry, 'runner') && entry.submission === null;
}

function assertRerunTarget(controller, binding, target, shared) {
  const actual = controller.lookupProtectedTarget(bindRemotePrTarget(target), { includeOutstanding: !binding });
  const refs = [target.branch, ...target.relatedBranches].map(ref => canonicalRef(ref, 'live PR ref'));
  const legacyOwner = !binding && Object.values(shared.protections).some(marker => marker.legacy_targets?.some(
    resource => resource.repository === 'github:' + target.repo && (resource.kind === 'pr' && resource.value === target.number
      || resource.kind === 'ref' && refs.includes(resource.value))));
  if (binding ? actual.status !== 'protected' || actual.protection.legacy_targets
      || actual.protection.mode !== 'active' || epicKey(actual.protection.identity) !== epicKey(binding)
      || actual.protection.lease_id !== binding.lease_id || actual.protection.epoch !== binding.epoch
    : actual.status !== 'legacy' || legacyOwner) {
    throw new Error('the live pull request is outside the waiter\'s repository effect authority');
  }
}

async function submitRemoteRerun({ key, reservation, binding, target, deadline }) {
  const lockWaitMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, deadline);
  if (lockWaitMs <= 0) throw deadlineError('rerun runner');
  const store = createRepositoryEffectStore({ lockWaitMs });
  const controller = createRunController({ lockWaitMs });
  const runner = { pid: process.pid, group: process.pid, deadline };
  if (!effectProcessPresent(-runner.group)) throw new Error('the rerun submitter has no detached process group');
  const targetDigest = digest([target, binding]);
  const currentClaim = shared => {
    if (Date.now() >= deadline) throw deadlineError('rerun submission');
    const entry = shared.reruns?.[key];
    if (entry?.status !== 'claimed' || entry.reservation_id !== reservation || entry.submission !== null
        || entry.target_digest !== targetDigest) {
      throw new Error('the repository rerun reservation changed before submission');
    }
    return entry;
  };
  store.transact(shared => {
    const entry = currentClaim(shared);
    if (entry.runner !== null) throw new Error('the reservation already has a native runner');
    entry.runner = runner;
  });
  await armGroupDeadline(runner.group, deadline);
  if (binding) {
    const owner = controller.attachEpic(binding.graph_dir, binding);
    controller.assertPrEffectOwner(owner, bindRemotePrTarget(target));
  }
  // @invariant: the runner persists the submission fence before starting gh.
  const entry = store.transact((shared, now) => {
    const entry = currentClaim(shared);
    if (entry.runner?.pid !== runner.pid || entry.runner?.group !== runner.group || entry.runner?.deadline !== deadline) {
      throw new Error('the native rerun runner lost its reservation');
    }
    assertRerunTarget(controller, binding, target, shared);
    if (Date.now() >= deadline) throw deadlineError('rerun submission');
    entry.submission = { started_at: new Date(now).toISOString() };
    return entry;
  });
  const result = spawnSync('gh', ['run', 'rerun', entry.run_id, '--repo', `github.com/${entry.repo}`], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function main() {
const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');

function flag(name, dflt) {
  const at = argv.indexOf(name);
  if (at === -1) return dflt;
  const v = Number(argv[at + 1]);
  if (!Number.isFinite(v) || v <= 0) {
    process.stderr.write(`ci-wait: ${name} needs a positive number of seconds\n`);
    process.exit(2);
  }
  return v;
}

// Long enough to cover a real CI run on this repo's own scale (17 checks, ~8-12
// minutes observed), short enough that one call is a bounded commitment the
// caller can decide to repeat. The loop re-syncs and re-decides between calls,
// so a stuck pipeline costs one window, not a night.
//
// This is the FLOOR/DEFAULT only. Once the watch list is known, an explicit
// `--timeout` (tracked here as TIMEOUT_S_EXPLICIT) or `SHIPYARD_CI_WAIT_TIMEOUT_S`
// still wins outright; short of that, the window is resized from the front's
// own `ci_estimates` — see the "WINDOW SIZING" block below.
const TIMEOUT_S_EXPLICIT = argv.includes('--timeout');
let TIMEOUT_S = flag('--timeout', 15 * 60);
const WINDOW_FLOOR_S = 15 * 60;
const WINDOW_CEIL_S = 60 * 60;
// @contract: Claude's Bash tool kills a call at 600 s, so one default ci-wait call there returns within 540 s.
const CLAUDE_WINDOW_CAP_S = 540;
const ON_CLAUDE = !['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED'].some((k) => process.env[k])
  && ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_CODE_ENTRYPOINT'].some((k) => process.env[k]);
// Same "positive number or ignore it" rule as SHIPYARD_CI_WAIT_MAX_EMPTY below —
// a garbage env value must fall back, not disable the sizing it was meant to tune.
const ENV_TIMEOUT_S = (() => {
  const v = Number(process.env.SHIPYARD_CI_WAIT_TIMEOUT_S);
  return Number.isFinite(v) && v > 0 ? v : null;
})();
const INTERVAL_S = flag('--interval', 30);

// Same resolution and the same flag spelling as log-event.cjs / drift-record.cjs
// — one convention for "which graph is this", and a flag-shaped token is not a
// directory.
function resolveGraphDir() {
  const at = argv.indexOf('--graph');
  if (at !== -1) {
    const v = argv[at + 1];
    if (v === undefined || v.startsWith('--')) {
      process.stderr.write(`ci-wait: --graph needs a directory value (got ${v === undefined ? 'nothing' : `the flag "${v}"`})\n`);
      process.exit(2);
    }
    return path.resolve(v);
  }
  if (process.env.SHIPYARD_GRAPH_DIR) return path.resolve(process.env.SHIPYARD_GRAPH_DIR);
  return require('./graph-dir.cjs').resolveGraphDir().dir;
}

let GRAPH = resolveGraphDir();
const RUN_ID_FLAG = (() => {
  const at = argv.indexOf('--run-id');
  if (at !== -1) {
    const value = argv[at + 1];
    if (!value || value.startsWith('--')) {
      process.stderr.write(`ci-wait: --run-id needs a non-empty value (got ${value || 'nothing'})\n`);
      process.exit(2);
    }
    return value;
  }
  return null;
})();
const RUN_ID = RUN_ID_FLAG || process.env.SHIPYARD_RUN_ID || `ci-wait:${GRAPH}`;
let STORE_DIR = (() => {
  const at = argv.indexOf('--controller-store');
  if (at !== -1) {
    const value = argv[at + 1];
    if (!value || value.startsWith('--')) {
      process.stderr.write(`ci-wait: --controller-store needs a directory value (got ${value || 'nothing'})\n`);
      process.exit(2);
    }
    return path.resolve(value);
  }
  return process.env.SHIPYARD_RUN_STORE_DIR || null;
})();
const SCOPED_RUN = Boolean(STORE_DIR || String(process.env.SHIPYARD_RUN_CONTROL || '').toLowerCase() === 'scoped');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function refuse(reason, hint, details = {}) {
  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ waited: false, refusal: reason, hint, ...details }, null, 2) + '\n');
  } else {
    process.stdout.write(`ci-wait: refusing to wait — ${reason}\n  ${hint}\n`);
  }
  process.exit(3);
}

function finish(payload, human) {
  if (JSON_OUT) process.stdout.write(JSON.stringify({ waited: true, ...payload, ...pollCost() }, null, 2) + '\n');
  else process.stdout.write(human + '\n');
  process.exit(0);
}

const epicAt = argv.indexOf('--epic-binding');
const epicReference = epicAt === -1 ? process.env.SHIPYARD_EPIC_BINDING : argv[epicAt + 1];
let epicBinding = null;
let epicView = null;
const cost = {
  quiet_rounds: 0, active_remote_calls: 0, active_remote_timeouts: 0, quiet_remote_calls: 0, refresh_remote_calls: 0,
  gsd_builds: 0, plan_scans: 0, plan_rows: 0, gsd_usage_rows: 0, gsd_usage_bytes: 0,
  publication_observation_rows: 0, publication_observation_bytes: 0,
  observer_rows_read: 0, observer_rows_written: 0, observer_bytes_read: 0, observer_bytes_written: 0,
  gsd_state_lock_ms: 0, publication_state_lock_ms: 0, incomplete_refreshes: 0, reconciliations: {},
};
function pollCost() {
  return epicBinding ? { poll_cost: { ...cost, publication_read_lock_ms: publicationReadLockMs } } : {};
}

function recoverEpic(reason, details = {}) {
  refuse(`epic view needs recovery (${reason})`,
    'Use the graph and current epic binding from its controller and refresh the committed publication.',
    { ...details, ...pollCost() });
}

try {
  if (epicReference || epicAt !== -1) {
    if (SCOPED_RUN || RUN_ID_FLAG || process.env.SHIPYARD_RUN_ID) throw new Error('conflicting ticket-run and epic bindings');
    epicBinding = authenticateEpicObserver(GRAPH, epicReference);
    GRAPH = epicBinding.graph_dir;
    scopedLockBudget = true;
    if (scopedChildActive(epicProcessLockDir(GRAPH, epicBinding.phase))) {
      recoverEpic('a scoped child may still be active', { stage: 'refresh', recovery_hold: true, quiescent: false });
    }
    if (epicAt !== -1 && process.env.SHIPYARD_EPIC_BINDING) {
      const inherited = authenticateEpicObserver(GRAPH, process.env.SHIPYARD_EPIC_BINDING);
      if (inherited.lease_id !== epicBinding.lease_id) throw new Error('conflicting epic bindings');
    }
    const initialWindow = TIMEOUT_S_EXPLICIT ? TIMEOUT_S : ENV_TIMEOUT_S ?? TIMEOUT_S;
    const initialDeadline = callStartedAt + (ON_CLAUDE && !TIMEOUT_S_EXPLICIT
      ? Math.min(initialWindow, CLAUDE_WINDOW_CAP_S) : initialWindow) * 1000;
    epicView = withSharedLockDeadline(initialDeadline, () => readEpicView({ graphDir: GRAPH, epicBinding }));
    if (!epicView.ok && (epicView.code !== 'RESYNC_REQUIRED' || !fs.existsSync(path.join(GRAPH, 'delivery-state-meta.json')))) {
      recoverEpic(epicView.reason, epicView.code === 'STATE_LOCK_FAILED'
        ? { stage: 'state-lock', timed_out: Date.now() >= initialDeadline } : {});
    }
  } else if (requiresEpicBinding(GRAPH)) {
    recoverEpic('an authenticated epic binding is required');
  }
} catch (error) { recoverEpic(error.message); }

if (SCOPED_RUN) {
  if (!RUN_ID_FLAG && !process.env.SHIPYARD_RUN_ID) {
    refuse('run_id is required for scoped waiting', 'Pass --run-id <run> or SHIPYARD_RUN_ID from the owning controller.');
  }
  try {
    const scope = runWaker.readRun({ run_id: RUN_ID, store_dir: STORE_DIR || undefined, graph_dir: GRAPH });
    GRAPH = scope.graph_dir;
    STORE_DIR = scope.store_dir;
  } catch (cause) {
    refuse(`run scope is unavailable (${cause.code || 'scope_error'}: ${cause.message})`,
      'Use the controller-owned graph and run store; do not wait on another run\'s front.');
  }
}

// A park is the one outcome the caller must not miss, so it is said in both forms.
function parkLines(parked) {
  return parked.map((p) => {
    if (p.ok) {
      return `  ESCALATED ${p.id} (PR #${p.pr}) after ${p.empty_windows} empty windows — a person now owns it,`
        + ' and the park lifts by itself once the PR moves.';
    }
    if (!p.id) return `  WARNING: ${p.error} — the empty-window count did not advance, so no park will be earned.`;
    // A DELIBERATE refusal is not a failed write, and the two must not read the
    // same: "record it by hand" is the opposite of the rule when the reason the
    // park was withheld is that nothing may be mutated at all.
    if (p.refused) {
      return `  NOT ESCALATED ${p.id} (PR #${p.pr}) after ${p.empty_windows} empty windows — ${p.error}`;
    }
    return `  WARNING: could not escalate ${p.id} (${p.error}) — record it by hand, or the front keeps offering`
      + ' a wait that has already failed its window budget.';
  }).join('\n');
}

let front = epicBinding ? epicView.front : readJson(path.join(GRAPH, 'delivery-front.json'));
let state = epicBinding ? epicView.state : readJson(path.join(GRAPH, 'delivery-state.json'));
function validateWaitBoard() {
if (!front || !state) {
  refuse(`no board at ${GRAPH}`,
    'Run state-sync.cjs from the project (or pass --graph <project>/.planning/graph).');
}

// THE GUARD. Anything actionable and left-behind-adjusted means the run owes work
// now, and waiting instead is the serialization defect this script exists not to
// reintroduce — UNLESS the cap says none of it may be dispatched this round.
const actionableCount = Number(front.actionable_count || 0);
const leftBehind = Number(front.left_behind_count || 0);
// The board's capacity, read defensively: a `delivery-front.json` written before
// capacity existed outlives an upgrade, and an absent field must read as "no cap
// is in force" (refuse as before), never as a full board.
const capacity = (front.capacity && typeof front.capacity === 'object') ? front.capacity : null;
// `front.cjs` only ever emits non-negative counts (`Math.max(0, …)` for `free`,
// a length or a collapsed sum for `max`/`in_flight`), so a negative value here
// is not a smaller cap — it is a corrupted or hand-edited front, and must read
// as unreadable exactly like `null`/a string/an object would.
const capNum = (k) => (capacity !== null && typeof capacity[k] === 'number'
  && Number.isFinite(capacity[k]) && capacity[k] >= 0 ? capacity[k] : null);
const capFree = capNum('free');
// `max`/`in_flight` are read the same defensive way for the human message below —
// they gate nothing here, but an old or partially-written front must not print
// `undefined`/garbled numbers into an operator-facing line.
const capMax = capNum('max');
const capInFlight = capNum('in_flight');
// Both fields must be readable, matching stop-gate.cjs's `capacityFull`: a
// `free` of 0 or less means nothing while `max` is unreadable, because a
// partially-written front (`free: 0`, `max` missing or garbled) is not
// evidence the cap is spent — it is evidence the front cannot be trusted, and
// the two readers must agree about which case that is. An unreadable `max`
// falls back to the pre-cap refusal (no cap in force), exactly like an absent
// `capacity` object does above.
const capBinds = capMax !== null && capFree !== null && capFree <= 0;
if (actionableCount > 0 && leftBehind < actionableCount && !capBinds) {
  const named = ['execute', 'publish', 'fix', 'finalize', 'merge']
    .filter((k) => (front.actionable?.[k] || []).length)
    .map((k) => `${k}: ${front.actionable[k].join(', ')}`)
    .join(' | ');
  refuse(`the board has ${actionableCount} actionable item(s) (${named})`,
    'Take that work first. Waiting while the board has moves is what front.cjs was written to stop.');
}

const dispatched = (front.waiting && front.waiting.dispatched) || [];
if (dispatched.length) {
  refuse(`${dispatched.length} ticket(s) are with an agent (${dispatched.join(', ')})`,
    'An agent completion wakes the run for free and sooner; this would only add latency.');
}

// WHAT COUNTS AS A WAIT ON A PIPELINE — two buckets, not one:
//
//   waiting.ci     — the ticket's own checks are still running;
//   waiting.parent — the ticket is stacked on a parent whose PR is still open, so
//                    the pipeline it is actually waiting for is the PARENT's.
//
// Reading only the first is what let a board full of held children report
// "nothing is waiting on CI": this script refused, the stop gate's CI-only branch
// saw the same empty bucket and allowed the stop, and the one thing that would
// ever have released those children was a pipeline nobody was watching.
const ciTickets = (front.waiting && front.waiting.ci) || [];
const heldTickets = (front.waiting && front.waiting.parent) || [];
// WHO the parent is comes from the BOARD (`front.cjs` writes `parent_of`), never
// from tickets.json: re-deriving the graph here is exactly the duplication that
// let the guard and the board disagree about this bucket in the first place.
const parentOf = (front.parent_of && typeof front.parent_of === 'object') ? front.parent_of : {};
if (!ciTickets.length && !heldTickets.length) {
  if (epicView?.pendingReruns.length) recoverEpic('a repository rerun claim still requires live reconciliation');
  refuse('nothing is waiting on CI',
    front.fixpoint === true
      ? 'The board reports a fixpoint — this run is done.'
      : 'Re-read the front: whatever is left is not a wait this script can shorten.');
}

// One watch target per ticket, scoped to the ticket's OWN repo — the same rule
// state-sync obeys, and for the same reason: watching the wrong repository
// reports a foreign PR as pending forever.
//
// DEDUPLICATED BY PR, because the usual shape has a parent in `waiting.ci` AND a
// child held behind it: two entries would poll the same PR twice a round and
// count the same empty window twice against the same budget. The entry keeps the
// PARENT's ticket id — the record and any escalation belong to the ticket whose
// pipeline is stuck, and parking it is what lifts the hold on its children
// (`parentIsMoving` reads its caller's parked set) — with `via` naming who else
// is waiting on it.
//
// A parent that is already GREEN settles on the first poll and this returns at
// once. That is the normal return path and is deliberately not filtered: a check
// that finished between the sync and the wait looks identical from here. It can
// only happen when the parent is neither actionable (the board would have been
// refused above) nor in `waiting.ci`, i.e. its merge is a human's — and today the
// stop gate's CI-only branch reads `waiting.ci` alone, so such a board ends the
// run rather than spinning on it. T-24-09 owns the gate's half.
// A held child with NO entry in `parent_of` is a stale or partial front, not a
// ticket with nothing to watch: `front.cjs` writes `parent_of` for every id it
// puts in `waiting.parent`, so a miss here means the two disagree about the
// SAME board. That must refuse even when some other ticket gives this script a
// watch target — otherwise the missing mapping is silently dropped the moment
// anything else is waiting on CI, which is exactly the shape that hid a stale
// front the longest: everything else on the board looked fine.
const orphanHeld = heldTickets.filter((id) => !parentOf[id]);
if (orphanHeld.length) {
  refuse(`held behind a parent the board names no parent_of for (${orphanHeld.join(', ')})`,
    'That is a board bug, not a wait: re-run state-sync.cjs.');
}

watch = buildWatch();
if (!watch.length) {
  const named = [
    ...(ciTickets.length ? [`waiting on CI: ${ciTickets.join(', ')}`] : []),
    ...(heldTickets.length ? [`held behind a parent: ${heldTickets.join(', ')}`] : []),
  ].join(' | ');
  refuse(`no PR to watch for any ticket the board says is waiting (${named})`,
    'That is a board bug, not a wait: re-run state-sync.cjs.');
}

return { actionableCount, capBinds, capMax, capInFlight };
}

function buildWatch() {
  return epicView?.waitTargets || epicWaitTargets(front, state);
}

let watch = epicView?.waitTargets || (front?.waiting && state ? buildWatch() : []);

// `gh pr checks` reports CI state through its EXIT CODE (8 = pending, 1 =
// failing/no checks) while still printing JSON — so a non-zero exit here is
// DATA, not an error. state-sync.cjs carries the same note; getting it wrong
// makes a pending pipeline look like a broken command.
async function checksOf({ pr, repo }) {
  const args = ['pr', 'checks', String(pr), '--json', CHECK_FIELDS];
  if (repo) args.push('--repo', repo);
  const timeoutMs = remainingTimeoutMs(GH_TIMEOUT_MS, deadline);
  if (timeoutMs <= 0) return null;
  const r = await runWaitCommand('gh', args, timeoutMs);
  if (epicBinding && r.error) return null;
  const stdout = (r.stdout || '').trim();
  let rows;
  if (stdout) {
    try { rows = JSON.parse(stdout); } catch { rows = null; }
  } else if (r.status === 0) {
    rows = []; // gh succeeded and printed nothing — genuinely no checks
  } else {
    // Empty stdout AND a non-zero exit: gh did not answer at all. A rate limit,
    // an outage or an expired token prints to STDERR and leaves stdout blank,
    // and a failed spawn hands back `null`. `JSON.parse(r.stdout || '[]')` used
    // to read every one of those as `[]` — the SAME shape as a real "no checks
    // configured" answer, which is exactly the null-vs-empty collapse the
    // comment below warns against and the distinction the outage handling in
    // the round loop depends on (an unreachable gh must never be counted as an
    // empty window). Fixed by not reaching that fallback at all.
    rows = null;
  }
  // `null` is UNREACHABLE THIS ROUND and is not the same fact as an empty list —
  // check-state.cjs would happily count `[]` as "no checks reported", so the
  // guard stays here, ahead of it.
  if (!Array.isArray(rows)) return null; // unreachable this round; try the next
  // The vocabulary lives in check-state.cjs. This function used to carry its own
  // list, and it was the only one of three that called ACTION_REQUIRED failing —
  // three copies, three answers. The SHAPE stays {total, pending, failing}: it is
  // what `--json` reports and what the settle test below reads. Keep the raw
  const c = classify(rows);
  return { total: c.total, pending: c.pending, failing: c.failing, cancelled: c.cancelled,
    cancelled_runs: c.cancelled_runs, rows };
}

// HOW MANY EMPTY WINDOWS BEFORE A PERSON IS ASKED. Three at the default 15m is
// 45 minutes in which that ticket's OWN pipeline did not move — not a slow
// pipeline, a stuck one. Bound to escalation-record's own fingerprint, so ANY
// real change (a check finishing, a push, a draft lifting, a review landing)
const MAX_EMPTY_RAW = Number(process.env.SHIPYARD_CI_WAIT_MAX_EMPTY || 3);
const MAX_EMPTY = Number.isFinite(MAX_EMPTY_RAW) && MAX_EMPTY_RAW > 0 ? Math.floor(MAX_EMPTY_RAW) : 3;
const BUDGET_ENV_S = (() => {
  const v = Number(process.env.SHIPYARD_CI_WAIT_BUDGET_S);
  return Number.isFinite(v) && v > 0 ? v : null;
})();

const WAITS = path.join(GRAPH, 'ci-waits.json');
const JOURNAL = path.join(GRAPH, 'delivery-log.jsonl');
// The lock lives beside the store, exactly as drift-record.cjs derives it: a lock
// taken at some other cwd serializes nothing, which is how six concurrent marks
// once produced five records.
const LOCK_ROOT = path.resolve(GRAPH, '..', '..');

// A CORRUPT CONFIGURATION PERMITS NO MUTATION (ADR-004 D2), and the park this
// script files is one: it hands a ticket to a person and drops it off the front.
// So the wait itself still happens — waiting mutates nothing — and the ESCALATION
// is withheld while the file does not parse. Read from the project the graph
// belongs to, not from the cwd: this script is called from worktrees.
//
// Wrapped, and treated as invalid on a throw, because of this script's own
// invariant: a waiter must never die noisily. A config read that took the wait
// down with a stack trace would teach the loop to stop calling it, and then the
// hole this whole script exists to close is back.
const CONFIG = (() => {
  try {
    const { valid, error } = loadConfig(LOCK_ROOT);
    return { valid, error };
  } catch (e) {
    return { valid: false, error: { file: path.join(LOCK_ROOT, '.planning', 'config.json'), relative: '.planning/config.json', message: `could not be read (${e.message})` } };
  }
})();
const CONFIG_REASON = CONFIG.valid ? null
  : `the configuration does not parse (${CONFIG.error.relative} — ${CONFIG.error.message}), and an `
    + 'unparseable config permits no mutation — no escalation is filed until the file parses. '
    + 'The empty-window count keeps running, so the park is earned the moment it does.';
// Carried on EVERY result, not only on the window where a park came due: the
// caller is a loop, and it should learn on window 1 that the termination path is
// withheld rather than discover it on window 3.
const CONFIG_FIELDS = CONFIG.valid ? {}
  : { config_valid: false, config_error: CONFIG.error, config_note: CONFIG_REASON };

// One locked read-modify-write, with the lock BESIDE THE STORE — a lock taken at
// some other cwd serializes nothing, which is how six concurrent marks once
// produced five records.
//
// `goodEver` is the set of watched ticket ids that got at least one READABLE gh
// answer during this window (see the round loop below). A ticket absent from it
// never taught us anything this window — not settled, not moved, not unchanged
// — so its record must be left exactly as it was: not incremented (an outage
// must never read as a stall) and not reset either (that would hide a real
// unchanged run once gh comes back).
function recordOutcome(settledId, watched, goodEver) {
  try {
    return recordOutcomeInner(settledId, watched, goodEver);
  } catch (e) {
    if (epicBinding) recoverEpic(e.message);
    // A WAITER MUST NEVER DIE NOISILY — that is this script's own stated
    // invariant, and the bookkeeping is not worth breaking it for. A held lock,
    // a read-only graph, a `ci-waits.json` that some accident left as a
    // DIRECTORY (measured, while writing the test for this): every one of those
    // took the whole wait down and returned no exit code the loop could read,
    // which teaches the loop to stop calling this and puts the hole straight
    // back. Say what broke and let the wait's own result stand.
    return [{ id: null, pr: null, empty_windows: null, ok: false,
      error: `wait record not updated (${e.message})` }];
  }
}

function recordOutcomeInner(settledId, watched, goodEver) {
  if (epicView?.mode === 'legacy') return [];
  const escalations = [];
  const until = waitWallDeadline();
  function recordTickets(tickets, owned, now, parks) {
    for (const w of owned) {
      if (settledId) {
        // Progress on ONE ticket says nothing about any OTHER watched ticket.
        // Clear only the record of the ticket that actually settled — this used
        // to run for every watched ticket, which wiped a neighbour's multi-
        // window count the moment anything settled.
        if (w.id === settledId) delete tickets[w.id];
        continue;
      }
      // Never got a readable answer this window (gh unreachable throughout) —
      // see the doc comment on `recordOutcome` above. Leave it untouched.
      if (goodEver && !goodEver.has(w.id)) continue;
      const subject = state[w.id] || {};
      const fp = fingerprint(subject);
      const headSha = subject.head_sha || null;
      const prev = tickets[w.id];
      const same = prev && prev.fingerprint === fp && prev.head_sha === headSha;
      const empties = same ? Number(prev.empty_windows || 0) + 1 : 1;
      const waitedS = (same ? Number(prev.waited_s || 0) : 0) + (Date.now() - startedAt) / 1000;
      tickets[w.id] = {
        fingerprint: fp,
        head_sha: headSha,
        empty_windows: empties,
        waited_s: Math.round(waitedS * 1000) / 1000,
        first_at: (same && prev.first_at) || now,
        last_at: now,
        pr: w.pr,
      };
      if (waitedS < BUDGET_S) continue;
      if (parks && CONFIG.valid) {
        parks[w.id] = { fingerprint: fp, head_sha: headSha, pr: w.pr, reason: 'CI wait budget exhausted', at: now };
      }
      escalations.push({ id: w.id, pr: w.pr, empties, waitedS });
    }
  }
  if (epicBinding) {
    const owned = watched.filter(w => epicView.authorizedIds.includes(w.id));
    updateBoundWait(owned.map(w => w.id), until, (checkpoint, now) => {
      checkpoint.wait.ci_tickets ??= {};
      recordTickets(checkpoint.wait.ci_tickets, owned, new Date(now).toISOString(), checkpoint.parks);
    });
    return escalations.map(e => ({ id: e.id, pr: e.pr, empty_windows: e.empties, ok: CONFIG.valid,
      ...(!CONFIG.valid ? { refused: true, error: CONFIG_REASON } : {}) }));
  }
  const timeoutMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, until, LOCK_TAIL_RESERVE_MS);
  if (timeoutMs <= 0) throw new Error('wait call deadline reached before wait-record lock');
  withLock(lockDirFor(LOCK_ROOT), 'ci-wait', () => {
    const store = readWaitStore();
    recordTickets(store.tickets, watched, new Date().toISOString());
    writeAtomic(WAITS, JSON.stringify(store, null, 2) + '\n');
  }, { waitMs: timeoutMs });

  // Park OUTSIDE the lock: escalation-record takes its own, beside its own store.
  const parked = [];
  for (const e of escalations) {
    // Counting an empty window is recording a FACT and is always safe; filing the
    // park is a mutation, and an unparseable config authorizes none.
    if (!CONFIG.valid) {
      parked.push({ id: e.id, pr: e.pr, empty_windows: e.empties, ok: false, refused: true,
        error: CONFIG_REASON });
      continue;
    }
    const reason =
      `CI has not moved for ${e.empties} consecutive ci-wait windows (~${Math.round(e.waitedS / 60)}m) ` +
      `on PR #${e.pr}, with no change to any delivery-state fact a check would touch. ` +
      'That is a pipeline that is not going to settle on its own, so waiting longer buys nothing. ' +
      'UNBLOCK: look at the run itself (a queued-forever job, a required check that never reports, a ' +
      'self-hosted runner that is down are the usual three), then `escalation-record.cjs clear ' +
      `${e.id}` + '` — or simply answer the PR, since this park lifts by itself once the delivery ' +
      'facts change.';
    const timeoutMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, callDeadline);
    if (timeoutMs <= 0) {
      parked.push({ id: e.id, pr: e.pr, empty_windows: e.empties, ok: false,
        error: 'wait call deadline reached before escalation could be recorded' });
      continue;
    }
    const r = runBounded(process.execPath,
      [path.join(__dirname, 'escalation-record.cjs'), 'mark', e.id, reason, '--graph', GRAPH],
      { timeoutMs });
    parked.push({ id: e.id, pr: e.pr, empty_windows: e.empties, ok: r.status === 0,
      error: r.status === 0 ? null : diagnostic(r) });
  }
  return parked;
}

// WINDOW SIZING. Precedence: an explicit --timeout always wins (the caller said
// so on purpose); short of that, SHIPYARD_CI_WAIT_TIMEOUT_S; short of that, the
// front's own `ci_estimates` (keyed by TICKET id — front.cjs already resolves
// each ticket to its own repo's median, so there is no repo lookup to redo
// here). A flat 15m/45m budget escalates a 40-minute-CI repo before its own
// pipeline could ever settle; deriving from the observed median and clamping it
// to [15m, 1h] keeps the SAME termination shape (three empty windows still ends
// in a park) while sizing each window to the repo it is actually watching.
let windowSource = 'default (no ci_estimates for the watched ticket(s))';
if (TIMEOUT_S_EXPLICIT) {
  windowSource = '--timeout (explicit)';
} else if (ENV_TIMEOUT_S !== null) {
  TIMEOUT_S = ENV_TIMEOUT_S;
  windowSource = 'SHIPYARD_CI_WAIT_TIMEOUT_S';
} else {
  const estimates = watch
    .map((w) => Number((epicView?.ciEstimates || front.ci_estimates || {})[w.id] || 0))
    .filter((v) => Number.isFinite(v) && v > 0);
  if (estimates.length) {
    const maxEst = Math.max(...estimates);
    const derived = maxEst / 3;
    TIMEOUT_S = Math.min(WINDOW_CEIL_S, Math.max(WINDOW_FLOOR_S, derived));
    windowSource = `ci_estimates (max=${Math.round(maxEst)}s / 3 = ${Math.round(derived)}s, clamped to `
      + `[${WINDOW_FLOOR_S}, ${WINDOW_CEIL_S}])`;
  }
}

const BUDGET_S = BUDGET_ENV_S !== null ? BUDGET_ENV_S : MAX_EMPTY * TIMEOUT_S;
if (ON_CLAUDE && !TIMEOUT_S_EXPLICIT && TIMEOUT_S > CLAUDE_WINDOW_CAP_S) {
  TIMEOUT_S = CLAUDE_WINDOW_CAP_S;
  windowSource += `, capped at ${CLAUDE_WINDOW_CAP_S}s on Claude`;
}

function rerunKey(id, head) {
  return `${id}:${head}`;
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readWaitStore() {
  let store;
  try {
    store = JSON.parse(fs.readFileSync(WAITS, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { tickets: {}, reruns: {} };
    throw new Error(`could not read ci-waits.json (${e.message})`);
  }
  if (!isRecord(store)) {
    throw new Error('ci-waits.json must contain a JSON object');
  }
  if (store.tickets !== undefined && !isRecord(store.tickets)) {
    throw new Error('ci-waits.json tickets must be an object');
  }
  if (store.reruns !== undefined && !isRecord(store.reruns)) {
    throw new Error('ci-waits.json reruns must be an object');
  }
  if (store.tickets === undefined) store.tickets = {};
  if (store.reruns === undefined) store.reruns = {};
  for (const [ticket, entry] of Object.entries(store.tickets)) {
    if (!isRecord(entry)) throw new Error(`ci-waits.json ticket record ${ticket} must be an object`);
    if (entry.fingerprint !== undefined && typeof entry.fingerprint !== 'string') {
      throw new Error(`ci-waits.json ticket record ${ticket} has an invalid fingerprint`);
    }
    if (entry.head_sha !== undefined && entry.head_sha !== null && typeof entry.head_sha !== 'string') {
      throw new Error(`ci-waits.json ticket record ${ticket} has an invalid head_sha`);
    }
    for (const field of ['empty_windows', 'waited_s']) {
      if (entry[field] !== undefined && (typeof entry[field] !== 'number' || !Number.isFinite(entry[field]) || entry[field] < 0)) {
        throw new Error(`ci-waits.json ticket record ${ticket} has an invalid ${field}`);
      }
    }
  }
  for (const [key, entry] of Object.entries(store.reruns)) {
    if (!isRecord(entry)
        || typeof entry.head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(entry.head)
        || !['string', 'number'].includes(typeof entry.run_id) || String(entry.run_id) === ''
        || typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))
        || (entry.journalled !== undefined && typeof entry.journalled !== 'boolean')
        || (entry.status !== undefined && !['claimed', 'applied'].includes(entry.status))
        || (entry.unknown_time !== undefined && typeof entry.unknown_time !== 'boolean')
        || (entry.applied_at !== undefined && (typeof entry.applied_at !== 'string' || !Number.isFinite(Date.parse(entry.applied_at))))
        || (entry.journalled_at !== undefined && (typeof entry.journalled_at !== 'string' || !Number.isFinite(Date.parse(entry.journalled_at))))) {
      throw new Error(`ci-waits.json rerun record ${key} is invalid`);
    }
  }
  return store;
}

function rerunFrom(store, id, head) {
  const records = store && store.reruns;
  if (!records || typeof records !== 'object') return null;
  const keyed = records[rerunKey(id, head)];
  if (keyed && keyed.head === head) return keyed;
  const legacy = records[id];
  return legacy && legacy.head === head ? legacy : null;
}

function readRerun(id, head) {
  return rerunFrom(readWaitStore(), id, head);
}

function rerunEntryFor(store, id, head) {
  const key = rerunKey(id, head);
  if (store.reruns[key] && store.reruns[key].head === head) return store.reruns[key];
  if (store.reruns[id] && store.reruns[id].head === head) return store.reruns[id];
  return null;
}

function readRerunJournal(w, head) {
  let journalText = '';
  try {
    journalText = fs.readFileSync(JOURNAL, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`could not read delivery-log.jsonl (${e.message})`);
  }
  const events = journalText.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch (e) { throw new Error(`delivery-log.jsonl contains malformed JSON (${e.message})`); }
  });
  const reruns = events.filter((event) => isRecord(event) && event.event === 'ci_rerun');
  for (const event of reruns) {
    if (typeof event.ticket !== 'string' || event.ticket === ''
        || !['string', 'number'].includes(typeof event.pr) || String(event.pr) === ''
        || typeof event.head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(event.head)
        || !['string', 'number'].includes(typeof event.run_id) || String(event.run_id) === ''
        || typeof event.ts !== 'string' || !Number.isFinite(Date.parse(event.ts))
        || (event.claim_at !== undefined && (typeof event.claim_at !== 'string' || !Number.isFinite(Date.parse(event.claim_at))))) {
      throw new Error('delivery-log.jsonl contains a malformed ci_rerun row');
    }
  }
  const priorRows = reruns.filter((event) => event.ticket === w.id && event.head === head);
  if (priorRows.length > 1) throw new Error(`multiple ci_rerun rows already exist for ${w.id} at ${head}`);
  if (priorRows.length === 1 && String(priorRows[0].pr) !== String(w.pr)) {
    throw new Error(`ci_rerun row for ${w.id} at ${head} conflicts with the recorded PR`);
  }
  return { journalText, priorRows };
}

function reconcileLocalRerun(w, head, remote) {
  const timeoutMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, waitWallDeadline(), LOCK_TAIL_RESERVE_MS);
  if (timeoutMs <= 0) throw new Error('wait call deadline reached before the local rerun record');
  return withLock(lockDirFor(LOCK_ROOT), 'ci-wait', () => {
    const { priorRows } = readRerunJournal(w, head);
    const store = readWaitStore();
    const local = rerunFrom(store, w.id, head);
    const journal = priorRows[0];
    if (journal && local && (String(local.run_id) !== String(journal.run_id)
        || journal.claim_at && local.at !== journal.claim_at)) {
      throw new Error('the local rerun claim conflicts with its journal');
    }
    const prior = journal ? {
      ...local, head, run_id: String(journal.run_id), at: journal.claim_at ?? journal.ts,
      ...(journal.claim_at === undefined ? { unknown_time: true } : {}),
      status: 'applied', applied_at: journal.ts, journalled: true, journalled_at: journal.ts,
    } : local;
    if (prior && remote && (String(prior.run_id) !== remote.run_id || prior.at !== remote.at)) {
      throw new Error('the local rerun evidence conflicts with the repository claim');
    }
    if (!remote && !journal) return prior;
    const entry = remote ? { head, run_id: remote.run_id, at: remote.at,
      status: remote.status, journalled: false, ...(remote.applied_at ? { applied_at: remote.applied_at } : {}),
      ...(remote.unknown_time ? { unknown_time: true } : {}), ...prior,
      ...(remote.status === 'applied' ? { status: 'applied', applied_at: remote.applied_at } : {}),
    } : prior;
    if (JSON.stringify(entry) !== JSON.stringify(local)) {
      store.reruns[rerunKey(w.id, head)] = entry;
      writeAtomic(WAITS, JSON.stringify(store, null, 2) + '\n');
    }
    return entry;
  }, { waitMs: timeoutMs });
}

async function runWaitCommand(file, args, timeoutMs, mutation = false) {
  const cwd = path.resolve(GRAPH, '..', '..');
  if (!epicBinding && !mutation) return runBounded(file, args, { cwd, timeoutMs });
  const result = await runScoped(file, args, { cwd, deadline, timeoutMs,
    ...(mutation && epicBinding ? { guardDir: epicProcessLockDir(GRAPH, epicBinding.phase) } : {}) });
  if (!epicBinding) return result;
  if (result.group) cost.active_remote_calls += 1;
  if (result.timedOut) cost.active_remote_timeouts += 1;
  if (!result.quiescent) {
    recoverEpic(diagnostic(result), { stage: mutation ? 'rerun' : 'github', recovery_hold: true, quiescent: false });
  }
  if (result.errorCode === 'EINTR') recoverEpic(diagnostic(result), { stage: mutation ? 'rerun' : 'github' });
  return result;
}

async function readRemoteJson(args, timeoutMs) {
  if (timeoutMs <= 0) throw new Error('wait call deadline reached before the workflow receipt');
  const result = await runWaitCommand('gh', args, timeoutMs);
  if (result.status !== 0 || result.error) throw new Error(diagnostic(result));
  return JSON.parse(result.stdout);
}

function livePullRequest(repo, pr) {
  return readRemoteJson(['api', `repos/${repo}/pulls/${pr}`, '--hostname', 'github.com'],
    remainingTimeoutMs(GH_TIMEOUT_MS, deadline));
}

async function liveRerunSubject(w, head, repo, runId) {
  const number = Number(w.pr);
  if (!REPO_SLUG.test(repo || '') || !Number.isSafeInteger(number) || number < 1) {
    throw new Error('the cancelled workflow has no verified pull request and repository');
  }
  repo = repo.toLowerCase();
  const pr = await livePullRequest(repo, number);
  const live = await liveWorkflow(repo, runId, head);
  if (pr?.number !== number || pr.state !== 'open' || pr.head?.sha?.toLowerCase() !== head.toLowerCase()
      || pr.base?.repo?.id !== live.repository.id || pr.base.repo.full_name?.toLowerCase() !== repo
      || !Number.isSafeInteger(pr.head.repo?.id) || pr.head.repo.id < 1
      || !REPO_SLUG.test(pr.head.repo.full_name || '') || pr.head.repo.id !== live.head_repository?.id
      || pr.head.repo.full_name.toLowerCase() !== live.head_repository.full_name?.toLowerCase()
      || !pr.head.ref || pr.head.ref !== live.head_branch || !pr.base.ref) {
    throw new Error('the live pull request and workflow do not establish the same repository, ref and head');
  }
  const row = state[w.id];
  if (epicBinding && ((row.pr_binding?.branch || row.pr_branch || row.branch) !== pr.head.ref
      || row.pr_base && row.pr_base !== pr.base.ref)) {
    throw new Error('the live pull request differs from the committed wait target');
  }
  const target = { repo, number, branch: pr.head.ref, relatedBranches: [pr.base.ref],
    ...(epicBinding ? { ticket: w.id, canonicalBranch: row.branch } : {}) };
  return { live, target };
}

async function liveWorkflow(repo, runId, head, timeoutMs = remainingTimeoutMs(GH_TIMEOUT_MS, deadline)) {
  if (!REPO_SLUG.test(repo || '') || !/^\d+$/.test(String(runId)) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) {
    throw new Error('the cancelled workflow has no canonical repository, run or head');
  }
  const run = await readRemoteJson(['api', `repos/${repo}/actions/runs/${runId}`, '--hostname', 'github.com'], timeoutMs);
  if (String(run?.id) !== String(runId) || run.head_sha?.toLowerCase() !== head.toLowerCase()
      || !Number.isSafeInteger(run.repository?.id) || run.repository.id < 1
      || run.repository.full_name?.toLowerCase() !== repo.toLowerCase() || !Number.isSafeInteger(run.run_attempt)
      || run.run_attempt < 1 || typeof run.status !== 'string') {
    throw new Error('the live workflow receipt does not establish its repository, run, attempt and head');
  }
  return run;
}

function repositoryRerunKey(repositoryId, runId, head) {
  return digest(['github.com', repositoryId, String(runId), head.toLowerCase()]);
}

function remoteRerunStore(until = waitWallDeadline()) {
  const lockWaitMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, until, LOCK_TAIL_RESERVE_MS);
  if (lockWaitMs <= 0) throw new Error('wait call deadline reached before the repository rerun lock');
  return createRepositoryEffectStore({ lockWaitMs });
}

function claimRemoteRerun(w, head, live, local, target) {
  const repoId = live.repository.id;
  const runId = String(local?.run_id ?? live.id);
  const pr = Number(w.pr);
  const key = repositoryRerunKey(repoId, runId, head);
  const store = remoteRerunStore();
  const controller = createRunController();
  const reserve = () => store.transact((shared, now) => {
    assertRerunTarget(controller, epicBinding, target, shared);
    shared.reruns ??= {};
    if (!isRecord(shared.reruns)) throw new Error('repository rerun claims are unreadable');
    const matches = Object.entries(shared.reruns).filter(([id, entry]) => id === key ||
      entry?.repository_id === repoId && entry.head === head.toLowerCase()
        && (entry.pr === pr || entry.run_id === String(live.id)
          || Array.isArray(entry.pr_aliases) && entry.pr_aliases.includes(pr)
          || Array.isArray(entry.run_aliases) && entry.run_aliases.includes(String(live.id))));
    if (matches.length > 1) throw new Error('multiple repository claims name the same workflow or pull request');
    const firstCancelled = live.status === 'completed' && live.conclusion === 'cancelled' && live.run_attempt === 1;
    let retry;
    if (matches.length) {
      const [id, prior] = matches[0];
      if (!prior || prior.repository_id !== repoId || prior.head !== head.toLowerCase()
          || !/^\d+$/.test(prior.run_id) || repositoryRerunKey(repoId, prior.run_id, head) !== id
          || !Number.isFinite(Date.parse(prior.at)) || !REPO_SLUG.test(prior.repo)
          || !['claimed', 'applied', 'released'].includes(prior.status)
          || prior.pr_aliases !== undefined && (!Array.isArray(prior.pr_aliases)
            || prior.pr_aliases.some(number => !Number.isSafeInteger(number) || number < 1))
          || prior.run_aliases !== undefined && (!Array.isArray(prior.run_aliases)
            || prior.run_aliases.some(id => !/^\d+$/.test(id)))
          || !(prior.attempt === null || Number.isSafeInteger(prior.attempt) && prior.attempt > 0)) {
        throw new Error('the prior repository rerun claim is incomplete');
      }
      if (local && (String(local.run_id) !== prior.run_id || local.at !== prior.at)) {
        throw new Error('the prior repository rerun claim conflicts with local evidence');
      }
      if (id === key && prior.pr === pr && prior.run_id === String(live.id) && firstCancelled
          && (prior.attempt === live.run_attempt || prior.status === 'released' && prior.attempt === null)
          && (!local || local.status !== 'applied' && !local.journalled)
          && (prior.status === 'released' || prior.status === 'claimed'
            && rerunWasUnsubmitted(prior) && rerunSubmitterStopped(prior))) {
        retry = prior;
      } else {
        if (prior.pr !== pr) prior.pr_aliases = [...new Set([...(prior.pr_aliases || []), pr])];
        if (prior.run_id !== String(live.id)) {
          prior.run_aliases = [...new Set([...(prior.run_aliases || []), String(live.id)])];
        }
        return { key: id, claimed: false, entry: prior };
      }
    }
    if (!local && !firstCancelled) {
      throw new Error('the live workflow does not establish a first cancelled attempt');
    }
    const at = retry?.at ?? local?.at ?? new Date(now).toISOString();
    const claimed = !local || Boolean(retry);
    const entry = {
      repository_id: repoId, repo: live.repository.full_name.toLowerCase(), pr, head: head.toLowerCase(),
      run_id: runId, attempt: claimed ? live.run_attempt : null, at,
      status: local?.status === 'applied' || local?.journalled ? 'applied' : 'claimed',
      ...(claimed ? { reservation_id: randomUUID(), target_digest: digest([target, epicBinding]),
        submitter_pid: process.pid, runner: null, submission: null } : {}),
      ...(retry?.pr_aliases ? { pr_aliases: retry.pr_aliases } : {}),
      ...(retry?.run_aliases ? { run_aliases: retry.run_aliases } : {}),
      ...(local?.unknown_time ? { unknown_time: true } : {}),
      ...(local?.status === 'applied' || local?.journalled ? { applied_at: local.applied_at || local.journalled_at || at } : {}),
      ...(epicBinding ? { scope: { repository: epicBinding.repository, graph_dir: epicBinding.graph_dir,
        phase: epicBinding.phase }, ticket: w.id } : {}),
    };
    shared.reruns[key] = entry;
    return { key, claimed, entry };
  });
  return epicBinding ? updateBoundWait([w.id], deadline, reserve) : reserve();
}

function markRemoteRerunApplied(claim, receipt, until = waitWallDeadline()) {
  const update = () => remoteRerunStore(until).transact((shared, now) => {
    if (epicBinding && Date.now() >= until) throw deadlineError('rerun receipt');
    const entry = shared.reruns?.[claim.key];
    if (!entry || entry.at !== claim.entry.at || entry.run_id !== claim.entry.run_id
        || entry.reservation_id !== claim.entry.reservation_id) {
      throw new Error('the repository rerun claim changed before settlement');
    }
    if (entry.status !== 'applied') {
      entry.status = 'applied';
      entry.applied_at = new Date(now).toISOString();
      entry.receipt = receipt;
    }
    return entry;
  });
  return epicBinding ? withSharedLockDeadline(until, update) : update();
}

async function recoverRemoteRerun(claim, live, until = deadline) {
  const entry = claim.entry;
  if (entry.status === 'applied') return entry;
  const observed = String(live.id) === entry.run_id ? live : await liveWorkflow(entry.repo, entry.run_id, entry.head, remainingTimeoutMs(GH_TIMEOUT_MS, until));
  if (observed.repository.id !== entry.repository_id) throw new Error('the workflow receipt names another repository');
  const applied = entry.attempt !== null ? observed.run_attempt > entry.attempt
    : observed.run_attempt > 1 && Date.parse(observed.run_started_at || '') > Date.parse(entry.at);
  return applied ? markRemoteRerunApplied(claim, { run_attempt: observed.run_attempt }, until)
    : entry.status === 'released' ? { ...entry, status: 'claimed' } : entry;
}

function updateRerun(id, head, runId, update) {
  const timeoutMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, waitWallDeadline(), LOCK_TAIL_RESERVE_MS);
  if (timeoutMs <= 0) throw new Error('wait call deadline reached before rerun status update');
  withLock(lockDirFor(LOCK_ROOT), 'ci-wait', () => {
    const store = readWaitStore();
    const entry = rerunEntryFor(store, id, head);
    if (!entry || String(entry.run_id) !== String(runId)) {
      throw new Error(`rerun claim for ${id} at ${head} is missing`);
    }
    update(entry);
    writeAtomic(WAITS, JSON.stringify(store, null, 2) + '\n');
  }, { waitMs: timeoutMs });
}

function markRerunJournalled(id, head, runId) {
  updateRerun(id, head, runId, (entry) => {
    entry.status = 'applied';
    entry.applied_at = entry.applied_at || new Date().toISOString();
    entry.journalled = true;
    entry.journalled_at = entry.journalled_at || new Date().toISOString();
  });
}

function reconcileRerunJournal(w, head, entry, verifiedApplied = false) {
  const timeoutMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, waitWallDeadline(), LOCK_TAIL_RESERVE_MS);
  if (timeoutMs <= 0) throw new Error('wait call deadline reached before rerun journal');
  let recorded = false;
  withLock(lockDirFor(LOCK_ROOT), 'ci-wait', () => {
    const { journalText, priorRows } = readRerunJournal(w, head);
    if (priorRows.length === 1) {
      const prior = priorRows[0];
      if (String(prior.run_id) !== String(entry.run_id) || String(prior.pr) !== String(w.pr)) {
        throw new Error(`ci_rerun row for ${w.id} at ${head} conflicts with the durable claim`);
      }
      recorded = true;
      return;
    }
    if (!(verifiedApplied || entry.status === 'applied')) return;
    const numericRunId = Number(entry.run_id);
    const runId = /^\d+$/.test(String(entry.run_id)) && Number.isSafeInteger(numericRunId)
      ? numericRunId : String(entry.run_id);
    const event = {
      ts: new Date().toISOString(), event: 'ci_rerun', ticket: w.id,
      pr: Number(w.pr), head, run_id: runId, claim_at: entry.at,
    };
    fs.mkdirSync(path.dirname(JOURNAL), { recursive: true });
    fs.appendFileSync(JOURNAL, `${journalText && !journalText.endsWith('\n') ? '\n' : ''}${JSON.stringify(event)}\n`);
    recorded = true;
  }, { waitMs: timeoutMs });
  return recorded;
}

// @invariant: one rerun per head; only a journalled second cancel on that head is failing.
async function handleCancelled(w, c) {
  if (!c || !c.cancelled) return null;
  const head = (state[w.id] || {}).head_sha || null;
  const runId = (c.cancelled_runs.find((r) => r.run_id) || {}).run_id || null;
  if (!head) return { rerun: false, run_id: runId, error: 'no head sha on record' };
  if (!CONFIG.valid) {
    return holdCancelled(c, { rerun: false, run_id: runId === null ? null : String(runId), error: CONFIG_REASON });
  }
  if (!runId) {
    return priorOrReason(c, w, head, runId, 'no run id for the cancelled check');
  }

  let claim;
  let target;
  try {
    if (epicBinding) {
      const current = readEpicPublication();
      if (!current.ok || current.relevantDigest !== epicView.relevantDigest) {
        throw new Error(current.reason || 'the bound epic publication changed');
      }
    }
    const local = reconcileLocalRerun(w, head);
    const repo = w.repo || (await readRemoteJson(['repo', 'view', '--json', 'nameWithOwner'],
      remainingTimeoutMs(GH_TIMEOUT_MS, deadline))).nameWithOwner;
    const observed = await liveRerunSubject(w, head, repo, runId);
    const { live } = observed;
    target = observed.target;
    if (local && String(local.run_id) !== String(runId)) {
      const previous = await liveWorkflow(repo, local.run_id, head);
      if (previous.repository.id !== live.repository.id) throw new Error('local and live workflows name different repositories');
    }
    claim = claimRemoteRerun(w, head, live, local, target);
    if (!claim.claimed) {
      const prior = reconcileLocalRerun(w, head, await recoverRemoteRerun(claim, live));
      return priorRerunOutcome(c, w, prior, head, runId);
    }
    reconcileLocalRerun(w, head, claim.entry);
    const fresh = await liveRerunSubject(w, head, repo, runId);
    if (fresh.live.repository.id !== claim.entry.repository_id || fresh.live.run_attempt !== claim.entry.attempt
        || fresh.live.status !== 'completed' || fresh.live.conclusion !== 'cancelled') {
      throw new Error('the workflow attempt changed before rerun');
    }
    if (digest(fresh.target) !== digest(target)) {
      throw new Error('the live pull request changed before rerun');
    }
    if (epicBinding) {
      const current = readEpicPublication();
      if (!current.ok || !current.authorizedIds.includes(w.id) || !current.waitTargets.some(target =>
        target.id === w.id && target.head === head && target.pr === w.pr && target.repo === w.repo)) {
        throw new Error(current.reason || 'the bound epic no longer owns this wait target');
      }
    }
  } catch (e) {
    return holdCancelled(c, { rerun: false, run_id: String(runId), error: `rerun not authorized (${e.message})` });
  }

  const timeoutMs = remainingTimeoutMs(GH_TIMEOUT_MS, deadline);
  if (timeoutMs <= 0) {
    return holdCancelled(c, { rerun: false, run_id: String(runId), awaiting_rerun: String(runId),
      error: 'wait call deadline reached after rerun claim' });
  }
  const submission = { key: claim.key, reservation: claim.entry.reservation_id, binding: epicBinding, target,
    deadline: Math.min(deadline, Date.now() + timeoutMs) - 100 };
  const args = ['-e', `require(process.argv[1]).submitRemoteRerun(JSON.parse(process.argv[2])).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  })`, __filename,
    JSON.stringify(submission)];
  const r = await runWaitCommand(process.execPath, args, timeoutMs, true);
  if (r.error || r.status !== 0) {
    return holdCancelled(c, { rerun: false, run_id: String(runId), awaiting_rerun: String(runId),
      error: diagnostic(r) });
  }

  let statusError = null;
  try {
    const applied = markRemoteRerunApplied(claim, { command_acknowledged: true });
    reconcileLocalRerun(w, head, applied);
  } catch (e) {
    statusError = `applied rerun status not recorded (${e.message})`;
  }
  let journalled = false;
  let journalError = statusError;
  try {
    journalled = reconcileRerunJournal(w, head,
      { run_id: String(runId), at: claim.entry.at, status: 'applied', journalled: false }, true);
    if (!journalled) throw new Error('the applied rerun was not added to the journal');
    try {
      markRerunJournalled(w.id, head, runId);
    } catch (e) {
      journalled = false;
      journalError = `rerun journal status not recorded (${e.message})`;
    }
  } catch (e) {
    journalError = `rerun journal not recorded (${e.message})`;
  }
  return holdCancelled(c, {
    rerun: true, run_id: String(runId), journalled,
    ...(!journalled && journalError ? { error: journalError } : {}),
  });
}

function priorOrReason(c, w, head, runId, reason) {
  let prior;
  try {
    prior = readRerun(w.id, head);
  } catch (e) {
    return holdCancelled(c, { rerun: false, run_id: runId, error: `rerun state unavailable (${e.message})` });
  }
  return prior ? priorRerunOutcome(c, w, prior, head, runId)
    : holdCancelled(c, { rerun: false, run_id: runId, error: reason });
}

function priorRerunOutcome(c, w, prior, head, runId) {
  if (prior && head && prior.head === head) {
    let journalled = false;
    try {
      journalled = reconcileRerunJournal(w, head, prior);
      if (journalled && prior.journalled !== true) markRerunJournalled(w.id, head, prior.run_id);
    } catch (e) {
      return holdCancelled(c, { rerun: false, run_id: runId, awaiting_journal: prior.run_id,
        error: `rerun journal recovery failed (${e.message})` });
    }
    if (prior.unknown_time === true) {
      return holdCancelled(c, { rerun: false, run_id: runId, awaiting_rerun: prior.run_id,
        unknown_time: true, reason: 'ci_rerun journal row is missing claim_at; time is unknown' });
    }
    const rerunAt = Date.parse(prior.at || '');
    const stale = c.cancelled_runs.every((r) => Number.isFinite(rerunAt) && !(Date.parse(r.started_at || '') > rerunAt));
    if (stale) return holdCancelled(c, { rerun: false, run_id: runId, awaiting_rerun: prior.run_id });
    if (journalled) {
      return failCancelled(c, { rerun: false, run_id: runId, already_rerun: prior.run_id });
    }
    return holdCancelled(c, { rerun: false, run_id: runId, awaiting_journal: prior.run_id });
  }
  return holdCancelled(c, { rerun: false, run_id: runId, error: 'rerun claim changed while handling cancellation' });
}

// @invariant: check-state already counts a first cancel as pending; promote it only after a journalled rerun.
function holdCancelled(c, outcome) {
  c.pending = Math.max(c.pending, c.cancelled);
  return outcome;
}

function failCancelled(c, outcome) {
  c.pending = Math.max(0, c.pending - c.cancelled);
  c.failing += c.cancelled;
  return outcome;
}

const startedAt = Date.now();
const explicitLegacy = TIMEOUT_S_EXPLICIT && !epicBinding;
const callDeadline = explicitLegacy ? Number.POSITIVE_INFINITY : callStartedAt + TIMEOUT_S * 1000;
const finalizeReserveMs = explicitLegacy ? 0 : Math.min(Math.floor(TIMEOUT_S * 1000 / 4),
  Math.max(100, Math.min(1000, Math.ceil(TIMEOUT_S * 100))));
let deadline = explicitLegacy ? startedAt + TIMEOUT_S * 1000 : callDeadline - finalizeReserveMs;
function waitWallDeadline() {
  return explicitLegacy
    ? startedAt + TIMEOUT_S * 1000 + INTERNAL_COMMAND_TIMEOUT_MS + LOCK_TAIL_RESERVE_MS
    : callDeadline;
}

function withSharedLockDeadline(deadlineAt, fn) {
  const previous = activeSharedLockDeadline;
  activeSharedLockDeadline = deadlineAt;
  try { return fn(); } finally { activeSharedLockDeadline = previous; }
}
let nextWakeAt = null;
let lastWaitEvent = null;
const WAIT_WINDOW_ID = process.env.SHIPYARD_WAIT_WINDOW_ID
  || `ci-wait:${RUN_ID}:${process.pid}:${startedAt}`;
// Node has no synchronous sleep, and a busy loop would burn a core for fifteen
// minutes. Sleeping in a child process is the portable version.
//
// `s` arrives FRACTIONAL — the caller passes the time left until the deadline in
// seconds, and `--interval` takes any positive number — so both numbers handed
// to `spawnSync` are derived from ONE rounding rather than rounded separately.
// `timeout` must be an unsigned integer or Node throws `ERR_OUT_OF_RANGE`, and
// it used to be `(s + 5) * 1000`: at s = 1.376 that is 6375.999999999999 and the
// call threw. It threw on the LAST sleep of a wait, because `Math.min(INTERVAL_S,
// …)` only picks the fractional value inside the final interval — so the throw
// landed immediately before the deadline branch, and the empty-window counting
// and three-strikes escalation this script exists to reach never ran. A waiter
// that dies noisily teaches the loop to stop calling it, which is the hole in the
// first place (see the header). Found by phase 26's integrator, 2026-09-08.
const sleep = (s) => {
  const ms = Math.round(s * 1000);
  const timeout = remainingTimeoutMs(ms + 5000, callDeadline);
  if (timeout <= 0) return null;
  return spawnSync(process.execPath, ['-e', `setTimeout(()=>{}, ${ms})`], { timeout });
};

let rounds = 0;
const lastSeen = new Map();
// A ticket earns an entry here the first time `checksOf` returns a READABLE
// answer this window (settled, moved or unchanged — anything but `null`). A
// ticket that never appears here taught this window nothing: `gh` was
// unreachable for it on every poll, and that is an outage, not a stall (A9
// defect 1). Checked at the deadline, not per-poll, because a ticket that
// answers on round 2 after failing round 1 is not an outage at all.
const goodEver = new Set();
const STATE_SYNC = path.join(__dirname, 'state-sync.cjs');
const PUBLISH_META = path.join(GRAPH, 'delivery-state-meta.json');
// A graph with the new metadata has a publisher to refresh. Older disposable
// boards keep the established direct check poll until the caller performs its
// required first state-sync; they must not be handed to a second unconfigured
// publisher from inside this compatibility waiter.
const publisherEnabled = fs.existsSync(PUBLISH_META);
let publisherHealthy = !publisherEnabled;
let lastPublicationStamp;
let reconcileAt = Infinity;
const checkDigests = new Map();
const cancelledChecks = new Map();

function publicationStamp(includeRunStore = true) {
  const files = ['delivery-state-meta.json', 'delivery-state.json', 'delivery-front.json', 'tickets.json', '../config.json'];
  if (includeRunStore) files.push('runs/runs.json');
  return files.map(file => {
    try {
      const { dev, ino, mtimeNs, size } = fs.statSync(path.join(GRAPH, file), { bigint: true });
      return `${dev}:${ino}:${mtimeNs}:${size}`;
    } catch (error) {
      if (error.code === 'ENOENT') return 'missing';
      throw error;
    }
  }).join('|');
}

function observationDigest(observation) {
  return waitEvents.digest(waitEvents.canonicalObservation({ observation }));
}

function targetKey(w) {
  return `${w.repo.toLowerCase()}#${w.pr}:${w.head}`;
}

async function pollEpicTargets(ordinary) {
  const readings = new Map();
  const startCalls = cost.active_remote_calls;
  let reason;
  for (const w of watch) {
    const timeoutMs = remainingTimeoutMs(GH_TIMEOUT_MS, deadline);
    if (timeoutMs <= 100) break;
    const c = await checksOf(w);
    const row = state[w.id];
    let pr = null;
    try {
      pr = await readRemoteJson(['pr', 'view', String(w.pr), '--repo', w.repo, '--json',
        'state,headRefOid,baseRefName,baseRefOid,isDraft,reviewDecision,mergeStateStatus'],
      remainingTimeoutMs(GH_TIMEOUT_MS, deadline));
    } catch { pr = null; }
    if (pr?.state === 'MERGED') {
      reason = 'merge';
    } else if (pr && reason !== 'merge') {
      if (pr.state === 'CLOSED' || pr.headRefOid && pr.headRefOid !== w.head) reason = 'target-change';
      else if (reason !== 'target-change' && (pr.baseRefName && pr.baseRefName !== row.pr_base
        || pr.baseRefOid && pr.baseRefOid !== row.pr_base_sha)) reason = 'integration-refresh';
      else if (!reason && (typeof pr.isDraft === 'boolean' && pr.isDraft !== !!row.draft
        || (pr.reviewDecision || null) !== (row.review_decision || null)
        || (pr.mergeStateStatus || null) !== (row.merge_state || null))) reason = 'pr-change';
    }
    const summary = c ? { total: c.total, pending: c.pending, failing: c.failing, none_reported: c.total === 0 } : null;
    const key = targetKey(w);
    const digest = observationDigest({ checks: c?.rows ?? null });
    const previous = checkDigests.get(key);
    const changed = previous === undefined
      ? observationDigest({ checks: summary }) !== observationDigest({ checks: row.checks ?? null })
      : previous !== digest;
    if (changed || c?.total > 0 && c.pending === 0) {
      reason ||= 'checks';
    }
    checkDigests.set(key, digest);
    readings.set(key, { checks: c, digest });
  }
  if (publicationStamp() !== lastPublicationStamp) {
    const current = readEpicPublication();
    const progressed = current.ok && current.relevantDigest !== epicView.relevantDigest;
    await reconcileEpic(reason || 'publication-change');
    if (progressed) epicProgress();
    return new Map();
  }
  if (reason) {
    await reconcileEpic(reason);
    if (reason === 'merge' || reason === 'target-change') {
      recoverEpic('the live pull request change was not confirmed by reconciliation', { stage: 'publication' });
    }
    if (reason === 'integration-refresh') epicProgress();
    return readings;
  }
  if (ordinary && readings.size === watch.length) {
    cost.quiet_rounds += 1;
    cost.quiet_remote_calls += cost.active_remote_calls - startCalls;
  }
  return readings;
}

async function reconcileEpic(reason) {
  const refreshed = await refreshPublishedState(reason);
  if (!refreshed.ok) {
    const { reason: message, ok, ...details } = refreshed;
    recoverEpic(message, details);
  }
  if (refreshed.progressed) epicProgress();
  reconcileAt = Date.now() + RECONCILE_INTERVAL_MS;
}

async function refreshPublishedState(reason) {
  if (!publisherEnabled && !epicBinding) return { enabled: false, ok: true };
  const args = [STATE_SYNC, '--graph', GRAPH];
  if (epicBinding) {
    args.push('--epic-binding', JSON.stringify(epicBinding));
    cost.reconciliations[reason] = (cost.reconciliations[reason] || 0) + 1;
    const sync = await runScopedStateSync(GRAPH, args, deadline);
    for (const [key, count] of Object.entries(sync.metrics)) cost[key] += count;
    if (!sync.ok) {
      cost.incomplete_refreshes += 1;
      return { ok: false, reason: `state-sync ${sync.stage} (${diagnostic(sync)})`,
        stage: sync.stage, publication: sync.publication, projection_lag: sync.projectionLag,
        recovery_hold: !sync.quiescent, quiescent: sync.quiescent, timed_out: sync.timedOut };
    }
    return acceptEpicPublication();
  }
  const current = readJson(path.join(GRAPH, 'delivery-front.json')) || {};
  const parked = Array.isArray(current.parked_by_run) ? current.parked_by_run : [];
  if (parked.length) args.push('--parked', parked.join(','));
  if (Array.isArray(current.scope_by_run) && current.scope_by_run.length
      && current.scope_by_run.every(id => typeof id === 'string')) {
    args.push('--scope', current.scope_by_run.join(','));
  }
  const timeoutMs = remainingTimeoutMs(60000, deadline);
  if (timeoutMs <= 0) return { enabled: true, ok: false, reason: 'wait call deadline reached before state refresh' };
  const sync = runBounded(process.execPath, args, {
    cwd: LOCK_ROOT,
    timeoutMs,
  });
  if (sync.error || sync.status !== 0) {
    publisherHealthy = false;
    return { enabled: true, ok: false, reason: `state-sync did not publish (${diagnostic(sync)})` };
  }
  const published = withSharedLockDeadline(deadline, () => waitEvents.readPublished({ graphDir: GRAPH }));
  if (!published || !published.ok) {
    publisherHealthy = false;
    return { enabled: true, ok: false, reason: published && published.reason ? published.reason : 'published state binding is unavailable' };
  }
  state = published.state;
  front = readJson(path.join(GRAPH, 'delivery-front.json')) || front;
  const previousWatch = watch;
  const rebuiltWatch = buildWatch();
  // A settled PR disappears from `waiting` during this refresh. Keep its last
  // target for one final `gh pr checks` read so the waiter can return the
  // settlement that caused the board to change; when the board still has a wait,
  // the rebuilt list (including a changed parent target) fully replaces it.
  watch = rebuiltWatch.length ? rebuiltWatch : previousWatch;
  publisherHealthy = true;
  return { enabled: true, ok: true };
}

function readEpicPublication(until = deadline) {
  return withSharedLockDeadline(until, () => readEpicView({ graphDir: GRAPH, epicBinding }));
}

function acceptEpicPublication(until = deadline) {
  const before = publicationStamp();
  const view = readEpicPublication(until);
  if (!view.ok) return { ok: false, reason: view.reason };
  if (Date.now() >= until) return { ok: false, reason: 'wait call deadline reached validating the publication' };
  if (before !== publicationStamp()) return { ok: false, reason: 'publication inputs changed during validation' };
  const progressed = epicView?.ok && view.relevantDigest !== epicView.relevantDigest;
  epicView = view;
  state = view.state;
  front = view.front;
  watch = view.waitTargets;
  lastPublicationStamp = before;
  return { ok: true, progressed };
}

function updateBoundWait(watched, until, update) {
  const lockDeadline = until - 25;
  const timeoutMs = remainingTimeoutMs(INTERNAL_COMMAND_TIMEOUT_MS, lockDeadline, 0);
  if (timeoutMs <= 0) throw deadlineError('epic checkpoint');
  return withSharedLockDeadline(lockDeadline, () => updateEpicWait(epicBinding, watched, (checkpoint, now) => {
    if (Date.now() >= lockDeadline) throw deadlineError('epic checkpoint');
    return update(checkpoint, now);
  }, timeoutMs));
}

function saveEpicWindow(status) {
  if (epicView.mode === 'legacy') return;
  updateBoundWait([], waitWallDeadline(), (checkpoint, now) => {
    checkpoint.wait.ci_window = { window_id: WAIT_WINDOW_ID, status, relevant_digest: epicView.relevantDigest,
      observed_at: new Date(now).toISOString(), deadline: new Date(deadline).toISOString(),
      targets: watch.map(({ id, repo, pr, head }) => ({ ticket: id, repo, pr, head })) };
  });
}

function epicProgress() {
  finish({ settled: null, interrupted: true, reason: 'the bound epic publication changed', rounds,
    waited_s: Math.round((Date.now() - startedAt) / 1000), watched: [], escalated: [] },
  'ci-wait: the bound epic changed. Re-read its front.');
}

// Publish the live check/review fact to the durable event inbox without making
// that inbox a second gate. A failed write is returned as data; the legacy CI
// wait and its stall counter still run, while the delivery consumer refuses to
// schedule from an unpersisted event.
function observeWait(w, checks) {
  const s = state[w.id] || {};
  const observation = { checks };
  if (publisherHealthy) {
    if (s.review_decision !== undefined) observation.review_decision = s.review_decision;
    if (s.head_sha !== undefined) observation.head = s.head_sha;
  } else if (publisherEnabled) {
    observation.reviews = { unavailable: true };
  }
  const result = withSharedLockDeadline(deadline, () => waitEvents.observe({
    graphDir: GRAPH,
    run_id: RUN_ID,
    ticket: w.id,
    repository: w.repo,
    pr: w.pr,
    head: s.head_sha || 'unknown',
    observation,
    eligibility: readJson(path.join(GRAPH, 'delivery-front.json')),
    window_id: WAIT_WINDOW_ID,
  }, { interval_ms: INTERVAL_S * 1000, deadline: new Date(deadline).toISOString() }));
  if (result && result.ok) {
    const wake = result.pending_action || result.action || null;
    if (wake) lastWaitEvent = wake;
    const savedDeadline = Date.parse(result.deadline || '');
    if (Number.isFinite(savedDeadline)) deadline = Math.min(deadline, savedDeadline);
    const savedWake = Date.parse(result.next_wake_at || '');
    if (Number.isFinite(savedWake)) nextWakeAt = nextWakeAt === null ? savedWake : Math.min(nextWakeAt, savedWake);
    if (result.interrupted) return result;
  }
  return result;
}

function recordWake(w, kind, reason) {
  if (!SCOPED_RUN || !STORE_DIR) return null;
  if (remainingTimeoutMs(DEFAULT_LOCK_WAIT_MS, waitWallDeadline(), LOCK_TAIL_RESERVE_MS) <= 0) {
    return { recorded: false, error: 'wait call deadline reached before the wake-event lock' };
  }
  try {
    return withSharedLockDeadline(waitWallDeadline(), () => runWaker.recordWakeEvent({
      store_dir: STORE_DIR,
      run_id: RUN_ID,
      kind,
      event_id: `ci-wait:${RUN_ID}:${WAIT_WINDOW_ID}:${w.id}:${kind}`,
      reason,
    }));
  } catch (cause) {
    return { recorded: false, error: cause.message };
  }
}

function frontInterruptsWait() {
  const current = readJson(path.join(GRAPH, 'delivery-front.json'));
  if (!current) return { interrupted: true, reason: 'delivery-front.json is unreadable; re-sync before waiting' };
  const currentActionable = current.actionable && typeof current.actionable === 'object'
    ? current.actionable : {};
  const listed = Object.values(currentActionable).reduce((total, entries) =>
    total + (Array.isArray(entries) ? entries.length : 0), 0);
  const actionableCount = typeof current.actionable_count === 'number' && Number.isFinite(current.actionable_count)
    ? current.actionable_count : listed;
  const leftBehindCount = typeof current.left_behind_count === 'number' && Number.isFinite(current.left_behind_count)
    ? current.left_behind_count : 0;
  const currentCapacity = current.capacity && typeof current.capacity === 'object' ? current.capacity : null;
  const currentFree = currentCapacity && typeof currentCapacity.free === 'number' ? currentCapacity.free : null;
  const currentMax = currentCapacity && typeof currentCapacity.max === 'number' ? currentCapacity.max : null;
  const capped = currentFree !== null && currentMax !== null && currentFree <= 0;
  if (actionableCount > 0
      && leftBehindCount < actionableCount
      && !capped) {
    return { interrupted: true, reason: 'the board has newly actionable work' };
  }
  if ((current.waiting && current.waiting.dispatched || []).length) {
    return { interrupted: true, reason: 'a ticket is now with an agent' };
  }
  if (!(current.waiting && ((current.waiting.ci || []).length || (current.waiting.parent || []).length))) {
    return { interrupted: true, reason: 'the board no longer reports a CI wait' };
  }
  return { interrupted: false };
}

let heartbeatAt = epicBinding ? -Infinity : Infinity;
let heartbeatTimer;
function renewWaitOwner() {
  const now = Date.now();
  if (now >= deadline) return;
  if (now >= heartbeatAt) {
    try {
      const before = publicationStamp();
      const published = publicationStamp(false);
      heartbeatAt = withSharedLockDeadline(deadline,
        () => maintainEpicWaitLease(epicBinding, Math.min(1000, deadline - Date.now())));
      const after = publicationStamp();
      if (before === lastPublicationStamp && after !== before && publicationStamp(false) === published) {
        const current = readEpicPublication();
        if (current.ok && current.relevantDigest === epicView.relevantDigest && after === publicationStamp()) {
          lastPublicationStamp = after;
        }
      }
    } catch (error) { recoverEpic(error.message, { stage: 'heartbeat' }); }
  }
  clearTimeout(heartbeatTimer);
  if (heartbeatAt < deadline) {
    heartbeatTimer = setTimeout(renewWaitOwner, Math.max(1, Math.ceil(heartbeatAt - Date.now())));
    heartbeatTimer.unref();
  }
}

if (epicBinding) {
  if (Date.now() < deadline) renewWaitOwner();
  await reconcileEpic('restart');
  if (epicView.pendingReruns.length && epicView.mode === 'legacy') {
    recoverEpic('a legacy rerun reservation requires reconciliation by its effect owner');
  }
  if (epicView.pendingReruns.length) {
    try {
      for (const [key, entry] of epicView.pendingReruns) {
        const live = await liveWorkflow(entry.repo, entry.run_id, entry.head);
        await recoverRemoteRerun({ key, entry }, live);
      }
      const current = acceptEpicPublication();
      if (!current.ok) recoverEpic(current.reason);
      if (current.progressed) epicProgress();
    } catch (error) { recoverEpic(error.message, { stage: 'rerun' }); }
  }
}

const { actionableCount, capBinds, capMax, capInFlight } = validateWaitBoard();

if (epicBinding) {
  try {
    if (publicationStamp() !== lastPublicationStamp) await reconcileEpic('publication-change');
    saveEpicWindow('waiting');
    lastPublicationStamp = publicationStamp();
  } catch (error) { recoverEpic(error.message, { stage: 'checkpoint' }); }
}

const label = () => watch.map((w) => `${w.id}#${w.pr}${w.via.length ? ` (holding ${w.via.join(', ')})` : ''}`).join(', ');
const offer = capBinds && actionableCount > 0
  ? `every move on the board is beyond capacity (${capMax ?? '?'} agent(s) allowed, `
    + `${capInFlight ?? '?'} in flight)`
  : 'the board offers nothing but pipelines';
if (!JSON_OUT) {
  process.stdout.write(
    `ci-wait: ${offer} — waiting on ${label()}\n` +
    `  up to ${Math.round(TIMEOUT_S / 60)}m, polling every ${INTERVAL_S}s; returns the moment one settles\n` +
    `  window: ${Math.round(TIMEOUT_S)}s — ${windowSource}\n`
    + (CONFIG_REASON ? `  ⚠ ${CONFIG_REASON}\n` : ''));
}

for (;;) {
  rounds += 1;
  // The persisted wake belongs to this polling round. Do not carry an already
  // elapsed wake into the next round after a bounded sleep.
  nextWakeAt = null;
  const seen = [];
  const poll = !epicBinding || Date.now() < deadline;
  let readings;
  if (poll && epicBinding) {
    if (Date.now() >= heartbeatAt) renewWaitOwner();
    const boundary = Date.now() >= reconcileAt ? 'periodic'
      : publicationStamp() !== lastPublicationStamp ? 'publication-change' : null;
    if (boundary) await reconcileEpic(boundary);
    readings = await pollEpicTargets(!boundary);
  } else if (poll) {
    await refreshPublishedState();
  }
  for (const w of poll ? watch : []) {
    if (epicBinding && Date.now() >= deadline) break;
    const key = epicBinding ? targetKey(w) : null;
    const reading = readings?.get(key);
    const c = epicBinding ? reading?.checks ?? null : await checksOf(w);
    if (c) goodEver.add(w.id);
    let rerun;
    if (!epicBinding) rerun = await handleCancelled(w, c);
    else if (epicView.mode === 'active' && c?.cancelled && epicView.authorizedIds.includes(w.id)) {
      const digest = waitEvents.digest([reading.digest, c.cancelled_runs]);
      const previous = cancelledChecks.get(key);
      if (previous?.digest === digest) rerun = previous.rerun;
      else {
        const oldFailures = c.failing;
        rerun = await handleCancelled(w, c);
        if (c.failing === oldFailures && !rerun?.error) cancelledChecks.set(key, { digest, rerun });
      }
      if (publicationStamp() !== lastPublicationStamp) {
        await reconcileEpic('publication-change');
        break;
      }
    } else if (key) cancelledChecks.delete(key);
    if (rerun && c) c.rerun = rerun;
    const event = epicBinding ? null : observeWait(w, c);
    const eventAction = event && (event.pending_action || event.action);
    const observation = { ...w, checks: c, wait_event: eventAction || null };
    seen.push(observation);
    if (c) lastSeen.set(w.id, observation);
    if (event && event.interrupted) {
      finish(
        { settled: null, interrupted: true, reason: 'actionable work appeared while waiting', rounds,
          waited_s: Math.round((Date.now() - startedAt) / 1000), watched: seen, escalated: [],
          wait_event: lastWaitEvent, window_s: Math.round(TIMEOUT_S), window_source: windowSource,
          ...CONFIG_FIELDS },
        `ci-wait: interrupted — ${event.reason || 'the wait is no longer the board\'s next move'}. Re-sync and take the round.`
      );
    }
    // Settled means the answer exists: green or red, both change the board and
    // both are the caller's business, not this script's. A waiter that only
    // returned on GREEN would hold a run hostage to a red pipeline.
    if (c && c.total > 0 && c.pending === 0) {
      // A settle clears THAT ticket's own record — its whole accumulated run of
      // empty windows at once, not one decrement off it. Every OTHER watched
      // ticket keeps its count: one pipeline finishing is no evidence about any
      // other, and wiping the board here is the defect this call was fixed for.
      if (epicBinding) {
        try {
          const pr = await livePullRequest(w.repo, w.pr);
          if (pr?.state !== 'open' || pr.head?.sha !== w.head) {
            await reconcileEpic(pr?.merged === true ? 'merge' : 'target-change');
            recoverEpic('the live pull request differs from the committed wait target');
          }
          if (publicationStamp() !== lastPublicationStamp) {
            await reconcileEpic('publication-change');
            break;
          }
          saveEpicWindow('settled');
        } catch (error) { recoverEpic(error.message, { stage: 'settlement' }); }
      }
      const parked = recordOutcome(w.id, watch, goodEver);
      const wakeRecord = recordWake(w, 'ci', 'checks settled');
      finish(
        { settled: w.id, pr: w.pr, checks: c, rounds, waited_s: Math.round((Date.now() - startedAt) / 1000),
          watched: seen, escalated: parked, wait_event: lastWaitEvent,
          wake_record: wakeRecord,
          window_s: Math.round(TIMEOUT_S), window_source: windowSource,
          ...CONFIG_FIELDS },
        `ci-wait: ${w.id} (PR #${w.pr}) settled after ${Math.round((Date.now() - startedAt) / 1000)}s — ` +
        `${c.total - c.failing}/${c.total} green${c.failing ? `, ${c.failing} failing` : ''}. ` +
        'Re-sync and take the round.');
    }
    // A review or other complete semantic fact can change while CI is still
    // pending. That transition is the wake the durable inbox exists to carry;
    // waiting for a later CI settlement would suppress the model-work request
    // until the next unrelated event.
    if (eventAction) {
      const wakeRecord = recordWake(w, 'review', 'semantic observation transition');
      finish(
        { settled: null, transitioned: true, reason: 'semantic observation transition', rounds,
          waited_s: Math.round((Date.now() - startedAt) / 1000), watched: seen, escalated: [],
          wait_event: eventAction, wake_record: wakeRecord, window_s: Math.round(TIMEOUT_S), window_source: windowSource,
          ...CONFIG_FIELDS },
        `ci-wait: semantic observation transition for ${w.id} (PR #${w.pr}) — ` +
        'the delivery consumer may serve the durable event. Re-sync and take the round.');
    }
  }
  if (Date.now() >= deadline) {
    // gh answered NOBODY, not even once, for the whole window: every ticket's
    // "unchanged" would really be "unknown". Counting that would escalate the
    // entire watch list after one bad window each — an outage read as every
    // pipeline stalling at once. Skip the store entirely: nothing was learned,
    // so nothing is recorded.
    const outage = watch.length > 0 && goodEver.size === 0;
    if (epicBinding) {
      if (publicationStamp() !== lastPublicationStamp) {
        recoverEpic('publication changed before the wait outcome could be recorded', { stage: 'finalization' });
      }
      try { saveEpicWindow('timed_out'); } catch (error) { recoverEpic(error.message, { stage: 'finalization' }); }
    }
    const parked = outage ? [] : recordOutcome(null, watch, goodEver);
    const reportSeen = lastSeen.size ? [...lastSeen.values()] : seen;
    const lines = parkLines(parked);
    finish(
      { settled: null, timed_out: true, rounds, waited_s: Math.round((Date.now() - startedAt) / 1000),
        watched: reportSeen, escalated: parked, wait_event: lastWaitEvent,
        window_s: Math.round(TIMEOUT_S), window_source: windowSource,
        outage, ...CONFIG_FIELDS },
      (outage
        ? `ci-wait: gh was unreachable for the whole ${Math.round(TIMEOUT_S / 60)}m window (${label()}) — ` +
          'that is an outage, not a stall; nothing was recorded. Re-sync and try again once gh answers.'
        : `ci-wait: ${Math.round(TIMEOUT_S / 60)}m passed and nothing settled (${label()}). ` +
          'Re-sync anyway — the board may have moved for other reasons — then decide whether to wait again.')
      + (lines ? `\n${lines}` : ''));
  }
  const board = epicBinding ? null : frontInterruptsWait();
  if (board?.interrupted) {
    finish(
      { settled: null, interrupted: true, reason: board.reason, rounds,
        waited_s: Math.round((Date.now() - startedAt) / 1000), watched: seen, escalated: [],
        wait_event: lastWaitEvent, window_s: Math.round(TIMEOUT_S), window_source: windowSource,
        ...CONFIG_FIELDS },
      `ci-wait: interrupted — ${board.reason}. Re-sync and take the round.`
    );
  }
  const eventSleep = nextWakeAt === null ? INTERVAL_S : Math.max(0, (nextWakeAt - Date.now()) / 1000);
  const remaining = Math.max(0, (deadline - Date.now()) / 1000);
  if (remaining > 0) {
    const ms = Math.min((eventSleep || INTERVAL_S) * 1000, remaining * 1000, reconcileAt - Date.now(), heartbeatAt - Date.now());
    if (ms > 0 && epicBinding) await delay(ms);
    else if (ms > 0) sleep(ms / 1000);
  }
}

}

module.exports = { rerunSubmitterStopped, rerunWasUnsubmitted, submitRemoteRerun };

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`ci-wait: ${error.message}\n`);
    process.exitCode = 3;
  });
}
