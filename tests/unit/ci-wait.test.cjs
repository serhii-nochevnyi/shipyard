'use strict';

// ci-wait.cjs is the one legitimate way for the conveyor to wait, and its value
// is entirely in WHEN IT REFUSES. `gh pr checks --watch` was removed from this
// repo because a run blocking on one PR stops driving every other ticket — the
// defect front.cjs exists to fix. That reasoning is about opportunity cost, and
// it evaporates only when the board has nothing else to offer.
//
// So the tests are mostly refusals: every one of them is the old defect trying to
// come back. The settle path is tested against a stub `gh`, because this is about
// our parsing and our verdicts, not about GitHub.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { setImmediate: nextTurn, setTimeout: delay } = require('node:timers/promises');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));

const SCRIPT = path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'ci-wait.cjs'
);

const EMPTY_ACTIONABLE = { execute: [], publish: [], fix: [], finalize: [], merge: [] };

// A board whose ONLY content is CI — the shape that legitimately waits.
const ciOnly = (over = {}) => ({
  generated_at: new Date().toISOString(),
  actionable_count: 0, left_behind_count: 0, actionable: { ...EMPTY_ACTIONABLE },
  waiting: { ci: ['T-01-01'], dispatched: [], merge_human: [], human: [] },
  fixpoint: false,
  ...over,
});

const stateWith = (over = {}) => ({
  'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open' },
  ...over,
});

// A board whose only content is a child HELD BEHIND A MOVING PARENT. The child's
// own checks are green; the pipeline it is actually waiting for is the parent's,
// and the board says which parent that is (`parent_of`, written by front.cjs).
const heldOnly = (over = {}) => ciOnly({
  waiting: { ci: [], dispatched: [], parent: ['T-01-02'], merge_human: [], human: [] },
  parent_of: { 'T-01-02': 'T-01-01' },
  ...over,
});
const heldState = (over = {}) => stateWith({
  'T-01-02': { pr: 102, repo: 'acme/widgets', status: 'pr-open' },
  ...over,
});

// `configRaw` writes .planning/config.json byte for byte — the only way to build
// an UNPARSEABLE one. Absent by default, which is the case every other test in
// this file means: nobody has configured the project, so the defaults apply.
function project(front, state, configRaw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-ciwait-'));
  const g = path.join(dir, '.planning', 'graph');
  fs.mkdirSync(g, { recursive: true });
  if (configRaw !== undefined) fs.writeFileSync(path.join(dir, '.planning', 'config.json'), configRaw);
  if (front !== null) fs.writeFileSync(path.join(g, 'delivery-front.json'), JSON.stringify(front));
  if (state !== null) fs.writeFileSync(path.join(g, 'delivery-state.json'), JSON.stringify(state));
  // escalation-record refuses to write beside a graph with no tickets.json — the
  // guard that stops a record being filed where nobody would read it.
  fs.writeFileSync(path.join(g, 'tickets.json'), JSON.stringify({ tickets: { 'T-01-01': {} } }));
  return dir;
}

const waits = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'graph', 'ci-waits.json'), 'utf8')); }
  catch { return null; }
};
const waitEvents = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'graph', 'wait-events.json'), 'utf8')); }
  catch { return null; }
};
const escalations = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'graph', 'escalations.json'), 'utf8')); }
  catch { return null; }
};

// A stub gh answering exactly the one call ci-wait makes. `rows` is the JSON it
// returns for `pr checks`; `exit` mimics gh's habit of reporting CI state through
// the EXIT CODE (8 = pending) while still printing JSON.
//
// Every row carries gh's own `bucket` next to its `state`, because that is what
// gh returns and what check-state.cjs reads. A row WITHOUT one is PENDING by the
// fail-closed rule, so a bucket-less fixture would sit in the wait forever — which
// is the point of the two cases at the end of this suite.
function stubGh(dir, rows, exit = 0) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'),
    '#!/bin/sh\n' +
    'case "$1 $2" in\n' +
    `  "pr checks") cat <<'J'\n${JSON.stringify(rows)}\nJ\n    exit ${exit} ;;\n` +
    '  *) echo "stub gh: unhandled: $*" >&2; exit 1 ;;\n' +
    'esac\n', { mode: 0o755 });
  return bin;
}

function stubGhSequence(dir, sequence) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const counter = path.join(dir, 'gh-call-count');
  fs.writeFileSync(path.join(bin, 'gh'),
    '#!/bin/sh\n' +
    `counter=${JSON.stringify(counter)}\n` +
    'count=0\n' +
    '[ -f "$counter" ] && count=$(cat "$counter")\n' +
    'count=$((count + 1))\n' +
    'printf "%s" "$count" > "$counter"\n' +
    'if [ "$count" -le 1 ]; then\n' +
    `  cat <<'JSON'\n${JSON.stringify(sequence[0].rows)}\nJSON\n` +
    `  exit ${sequence[0].exit}\n` +
    'else\n' +
    `  cat <<'JSON'\n${JSON.stringify(sequence[1].rows)}\nJSON\n` +
    `  exit ${sequence[1].exit}\n` +
    'fi\n', { mode: 0o755 });
  return bin;
}

// run(front, state, args, {bin}) → {code, out}
function run(front, state, args = [], opts = {}) {
  const dir = opts.dir || project(front, state);
  const env = { ...process.env };
  for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_CODE_ENTRYPOINT', 'SHIPYARD_GRAPH_DIR']) delete env[k];
  Object.assign(env, opts.env || {});
  if (opts.bin) {
    env.PATH = `${opts.bin}:${env.PATH}`;
    const preload = path.join(opts.bin, 'authority.cjs');
    if (fs.existsSync(preload)) env.NODE_OPTIONS = `--require=${preload}`;
  }
  const r = spawnSync('node', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', env, timeout: 60000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), dir };
}

const asJson = (front, state, args = [], opts = {}) => {
  const r = run(front, state, ['--json', ...args], opts);
  return { code: r.code, json: JSON.parse(r.out), dir: r.dir };
};

function runAsync(dir, args = [], opts = {}) {
  const env = { ...process.env };
  for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_CODE_ENTRYPOINT', 'SHIPYARD_GRAPH_DIR']) delete env[k];
  Object.assign(env, opts.env || {});
  if (opts.bin) {
    env.PATH = `${opts.bin}:${env.PATH}`;
    const preload = path.join(opts.bin, 'authority.cjs');
    if (fs.existsSync(preload)) env.NODE_OPTIONS = `--require=${preload}`;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: dir, env });
    opts.onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

suite('ci-wait — it refuses whenever waiting is not the run\'s next move');

test('actionable work on the board is refused, and the work is named', () => {
  const { code, json } = asJson(ciOnly({
    actionable_count: 2, actionable: { ...EMPTY_ACTIONABLE, merge: ['T-01-02'], finalize: ['T-01-03'] },
  }), stateWith());
  assert.equal(code, 3, 'a board with moves must not be waited on');
  assert.equal(json.waited, false, 'and it says so as data, because the caller is a loop');
  assert.ok(/merge: T-01-02/.test(json.refusal) && /finalize: T-01-03/.test(json.refusal),
    'the refusal names the buckets, so the caller knows what to do instead');
  assert.ok(/front\.cjs/.test(json.hint), 'and names the rule it is protecting');
});

test('a board of only LEFT-BEHIND work is not a reason to refuse', () => {
  // front.cjs calls that "a decision, not motion" — demanding it be taken is how
  // a guard starts lying, and the stop gate already honours the same rule.
  const dir = project(ciOnly({ actionable_count: 2, left_behind_count: 2,
    actionable: { ...EMPTY_ACTIONABLE, execute: ['T-00-01', 'T-00-02'] } }), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'left-behind work must not block a legitimate wait');
  assert.equal(json.settled, 'T-01-01', 'the wait proceeded and returned normally');
});

test('a dispatched agent is refused: that wake-up is free and sooner', () => {
  const { code, json } = asJson(
    ciOnly({ waiting: { ci: ['T-01-01'], dispatched: ['T-01-04'], merge_human: [], human: [] } }),
    stateWith());
  assert.equal(code, 3, 'never add latency to a round that was already going to happen');
  assert.ok(/T-01-04/.test(json.refusal), 'the refusal names who is working');
});

test('nothing waiting on CI is refused, and a fixpoint is said out loud', () => {
  const { code, json } = asJson(
    ciOnly({ waiting: { ci: [], dispatched: [], merge_human: [], human: [] }, fixpoint: true }),
    stateWith());
  assert.equal(code, 3, 'there is nothing to shorten');
  assert.ok(/fixpoint/.test(json.hint), 'and the honest reason is that the run is done');
});

test('a CI ticket with no PR is a board bug, not a wait', () => {
  const { code, json } = asJson(ciOnly(), {});
  assert.equal(code, 3, 'waiting on a PR that is not recorded would wait forever');
  assert.ok(/state-sync/.test(json.hint), 'and the remedy is a re-sync, not patience');
});

test('no board at all is refused with the directory it looked in', () => {
  const { code, json } = asJson(null, null);
  assert.equal(code, 3, 'no board, no wait');
  assert.ok(/\.planning\/graph/.test(json.refusal), 'and it names where it looked');
});

suite('ci-wait — a wait on the parent is a wait, and the parent is what it watches');

// D4. `waiting.parent` is a child whose base is about to move: the only thing that
// will ever release it is the PARENT's pipeline. A waiter that reads `waiting.ci`
// alone called that board "nothing is waiting on CI" and refused — while the stop
// gate's CI-only branch, reading the same empty bucket, allowed the stop. Between
// the two, the one thing that would have moved the board was a pipeline nobody
// watched.

test('a held child is a legitimate wait, and it watches the PARENT\'s PR', () => {
  const dir = project(heldOnly(), heldState());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], 8);
  const { code, json } = asJson(null, null, ['--timeout', '2', '--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'this is a wait, not a refusal');
  assert.equal(json.waited, true);
  assert.deepEqual(json.watched.map((w) => w.pr), [101], 'the PARENT\'s PR, not the child\'s');
  assert.equal(json.watched[0].id, 'T-01-01', 'and the record belongs to the ticket whose pipeline it is');
  assert.deepEqual(json.watched[0].via, ['T-01-02'], 'naming who is held behind it');
});

test('a parent already in waiting.ci is watched ONCE', () => {
  // The common shape: the parent's checks are running, so the parent is in
  // `waiting.ci` and is also what its child waits for. Two entries would poll the
  // same PR twice per round and record the same empty window twice.
  const dir = project(
    heldOnly({ waiting: { ci: ['T-01-01'], dispatched: [], parent: ['T-01-02'], merge_human: [], human: [] } }),
    heldState());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], 8);
  const { json } = asJson(null, null, ['--timeout', '2', '--interval', '1'], { dir, bin });
  assert.deepEqual(json.watched.map((w) => w.pr), [101]);
  assert.deepEqual(json.watched[0].via, ['T-01-02'], 'and it still says who else is waiting on it');
  assert.equal(waits(dir).tickets['T-01-01'].empty_windows, 1, 'one window, not two');
});

test('a held child whose board names no parent is a board bug, not a wait', () => {
  // An older front on disk carries `waiting.parent` with no `parent_of`. Guessing
  // the parent here would mean re-deriving graph semantics in the waiter — the
  // duplication this ticket exists to remove. Say so and name the re-sync.
  const { code, json } = asJson(heldOnly({ parent_of: {} }), heldState());
  assert.equal(code, 3);
  assert.ok(/T-01-02/.test(json.refusal), 'the refusal names the held ticket');
  assert.ok(/state-sync/.test(json.hint), 'and the remedy is a re-sync, not patience');
});

test('an orphan held child is refused even when another ticket gives the script a watch target', () => {
  // The dangerous shape: T-01-01 is legitimately in `waiting.ci`, so `watch` is
  // non-empty on its own — the old code let that mask a SEPARATE held ticket with
  // no `parent_of` entry, silently dropping it instead of surfacing the stale
  // front. Everything else on the board looking fine is exactly what must not
  // hide this.
  const { code, json } = asJson(heldOnly({
    waiting: { ci: ['T-01-01'], dispatched: [], parent: ['T-01-02'], merge_human: [], human: [] },
    parent_of: {},
  }), heldState());
  assert.equal(code, 3, 'one orphan held ticket refuses the whole wait, not just its own entry');
  assert.ok(/T-01-02/.test(json.refusal), 'the refusal names the orphan ticket');
  assert.ok(/state-sync/.test(json.hint), 'and the remedy is a re-sync, not patience');
});

suite('ci-wait — the wait itself');

test('it returns the moment a PR settles, green', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }, { name: 'Lint', state: 'SUCCESS', bucket: 'pass' }]);
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'a settled PR ends the wait');
  assert.equal(json.waited, true, 'and reports that it waited');
  assert.equal(json.settled, 'T-01-01', 'naming which ticket moved');
  assert.equal(json.pr, 101, 'and its PR');
  assert.equal(json.checks.total, 2, 'with the tally the caller needs');
  assert.equal(json.checks.pending, 0);
  assert.equal(json.checks.failing, 0);
  assert.equal(json.checks.rows.length, 2, 'the raw rows remain available for semantic observation');
});

test('RED counts as settled — a waiter must not hold a run hostage to a failure', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'FAILURE', bucket: 'fail' }, { name: 'Lint', state: 'SUCCESS', bucket: 'pass' }]);
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'the answer exists; whether it is good news is the caller\'s business');
  assert.equal(json.settled, 'T-01-01', 'it settled');
  assert.equal(json.checks.failing, 1, 'and the failure is reported, not hidden');
});

test('a state no local list ever named is failing when gh says bucket fail', () => {
  // ci-wait's own list had FAILURE/ERROR/CANCELLED/TIMED_OUT/ACTION_REQUIRED and
  // nothing else, so STARTUP_FAILURE fell through both filters and this settle
  // reported `failing: 0` — a green answer on a pipeline that never started. gh
  // buckets it `fail`, and now so does the waiter.
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'STARTUP_FAILURE', bucket: 'fail' }], 1);
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'the answer exists, so the wait is over');
  assert.equal(json.settled, 'T-01-01');
  assert.equal(json.checks.failing, 1, 'and it is reported as the failure it is');
});

test('a row with no bucket keeps waiting — it must never be counted as settled', () => {
  // Fail closed, on the waiter's side: an unreadable check cannot be green, and
  // `total > 0 && pending === 0` is what ends the wait. An older gh with no
  // `bucket` field used to end it AND hand the loop a green tally.
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS' }]);
  const { code, json } = asJson(null, null, ['--timeout', '2', '--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'a timeout is still a legitimate return');
  assert.equal(json.settled, null, 'nothing settled: the row could not be read');
  assert.equal(json.timed_out, true);
});

test("gh's non-zero exit on a pending pipeline is DATA, not an error", () => {
  // `gh pr checks` reports CI state through its exit code (8 = pending) while
  // still printing JSON. Treating that as a broken command makes a pending
  // pipeline indistinguishable from a missing gh — state-sync.cjs carries the
  // same note for the same reason.
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], 8);
  const { code, json } = asJson(null, null, ['--timeout', '2', '--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'a timeout is still a legitimate return');
  assert.equal(json.timed_out, true, 'it waited rather than erroring out');
  assert.equal(json.settled, null, 'and nothing settled');
  assert.ok(!/unhandled/.test(JSON.stringify(json)), 'the stub was never asked anything else');
});

test('a timeout returns 0 and tells the caller to re-sync anyway', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'PENDING', bucket: 'pending' }]);
  const r = run(null, null, ['--timeout', '2', '--interval', '1'], { dir, bin });
  assert.equal(r.code, 0, 'a waiter that dies noisily teaches the loop to stop calling it');
  assert.ok(/nothing settled/.test(r.out), 'the human form says what happened');
  assert.ok(/Re-sync anyway/.test(r.out), 'and what to do about it');
});

test('a pending-to-failed CI transition is durable while legacy stall handling remains intact', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGhSequence(dir, [
    { rows: [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], exit: 8 },
    { rows: [{ name: 'Tests', state: 'FAILURE', bucket: 'fail' }], exit: 1 },
  ]);
  const result = asJson(null, null, ['--timeout', '3', '--interval', '1'], { dir, bin });
  assert.equal(result.code, 0, 'the waiter returns normally on the live transition');
  assert.equal(result.json.settled, 'T-01-01', 'the failure is a settled CI answer');
  const inbox = waitEvents(dir);
  assert.equal(inbox.schema_version, 1, 'the durable inbox is versioned');
  const records = Object.values(inbox.records);
  assert.equal(records.length, 1, 'the real ci-wait producer wrote one run record');
  assert.ok(result.json.wait_event && result.json.wait_event.action_id,
    'the semantic transition is returned to the delivery consumer');
  const updated = records[0];
  assert.equal(updated.transition_sequence, 1, 'one semantic transition was recorded');
  assert.equal(updated.pending_action.action_id, result.json.wait_event.action_id,
    'the event is persisted before the waiter returns');
  assert.equal(waits(dir).tickets['T-01-01'], undefined, 'settling still clears only the legacy CI stall record');
});

test('an unreachable gh is survived, not fatal', () => {
  // A foreign repo the token cannot see is a parked ticket, never an aborted
  // run — the same rule state-sync obeys.
  const dir = project(ciOnly(), stateWith());
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "gh: not found" >&2\nexit 127\n', { mode: 0o755 });
  const { code, json } = asJson(null, null, ['--timeout', '2', '--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'the wait times out instead of crashing');
  assert.equal(json.timed_out, true, 'and says so');
});

suite('ci-wait — usage');

test('--graph followed by another flag is a usage error, not a silent cwd fallback', () => {
  // One spelling has to mean one PARSER: log-event.cjs, drift-record.cjs and
  // escalation-record.cjs all carry this guard, because `--graph --json` once
  // resolved a directory literally called "--json" AND counted as explicit.
  const r = run(ciOnly(), stateWith(), ['--graph', '--json']);
  assert.equal(r.code, 2, 'a flag-shaped token is not a directory');
  assert.ok(/--graph needs a directory value/.test(r.out), 'and the message says which');
});

test('a non-positive timeout or interval is a usage error', () => {
  assert.equal(run(ciOnly(), stateWith(), ['--timeout', '0']).code, 2, 'zero is not a window');
  assert.equal(run(ciOnly(), stateWith(), ['--interval', 'soon']).code, 2, 'nor is a word');
});

suite('ci-wait — it terminates, and a stuck pipeline ends with a person');

// A stop gate can refuse only once per turn, so the gate/waiter pair has to reach
// an end on its own — and it must not do so by leaving a stuck pipeline
// unattended. Three empty windows against escalation-record's fingerprint is ~45m
// of nothing moving; that ends with a park, and a park drops the ticket from the
// front, which makes the gate's CI branch stop firing through the rule it already
// had. No second special case anywhere.

const pending = (dir) => stubGh(dir, [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], 8);
const shortWait = ['--timeout', '1', '--interval', '1'];
const TIME_BUDGET = { SHIPYARD_CI_WAIT_BUDGET_S: '2' };

// A `gh` that never answers at all — no valid JSON, ever. Distinct from `pending`
// (which DOES answer, just with a pending check): this is what a rate limit, an
// outage, or an expired token looks like from here.
function stubGhDown(dir) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "gh: rate limited" >&2\nexit 1\n', { mode: 0o755 });
  return bin;
}

// A stub that answers differently PER PR NUMBER (the third positional arg to
// `gh pr checks <pr> --json ...`), so two watched tickets on two different PRs
// can be driven independently in the same round.
function stubGhByPr(dir, map) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const cases = Object.entries(map)
    .map(([pr, { rows, exit }]) => `  ${pr}) cat <<'J'\n${JSON.stringify(rows)}\nJ\n     exit ${exit || 0} ;;\n`)
    .join('');
  fs.writeFileSync(path.join(bin, 'gh'),
    '#!/bin/sh\n' +
    'if [ "$1 $2" = "pr checks" ]; then\n' +
    '  case "$3" in\n' +
    cases +
    '  *) echo "stub gh: unhandled pr $3" >&2; exit 1 ;;\n' +
    '  esac\n' +
    'else\n' +
    '  echo "stub gh: unhandled: $*" >&2; exit 1\n' +
    'fi\n', { mode: 0o755 });
  return bin;
}

test('an empty window is counted, bound to the delivery-state fingerprint', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = pending(dir);
  const { code, json } = asJson(null, null, shortWait, { dir, bin });
  assert.equal(code, 0, 'a timeout is a legitimate return');
  assert.equal(json.timed_out, true, 'nothing settled');
  const w = waits(dir);
  assert.equal(w.tickets['T-01-01'].empty_windows, 1, 'the window is on record');
  assert.ok(w.tickets['T-01-01'].fingerprint, 'bound to a fingerprint, so any real change resets it');
  assert.equal(escalations(dir), null, 'and one window earns nobody a park');
});

test('three empty windows escalate, and the reason says how to lift it', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = pending(dir);
  let json;
  for (let i = 0; i < 3; i += 1) ({ json } = asJson(null, null, shortWait, { dir, bin, env: TIME_BUDGET }));
  assert.equal(waits(dir).tickets['T-01-01'].empty_windows, 3, 'the count reached the budget');
  assert.equal(json.escalated.length, 1, 'and the park was filed in the same act');
  assert.equal(json.escalated[0].ok, true, 'successfully');
  const e = escalations(dir).tickets['T-01-01'];
  assert.ok(/not going to settle/.test(e.reason), 'the reason names the judgement');
  assert.ok(/escalation-record\.cjs clear/.test(e.reason), 'and how a person lifts it by hand');
  assert.ok(e.fingerprint, 'and it expires by itself once the PR moves');
});

test('a settle forgets the whole run of empty windows', () => {
  // Progress means nothing here is stuck, so carrying the count forward would
  // march a healthy-but-slow pipeline toward a park it never earned.
  const dir = project(ciOnly(), stateWith());
  asJson(null, null, shortWait, { dir, bin: pending(dir) });
  assert.equal(waits(dir).tickets['T-01-01'].empty_windows, 1, 'one window recorded');
  const green = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json } = asJson(null, null, ['--interval', '1'], { dir, bin: green });
  assert.equal(json.settled, 'T-01-01', 'it settled');
  assert.equal(waits(dir).tickets['T-01-01'], undefined, 'and the record is gone');
});

test('the budget is tunable, and garbage in the env var does not disable it', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = pending(dir);
  const { json } = asJson(null, null, shortWait, { dir, bin, env: { SHIPYARD_CI_WAIT_MAX_EMPTY: '1' } });
  assert.equal(json.escalated.length, 1, 'one window is enough when the budget says so');

  const d2 = project(ciOnly(), stateWith());
  const b2 = pending(d2);
  const { json: j2 } = asJson(null, null, shortWait, { dir: d2, bin: b2, env: { SHIPYARD_CI_WAIT_MAX_EMPTY: 'three' } });
  assert.equal(j2.escalated.length, 0, 'a garbage value falls back to the default, it does not park at once');
});

suite('ci-wait — a corrupt configuration permits no park (ADR-004 D2)');

// The park is a MUTATION: it hands the ticket to a person and drops it off the
// front. An unparseable config means the project's policy is unknown, and an
// unknown policy authorizes nothing — so the wait still happens (waiting mutates
// nothing) and the escalation is withheld, with the reason, until the file parses.
const TRUNCATED = '{"pipeline": {"auto_merge": "off"';

test('three empty windows on an invalid config file earn NO escalation', () => {
  const dir = project(ciOnly(), stateWith(), TRUNCATED);
  const bin = pending(dir);
  let json;
  for (let i = 0; i < 3; i += 1) ({ json } = asJson(null, null, shortWait, { dir, bin, env: TIME_BUDGET }));
  assert.equal(waits(dir).tickets['T-01-01'].empty_windows, 3,
    'the empty window is a FACT and is still counted');
  assert.equal(escalations(dir), null, 'but nothing was parked');
  assert.equal(json.escalated.length, 1, 'the withheld park is still reported to the caller');
  assert.equal(json.escalated[0].ok, false);
  assert.equal(json.escalated[0].refused, true, 'a deliberate refusal, not a failed write');
  assert.ok(/does not parse/.test(json.escalated[0].error), json.escalated[0].error);
});

test('and it says so on window ONE, not only when the park came due', () => {
  // The caller is a loop; learning on window 3 that the termination path is
  // withheld is learning 45 minutes late.
  const dir = project(ciOnly(), stateWith(), TRUNCATED);
  const { code, json } = asJson(null, null, shortWait, { dir, bin: pending(dir) });
  assert.equal(code, 0, 'a waiter never dies noisily — least of all over a config file');
  assert.equal(json.config_valid, false);
  assert.ok(/config\.json/.test(json.config_error.relative), JSON.stringify(json.config_error));
  assert.ok(/no escalation is filed/.test(json.config_note), json.config_note);
  assert.equal(json.escalated.length, 0, 'no park was due yet, and none was invented');
});

test('a VALID config parks exactly as before — the control', () => {
  const dir = project(ciOnly(), stateWith(), '{"pipeline":{"auto_merge":"off"}}');
  const bin = pending(dir);
  let json;
  for (let i = 0; i < 3; i += 1) ({ json } = asJson(null, null, shortWait, { dir, bin, env: TIME_BUDGET }));
  assert.equal(json.escalated[0].ok, true, 'a readable config authorizes the park');
  assert.ok(escalations(dir).tickets['T-01-01'], 'and the record is on disk');
  assert.equal(json.config_valid, undefined, 'and nothing is said about a file that is fine');
});

suite('ci-wait — an outage is not a stall');

// A9 defect 1. When `gh` cannot be reached at all, every poll returns the same
// "nothing readable" — not the same fact as a pipeline that genuinely has not
// moved. Counting it as an empty window escalates every watched ticket after
// one bad window each, and each park then needs a human to lift for no reason
// but a rate limit.

test('gh failing for the whole window is an outage, not a stall — nothing is recorded', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGhDown(dir);
  const { code, json } = asJson(null, null, shortWait, { dir, bin });
  assert.equal(code, 0, 'an outage still returns a code the loop can read');
  assert.equal(json.outage, true, 'and says plainly that it is an outage, not a stall');
  assert.equal(json.escalated.length, 0, 'nothing was parked from an outage');
  assert.equal(waits(dir), null, 'ci-waits.json is untouched — no empty window was counted');
});

test("a settle on one ticket must not wipe another ticket's own window count", () => {
  // A9 defect 2. `delete store.tickets[w.id]` used to run for EVERY watched
  // ticket on any settle — a neighbour finishing wiped a ticket that had been
  // stuck for two windows already.
  const dir = project(
    ciOnly({ waiting: { ci: ['T-01-01', 'T-01-05'], dispatched: [], merge_human: [], human: [] } }),
    stateWith({ 'T-01-05': { pr: 105, repo: 'acme/widgets', status: 'pr-open' } }));
  const bothPending = stubGhByPr(dir, {
    101: { rows: [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], exit: 8 },
    105: { rows: [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], exit: 8 },
  });
  // Two full windows where neither settles: B's count reaches 2.
  asJson(null, null, shortWait, { dir, bin: bothPending });
  asJson(null, null, shortWait, { dir, bin: bothPending });
  assert.equal(waits(dir).tickets['T-01-05'].empty_windows, 2, 'B accumulated two empty windows');

  // Third window: A settles at once; B is still pending.
  const aSettles = stubGhByPr(dir, {
    101: { rows: [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }], exit: 0 },
    105: { rows: [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }], exit: 8 },
  });
  const { json } = asJson(null, null, shortWait, { dir, bin: aSettles });
  assert.equal(json.settled, 'T-01-01', 'A settled');
  assert.equal(waits(dir).tickets['T-01-01'], undefined, "A's own record is cleared");
  assert.equal(waits(dir).tickets['T-01-05'].empty_windows, 2,
    "B's record survives A's settle — today it is deleted along with it");
});

suite('ci-wait — the window is sized from the observed CI, not a flat 15 minutes');

// A9 defect 3. `TIMEOUT_S` default (15m) × `MAX_EMPTY` (3) is 45 minutes to
// escalation regardless of the repo. `front.ci_estimates[ticket]` carries a
// per-repo median PR lifetime; when it is present the window should default to
// a fraction of it rather than the flat constant.

test('the window is sized from ci_estimates when the front carries one, floored at 15m', () => {
  const dir = project(ciOnly({ ci_estimates: { 'T-01-01': 2400 } }), stateWith()); // 40m estimate
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  // No --timeout: it settles on the first poll regardless of window size, so the
  // derived window is never actually waited out — only the reported value is
  // checked.
  const { json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(json.settled, 'T-01-01');
  assert.equal(json.window_s, 900, '2400/3=800s is below the 15-minute floor, so it clamps to 900');
  assert.ok(/ci_estimates/.test(json.window_source || ''), 'and says where the window came from');
});

test('the derived window is clamped to an hour for a very slow repo', () => {
  const dir = project(ciOnly({ ci_estimates: { 'T-01-01': 999999 } }), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(json.window_s, 3600, 'clamped to the one-hour ceiling');
});

test('an explicit --timeout overrides the estimate-derived window', () => {
  const dir = project(ciOnly({ ci_estimates: { 'T-01-01': 2400 } }), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json } = asJson(null, null, ['--timeout', '600', '--interval', '1'], { dir, bin });
  assert.equal(json.window_s, 600, 'an explicit --timeout always wins over an estimate');
});

test('SHIPYARD_CI_WAIT_TIMEOUT_S overrides the estimate, but not an explicit --timeout', () => {
  const dir = project(ciOnly({ ci_estimates: { 'T-01-01': 2400 } }), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json: j1 } = asJson(null, null, ['--interval', '1'],
    { dir, bin, env: { SHIPYARD_CI_WAIT_TIMEOUT_S: '300' } });
  assert.equal(j1.window_s, 300, 'the env override wins over the derived estimate');
  const { json: j2 } = asJson(null, null, ['--timeout', '120', '--interval', '1'],
    { dir, bin, env: { SHIPYARD_CI_WAIT_TIMEOUT_S: '300' } });
  assert.equal(j2.window_s, 120, 'an explicit --timeout still wins over the env override');
});

test('with no ci_estimates entry, the window stays the flat default', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(json.window_s, 15 * 60, 'no estimate for this ticket — the original 15-minute default holds');
});

test('a broken wait record never takes the wait down with it', () => {
  // Measured while writing this file: an accident left `ci-waits.json` as a
  // DIRECTORY, and writeAtomic's EISDIR killed the whole script — no exit code
  // the loop could read, which teaches the loop to stop calling it and puts the
  // hole straight back. The bookkeeping is not worth that.
  const dir = project(ciOnly(), stateWith());
  const bin = pending(dir);
  fs.mkdirSync(path.join(dir, '.planning', 'graph', 'ci-waits.json'), { recursive: true });
  const { code, json } = asJson(null, null, shortWait, { dir, bin });
  assert.equal(code, 0, 'the wait still returns a code the loop can read');
  assert.equal(json.timed_out, true, 'and its own result stands');
  assert.equal(json.escalated[0].ok, false, 'while saying the bookkeeping failed');
  assert.ok(/wait record not updated/.test(json.escalated[0].error), 'and naming what broke');
});

suite('ci-wait — the left-behind adjustment reads a front built from evidence');

// The guard subtracts `left_behind_count` from the actionable count, and that is
// the right arithmetic over the wrong input for as long as the count is derived
// from phase NUMBERS. Measured on 2026-09-07: three phase-26 tickets merged into
// their epic, so phase 24's live, high-risk, pre-authorized head counted as
// left behind — a board with one real move would then have waited on somebody
// else's CI instead of taking it. So this fixture is the real computed front.

test('a lower-numbered phase still in flight is a move, and the wait is refused', () => {
  const { computeFront, epicKey } = require(path.join(
    __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'front.cjs'
  ));
  const epic = (phase, over) => ({
    phase: String(phase), repo: null, branch: `epic/${phase}-x`, base: 'main',
    exists: true, ahead: 0, pr: null, landed: true, landed_reason: 'whole diff is in', ...over,
  });
  const tickets = { 'T-24-05': { phase: '24' }, 'T-26-01': { phase: '26' }, 'T-26-02': { phase: '26' } };
  const state = {
    'T-24-05': { status: 'pending', ready: true },
    'T-26-01': { status: 'merged' },
    'T-26-02': { status: 'pr-open', pr: 102, repo: 'acme/widgets', checks: { total: 3, failing: 0, pending: 3, none_reported: false } },
  };
  const records = [
    epic(24, { ahead: 7, landed: false, pr: { number: 824, state: 'OPEN' } }),
    epic(26, { pr: { number: 926, state: 'MERGED' } }),
  ];
  const front = {
    generated_at: new Date().toISOString(),
    ...computeFront(tickets, state, { epics: Object.fromEntries(records.map((r) => [epicKey(r.phase, r.repo), r])) }),
  };
  assert.equal(front.left_behind_count, 0, 'the fixture must be the defect, not a hand-written count');
  assert.deepEqual(front.waiting.ci, ['T-26-02'], 'and there is a genuine wait to be tempted by');

  const { code, json } = asJson(front, state);
  assert.equal(code, 3, 'a board with a move must not be waited on');
  assert.ok(/T-24-05/.test(json.refusal), 'and the refusal names the work that was nearly skipped');
});

// ── the last sleep of a wait, and why this is arithmetic and not a run ───────
//
// `sleep(s)` is called once per round with the time LEFT until the deadline, so
// `s` is fractional whenever the remainder is smaller than `--interval`. Both
// numbers handed to `spawnSync` must be integers: `timeout` is rejected with
// ERR_OUT_OF_RANGE otherwise. It used to be `(s + 5) * 1000`, and in IEEE754
// that is not always an integer — **12.1% of whole-millisecond remainders
// between 1s and 30s produce one that is not** (3495 of 29000; e.g. s = 1.001
// gives 6000.999999999999). So the throw landed on roughly one final sleep in
// eight, immediately BEFORE the deadline branch — which means the empty-window
// counting and the three-strikes escalation this script exists to reach never
// ran on those invocations, and the waiter died noisily: the exact thing its own
// header calls the reason a loop stops calling it.
//
// Two reasons this is tested as a rule rather than by running the script.
// First, every other timeout test here passes `--interval 1`, so `Math.min(1, …)`
// always picked the integer and the defect was invisible to all of them — and
// widening the interval only makes the FINAL sleep fractional, which is a race
// against how long a stubbed poll takes. Probed at `--timeout 3/5/8`: no crash,
// because those remainders happened to land on the 88% that are integral. A test
// that reproduces one run in eight is a flake, not a guard.
// Second, `ci-wait.cjs` runs its CLI at require time, so the helper cannot be
// imported and asserted directly.
// So: pin the RULE over the range that broke, and pin that the code uses it.
test('the sleep timeout is an integer for every remainder, not 88% of them', () => {
  const msFor = (s) => Math.round(s * 1000) + 5000;   // the shipped derivation
  const old = (s) => (s + 5) * 1000;                  // what it replaced
  let brokeBefore = 0;
  for (let ms = 1000; ms < 30000; ms += 1) {
    const s = ms / 1000;
    assert.ok(Number.isInteger(msFor(s)), `a remainder of ${s}s must yield an integer timeout`);
    if (!Number.isInteger(old(s))) brokeBefore += 1;
  }
  assert.ok(brokeBefore > 3000,
    'and the old derivation really did break on thousands of them — if this drops, ' +
    'the arithmetic being guarded has changed and the guard needs rereading');
});

test('the script derives both sleep numbers from ONE rounding', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(/const ms = Math\.round\(s \* 1000\)/.test(src), 'the milliseconds are rounded once');
  assert.ok(/const timeout = remainingTimeoutMs\(ms \+ 5000, callDeadline\)/.test(src),
    'the fallback timeout is derived from that integer and the hard deadline');
  assert.ok(/\{ timeout \}/.test(src), 'and the bounded timeout is what spawnSync receives');
  assert.ok(!/timeout: \(s \+ 5\) \* 1000/.test(src), 'never again from the fractional seconds');
});

// ── THE CAP AND THE WAIT AGREE ABOUT ONE BOARD (T-27-01, ADR-006 D1) ─────────
//
// This script's refusal is about OPPORTUNITY COST: waiting while the board has
// moves stops the run driving every other ticket. A move that CANNOT BE TAKEN
// costs nothing to leave, so on a board the cap has spent (`capacity.free === 0`)
// the actionable items are not "work to take first" — naming them as such told
// the run to breach the gate that computed them, while `front.cjs` said
// `fixpoint: NO — capacity` and `stop-gate.cjs` blocked the stop. Three
// mechanisms, one board, three answers.
suite('ci-wait — a board the cap has spent is not work to take first');

// THE SHARED FULL-BOARD FIXTURE — four executors out under a cap of four, two
// more tickets ready. Computed through the real front.cjs, and restated in
// tests/unit/front.test.cjs and tests/unit/stop-gate.test.cjs: the point of the
// ticket is that all three readers agree about ONE board, which three hand-built
// fronts could not show. Change it here and change it there.
const { computeFront } = require(path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'front.cjs'
));
const FULL_OUT = ['T-27-91', 'T-27-92', 'T-27-93', 'T-27-94'];
const FULL_READY = ['T-27-95', 'T-27-96'];
const fullBoard = () => {
  const ids = [...FULL_OUT, ...FULL_READY];
  return {
    generated_at: new Date().toISOString(),
    ...computeFront(
      Object.fromEntries(ids.map((id) => [id, {}])),
      Object.fromEntries(ids.map((id) => [id, { status: 'pending', ready: true }])),
      { maxConcurrentAgents: 4, dispatched: Object.fromEntries(FULL_OUT.map((id) => [id, 'executor'])) }
    ),
  };
};
const fullBoardState = () => Object.fromEntries(
  [...FULL_OUT, ...FULL_READY].map((id) => [id, { status: 'pending', ready: true }])
);

test('the shared full board is never refused with the capped items as the reason', () => {
  const board = fullBoard();
  assert.deepEqual(board.capacity, { max: 4, in_flight: 4, free: 0 }, 'the fixture really is full');
  const { code, json } = asJson(board, fullBoardState());
  // It still refuses — four agents are out, and an agent completion is a wake-up
  // the runtime gives for free and sooner — but on THAT ground, which is the one
  // the board supports. What must never come back is "take that work first".
  assert.equal(code, 3);
  assert.ok(/with an agent/.test(json.refusal), `the refusal names the agents: ${json.refusal}`);
  assert.ok(!/actionable item/.test(json.refusal),
    `a capped board must not be named as work to take first: ${json.refusal}`);
  for (const id of FULL_READY) {
    assert.ok(!json.refusal.includes(id), `${id} cannot be taken this round: ${json.refusal}`);
  }
});

test('a capped board with nobody out WAITS — the guard is skipped, not merely reordered', () => {
  // Reachable and not contrived: `in_flight` counts live dispatch records, and a
  // record for a ticket that has since merged or been parked leaves the bucket
  // while still spending its agent until it expires. The cap says nothing may be
  // dispatched, nothing is with an agent, and a pipeline is running — so the only
  // move in the system is the wait, and this script is the one that can take it.
  const dir = project(ciOnly({
    actionable_count: 2,
    actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05', 'T-01-06'] },
    capacity: { max: 4, in_flight: 4, free: 0 },
  }), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(code, 0, 'a capped board must not be refused as work to take first');
  assert.equal(json.settled, 'T-01-01', 'the wait proceeded and returned normally');
});

test('a cap of 0 waits too — no policy is in effect, so no dispatch is possible', () => {
  // front.cjs can only express `max: 0` one way: the project config does not
  // parse, so nothing may be dispatched at all. Waiting mutates nothing; the
  // escalation a wait may earn is withheld by the config rule this file already
  // tests, and that split is exactly ci-wait's own template.
  const dir = project(ciOnly({
    actionable_count: 1,
    actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05'] },
    capacity: { max: 0, in_flight: 0, free: 0 },
  }), stateWith(), '{ "pipeline": ');
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin });
  assert.equal(code, 0);
  assert.equal(json.settled, 'T-01-01');
});

test('room in the cap still refuses — the guard is not gone', () => {
  // The control, and the direction that matters: this script's whole value is
  // WHEN IT REFUSES, so the capacity read must narrow that refusal by exactly
  // one case and not switch it off.
  const { code, json } = asJson(ciOnly({
    actionable_count: 2,
    actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05'], merge: ['T-01-06'] },
    capacity: { max: 4, in_flight: 2, free: 2 },
  }), stateWith());
  assert.equal(code, 3, 'two agents may still be dispatched, so the run owes work');
  assert.ok(/execute: T-01-05/.test(json.refusal) && /merge: T-01-06/.test(json.refusal), json.refusal);
});

test('a board written before capacity existed refuses exactly as it did', () => {
  // `delivery-front.json` outlives an upgrade. An absent field must read as "no
  // cap is in force", never as a full board — the second would turn every old
  // board into a legitimate wait.
  const { code, json } = asJson(ciOnly({
    actionable_count: 1, actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05'] },
  }), stateWith());
  assert.equal(code, 3);
  assert.ok(/execute: T-01-05/.test(json.refusal), json.refusal);
});

test('capacity.free: null is unreadable, not a spent cap — Number(null) is 0, not "absent"', () => {
  // A malformed/partially-written front can carry `free: null` (or `max: null`).
  // `Number(null) === 0` and `Number.isFinite(0)` is true, so the naive read used
  // to coerce that into a binding cap of 0 — the exact opposite of the comment's
  // own invariant that unreadable capacity behaves like no cap at all.
  const { code, json } = asJson(ciOnly({
    actionable_count: 1, actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05'] },
    capacity: { max: 4, in_flight: 4, free: null },
  }), stateWith());
  assert.equal(code, 3, 'a null free must not read as capFree <= 0 and suppress the refusal');
  assert.ok(/execute: T-01-05/.test(json.refusal), json.refusal);
});

test('capacity.free: -1 is unreadable, not a spent cap — front.cjs never emits a negative', () => {
  // `front.cjs` clamps `free` at zero (`Math.max(0, …)`) and `max`/`in_flight`
  // are a config value and a collapsed count, so a negative here is not a
  // smaller cap — it is a corrupted or hand-edited front, and must read exactly
  // like `null` does: unreadable, never a binding zero.
  const { code, json } = asJson(ciOnly({
    actionable_count: 1, actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05'] },
    capacity: { max: 4, in_flight: 5, free: -1 },
  }), stateWith());
  assert.equal(code, 3, 'a negative free must not read as capFree <= 0 and suppress the refusal');
  assert.ok(/execute: T-01-05/.test(json.refusal), json.refusal);
});

test('capacity.max unreadable with free: 0 does not bind — the readers must agree, not just this one', () => {
  const { code, json } = asJson(ciOnly({
    actionable_count: 1, actionable: { ...EMPTY_ACTIONABLE, execute: ['T-01-05'] },
    capacity: { max: 'corrupt', in_flight: 4, free: 0 },
  }), stateWith());
  assert.equal(code, 3, 'an unreadable max must not let a readable free: 0 alone bind the cap');
  assert.ok(/execute: T-01-05/.test(json.refusal), json.refusal);
});

suite('ci-wait — a cancelled check gets one journalled rerun, and is never green');

const HEAD = 'b'.repeat(39) + '2';

function stubGhRerun(dir, options = {}) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const rows = path.join(dir, 'rows.json');
  const log = path.join(dir, 'reruns.log');
  const head = options.head || HEAD;
  const runId = options.runId || 777;
  const authorityHome = options.authorityHome || dir;
  const liveRepo = { id: 42, full_name: 'acme/widgets' };
  const branch = 'ticket/live';
  fs.writeFileSync(path.join(bin, 'authority.cjs'),
    `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(authorityHome)} });`);
  const barrier = options.barrier
    ? `touch ${JSON.stringify(options.barrier)}/"${'$'}{PWD##*/}"; ` +
      `for tick in $(seq 1 200); do [ "$(ls -1 ${JSON.stringify(options.barrier)} | wc -l)" -ge 2 ] && break; sleep 0.01; done; `
    : '';
  const rerunDelay = Number(options.rerunDelaySeconds) > 0
    ? `sleep ${Number(options.rerunDelaySeconds)}; ` : '';
  const stall = options.stallRerun ? `exec node ${JSON.stringify(options.stallRerun)}; ` : '';
  const journalFailure = options.journalDirectoryAfterRerun
    ? `mkdir ${JSON.stringify(options.journalDirectoryAfterRerun)}; ` : '';
  const acknowledge = path.join(dir, 'show-rerun-attempt');
  const visible = options.delayedAttempt ? ` && [ -f ${JSON.stringify(acknowledge)} ]` : '';
  const afterClaim = options.protectAfterClaim ? `    if [ -f .planning/graph/ci-waits.json ]; then
      node ${JSON.stringify(options.protectAfterClaim)} || exit 1
    fi\n` : '';
  fs.writeFileSync(path.join(bin, 'gh'),
    '#!/bin/sh\n' +
    'case "$1 $2" in\n' +
    `  "pr checks") ${barrier}cat ${JSON.stringify(rows)}; exit 8 ;;\n` +
    '  "api repos/"*"/pulls/"*)\n' +
    afterClaim +
    '    pr=${2##*/}\n' +
    `    printf '{"number":%s,"state":"open","head":{"sha":"${head}","ref":"${branch}","repo":${JSON.stringify(liveRepo)}},"base":{"ref":"main","repo":${JSON.stringify(liveRepo)}}}\\n' "$pr"; exit 0 ;;\n` +
    '  "api repos/"*"/actions/runs/"*)\n' +
    `    attempt=1; if [ -s ${JSON.stringify(log)} ]${visible}; then attempt=2; fi\n` +
    `    printf '{"id":${runId},"head_sha":"${head}","repository":${JSON.stringify(liveRepo)},"head_repository":${JSON.stringify(liveRepo)},"head_branch":"${branch}","run_attempt":%s,"status":"completed","conclusion":"cancelled"}\\n' "$attempt"; exit 0 ;;\n` +
    `  "run rerun") echo "$3" >> ${JSON.stringify(log)}; ${stall}${rerunDelay}${journalFailure}exit ${options.lostAck ? 1 : 0} ;;\n` +
    '  *) echo "stub gh: unhandled: $*" >&2; exit 1 ;;\n' +
    'esac\n', { mode: 0o755 });
  const setRows = (r) => fs.writeFileSync(rows, JSON.stringify(r));
  const reruns = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { bin, setRows, reruns, showAttempt: () => fs.writeFileSync(acknowledge, '') };
}

function stubGhSlowChecks(dir, delayMs) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const called = path.join(dir, 'slow-gh-called');
  const payload = JSON.stringify([{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }]);
  const delayedNode = `setTimeout(() => { process.stdout.write(${JSON.stringify(payload)}); process.exit(8); }, ${delayMs})`;
  fs.writeFileSync(path.join(bin, 'gh'),
    '#!/bin/sh\n' +
    'case "$1 $2" in\n' +
    `  "pr checks") echo called > ${JSON.stringify(called)}; exec node -e '${delayedNode}' ;;\n` +
    '  *) echo "stub gh: unhandled: $*" >&2; exit 1 ;;\n' +
    'esac\n', { mode: 0o755 });
  return { bin, called: () => fs.existsSync(called) };
}

const cancelRow = (startedAt, runId = 777) => ({
  name: 'publish', state: 'CANCELLED', bucket: 'cancel', startedAt,
  link: `https://github.com/acme/widgets/actions/runs/${runId}/job/1`,
});

for (const timing of ['before reservation', 'before submission']) {
  test(`an unbound waiter cannot rerun the live PR of another graph protected ${timing}`, () => {
    const subject = { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD };
    const dir = project(ciOnly(), stateWith({ 'T-01-01': subject }));
    const owned = project(null, null);
    const graph = path.join(owned, '.planning', 'graph');
    const scripts = path.dirname(SCRIPT);
    const { createRepositoryEffectStore } = require(path.join(scripts, 'run-store.cjs'));
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: owned, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    const userInfo = os.userInfo;
    try {
      git('init', '-q');
      git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
      fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
        'T-01-02': { phase: 1, branch: 'ticket/registered' },
      } }));
      os.userInfo = () => ({ homedir: dir });
      const protection = path.join(dir, 'protect.cjs');
      fs.writeFileSync(protection, `
const { bindEpic, bindRemotePrTarget, createRunController } = require(${JSON.stringify(path.join(scripts, 'run-controller.cjs'))});
const target = bindRemotePrTarget({ repo: 'acme/widgets', number: 101, branch: 'ticket/registered', ticket: 'T-01-02' });
createRunController().beginEpic(bindEpic({ graphDir: ${JSON.stringify(graph)}, phase: 1 }), { targets: [target] });
  `);
      const gh = stubGhRerun(dir, timing === 'before submission' ? { protectAfterClaim: protection } : {});
      if (timing === 'before reservation') {
        const protect = spawnSync(process.execPath, ['--require', path.join(gh.bin, 'authority.cjs'), protection], { encoding: 'utf8' });
        assert.equal(protect.status, 0, protect.stderr);
      }
      gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
      const outcome = asJson(null, null, shortWait, { dir, bin: gh.bin });
      assert.equal(outcome.code, 0);
      assert.match(outcome.json.watched[0].checks.rerun.error, /repository effect authority/);
      assert.deepEqual(gh.reruns(), []);
      const { reruns } = createRepositoryEffectStore().read();
      if (timing === 'before reservation') assert.equal(reruns, undefined);
      else {
        const [claim] = Object.values(reruns);
        assert.equal(claim.status, 'claimed');
        assert.equal(claim.submission, null);
        assert.ok(claim.runner.pid > 1);
      }
    } finally {
      os.userInfo = userInfo;
      for (const root of [dir, owned]) fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a lone cancel is rerun once and journalled; a second cancel on the head is failing, no second rerun', () => {
  const dir = project(ciOnly(), stateWith({ 'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD } }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2020-01-01T00:00:00Z'), { name: 'lint', state: 'SUCCESS', bucket: 'pass' }]);
  const first = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(first.json.settled, null, 'a rerun cancel is never settled, let alone green');
  assert.equal(first.json.watched[0].checks.failing, 0, 'the first cancel remains pending');
  assert.equal(first.json.watched[0].checks.pending, 1, 'the rerun is still in flight');
  assert.deepStrictEqual(gh.reruns(), ['777']);
  assert.equal(waits(dir).reruns[`T-01-01:${HEAD}`].journalled, true, 'the same-head rerun is journalled');
  const journal = fs.readFileSync(path.join(dir, '.planning', 'graph', 'delivery-log.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'ci_rerun');
  assert.equal(journal.length, 1);
  assert.equal(journal[0].run_id, 777);
  assert.equal(journal[0].head, HEAD);
  assert.equal(journal[0].ticket, 'T-01-01');

  gh.setRows([cancelRow('2099-01-01T00:00:00Z'), { name: 'lint', state: 'SUCCESS', bucket: 'pass' }]);
  const second = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(second.json.settled, 'T-01-01');
  assert.equal(second.json.checks.failing, 1, 'the rerun cancelled again: reported failing');
  assert.equal(second.json.checks.pending, 0, 'a journalled second cancel is no longer pending');
  assert.deepStrictEqual(gh.reruns(), ['777'], 'and no second rerun');
});

test('a journalled rerun survives a missing wait store and is not dispatched again', () => {
  const dir = project(ciOnly(), stateWith({ 'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD } }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2020-01-01T00:00:00Z'), { name: 'lint', state: 'SUCCESS', bucket: 'pass' }]);
  const first = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(first.json.settled, null, 'the first rerun does not make the cancelled check green');
  assert.equal(first.json.watched[0].checks.pending, 1);
  assert.deepStrictEqual(gh.reruns(), ['777']);

  const graph = path.join(dir, '.planning', 'graph');
  const waitFile = path.join(graph, 'ci-waits.json');
  const journalFile = path.join(graph, 'delivery-log.jsonl');
  const originalJournal = fs.readFileSync(journalFile, 'utf8');
  const originalEvents = originalJournal.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((event) => event.event === 'ci_rerun');
  assert.equal(originalEvents.length, 1, 'the first applied rerun has one canonical journal row');
  fs.unlinkSync(waitFile);
  assert.equal(fs.existsSync(waitFile), false, 'only the wait store is removed');
  assert.equal(fs.readFileSync(journalFile, 'utf8'), originalJournal, 'the applied-action journal remains intact');

  gh.setRows([cancelRow('2099-01-01T00:00:00Z'), { name: 'lint', state: 'SUCCESS', bucket: 'pass' }]);
  const second = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(second.json.settled, 'T-01-01', 'the later cancelled result is settled as failing, never green');
  assert.equal(second.json.watched[0].checks.pending, 0);
  assert.equal(second.json.watched[0].checks.failing, 1);
  assert.deepStrictEqual(gh.reruns(), ['777'], 'the existing applied-action row prevents a second dispatch');
  const events = fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(events.length, 1, 'recovery leaves exactly the original journal row');
  assert.deepStrictEqual(events, originalEvents);
});

test('a malformed prior ci_rerun row fails closed before claim or dispatch', () => {
  const dir = project(ciOnly(), stateWith({ 'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD } }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2099-01-01T00:00:00Z')]);
  const graph = path.join(dir, '.planning', 'graph');
  const journalFile = path.join(graph, 'delivery-log.jsonl');
  const malformed = JSON.stringify({
    ts: '2020-01-01T00:00:00Z', event: 'ci_rerun', ticket: 'T-01-01',
    pr: 101, head: HEAD, run_id: 777, claim_at: 'not-a-timestamp',
  }) + '\n';
  fs.writeFileSync(journalFile, malformed);

  const { json } = asJson(null, null, shortWait, { dir, bin: gh.bin });

  assert.equal(json.settled, null);
  assert.equal(json.watched[0].checks.pending, 1);
  assert.deepStrictEqual(gh.reruns(), [], 'a malformed action record cannot authorize another external action');
  assert.equal(waits(dir).reruns[`T-01-01:${HEAD}`], undefined, 'no new durable claim is written');
  assert.equal(fs.readFileSync(journalFile, 'utf8'), malformed, 'the conflicting prior evidence remains unchanged');
});

test('an unreadable action journal fails closed before claim or dispatch', () => {
  const dir = project(ciOnly(), stateWith({ 'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD } }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2099-01-01T00:00:00Z')]);
  const journalFile = path.join(dir, '.planning', 'graph', 'delivery-log.jsonl');
  fs.mkdirSync(journalFile);

  const { json } = asJson(null, null, shortWait, { dir, bin: gh.bin });

  assert.equal(json.settled, null);
  assert.equal(json.watched[0].checks.pending, 1);
  assert.deepStrictEqual(gh.reruns(), [], 'an unreadable action journal cannot authorize an external action');
  assert.equal(waits(dir).reruns[`T-01-01:${HEAD}`], undefined, 'no new durable claim is written');
  assert.equal(fs.statSync(journalFile).isDirectory(), true, 'the unreadable journal source remains untouched');
});

test('a second same-head cancel without a journal entry stays pending and is not rerun', () => {
  const dir = project(ciOnly(), stateWith({ 'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD } }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2099-01-01T00:00:00Z')]);
  fs.writeFileSync(path.join(dir, '.planning', 'graph', 'ci-waits.json'), JSON.stringify({
    tickets: {},
    reruns: { 'T-01-01': { head: HEAD, run_id: '777', at: '2020-01-01T00:00:00Z', journalled: false } },
  }));
  const { json } = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(json.settled, null, 'without a journal entry the second cancel stays unsettled');
  assert.equal(json.watched[0].checks.failing, 0);
  assert.equal(json.watched[0].checks.pending, 1);
  assert.deepStrictEqual(gh.reruns(), [], 'the recorded rerun is not repeated');
});

test('an invalid project config blocks a cancelled-check rerun and its journal event', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }), TRUNCATED);
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
  const { json } = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(json.config_valid, false);
  assert.deepStrictEqual(gh.reruns(), [], 'invalid config must prevent the external mutation');
  assert.equal(json.watched[0].checks.failing, 0, 'a cancelled check is not made green or failing here');
  assert.equal(json.watched[0].checks.pending, 1, 'the cancelled check remains pending');
  const journalFile = path.join(dir, '.planning', 'graph', 'delivery-log.jsonl');
  const events = fs.existsSync(journalFile)
    ? fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  assert.equal(events.filter((event) => event.event === 'ci_rerun').length, 0,
    'the refused rerun must not be journalled');
});

test('an invalid config does not reconcile an applied rerun claim', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }), TRUNCATED);
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2019-01-01T00:00:00Z')]);
  const rerun = {
    head: HEAD, run_id: '777', at: '2020-01-01T00:00:00Z',
    status: 'applied', applied_at: '2020-01-01T00:01:00Z', journalled: false,
  };
  const initialReruns = { [`T-01-01:${HEAD}`]: rerun };
  const waitFile = path.join(dir, '.planning', 'graph', 'ci-waits.json');
  fs.writeFileSync(waitFile, JSON.stringify({ tickets: {}, reruns: initialReruns }));

  const { json } = asJson(null, null, shortWait, { dir, bin: gh.bin });

  assert.equal(json.config_valid, false);
  assert.equal(json.watched[0].checks.pending, 1, 'the cancelled check remains pending');
  assert.deepStrictEqual(waits(dir).reruns, initialReruns,
    'wait-budget bookkeeping may change, but the existing rerun claim remains unchanged');
  assert.deepStrictEqual(gh.reruns(), [], 'invalid config must not issue another rerun');
  const journalFile = path.join(dir, '.planning', 'graph', 'delivery-log.jsonl');
  const events = fs.existsSync(journalFile)
    ? fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  assert.equal(events.filter((event) => event.event === 'ci_rerun').length, 0,
    'invalid config must not reconcile a ci_rerun row');
  assert.ok(/configuration does not parse/.test(json.watched[0].checks.rerun.error),
    json.watched[0].checks.rerun.error);
});

test('a failed durable rerun claim write prevents mutation on every same-head attempt', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
  fs.mkdirSync(path.join(dir, '.planning', 'graph', 'ci-waits.json'));

  const first = asJson(null, null, shortWait, { dir, bin: gh.bin });
  const second = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(first.json.watched[0].checks.pending, 1);
  assert.equal(second.json.watched[0].checks.pending, 1);
  assert.deepStrictEqual(gh.reruns(), [], 'the rerun must not run unless its claim was written');
});

test('a successful rerun is journalled after a missed append, exactly once', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }));
  const graph = path.join(dir, '.planning', 'graph');
  const journal = path.join(graph, 'delivery-log.jsonl');
  const gh = stubGhRerun(dir, { journalDirectoryAfterRerun: journal });
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);

  const first = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(first.json.watched[0].checks.pending, 1, 'the successful action remains pending until checks move');
  assert.deepStrictEqual(gh.reruns(), ['777'], 'the external action succeeded once');
  assert.equal(fs.statSync(journal).isDirectory(), true, 'the injected journal failure remains visible');

  fs.rmSync(journal, { recursive: true, force: true });
  const second = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(second.json.watched[0].checks.pending, 1);
  let events = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(events.length, 1, 'a later wait reconciles the already-applied rerun');
  assert.equal(events[0].run_id, 777);

  asJson(null, null, shortWait, { dir, bin: gh.bin });
  events = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(events.length, 1, 'reconciliation is idempotent');
  assert.deepStrictEqual(gh.reruns(), ['777'], 'recovery never issues a second rerun');
});

test('missing wait-store recovery keeps the original claim time for a cancellation before journal append', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }));
  const graph = path.join(dir, '.planning', 'graph');
  const waitFile = path.join(graph, 'ci-waits.json');
  const journal = path.join(graph, 'delivery-log.jsonl');
  const gh = stubGhRerun(dir, { rerunDelaySeconds: 0.3, journalDirectoryAfterRerun: journal });
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);

  const first = asJson(null, null, shortWait, { dir, bin: gh.bin });
  const originalClaimAt = waits(dir).reruns[`T-01-01:${HEAD}`].at;
  assert.equal(first.json.settled, null, 'the applied rerun is never green');
  assert.deepStrictEqual(gh.reruns(), ['777'], 'the external action succeeded once');
  assert.equal(fs.statSync(journal).isDirectory(), true, 'the injected journal append failure remains visible');

  const secondStartedAt = new Date(Date.parse(originalClaimAt) + 150).toISOString();
  assert.ok(Date.parse(secondStartedAt) > Date.parse(originalClaimAt), 'the second check starts after the claim');
  gh.setRows([cancelRow(secondStartedAt)]);
  const beforeJournalAppend = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(beforeJournalAppend.json.settled, null, 'the missing journal keeps the cancellation pending');
  assert.equal(beforeJournalAppend.json.watched[0].checks.pending, 1);
  assert.equal(beforeJournalAppend.json.watched[0].checks.failing, 0);

  fs.rmSync(journal, { recursive: true, force: true });
  const reconciled = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(reconciled.json.settled, 'T-01-01', 'the cancellation after the claim fails once journalled');
  const appended = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(appended.length, 1, 'reconciliation writes one journal row');
  assert.ok(Date.parse(secondStartedAt) < Date.parse(appended[0].ts), 'the second check started before journal append');

  fs.unlinkSync(waitFile);
  assert.equal(fs.existsSync(waitFile), false, 'only ci-waits.json is removed before recovery');
  const recovered = asJson(null, null, shortWait, { dir, bin: gh.bin });
  assert.equal(recovered.json.settled, 'T-01-01', 'journal recovery preserves the post-claim failing outcome');
  assert.equal(recovered.json.watched[0].checks.failing, 1);
  assert.equal(recovered.json.watched[0].checks.pending, 0);
  assert.deepStrictEqual(gh.reruns(), ['777'], 'missing-store recovery does not dispatch another rerun');
  const events = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(events.length, 1, 'missing-store recovery leaves one journal row');
  assert.equal(events[0].claim_at, originalClaimAt, 'the journal keeps the original claim timestamp');
});

test('a legacy journal row without claim_at stays pending with durable unknown time after store loss', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }));
  const graph = path.join(dir, '.planning', 'graph');
  const waitFile = path.join(graph, 'ci-waits.json');
  const journal = path.join(graph, 'delivery-log.jsonl');
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2099-01-01T00:00:00Z')]);
  fs.writeFileSync(journal, `${JSON.stringify({
    ts: '2020-01-01T00:00:00.000Z', event: 'ci_rerun', ticket: 'T-01-01',
    pr: 101, head: HEAD, run_id: 777,
  })}\n`);
  assert.equal(fs.existsSync(waitFile), false, 'the fixture starts with a missing wait store');

  let previousOutcome;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { json } = asJson(null, null, shortWait, { dir, bin: gh.bin });
    const check = json.watched[0].checks;
    assert.equal(json.settled, null, 'unknown rerun time stays pending, never green');
    assert.equal(check.pending, 1);
    assert.equal(check.failing, 0, 'unknown time cannot falsely fail this cancellation');
    assert.equal(check.rerun.unknown_time, true, 'the outcome exposes unknown timing');
    assert.match(check.rerun.reason, /missing claim_at|time is unknown/i, check.rerun.reason);
    assert.equal(waits(dir).reruns[`T-01-01:${HEAD}`].unknown_time, true,
      'the unknown-time decision is durable in the recovered wait store');
    if (previousOutcome) assert.deepStrictEqual(check.rerun, previousOutcome, 'repeated calls return the same outcome');
    previousOutcome = check.rerun;
  }
  assert.deepStrictEqual(gh.reruns(), [], 'a legacy journal row never authorizes a duplicate external action');
  const events = fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(events.length, 1, 'legacy recovery preserves the single existing journal row');
  assert.equal(Object.hasOwn(events[0], 'claim_at'), false, 'the legacy row remains in its original format');
});

test('a malformed wait store fails closed without rerun or destructive rewrite', () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
  const waitFile = path.join(dir, '.planning', 'graph', 'ci-waits.json');
  const malformed = '{"tickets":{},"reruns":{"T-01-01:';
  fs.writeFileSync(waitFile, malformed);

  const pollWindow = ['--timeout', '3', '--interval', '1'];
  for (let attempt = 0; attempt < 2; attempt++) {
    const { json } = asJson(null, null, pollWindow, { dir, bin: gh.bin });
    assert.equal(json.watched[0].checks.pending, 1, 'corrupt state cannot authorize a rerun');
    assert.deepStrictEqual(gh.reruns(), [], 'uncertain state never retries an external action');
    assert.equal(fs.readFileSync(waitFile, 'utf8'), malformed, 'the corrupt claim is preserved byte for byte');
  }
  const journal = path.join(dir, '.planning', 'graph', 'delivery-log.jsonl');
  assert.equal(fs.existsSync(journal), false, 'no unverified rerun is journalled');
});

test('concurrent waiters atomically claim one rerun for a ticket head', async () => {
  const dir = project(ciOnly(), stateWith({
    'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD },
  }));
  const gh = stubGhRerun(dir, { rerunDelaySeconds: 1.2 });
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
  const args = ['--json', '--timeout', '3', '--interval', '1'];
  const results = await Promise.all([
    runAsync(dir, args, { bin: gh.bin }),
    runAsync(dir, args, { bin: gh.bin }),
  ]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).watched[0].checks.pending, 1);
  }
  assert.deepStrictEqual(gh.reruns(), ['777'], 'only one process may perform the rerun');
  const journal = fs.readFileSync(path.join(dir, '.planning', 'graph', 'delivery-log.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.event === 'ci_rerun');
  assert.equal(journal.length, 1, 'the claimed rerun is journalled once');
});

test('a superseded cancel is ignored: the newer pass settles green', () => {
  const dir = project(ciOnly(), stateWith({ 'T-01-01': { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD } }));
  const gh = stubGhRerun(dir);
  gh.setRows([cancelRow('2020-01-01T00:00:00Z'), { name: 'publish', state: 'SUCCESS', bucket: 'pass', startedAt: '2020-01-01T00:10:00Z' }]);
  const { json } = asJson(null, null, ['--interval', '1'], { dir, bin: gh.bin });
  assert.equal(json.settled, 'T-01-01');
  assert.equal(json.checks.failing, 0);
  assert.deepStrictEqual(gh.reruns(), []);
});

suite('ci-wait — on Claude one call returns within 540 s, and parking is by time');

test('the default deadline includes wait-events and final wait-record lock contention', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'IN_PROGRESS', bucket: 'pending' }]);
  const lockDir = path.join(dir, '.planning', 'graph', '.locks');
  const waitEventsLock = path.join(lockDir, 'wait-events.lock');
  const waitRecordLock = path.join(lockDir, 'ci-wait.lock');
  for (const lock of [waitEventsLock, waitRecordLock]) {
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, label: 'deadline fixture', at: new Date().toISOString(), token: 'fixture-held',
    }));
  }
  const releaseScript = 'const fs=require("node:fs");const [first,last]=JSON.parse(process.argv[1]);'
    + 'setTimeout(()=>fs.rmSync(first,{recursive:true,force:true}),400);'
    + 'setTimeout(()=>fs.rmSync(last,{recursive:true,force:true}),1800);';
  const release = spawn(process.execPath, ['-e', releaseScript, JSON.stringify([waitEventsLock, waitRecordLock])], {
    detached: true, stdio: 'ignore',
  });
  release.unref();

  const started = process.hrtime.bigint();
  const { code, json } = asJson(null, null, ['--interval', '0.1'], { dir, bin, env: {
    SHIPYARD_CI_WAIT_TIMEOUT_S: '1', CLAUDE_CODE_ENTRYPOINT: 'cli',
    CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '',
  } });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(code, 0);
  assert.equal(json.timed_out, true);
  assert.ok(elapsedMs < 1500, `the one-second default call took ${elapsedMs.toFixed(0)}ms with held locks`);
});

test('on Claude with no --timeout the window is at most 540 s', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json } = asJson(null, null, ['--interval', '1'], { dir, bin, env: {
    CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '',
  } });
  assert.ok(json.window_s <= 540, `window ${json.window_s}`);
});

test('on Claude a slow gh poll cannot outlive the remaining call wall-clock budget', () => {
  const dir = project(ciOnly(), stateWith());
  const gh = stubGhSlowChecks(dir, 5000);
  const started = process.hrtime.bigint();
  const { code, json } = asJson(null, null, ['--interval', '1'], { dir, bin: gh.bin, env: {
    CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '',
    SHIPYARD_CI_WAIT_TIMEOUT_S: '2', SHIPYARD_GH_TIMEOUT_MS: '10000',
  } });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(code, 0);
  assert.ok(gh.called(), 'the slow gh fixture ran');
  assert.equal(json.timed_out, true);
  assert.equal(json.window_s, 2, 'the short env window keeps the real wall-clock regression focused');
  assert.ok(elapsedMs < 3500, `call took ${elapsedMs.toFixed(0)}ms for a 2s budget`);
});

test('on Claude an explicit --timeout 900 is honoured', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = stubGh(dir, [{ name: 'Tests', state: 'SUCCESS', bucket: 'pass' }]);
  const { json } = asJson(null, null, ['--timeout', '900', '--interval', '1'], { dir, bin, env: {
    CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '',
  } });
  assert.equal(json.window_s, 900);
});

test('accumulated seconds across three calls reach the park threshold by time', () => {
  const dir = project(ciOnly(), stateWith());
  const bin = pending(dir);
  const env = { SHIPYARD_CI_WAIT_MAX_EMPTY: '100', SHIPYARD_CI_WAIT_BUDGET_S: '2' };
  let json;
  for (let i = 0; i < 3; i += 1) ({ json } = asJson(null, null, shortWait, { dir, bin, env }));
  const rec = waits(dir).tickets['T-01-01'];
  assert.equal(rec.empty_windows, 3, 'far below the window count of 100');
  assert.ok(rec.waited_s >= 2, `waited ${rec.waited_s}s`);
  assert.equal(json.escalated.length, 1, 'parked by accumulated time');
});

test('a changed head resets accumulated wait time when check tallies are unchanged', () => {
  const { fingerprint } = require(path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'escalation-record.cjs'));
  const oldHead = 'a'.repeat(40);
  const current = { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD };
  const dir = project(ciOnly(), stateWith({ 'T-01-01': current }));
  const waitFile = path.join(dir, '.planning', 'graph', 'ci-waits.json');
  fs.writeFileSync(waitFile, JSON.stringify({ tickets: {
    'T-01-01': {
      fingerprint: fingerprint({ ...current, head_sha: oldHead }),
      head_sha: oldHead,
      empty_windows: 8,
      waited_s: 90,
      first_at: '2020-01-01T00:00:00.000Z',
      last_at: '2020-01-01T00:01:00.000Z',
      pr: 101,
    },
  } }));
  const { json } = asJson(null, null, shortWait, { dir, bin: pending(dir), env: { SHIPYARD_CI_WAIT_BUDGET_S: '2' } });
  const rec = JSON.parse(fs.readFileSync(waitFile, 'utf8')).tickets['T-01-01'];
  assert.equal(rec.head_sha, HEAD);
  assert.equal(rec.empty_windows, 1, 'a new head begins a fresh run of empty windows');
  assert.ok(rec.waited_s < 2, `new-head waited budget should be fresh, got ${rec.waited_s}s`);
  assert.equal(json.escalated.length, 0, 'old-head elapsed time cannot park the new head');
});

test('a remote rerun claim survives contention and a lost acknowledgement across graph roots', async () => {
  const subject = { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD };
  const a = project(ciOnly(), stateWith({ 'T-01-01': subject }));
  const b = project(ciOnly(), stateWith({ 'T-01-01': { ...subject, pr: 102, repo: 'ACME/Widgets' } }));
  const barrier = path.join(a, 'barrier');
  fs.mkdirSync(barrier);
  const gh = stubGhRerun(a, { rerunDelaySeconds: 0.3, lostAck: true, barrier, delayedAttempt: true });
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
  const args = ['--json', ...shortWait];
  const options = { bin: gh.bin };
  try {
    const results = await Promise.all([runAsync(a, args, options), runAsync(b, args, options)]);
    for (const result of results) assert.equal(result.code, 0, result.stderr);
    for (const root of [a, b]) {
      for (const file of ['ci-waits.json', 'delivery-log.jsonl']) {
        fs.rmSync(path.join(root, '.planning', 'graph', file), { force: true });
      }
    }
    const replay = asJson(null, null, shortWait, { dir: b, ...options });
    assert.equal(replay.code, 0);
    assert.deepEqual(gh.reruns(), ['777']);
    const result = replay.json.watched[0].checks.rerun;
    assert.equal(result.awaiting_rerun, '777');
    assert.equal(result.error, undefined);
    gh.showAttempt();
    const observed = asJson(null, null, shortWait, { dir: b, ...options });
    assert.equal(observed.code, 0);
    assert.equal(waits(b).reruns[`T-01-01:${HEAD}`].status, 'applied');
    assert.deepEqual(gh.reruns(), ['777']);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test('a submitted rerun group expires after waiter loss and keeps its reservation until a live receipt', async () => {
  // @invariant: start the deadline fixture after the harness runs the remaining synchronous tests.
  await nextTurn();
  const { effectProcessPresent } = require(path.join(path.dirname(SCRIPT), 'run-controller.cjs'));
  const subject = { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD };
  const dir = project(ciOnly(), stateWith({ 'T-01-01': subject }));
  const ready = path.join(dir, 'rerun-ready');
  const stall = path.join(dir, 'stall.cjs');
  fs.writeFileSync(stall, `
    const fs = require('node:fs');
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: 'ignore' });
    const ready = ${JSON.stringify(ready)};
    fs.writeFileSync(ready + '.tmp', JSON.stringify([process.pid, child.pid]));
    fs.renameSync(ready + '.tmp', ready);
    setTimeout(() => {}, 12000);
  `);
  const gh = stubGhRerun(dir, { stallRerun: stall, delayedAttempt: true });
  gh.setRows([cancelRow('2020-01-01T00:00:00Z')]);
  const options = { dir, bin: gh.bin };
  const graphArgs = ['--graph', path.join(dir, '.planning', 'graph')];
  let waiter;
  const done = runAsync(dir, ['--json', ...graphArgs, '--timeout', '10', '--interval', '1'], {
    ...options, env: { SHIPYARD_GH_TIMEOUT_MS: '3500' }, onSpawn(child) { waiter = child; },
  });
  const store = path.join(dir, '.local', 'state', 'shipyard', 'delivery-effects', 'effects.json');
  const claim = () => Object.values(JSON.parse(fs.readFileSync(store, 'utf8')).reruns)[0];
  let group;
  try {
    const readyBy = Date.now() + 7000;
    while (!fs.existsSync(ready) && Date.now() < readyBy) await delay(15);
    assert.ok(fs.existsSync(ready), 'rerun never entered the stalled CLI fixture');
    const pids = JSON.parse(fs.readFileSync(ready, 'utf8'));
    const before = claim();
    ({ group } = before.runner);
    assert.equal(before.submitter_pid, waiter.pid);
    assert.equal(group, before.runner.pid);
    assert.ok(before.runner.deadline > Date.now());
    assert.equal(before.attempt, 1);
    assert.ok(before.submission.started_at);
    assert.ok(pids.every(effectProcessPresent));
    assert.equal(waiter.kill('SIGKILL'), true);
    assert.equal((await done).signal, 'SIGKILL');
    assert.ok(effectProcessPresent(-group));
    const stoppedBy = before.runner.deadline + 4000;
    while (effectProcessPresent(-group) && Date.now() < stoppedBy) await delay(20);
    assert.equal(effectProcessPresent(-group), false);
    assert.ok(pids.every(pid => !effectProcessPresent(pid)));
    assert.deepEqual(claim(), before);

    const replay = asJson(null, null, [...graphArgs, ...shortWait], options);
    assert.equal(replay.code, 0);
    assert.equal(replay.json.watched[0].checks.rerun.awaiting_rerun, '777');
    assert.deepEqual(gh.reruns(), ['777']);
    assert.deepEqual(claim(), before);
    gh.showAttempt();
    assert.equal(asJson(null, null, [...graphArgs, ...shortWait], options).code, 0);
    const applied = claim();
    assert.equal(applied.status, 'applied');
    assert.equal(applied.reservation_id, before.reservation_id);
    assert.deepEqual(applied.receipt, { run_attempt: 2 });
    assert.deepEqual(gh.reruns(), ['777']);
  } finally {
    waiter?.kill('SIGKILL');
    if (group && effectProcessPresent(-group)) process.kill(-group, 'SIGKILL');
    await done;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a remote rerun claim for the previous head leaves a new head eligible', () => {
  const subject = { pr: 101, repo: 'acme/widgets', status: 'pr-open', head_sha: HEAD };
  const nextHead = 'e'.repeat(40);
  const a = project(ciOnly(), stateWith({ 'T-01-01': subject }));
  const b = project(ciOnly(), stateWith({ 'T-01-01': { ...subject, head_sha: nextHead } }));
  try {
    const first = stubGhRerun(a);
    const second = stubGhRerun(b, { head: nextHead, runId: 778, authorityHome: a });
    first.setRows([cancelRow('2020-01-01T00:00:00Z')]);
    second.setRows([cancelRow('2020-01-01T00:00:00Z', 778)]);
    assert.equal(asJson(null, null, shortWait, { dir: a, bin: first.bin }).code, 0);
    assert.equal(asJson(null, null, shortWait, { dir: b, bin: second.bin }).code, 0);
    assert.deepEqual(first.reruns(), ['777']);
    assert.deepEqual(second.reruns(), ['778']);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test('epic view waiter refreshes its explicit linked graph and ignores foreign publication and parks', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-wait-epic-')));
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const graphIn = dir => path.join(dir, '.planning', 'graph');
  const graph = graphIn(linked);
  const scripts = path.dirname(SCRIPT);
  const { execFileSync } = require('node:child_process');
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { authenticateEpicBinding, readEpicView } = require(path.join(scripts, 'front.cjs'));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
  const a = 'T-55-01';
  const parked = 'T-55-02';
  const b = 'T-56-01';
  const tickets = {
    [a]: { phase: 55, branch: 'ticket/a', epic: 'epic/a', declared_depends_on: [b] },
    [parked]: { phase: 55, branch: 'ticket/parked', epic: 'epic/a' },
    [b]: { phase: 56, branch: 'ticket/b', epic: 'epic/b' },
  };
  const foreign = path.join(root, 'foreign-progress');
  const headRace = path.join(root, 'head-race');
  const calls = path.join(root, 'gh-cwds');
  const original = os.userInfo;
  try {
    os.userInfo = () => ({ homedir: root });
    fs.mkdirSync(graphIn(main), { recursive: true });
    git(main, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(graphIn(main), 'tickets.json'), JSON.stringify({ tickets: { [b]: tickets[b] } }));
    git(main, 'add', '.planning/graph/tickets.json');
    git(main, 'commit', '-qm', 'track main graph');
    git(main, 'worktree', 'add', '-qb', 'linked-board', linked);
    fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets }));
    fs.writeFileSync(path.join(linked, '.planning', 'config.json'), JSON.stringify({
      git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false, integration_mode: 'direct-to-main' },
    }));
    const controller = createRunController({ storeDir: path.join(graph, 'runs') });
    const epic = controller.beginEpic(bindEpic({ graphDir: graph, phase: 55 }));
    controller.beginEpic(bindEpic({ graphDir: graph, phase: 56 }));
    controller.updateEpic(epic.binding, cp => { cp.parks[parked] = { reason: 'owned park' }; });
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'authority.cjs'),
      `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(root)} });`);
    const pr = { number: 101, state: 'OPEN', title: a, headRefName: 'ticket/a', baseRefName: 'main',
      headRefOid: HEAD, baseRefOid: 'd'.repeat(40), url: 'https://github.com/acme/widgets/pull/101' };
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { digest, publicationHead } = require(${JSON.stringify(path.join(scripts, 'wait-events.cjs'))});
const { createGraphRunStore } = require(${JSON.stringify(path.join(scripts, 'run-store.cjs'))});
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([process.cwd(), args]) + '\\n');
const write = value => process.stdout.write(value);
const operation = args.slice(0, 2).join(' ');
function checks() {
  const race = ${JSON.stringify(headRace)};
  if (fs.existsSync(race)) {
    const stage = fs.readFileSync(race, 'utf8');
    if (stage === 'settlement-observed') {
      fs.unlinkSync(race);
      return write('[{"name":"Tests","state":"SUCCESS","bucket":"pass"}]');
    }
    if (stage === 'cancellation-observed') {
      const graphDir = ${JSON.stringify(graph)};
      const stateFile = path.join(graphDir, 'delivery-state.json');
      const metaFile = path.join(graphDir, 'delivery-state-meta.json');
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const id = ${JSON.stringify(a)};
      state[id].head_sha = meta.observation_projection.tickets[id].head = 'e'.repeat(40);
      const stateBody = JSON.stringify(state);
      meta.binding.state_digest = digest(stateBody);
      meta.binding.observation_digest = digest(meta.observation_projection);
      fs.writeFileSync(stateFile, stateBody);
      fs.writeFileSync(metaFile, JSON.stringify(meta));
      const store = createGraphRunStore(graphDir);
      if (!store.compareAndSetPublicationHead(store.readPublicationHead(), publicationHead(graphDir))) process.exit(1);
      fs.unlinkSync(race);
      return write(${JSON.stringify(JSON.stringify([cancelRow('2020-01-01T00:00:00Z')]))});
    }
    fs.writeFileSync(race, stage + '-observed');
  }
  write('[{"name":"Tests","state":"IN_PROGRESS","bucket":"pending"}]');
}
if (operation === 'pr list') write(JSON.stringify(args.includes('--head') ? [] : [${JSON.stringify(pr)}]));
else if (operation === 'pr checks') checks();
else if (operation === 'repo view') write('{"owner":{"login":"acme"},"name":"widgets"}');
else if (args[1]?.endsWith('/pulls/101')) write(JSON.stringify({ state: 'open', head: { sha: 'e'.repeat(40) } }));
else if (args[1]?.endsWith('/branches')) write('main\\nticket/a\\n' + (fs.existsSync(${JSON.stringify(foreign)}) ? 'ticket/b\\n' : ''));
else if (args[1]?.includes('/compare/')) write(args[1].includes('...ticket/b') ? '1' : '0');
else if (args[1]?.endsWith('/reviews')) write('[]');
else process.exit(1);
`, { mode: 0o755 });
    const opts = { dir: main, bin };
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--require=${path.join(bin, 'authority.cjs')}` };
    const args = ['--graph', graph, '--epic-binding', JSON.stringify(epic.binding)];
    const missingPublication = asJson(null, null, args, opts);
    assert.equal(missingPublication.code, 3);
    assert.match(missingPublication.json.refusal, /needs recovery/);
    const sync = spawnSync(process.execPath, [path.join(scripts, 'state-sync.cjs'), ...args, '--parked', `${a},${parked}`],
      { cwd: main, env, encoding: 'utf8' });
    assert.equal(sync.status, 0, sync.stderr || sync.stdout);
    const first = readEpicView({ graphDir: graph, epicBinding: authenticateEpicBinding(graph, epic.binding) });
    assert.equal(first.ok, true, first.reason);
    assert.deepEqual(first.front.waiting.ci, [a]);
    assert.deepEqual(first.front.parked.blocked, [parked]);
    const noBinding = asJson(null, null, ['--graph', graph], opts);
    assert.equal(noBinding.code, 3);
    assert.match(noBinding.json.refusal, /authenticated epic binding/);
    fs.writeFileSync(foreign, '');
    const waited = asJson(null, null, [...args, '--timeout', '10', '--interval', '15'], opts);
    assert.equal(waited.code, 0, JSON.stringify(waited.json));
    assert.equal(waited.json.timed_out, true);
    assert.deepEqual(waited.json.watched.map(row => row.id), [a]);
    const checkpoint = controller.readEpic(bindEpic({ graphDir: graph, phase: 55 })).checkpoint;
    assert.deepEqual(Object.keys(checkpoint.parks), [parked]);
    assert.equal(checkpoint.wait.ci_window.status, 'timed_out');
    assert.equal(checkpoint.wait.ci_tickets[a].empty_windows, 1);
    assert.equal(waits(linked), null);
    assert.equal(waitEvents(linked), null);
    const updated = JSON.parse(fs.readFileSync(path.join(graph, 'delivery-state.json'), 'utf8'));
    assert.equal(updated[b].status, 'branched');
    assert.equal(fs.existsSync(path.join(graphIn(main), 'delivery-state-meta.json')), false);
    fs.writeFileSync(headRace, 'cancellation');
    const changed = asJson(null, null, [...args, '--timeout', '10', '--interval', '15'], opts);
    assert.equal(changed.code, 0, JSON.stringify(changed.json));
    assert.equal(changed.json.interrupted, true, JSON.stringify(changed.json));
    const reset = spawnSync(process.execPath, [path.join(scripts, 'state-sync.cjs'), ...args],
      { cwd: main, env, encoding: 'utf8' });
    assert.equal(reset.status, 0, reset.stderr || reset.stdout);
    fs.writeFileSync(headRace, 'settlement');
    const stale = asJson(null, null, [...args, '--timeout', '15', '--interval', '5'], opts);
    assert.equal(stale.code, 3, JSON.stringify(stale.json));
    assert.match(stale.json.refusal, /live pull request differs from the committed wait target/);
    const requests = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(requests.every(([cwd]) => cwd === linked), JSON.stringify(requests));
    assert.ok(requests.every(([, args]) => args[0] !== 'run' || args[1] !== 'rerun'));
  } finally {
    os.userInfo = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

suite('ci-wait — the re-sync keeps the run scope');

function recordedSyncArgs(front) {
  const dir = project(front, stateWith());
  fs.writeFileSync(path.join(dir, '.planning', 'graph', 'delivery-state-meta.json'), '{}');
  const log = path.join(dir, 'sync-args.jsonl');
  const preload = path.join(dir, 'record-sync.cjs');
  fs.writeFileSync(preload, [
    "const cp = require('child_process');",
    'const real = cp.spawnSync;',
    'cp.spawnSync = function (file, args, options) {',
    "  if (Array.isArray(args) && args.some(a => /state-sync\\.cjs$/.test(String(a)))) {",
    "    require('fs').appendFileSync(process.env.SYNC_ARGS_LOG, JSON.stringify(args) + '\\n');",
    "    return { status: 0, signal: null, stdout: '', stderr: '', pid: 0, output: [null, '', ''] };",
    '  }',
    '  return real.apply(this, arguments);',
    '};',
  ].join('\n'));
  const bin = stubGh(dir, [{ name: 'build', state: 'PENDING', bucket: 'pending' }], 8);
  run(null, null, ['--timeout', '1', '--interval', '1'], {
    dir, bin, env: { SYNC_ARGS_LOG: log, NODE_OPTIONS: `--require=${preload}` },
  });
  return fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
}

test('--scope and --parked are forwarded from the published front', () => {
  const recorded = recordedSyncArgs(ciOnly({ scope_by_run: ['T-01-01'], parked_by_run: ['T-01-09'] }));
  assert.ok(recorded.length > 0, 'the unbound refresh ran');
  for (const args of recorded) {
    assert.equal(args[args.indexOf('--scope') + 1], 'T-01-01');
    assert.equal(args[args.indexOf('--parked') + 1], 'T-01-09');
  }
});

test('without scope_by_run no --scope is forwarded', () => {
  const recorded = recordedSyncArgs(ciOnly({ parked_by_run: ['T-01-09'] }));
  assert.ok(recorded.length > 0, 'the unbound refresh ran');
  for (const args of recorded) assert.ok(!args.includes('--scope'));
});

done();
