'use strict';

// The `gate_status:` trailer gained a second key — `degenerate-green=clean|<n>`,
// the detector's report — and the whole point of the change is that NOTHING
// merges differently because of it.
//
// That compatibility holds BY CONSTRUCTION: the trailer reader takes the last
// line matching `^gate_status:` and splits it on commas into key=value parts, so
// an unknown part is simply another entry in the map and the merge gate only
// ever asks for `arch-review`. A compatibility that holds by construction is the
// kind nobody notices breaking — which is exactly why it is pinned here rather
// than asserted in a comment. This repository's standing lesson is that prose
// rules get skipped and mechanical gates hold; "reporting only" written above a
// function is the claim, not the guarantee.
//
// The decisive assertion is EQUIVALENCE, not "does not throw": the verdict
// computed from a body carrying the new key must EQUAL the verdict from a body
// without it. Two properties keep that from being vacuous:
//
//   1. Every equivalence test first asserts that the BASELINE actually reaches
//      the verdict under test (`would_merge`, `action: 'merge'`). Two runs that
//      both refuse for the same unrelated reason — a stub that answered wrongly,
//      say — are deep-equal too, and would pass an unguarded comparison while
//      comparing nothing.
//   2. A negative control drives the same comparison to `notDeepStrictEqual`
//      with a body the gate must refuse. If the comparison could not tell two
//      different verdicts apart, that control fails.
//
// `gh` is stubbed: this is about our parsing and our verdicts, not about GitHub.
// The merge path is driven with `--dry-run --json`, which returns the verdict
// object the guard would have acted on without touching a real PR.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));

const trailerReader = require('../../plugins/delivery-pipeline/scripts/gate-trailer.cjs');
const SENTINEL = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'sentinel.cjs');

const W = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-trailer-'));
process.on('exit', () => { try { fs.rmSync(W, { recursive: true, force: true }); } catch { /* best effort */ } });

// ── a stub gh that answers exactly the calls the merge gate and duty make ────
// The PR view is served from a FILE whose path arrives by environment variable,
// never interpolated into the stub as text: a PR body is multi-line by
// definition, and hand-escaping one into JSON inside a shell heredoc breaks
// silently — which would corrupt the very input under test.
const BIN = path.join(W, 'bin');
fs.mkdirSync(BIN, { recursive: true });
const GH = path.join(BIN, 'gh');
fs.writeFileSync(GH, [
  '#!/usr/bin/env bash',
  'argv="$*"',
  'case "$argv" in',
  '  "repo view "*"--json defaultBranchRef"*) echo "main" ;;',
  // reviewers.cjs resolves the repo slug before it can read any thread.
  '  "repo view --json owner,name"*) echo \'{"owner":{"login":"acme"},"name":"demo"}\' ;;',
  // The review threads: served from a FILE when one is named, so the writer's
  // refusal case can hand it a real unresolved thread, and the empty answer
  // otherwise (which is what every merge-gate case here needs).
  '  "api graphql"*)',
  '    if [ -n "${SHIPYARD_TRAILER_THREADS:-}" ]; then cat "$SHIPYARD_TRAILER_THREADS";',
  '    else echo \'{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}}\'; fi ;;',
  '  "api repos/"*"/commits/"*"/statuses"*)',
  '    sha="${argv#*commits/}"; sha="${sha%%/*}"',
  '    if [ -n "${SHIPYARD_TRAILER_STATUSES:-}" ] && [ -f "$SHIPYARD_TRAILER_STATUSES/$sha.json" ]; then cat "$SHIPYARD_TRAILER_STATUSES/$sha.json"; else echo "[]"; fi ;;',
  '  "api repos/"*"/statuses/"*)',
  '    if [ -n "${SHIPYARD_TRAILER_CARRY_CWD:-}" ]; then pwd > "$SHIPYARD_TRAILER_CARRY_CWD"; fi',
  '    sha="${2#*statuses/}"; st=""; ctx=""; desc=""; prev=""',
  '    for a in "$@"; do',
  '      if [ "$prev" = "-f" ]; then case "$a" in state=*) st="${a#state=}" ;; context=*) ctx="${a#context=}" ;; description=*) desc="${a#description=}" ;; esac; fi',
  '      prev="$a"',
  '    done',
  '    mkdir -p "$SHIPYARD_TRAILER_STATUSES"',
  '    printf \'[{"context":"%s","state":"%s","description":"%s"}]\' "$ctx" "$st" "$desc" > "$SHIPYARD_TRAILER_STATUSES/$sha.json"',
  '    echo "$sha" >> "$SHIPYARD_TRAILER_STATUSES/posted.log"',
  '    echo \'{"state":"success"}\' ;;',
  // The writer's own view is matched by its FIELD LIST, not by the absence of
  // `--repo`: with `--repo acme/demo` its argv starts `pr view 9 --repo` too, the
  // same prefix as the reviewers.cjs call below, and the first matching case wins.
  // No other stubbed call asks for `body,headRefOid`.
  // `carry` runs both `gh` calls with `cwd: <worktree>` — recorded here (only
  // when a carry test asks for it via SHIPYARD_TRAILER_CARRY_CWD) so a test can
  // assert the process actually ran there rather than in whatever directory the
  // test runner itself started from.
  '  *"--json body,headRefOid"*)',
  '    if [ -n "${SHIPYARD_TRAILER_CARRY_CWD:-}" ]; then pwd > "$SHIPYARD_TRAILER_CARRY_CWD"; fi',
  '    cat "$SHIPYARD_TRAILER_PRVIEW" ;;',
  '  *"--json number,state,headRefName,headRefOid,baseRefName,baseRefOid"*) cat "$SHIPYARD_TRAILER_PRVIEW" ;;',
  // reviewers.cjs asks for the review DECISION with an explicit --repo, which is
  // a different argv shape from the body read below. Unanswered it merely warns
  // (the call is tolerated), but then every writer case would run with a stub
  // printing errors, and a real refusal would be indistinguishable from noise.
  '  "pr view 9 --repo"*) echo \'{"reviewDecision":null}\' ;;',
  // The merge gate re-reads the PR from live GitHub by design — this IS the body
  // under test. The writer reads the same call for `body,headRefOid`.
  '  "pr view 9 --json"*) cat "$SHIPYARD_TRAILER_PRVIEW" ;;',
  // The writer's only mutation. The body is captured to a file rather than
  // echoed, because it is multi-line by definition: asserting on it through the
  // stub's stdout would depend on shell quoting, which is the thing that made
  // hand-assembling this trailer unreliable in the first place.
  '  "pr edit 9"*)',
  '    if [ -n "${SHIPYARD_TRAILER_CARRY_CWD:-}" ]; then pwd > "$SHIPYARD_TRAILER_CARRY_CWD"; fi',
  '    prev=""',
  '    for a in "$@"; do',
  '      if [ "$prev" = "--body" ]; then printf \'%s\' "$a" > "$SHIPYARD_TRAILER_EDIT"; fi',
  '      prev="$a"',
  '    done',
  '    echo "https://example/pr/9" ;;',
  // gh returns its own `bucket` beside `state`, and check-state.cjs reads the
  // bucket: a row without one is PENDING, so a bucket-less stub would have the
  // gate refuse "1 check(s) still running" and none of the trailer cases below
  // would ever reach the trailer.
  '  "pr checks 9"*) echo \'[{"name":"build","state":"SUCCESS","bucket":"pass"}]\' ;;',
  // behindBy(): head...base, zero means the base has not moved.
  '  "api repos/{owner}/{repo}/compare/"*) echo 0 ;;',
  '  *) echo "stub gh: unhandled call: $argv" >&2; exit 1 ;;',
  'esac',
  '',
].join('\n'));
fs.chmodSync(GH, 0o755);

const PRVIEW = path.join(W, 'pr-view.json');

const GREEN_STATE = {
  status: 'pr-open',
  pr: 9,
  draft: false,
  checks: { total: 1, failing: 0, pending: 0, none_reported: false },
  merge_scope: 'stacked',
  pr_base: 'epic/01-x',
  epic: 'epic/01-x',
  branch: 'ticket/T-01-01-x',
};

function project(gate) {
  const root = fs.mkdtempSync(path.join(W, 'proj-'));
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({
    epics: { 1: { branch: 'epic/01-x', repos: [null] } },
    tickets: {
      'T-01-01': {
        phase: '1', epic: 'epic/01-x', branch: 'ticket/T-01-01-x',
        title: 'root', depends_on: [], risk: 'low',
      },
    },
  }));
  fs.writeFileSync(
    path.join(graph, 'delivery-state.json'),
    JSON.stringify({ 'T-01-01': gate === undefined ? { ...GREEN_STATE } : { ...GREEN_STATE, gate } })
  );
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ pipeline: {} }));
  return root;
}

function run(root, args) {
  const r = spawnSync(process.execPath, [SENTINEL, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH}`, SHIPYARD_TRAILER_PRVIEW: PRVIEW },
  });
  assert.strictEqual(r.status, 0, `sentinel ${args.join(' ')} exited ${r.status}\n${r.stderr}`);
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    throw new Error(`sentinel ${args.join(' ')} printed unparseable JSON (${e.message})\n${r.stdout}\n${r.stderr}`);
  }
}

// The merge verdict the guard would have acted on, for one PR body.
function mergeVerdict(body) {
  fs.writeFileSync(PRVIEW, JSON.stringify({
    number: 9,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'epic/01-x',
    headRefName: 'ticket/T-01-01-x',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    body,
  }));
  return run(project({ 'arch-review': 'conform' }), ['merge', 'T-01-01', '--dry-run', '--json']).results[0];
}

// `gate` is the PARSED trailer, so it legitimately differs between the two body
// forms — it is the thing being added. The VERDICT is everything else: whether
// the PR would land, and every refusal reason. That is what must be identical.
const verdictOf = (r) => { const { gate, ...rest } = r; return rest; };

const PREAMBLE = 'Ticket: T-01-01\n\nProblem: the trailer grew a key.\n\n';
const BARE = `${PREAMBLE}gate_status: arch-review=conform, drift-check=fresh, checks=green`;
const FINDINGS = `${PREAMBLE}gate_status: arch-review=conform, drift-check=fresh, degenerate-green=3, checks=green`;
const CLEAN = `${PREAMBLE}gate_status: arch-review=conform, drift-check=fresh, degenerate-green=clean, checks=green`;
// An extra part with no `=` at all — the shape a hand-written trailer produces.
const MALFORMED = `${PREAMBLE}gate_status: arch-review=conform, drift-check=fresh, degenerate-green, checks=green`;
const VIOLATION = `${PREAMBLE}gate_status: arch-review=violation, drift-check=fresh, degenerate-green=3, checks=green`;
// The key appended as its OWN trailer line instead of into the existing one.
const SECOND_LINE = `${BARE}\n\ngate_status: degenerate-green=3`;

suite('the merge gate: the degenerate-green key changes no verdict');

test('baseline — a conform trailer with no extra key would merge', () => {
  const bare = mergeVerdict(BARE);
  // Anti-vacuity for every equivalence test below: if the baseline does not
  // actually reach `would_merge`, two identical refusals would compare equal and
  // the comparison would be measuring nothing.
  assert.deepStrictEqual(bare.blockers, [], 'the baseline must not be refused');
  assert.strictEqual(bare.would_merge, true, 'the baseline must reach the merge verdict');
  assert.strictEqual(bare.architecture.status, 'skipped-by-target');
});

test('degenerate-green=<n> yields exactly the verdict of a body without it', () => {
  const bare = mergeVerdict(BARE);
  const withFindings = mergeVerdict(FINDINGS);
  assert.strictEqual(bare.would_merge, true, 'baseline must reach the verdict being compared');
  assert.deepStrictEqual(
    verdictOf(withFindings), verdictOf(bare),
    'reported findings must not change what the guard does'
  );
  assert.strictEqual(withFindings.architecture.status, 'skipped-by-target');
  assert.strictEqual(trailerReader.parseGate(FINDINGS)['degenerate-green'], '3');
});

test('degenerate-green=clean yields exactly the same verdict too', () => {
  const bare = mergeVerdict(BARE);
  const clean = mergeVerdict(CLEAN);
  assert.strictEqual(bare.would_merge, true, 'baseline must reach the verdict being compared');
  assert.deepStrictEqual(verdictOf(clean), verdictOf(bare), 'a clean report must not change the verdict either');
  assert.strictEqual(trailerReader.parseGate(CLEAN)['degenerate-green'], 'clean');
});

test('a malformed extra part is skipped and arch-review still reads conform', () => {
  const bare = mergeVerdict(BARE);
  const malformed = mergeVerdict(MALFORMED);
  assert.strictEqual(bare.would_merge, true, 'baseline must reach the verdict being compared');
  assert.deepStrictEqual(verdictOf(malformed), verdictOf(bare), 'a malformed extra part must not break the merge');
  assert.strictEqual(trailerReader.parseGate(MALFORMED)['arch-review'], 'conform');
  assert.ok(
    !('degenerate-green' in trailerReader.parseGate(MALFORMED)),
    'a part with no `=` is dropped, not recorded with an empty value'
  );
});

test('a genuine architecture violation remains history and cannot block an epic ticket', () => {
  const bare = mergeVerdict(BARE), violation = mergeVerdict(VIOLATION);
  assert.strictEqual(violation.would_merge, true);
  assert.deepStrictEqual(verdictOf(violation), verdictOf(bare));
  assert.equal(trailerReader.parseGate(VIOLATION)['arch-review'], 'violation');
});

test('a second historical trailer cannot add an architecture gate to an epic target', () => {
  const second = mergeVerdict(SECOND_LINE);
  assert.strictEqual(second.would_merge, true);
  assert.strictEqual(second.architecture.status, 'skipped-by-target');
});

suite('duty: the same key changes no action either');

test('baseline — a conform gate is a merge, with or without the extra key', () => {
  const bare = run(project({ 'arch-review': 'conform', 'drift-check': 'fresh' }), ['duty', '--json']);
  const withFindings = run(
    project({ 'arch-review': 'conform', 'drift-check': 'fresh', 'degenerate-green': '3' }),
    ['duty', '--json']
  );
  assert.strictEqual(bare.items[0].action, 'merge', 'baseline must reach the action being compared');
  assert.deepStrictEqual(withFindings, bare, 'the extra key must not change any duty');
});

test('negative control — duty DOES change when the architecture verdict does', () => {
  const bare = run(project({ 'arch-review': 'conform', 'drift-check': 'fresh' }), ['duty', '--json']);
  const violation = run(
    project({ 'arch-review': 'violation', 'drift-check': 'fresh', 'degenerate-green': '0' }),
    ['duty', '--json']
  );
  assert.strictEqual(violation.items[0].action, 'merge');
  assert.deepStrictEqual(violation, bare);
});

// ═══════════════════════════════════════════════════════════════════════════
// A CONFORM VERDICT IS BOUND TO THE HEAD IT JUDGED
//
// Everything above pins that an EXTRA key changes no verdict. `head=` is the one
// key that must: it says which diff arch-review actually judged. The sequence
// that costs the most is ordinary — verdict → undraft → a bot review lands on
// the now-undrafted PR → review-fix pushes → CI goes green again — and the
// untouched trailer would otherwise still read `conform` for code that is no
// longer on the branch. It happened on PR #31 and twice after it, and the guards
// were stripping the trailer BY HAND to force a re-review.
//
// The reader is exercised directly here (it is pure), and the three consumers
// through their own fixtures in sentinel.test.cjs / front.test.cjs.
// ═══════════════════════════════════════════════════════════════════════════

const TRAILER = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'gate-trailer.cjs');
const { USAGE, parseGate, gateKind, gateConform, gateWhy } = require(TRAILER);

const SHA_A = 'abc123abc123abc123abc123abc123abc123abcd';
const SHA_B = 'def456def456def456def456def456def456defa';

suite('the trailer reader: head= is a key like any other, and a bound verdict');

test('parseGate reads head= out of the line', () => {
  assert.deepStrictEqual(
    parseGate('gate_status: arch-review=conform, head=abc123'),
    { 'arch-review': 'conform', head: 'abc123' }
  );
});

test('the LAST gate_status line still wins, head and all', () => {
  // The property the whole file exists to protect, now over two heads: a
  // re-verdict appends, so the newest line is the current one.
  const body = [
    'gate_status: arch-review=conform, head=aaaaaaa',
    '',
    'gate_status: arch-review=conform, head=bbbbbbb',
  ].join('\n');
  assert.strictEqual(parseGate(body).head, 'bbbbbbb');
  // …and an unknown key still passes through untouched beside it.
  assert.strictEqual(
    parseGate('gate_status: arch-review=conform, someday=42, head=abc123').someday,
    '42'
  );
});

test('gateKind separates the four states, and only one of them is conform', () => {
  const conformTrailer = (head) => ({ 'arch-review': 'conform', ...(head ? { head } : {}) });
  // Same head: the ordinary path.
  assert.strictEqual(gateKind(conformTrailer(SHA_A), SHA_A), 'conform');
  // Different head: the verdict is about code that is not on the branch.
  assert.strictEqual(gateKind(conformTrailer(SHA_A), SHA_B), 'stale');
  // Neither side knows a head — a trailer from the previous release on a board
  // synced by it. Nothing to compare, so the verdict stands. This is the only
  // direction compatibility runs in, and the case that must not regress a board
  // mid-upgrade.
  assert.strictEqual(gateKind(conformTrailer(null), null), 'conform');
  // The board KNOWS the head and the trailer does not: fail-closed, because
  // nothing can say which diff was judged.
  assert.strictEqual(gateKind(conformTrailer(null), SHA_B), 'unbound');
  // No verdict at all, with or without a head on the board.
  assert.strictEqual(gateKind(null, SHA_B), 'unrecorded');
  assert.strictEqual(gateKind({ 'arch-review': 'violation', head: SHA_B }, SHA_B), 'unrecorded');
  // An empty head string is an absent head — gh omits the field, a stub prints
  // "", a hand-written trailer says `head=`, and all three mean the same thing.
  assert.strictEqual(gateKind(conformTrailer(SHA_A), ''), 'stale');
  assert.strictEqual(gateKind({ 'arch-review': 'conform', head: '' }, ''), 'conform');
  // gateConform is exactly "kind === conform", which is what the three readers
  // call. Asserted, not assumed: they must not be able to drift apart.
  for (const [gate, head] of [[conformTrailer(SHA_A), SHA_A], [conformTrailer(SHA_A), SHA_B],
    [conformTrailer(null), null], [conformTrailer(null), SHA_B], [null, SHA_B]]) {
    assert.strictEqual(gateConform(gate, head), gateKind(gate, head) === 'conform');
  }
});

test('a short-sha trailer counts as stale rather than being prefix-matched', () => {
  // Fail-CLOSED on the one gate that decides what lands: tolerance would let a
  // 7-char coincidence pass. It costs one re-review and self-heals the moment
  // the writer records the full oid.
  assert.strictEqual(gateKind({ 'arch-review': 'conform', head: SHA_A.slice(0, 7) }, SHA_A), 'stale');
});

test('gateWhy names BOTH SHAs for a stale verdict, and no remedy', () => {
  // Both, or the remedy ("re-judge this head") is a guess — and "no conform
  // trailer" would be a lie about a body that visibly carries one. The remedy is
  // the caller's to add: the board says what is owed, the guard says why it
  // refuses, and gateWhy must not force one file's words on the other.
  const why = gateWhy({ 'arch-review': 'conform', head: SHA_A }, SHA_B);
  assert.ok(why.includes('abc123a'), why);
  assert.ok(why.includes('def456d'), why);
  assert.strictEqual(gateWhy({ 'arch-review': 'conform', head: SHA_A }, SHA_A), null, 'conform has no why');
});

test('gateWhy says a headless trailer predates head binding', () => {
  const why = gateWhy({ 'arch-review': 'conform' }, SHA_B);
  assert.ok(/predates head binding/.test(why), why);
  // The unrecorded phrase is the one three existing messages embed verbatim, so
  // it must keep naming the trailer the agent is supposed to look for.
  assert.ok(gateWhy(null, null).includes('arch-review=conform'), gateWhy(null, null));
});

suite('gate-trailer write: one line, bound to the live head, never over a thread');

const EDIT = path.join(W, 'edited-body.txt');
const THREADS = path.join(W, 'threads.json');

// One unresolved thread in the shape reviewers.cjs actually counts (`isResolved:
// false`, one comment) — a payload it cannot walk would refuse for the wrong
// reason and the test would pass while measuring nothing.
const oneOpenThread = JSON.stringify({
  data: { repository: { pullRequest: { reviewThreads: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [{
      id: 'T_kw1', isResolved: false, isOutdated: false, path: 'a.js', line: 1,
      comments: { totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ author: { login: 'coderabbitai' }, body: 'nit', url: 'https://example/1' }] },
    }],
  } } } },
});

const { gateFromStatus, readGate } = require(TRAILER);

function postedIn(dir) {
  const log = path.join(dir, 'posted.log');
  const shas = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const posted = shas.map((sha) => ({ sha, ...JSON.parse(fs.readFileSync(path.join(dir, `${sha}.json`), 'utf8'))[0] }));
  const last = posted[posted.length - 1];
  return {
    posted,
    description: last ? last.description : null,
    gate: last ? gateFromStatus(last, last.sha) : null,
  };
}

function writeTrailer({ body, headRefOid, threads, args } = {}) {
  fs.writeFileSync(PRVIEW, JSON.stringify({ number: 9, state: 'OPEN', headRefName: 'ticket/T-01-01-x', baseRefName: 'epic/01-x', baseRefOid: SHA_B, body: body === undefined ? 'Ticket: T-01-01\n' : body, ...(headRefOid === null ? {} : { headRefOid: headRefOid || SHA_A }) }));
  try { fs.unlinkSync(EDIT); } catch { /* not written yet */ }
  const statuses = fs.mkdtempSync(path.join(W, 'statuses-'));
  const env = { ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH}`, SHIPYARD_TRAILER_PRVIEW: PRVIEW, SHIPYARD_TRAILER_EDIT: EDIT, SHIPYARD_TRAILER_STATUSES: statuses };
  if (threads) { fs.writeFileSync(THREADS, threads); env.SHIPYARD_TRAILER_THREADS = THREADS; }
  const r = spawnSync(process.execPath, [TRAILER, ...(args || ['write', '9', '--arch-review', 'conform', '--drift-check', 'fresh', '--degenerate-green', 'clean'])], { encoding: 'utf8', env });
  return { ...r, edited: fs.existsSync(EDIT) ? fs.readFileSync(EDIT, 'utf8') : null, ...postedIn(statuses) };
}

test('write skips an epic target without publishing conform or removing retained history', () => {
  const r = writeTrailer({body: `Ticket: T-01-01\ngate_status: arch-review=violation, head=${SHA_B}`});
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

suite('readGate: the merge-gate status first, the body trailer only as a legacy fallback');

function withStatuses(map, fn) {
  const dir = fs.mkdtempSync(path.join(W, 'read-'));
  for (const [sha, rows] of Object.entries(map)) fs.writeFileSync(path.join(dir, `${sha}.json`), JSON.stringify(rows));
  const saved = { PATH: process.env.PATH, S: process.env.SHIPYARD_TRAILER_STATUSES };
  process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH}`;
  process.env.SHIPYARD_TRAILER_STATUSES = dir;
  try { return fn(); } finally {
    process.env.PATH = saved.PATH;
    if (saved.S === undefined) delete process.env.SHIPYARD_TRAILER_STATUSES; else process.env.SHIPYARD_TRAILER_STATUSES = saved.S;
  }
}

const conformStatus = { context: 'merge-gate', state: 'success', description: 'arch-review=conform, drift-check=fresh' };
const legacyBody = (head) => `${PREAMBLE}gate_status: arch-review=conform, head=${head}`;

test('a status wins over a body trailer', () => {
  withStatuses({ [SHA_A]: [{ context: 'merge-gate', state: 'failure', description: 'arch-review=violation' }] }, () => {
    const gate = readGate({ sha: SHA_A, body: legacyBody(SHA_A) });
    assert.strictEqual(gateConform(gate, SHA_A), false, JSON.stringify(gate));
  });
  withStatuses({ [SHA_A]: [conformStatus] }, () => {
    const gate = readGate({ sha: SHA_A, body: legacyBody(SHA_B) });
    assert.strictEqual(gateConform(gate, SHA_A), true, JSON.stringify(gate));
    assert.strictEqual(gate['drift-check'], 'fresh');
  });
});

test('the newest merge-gate status wins and other contexts are ignored', () => {
  withStatuses({ [SHA_A]: [{ context: 'ci/other', state: 'success', description: 'arch-review=conform' },
    conformStatus, { context: 'merge-gate', state: 'failure', description: 'arch-review=violation' }] }, () => {
    assert.strictEqual(gateConform(readGate({ sha: SHA_A, body: '' }), SHA_A), true);
  });
});

test('without any status the legacy body trailer is honoured, bound to its head', () => {
  withStatuses({}, () => {
    assert.strictEqual(gateConform(readGate({ sha: SHA_A, body: legacyBody(SHA_A) }), SHA_A), true);
    assert.strictEqual(gateConform(readGate({ sha: SHA_A, body: legacyBody(SHA_B) }), SHA_A), false);
    assert.strictEqual(readGate({ sha: SHA_A, body: 'no trailer' }), null);
  });
});

test('a status on a stale sha is not a verdict for the live head', () => {
  withStatuses({ [SHA_B]: [conformStatus] }, () => {
    assert.strictEqual(gateConform(readGate({ sha: SHA_A, body: '' }), SHA_A), false);
    assert.strictEqual(gateConform(readGate({ sha: SHA_B, body: '' }), SHA_A), false);
  });
});

test('a skipped target publishes nothing even when feedback is open', () => {
  const r = writeTrailer({ threads: oneOpenThread });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

test('a PR reporting no head refuses too, rather than writing a headless trailer', () => {
  // Otherwise the writer would manufacture the exact legacy shape the readers
  // now fail closed on, and the next reader would call it `unbound`.
  const r = writeTrailer({ headRefOid: null });
  assert.notStrictEqual(r.status, 0, `expected a refusal, got exit 0:\n${r.stdout}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/headRefOid/.test(r.stderr), r.stderr);
});

test('a skipped target does not query review threads for an architecture write', () => {
  const r = writeTrailer({ threads: 'not json at all' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

test('a missing required flag is a usage error, not a trailer with holes in it', () => {
  const r = writeTrailer({ args: ['write', '9', '--arch-review', 'conform'] });
  assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/--drift-check/.test(r.stderr), r.stderr);
});

suite('the command docs call the writer instead of assembling a trailer by hand');

// The docs are the delivery channel for anything a dispatched agent does, so a
// doc still showing `gh pr edit --body "…gate_status…"` keeps producing exactly
// the trailer this ticket exists to stop: one with no head, and sometimes two of
// them. Pinned against the script's own USAGE rather than a copy of it.
const DOCS = [
  path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'commands', 'deliver.md'),
  path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'references', 'pr-sentinel.md'),
];
const REQUIRED_FLAGS = ['--arch-review', '--drift-check', '--degenerate-green'];

// `--repo` is OPTIONAL to the script and mandatory in practice, which is why it
// needs a pin of its own rather than a row in REQUIRED_FLAGS: the writer resolves
// the repository from the cwd when it is absent, so a snippet that omits it
// teaches an agent standing anywhere else to write the verdict onto a
// same-numbered PR next door. The refusal round 1 added catches a MISSPELT
// `--repo`; nothing can catch an omitted one, so the only defence is that every
// doc showing the invocation shows the qualifier. `deliver.md` and the script's
// USAGE carried it and `pr-sentinel.md` did not — the three texts disagreeing
// about the one flag that decides WHICH repository is written to.
//
// `--base-tree` is optional in exactly the same sense and for the same reason.
// The writer accepts a trailer without it so an older body keeps reading as it
// always did, but `gate-trailer.cjs carry` refuses to carry a verdict that
// records no base tree — absent proof is not proof — so a documented invocation
// that omits the flag makes the whole carry unreachable: every trailer the
// conveyor writes is uncarryable, and the ~150k-token re-judgement D2 exists to
// avoid is bought again on every base move. The writer's forty-hex refusal
// catches a MALFORMED value; nothing can catch an omitted flag, so the only
// defence is again that every doc showing the invocation shows it. `--base-tree`
// went into the script's USAGE without a row here, and this list stopping one
// short is why both docs shipped without it and the suite stayed green.
const OPTIONAL_FLAGS = ['--repo', '--base-tree'];

test('both docs name every optional flag the invocation is inert without', () => {
  for (const f of OPTIONAL_FLAGS) {
    assert.ok(USAGE.includes(f), `the script's USAGE no longer names ${f} — update OPTIONAL_FLAGS and the docs together`);
  }
  for (const doc of DOCS) {
    const text = fs.readFileSync(doc, 'utf8');
    // Inside a gate-trailer invocation, not merely somewhere in the file: every
    // one of these docs mentions `--repo` for other scripts too.
    const calls = text.split('\n').reduce((acc, line, i, all) => {
      if (/gate-trailer\.cjs write/.test(line)) acc.push(all.slice(i, i + 3).join('\n'));
      return acc;
    }, []);
    assert.ok(calls.length > 0, `${path.basename(doc)} does not call the trailer writer`);
    for (const call of calls) {
      for (const f of OPTIONAL_FLAGS) {
        assert.ok(call.includes(f), `${path.basename(doc)} invokes gate-trailer.cjs write without ${f}:\n${call}`);
      }
    }
  }
});

test('both docs invoke gate-trailer.cjs write with every flag the script requires', () => {
  for (const f of REQUIRED_FLAGS) {
    assert.ok(USAGE.includes(f), `the script's USAGE no longer names ${f} — update REQUIRED_FLAGS and the docs together`);
  }
  for (const doc of DOCS) {
    const text = fs.readFileSync(doc, 'utf8');
    assert.ok(/gate-trailer\.cjs write/.test(text), `${path.basename(doc)} does not call the trailer writer`);
    for (const f of REQUIRED_FLAGS) {
      assert.ok(text.includes(f), `${path.basename(doc)} omits ${f}`);
    }
  }
});

test('neither doc hand-writes a gate_status: line into a gh pr edit body', () => {
  for (const doc of DOCS) {
    const lines = fs.readFileSync(doc, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/gh pr edit/.test(line)) return;
      const window = lines.slice(i, i + 4);
      const hand = window.findIndex((l) => /gate_status:/.test(l));
      assert.strictEqual(
        hand, -1,
        `${path.basename(doc)}:${i + 1} still assembles a trailer by hand:\n${window.join('\n')}`
      );
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// THE WRITER ACCEPTS ONLY WHAT ITS USAGE NAMES
//
// This script is THE single writer of the merge gate, and its argv parsing used
// to check only that a flag was present with a value not itself starting with
// `--`. So `--arch-review confrom --drift-check freshh --checks red` exited 0 and
// wrote all three into the trailer verbatim, and `--rep acme/other` left `--repo`
// unset and recorded the verdict against whatever repository the cwd resolved to.
//
// The severity is NOT a hole in the merge gate: `gateKind` compares
// `arch-review` against `conform` case-insensitively, so a typo reads as
// `unrecorded` and costs an extra arch-review — the fail-CLOSED direction. What
// it was is a single writer whose contract lived in its USAGE string instead of
// in its code, which is this repository's standing defect class. So the
// vocabulary is now enforced, at exit 2 (a usage error) and before any `gh` call.
//
// The two directions are tested together on purpose: a writer stricter than the
// readers would refuse a trailer the gate accepts, and a writer looser than its
// own docs is where this started.
// ═══════════════════════════════════════════════════════════════════════════

suite('gate-trailer write: the vocabulary its USAGE names, and nothing else');

// The three required flags, as a baseline the cases below override one key of.
const REQUIRED = { 'arch-review': 'conform', 'drift-check': 'fresh', 'degenerate-green': 'clean' };
const argsWith = (over = {}, extra = []) => {
  const out = ['write', '9'];
  for (const [k, v] of Object.entries({ ...REQUIRED, ...over })) out.push(`--${k}`, v);
  return out.concat(extra);
};

// REFUSED. Each row is a value (or an argument) the USAGE does not name.
for (const [what, over, extra, expected] of [
  // A typo in any of the four keys.
  ['a misspelt conform verdict', { 'arch-review': 'confrom' }, [], /--arch-review/],
  ['a misspelt drift verdict', { 'drift-check': 'freshh' }, [], /--drift-check/],
  ['a misspelt degenerate-green report', { 'degenerate-green': 'cleen' }, [], /--degenerate-green/],
  ['a misspelt check state', {}, ['--checks', 'greeen'], /--checks/],
  // A verdict that is real but must never be written: `violation` and
  // `adr-outdated` END the action (pr-sentinel.md / deliver.md) — the fixer
  // pushes or the ticket is escalated, and no trailer is written at all. So the
  // refusal is a documented rule, not only a typo guard.
  ['the violation verdict, which ends the action instead', { 'arch-review': 'violation' }, [], /violation|conform/],
  ['the adr-outdated verdict, which escalates instead', { 'arch-review': 'adr-outdated' }, [], /conform/],
  // `drifted` never reaches a PR: a drifted ticket is PARKED by drift-record
  // before it is executed, so it has no branch, no PR and no verdict to record.
  ['a drifted verdict, which parks the ticket rather than reaching a PR', { 'drift-check': 'drifted' }, [], /--drift-check/],
  // `--degenerate-green` is closed in SHAPE, not in vocabulary: `counts.total`
  // is any non-negative integer. These are outside the shape.
  ['a negative finding count', { 'degenerate-green': '-1' }, [], /--degenerate-green/],
  ['a fractional finding count', { 'degenerate-green': '3.5' }, [], /--degenerate-green/],
  ['a check state other than green, on a trailer only written for a green PR', {}, ['--checks', 'red'], /--checks/],
  // The argument the readers can never notice: a misspelt `--repo` used to be
  // ignored, leaving the repo to be resolved from the cwd — a verdict written
  // onto a same-numbered PR in the wrong repository. Silently misrouting the
  // trailer is worse than a typo inside one.
  ['a misspelt --repo, which used to silently retarget the write', {}, ['--rep', 'acme/other'], /--rep\b/],
  ['a stray positional argument', {}, ['oops'], /oops/],
]) {
  test(`refused: ${what}`, () => {
    const r = writeTrailer({ args: argsWith(over, extra) });
    assert.strictEqual(r.status, 2, `expected a usage refusal (exit 2), got ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.strictEqual(r.edited, null, `the PR body was edited anyway:\n${r.edited}`);
    assert.ok(expected.test(r.stderr), `refusal does not name the offending input: ${r.stderr}`);
    assert.ok(/usage: /.test(r.stderr), `a usage error must print the usage: ${r.stderr}`);
  });
}

// ACCEPTED. Every value the current callers legitimately pass must still write.
// Without these the refusals above could be satisfied by a writer that refuses
// everything, which would take the conveyor down rather than tighten it.
for (const [what, over, extra, expected] of [
  ['the detector reporting a count', { 'degenerate-green': '3' }, [], 'degenerate-green=3'],
  ['a two-digit count', { 'degenerate-green': '12' }, [], 'degenerate-green=12'],
  ['zero findings written as a number rather than `clean`', { 'degenerate-green': '0' }, [], 'degenerate-green=0'],
  ['the detector having exited 2', { 'degenerate-green': 'skipped' }, [], 'degenerate-green=skipped'],
  ['drift-check not having run for this ticket', { 'drift-check': 'skipped' }, [], 'drift-check=skipped'],
  ['--checks green stated explicitly', {}, ['--checks', 'green'], 'checks=green'],
  ['--checks omitted, which defaults to green', {}, [], 'checks=green'],
  // The sentinel passes `--repo` on every call (without it a cross-repo ticket
  // resolves to the wrong repository), so the argument scan must not eat it.
  ['--repo, which the sentinel passes on every call', {}, ['--repo', 'acme/demo'], 'arch-review=conform'],
]) {
  test(`accepted: ${what}`, () => {
    const r = writeTrailer({ args: argsWith(over, extra) });
    assert.strictEqual(r.status, 0, `expected the write to succeed\n${r.stdout}\n${r.stderr}`);
    assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
    assert.deepStrictEqual(r.posted, []);
    assert.strictEqual(r.edited, null);
  });
}

test('the writer accepts exactly the casing the readers do, and no other', () => {
  // `gateKind` lowercases before comparing, so `CONFORM` IS a conform verdict to
  // all three readers. A writer that refused it would be stricter than the gate
  // it writes for; one that accepted `confrom` would be looser than its own docs.
  const r = writeTrailer({ args: argsWith({ 'arch-review': 'CONFORM', 'drift-check': 'Skipped' }) });
  assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
});

test('a rejected value is refused BEFORE the PR is read, not after', () => {
  // A usage error must cost no network round trip and must never be discovered
  // between reading the body and writing it back. With no PR view file present
  // at all, the stub would fail loudly on any `gh pr view`; the refusal must
  // still be the vocabulary one.
  const r = spawnSync(process.execPath, [TRAILER, ...argsWith({ 'arch-review': 'confrom' })], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH}`, SHIPYARD_TRAILER_PRVIEW: path.join(W, 'does-not-exist.json') },
  });
  assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.ok(/--arch-review/.test(r.stderr), r.stderr);
  assert.ok(!/gh pr view/.test(r.stderr), `the PR was read before the argv was checked: ${r.stderr}`);
});

// ════════════════════════════════════════════════════════════════════════════
// AN ARGUMENT GIVEN TWICE IS REFUSED, NOT SILENTLY HALVED
//
// The suite above pins that the writer refuses a value its USAGE does not name.
// It did that by looking each flag up with `argv.indexOf()`, which takes the
// FIRST occurrence — so a DUPLICATE was accepted at exit 0 and the later value
// dropped without a word. `--checks green --checks red` wrote `checks=green`;
// `--arch-review conform --arch-review violation` wrote `conform`.
//
// For the three value-checked keys that is fail-SAFE (the surviving value is the
// validated one) and merely contradicts the principle the file had just
// established. For `--repo` it is not safe at all: nothing validates that value,
// so `--repo a/b --repo c/d` writes the verdict to `a/b`, and a caller whose
// SECOND `--repo` is the intended one — a wrapper appending the qualifier to a
// command that already carries one — records the verdict onto a same-numbered PR
// in another repository. That is the exact defect the unknown-argument refusal
// exists to prevent, reached through a different door, and no reader downstream
// can detect it: the trailer is well-formed, it is just on the wrong PR.
//
// So there is no "harmless duplicate" exception. Deciding harmlessness means
// comparing the two values and guessing which was meant, and refusing to guess
// is the whole posture of this script.
// ════════════════════════════════════════════════════════════════════════════

suite('gate-trailer write: each flag once, and a duplicate is a usage error');

for (const [what, extra, flag] of [
  // The case the reviewer raised, verbatim: the later value is not the one written.
  ['--checks given twice', ['--checks', 'green', '--checks', 'red'], '--checks'],
  // The one that matters most in principle: two opposite architecture verdicts in
  // one invocation exited 0 and recorded the first.
  ['two opposing --arch-review verdicts', ['--arch-review', 'violation'], '--arch-review'],
  // The one that matters most in consequence: an unvalidated value, so the
  // surviving occurrence decides WHICH repository the verdict lands on.
  ['--repo given twice, which silently picks a repository', ['--repo', 'acme/demo', '--repo', 'acme/other'], '--repo'],
  ['--drift-check given twice', ['--drift-check', 'skipped'], '--drift-check'],
  ['--degenerate-green given twice', ['--degenerate-green', 'skipped'], '--degenerate-green'],
  // No harmless-duplicate exception: identical values are refused too, because
  // the alternative is a writer that compares values and guesses.
  ['the same flag twice with the same value', ['--checks', 'green', '--checks', 'green'], '--checks'],
]) {
  test(`refused: ${what}`, () => {
    const r = writeTrailer({ args: argsWith({}, extra) });
    assert.strictEqual(r.status, 2, `expected a usage refusal (exit 2), got ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.strictEqual(r.edited, null, `the PR body was edited anyway:\n${r.edited}`);
    assert.ok(r.stderr.includes(flag), `the refusal does not name ${flag}: ${r.stderr}`);
    // Named as a duplicate, not as an unknown argument: the flag IS one the
    // writer knows, and a reader told "unexpected argument" would go looking for
    // a typo that is not there.
    assert.ok(/more than once|twice|duplicat/i.test(r.stderr), `the refusal does not say it is a duplicate: ${r.stderr}`);
    assert.ok(/usage: /.test(r.stderr), `a usage error must print the usage: ${r.stderr}`);
  });
}

test('a flag whose value is missing names THAT flag, not the next flag\'s value', () => {
  // The parity hazard, as its live symptom. Round 1 scanned for unknown arguments
  // with `for (i = 2; i < argv.length; i += 2)`, a stride that assumes every flag
  // takes exactly one value. It is true of all five today, so the assumption did
  // not admit an invalid trailer — it mis-DIAGNOSED valid-looking input: `--repo`
  // with no value reported `unexpected argument "conform"`, naming the NEXT
  // flag's value, and an agent reading that goes hunting for a typo in the word
  // `conform`. The same stride would refuse legitimate input outright the moment
  // a flag that takes no value is added. Arity now lives in the one loop that
  // consumes it, so a missing value is reported against the flag that is missing
  // it.
  const r = writeTrailer({
    args: ['write', '9', '--repo', '--arch-review', 'conform', '--drift-check', 'fresh', '--degenerate-green', 'clean'],
  });
  assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/--repo needs a value/.test(r.stderr), `the refusal blames the wrong argument: ${r.stderr}`);
  assert.ok(!/"conform"/.test(r.stderr), `the refusal names the next flag's value: ${r.stderr}`);
});

test('the sentinel\'s own invocation, flag for flag, skips an epic target', () => {
  // The refusals above are only safe if the call the conveyor actually makes
  // survives them. This is that call verbatim — the qualifier the guard passes on
  // every gate write, a `skipped` drift verdict (the ordinary case: drift-check
  // runs before execution, not at the gate), a clean detector report, and no
  // `--checks`, which defaults to green. A parser change that refuses this row
  // takes delivery down rather than tightening it. The PR number is the harness's;
  // what is pinned is the flag sequence.
  const r = writeTrailer({
    args: ['write', '9', '--repo', 'serhii-nochevnyi/shipyard',
      '--arch-review', 'conform', '--drift-check', 'skipped', '--degenerate-green', 'clean'],
  });
  assert.strictEqual(r.status, 0, `the guard's own invocation was refused\n${r.stdout}\n${r.stderr}`);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

test('a duplicate is refused BEFORE the PR is read, like every other usage error', () => {
  // Same property the vocabulary suite pins: a usage error must cost no network
  // round trip. With no PR view file present the stub fails loudly on any
  // `gh pr view`, so the refusal must still be the duplicate one.
  const r = spawnSync(process.execPath, [TRAILER, ...argsWith({}, ['--checks', 'green', '--checks', 'red'])], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH}`, SHIPYARD_TRAILER_PRVIEW: path.join(W, 'does-not-exist.json') },
  });
  assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.ok(/--checks/.test(r.stderr), r.stderr);
  assert.ok(!/gh pr view/.test(r.stderr), `the PR was read before the argv was checked: ${r.stderr}`);
});

// ════════════════════════════════════════════════════════════════════════════
// A VERDICT SURVIVES A HEAD MOVE IT PROVABLY COVERS
//
// Binding the verdict to a head (the suites above) made a `base-merge` cost a
// full re-judgement even when it changed nothing at all. Measured on T-25-05:
// the same tree object, the same diff against the new base, and arch-review re-run
// anyway at ~150k tokens — 42% of that ticket's cost.
//
// The exception is a PROOF, not a tolerance, and it is two object identities:
//
//   1. the two heads resolve to the SAME tree, and
//   2. the tree of the NEW merge base equals the `base_tree=` the trailer
//      recorded when the verdict was rendered.
//
// Together they entail that the judged diff and the candidate diff are the same
// diff. Compared as OBJECTS rather than as diffs on purpose: a diff is a
// rendering that depends on rename detection, context size, whitespace and
// `diff.algorithm`, while two shas have no such surface (ADR-006 D2). The
// `base_tree` is recorded as a TREE and never as a branch name, because the old
// base branch gets reaped and a rule that recomputes `mergebase(<old base>, …)`
// dies with it.
//
// The refusals are written first and there are more of them than happy paths: a
// gate that fails OPEN is the failure this verb could introduce, and it would be
// invisible in the happy path.
// ════════════════════════════════════════════════════════════════════════════

const TREE_ZERO = '0000000000000000000000000000000000000000';

const g = (repo, args) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
};

// A REAL repository, because a carry is a claim about tree objects and there is
// no way to hand-build one. Three knobs, one per condition under test:
//
//   move: 'empty-commit'  a new sha over the same tree — the shape a base-merge
//                         that changed nothing produces, and the case a head-SHA
//                         comparison cannot tell from a real push.
//         'content'       the merge brought content: a different tree.
//   base: 'same'          the recorded base tree IS the new merge base's tree.
//         'whitespace'    the recorded tree differs from the new merge base's
//                         tree in trailing whitespace ONLY. Two distinct objects
//                         that `git diff -w` reports as identical — the case an
//                         object comparison and a diff comparison disagree on.
function carryRepo({ move = 'empty-commit', base = 'same' } = {}) {
  const repo = fs.mkdtempSync(path.join(W, 'carry-'));
  g(repo, ['init', '-q']);
  g(repo, ['config', 'user.email', 't@e']);
  g(repo, ['config', 'user.name', 'T']);
  g(repo, ['config', 'commit.gpgsign', 'false']);
  const w =(rel, body) => fs.writeFileSync(path.join(repo, rel), body);

  w('a.txt', 'x\ny\n');
  g(repo, ['add', '.']);
  g(repo, ['commit', '-qm', 'c0']);
  const treeBefore = g(repo, ['rev-parse', 'HEAD^{tree}']);
  if (base === 'whitespace') {
    w('a.txt', 'x \ny\n');
    g(repo, ['commit', '-qam', 'a trailing space and nothing else']);
  }
  g(repo, ['branch', 'base']);

  g(repo, ['checkout', '-qb', 'child']);
  w('child.txt', 'child\n');
  g(repo, ['add', '.']);
  g(repo, ['commit', '-qm', 'child']);
  const from = g(repo, ['rev-parse', 'HEAD']);
  if (move === 'content') {
    w('child.txt', 'child+more\n');
    g(repo, ['commit', '-qam', 'more work, a different tree']);
  } else {
    g(repo, ['commit', '-q', '--allow-empty', '-m', 'a new sha over the same tree']);
  }
  const to = g(repo, ['rev-parse', 'HEAD']);

  return {
    repo,
    from,
    to,
    fromTree: g(repo, ['rev-parse', `${from}^{tree}`]),
    toTree: g(repo, ['rev-parse', `${to}^{tree}`]),
    // What the trailer recorded, and what the merge base is NOW. Equal unless
    // the fixture was asked for a base that moved.
    judgedBaseTree: base === 'whitespace' ? treeBefore : g(repo, ['rev-parse', 'base^{tree}']),
    newBaseTree: g(repo, ['rev-parse', 'base^{tree}']),
  };
}

const conformTrailerFor = (head, baseTree) => `${PREAMBLE}gate_status: arch-review=conform, `
  + `drift-check=fresh, degenerate-green=clean, checks=green`
  + `${baseTree ? `, base_tree=${baseTree}` : ''}, head=${head}`;

// The carry runner. `--worktree` is passed explicitly rather than relying on the
// cwd, because that is how base-merge.cjs calls it (an agent's cwd is its own
// worktree, which may not be the one being merged).
function carry(fixture, { body, headRefOid, baseRefName = 'base', args, from, to, cwdLog, prNumber = 9, statuses } = {}) {
  const statusDir = statuses || fs.mkdtempSync(path.join(W, 'statuses-'));
  fs.writeFileSync(PRVIEW, JSON.stringify({
    number: prNumber,
    baseRefName,
    body: body === undefined ? conformTrailerFor(fixture.from, fixture.judgedBaseTree) : body,
    ...(headRefOid === null ? {} : { headRefOid: headRefOid || fixture.from }),
  }));
  try { fs.unlinkSync(EDIT); } catch { /* not written yet */ }
  const env = {
    ...process.env,
    PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
    SHIPYARD_TRAILER_PRVIEW: PRVIEW,
    SHIPYARD_TRAILER_EDIT: EDIT,
    SHIPYARD_TRAILER_STATUSES: statusDir,
    ...(cwdLog ? { SHIPYARD_TRAILER_CARRY_CWD: cwdLog } : {}),
  };
  fs.rmSync(path.join(statusDir, 'posted.log'), { force: true });
  const r = spawnSync(process.execPath, [TRAILER, ...(args || [
    'carry', 'T-01-01', '--pr', '9',
    '--from', from || fixture.from, '--to', to || fixture.to,
    '--worktree', fixture.repo, '--json',
  ])], { encoding: 'utf8', env });
  const out = { ...r, edited: fs.existsSync(EDIT) ? fs.readFileSync(EDIT, 'utf8') : null, statuses: statusDir, ...postedIn(statusDir) };
  if (r.status !== 0) assert.strictEqual(out.posted.length, 0, `a refused carry posted a status: ${JSON.stringify(out.posted)}`);
  return out;
}

suite('gate-trailer write: base_tree records the base the verdict was rendered against');

test('parseGate reads base_tree, and a trailer without it parses as before', () => {
  const withIt = parseGate(`gate_status: arch-review=conform, base_tree=${SHA_B}, head=${SHA_A}`);
  assert.strictEqual(withIt.base_tree, SHA_B);
  assert.strictEqual(withIt.head, SHA_A);
  const without = parseGate(`gate_status: arch-review=conform, head=${SHA_A}`);
  assert.deepStrictEqual(without, { 'arch-review': 'conform', head: SHA_A });
  assert.ok(!('base_tree' in without), 'no key is invented for a trailer that records none');
  // And the reader is untouched by the new key in both directions.
  assert.strictEqual(gateConform(withIt, SHA_A), true);
  assert.strictEqual(gateKind(withIt, SHA_B), 'stale');
});

test('a skipped target accepts a measured base_tree without publishing a new verdict', () => {
  const r = writeTrailer({
    args: ['write', '9', '--arch-review', 'conform', '--drift-check', 'fresh',
      '--degenerate-green', 'clean', '--base-tree', SHA_B],
  });
  assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

test('a skipped target without base_tree publishes no trailer', () => {
  // The one direction backwards compatibility runs in: the guard's pinned
  // invocation does not pass it yet, and must keep writing a trailer the readers
  // accept. What it must NOT do is invent a base_tree nobody measured.
  const r = writeTrailer();
  assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(JSON.parse(r.stdout).status, 'skipped-by-target');
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

test('an ABBREVIATED base_tree is rejected on write, not silently accepted', () => {
  // A reader cannot lengthen an abbreviation, and the carry compares object
  // identities — a seven-character value would make every comparison false while
  // looking like a recorded proof.
  for (const bad of [SHA_B.slice(0, 7), SHA_B.slice(0, 39), `${SHA_B}0`, 'not-a-tree', '']) {
    const r = writeTrailer({
      args: ['write', '9', '--arch-review', 'conform', '--drift-check', 'fresh',
        '--degenerate-green', 'clean', '--base-tree', bad],
    });
    assert.strictEqual(r.status, 2, `expected a usage refusal for "${bad}", got ${r.status}\n${r.stderr}`);
    assert.strictEqual(r.edited, null, `the PR body was edited anyway:\n${r.edited}`);
    assert.ok(/--base-tree/.test(r.stderr), r.stderr);
    assert.ok(/usage: /.test(r.stderr), r.stderr);
    // Refused for its VALUE, not because the flag is unknown. Without this the
    // whole case passes against a writer that has never heard of --base-tree,
    // which is what it looked like before the flag existed.
    assert.ok(!/unexpected argument/.test(r.stderr), `--base-tree is not accepted at all: ${r.stderr}`);
  }
});

test('--base-tree given twice is a duplicate like every other flag', () => {
  const r = writeTrailer({
    args: ['write', '9', '--arch-review', 'conform', '--drift-check', 'fresh',
      '--degenerate-green', 'clean', '--base-tree', SHA_A, '--base-tree', SHA_B],
  });
  assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/more than once|twice|duplicat/i.test(r.stderr), r.stderr);
});

suite('gate-trailer carry: the refusals, which are the whole of the safety');

test('a trailer with NO base_tree never carries — absent proof is not proof', () => {
  // The backwards-compatible direction, and the one a future reader will be
  // tempted to relax: everything else about this carry is provable, and the
  // answer is still no, because nothing can say which base was judged.
  const fx = carryRepo();
  const r = carry(fx, { body: conformTrailerFor(fx.from, null) });
  assert.strictEqual(r.status, 1, `expected a refusal, got ${r.status}\n${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null, `the trailer was rewritten anyway:\n${r.edited}`);
  // Refused FOR THE ABSENCE, in those words. Asserting merely that the message
  // mentions `base_tree` passed against a mutant that had deleted this check
  // entirely: the abbreviation check below caught the empty string and refused
  // with its own message, so the test was green while the rule was gone. The
  // two refusals must be distinguishable, or neither is pinned.
  assert.ok(/records no `base_tree=`/.test(r.stderr), r.stderr);
  assert.ok(/absent proof is not proof/.test(r.stderr), r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).carried, false, r.stdout);
});

test('an abbreviated base_tree in the trailer does not carry either', () => {
  const fx = carryRepo();
  const r = carry(fx, { body: conformTrailerFor(fx.from, fx.judgedBaseTree.slice(0, 7)) });
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  // Its OWN message, not the absent-proof one: an abbreviation is a recorded
  // value that cannot be compared, and a reader sent looking for a missing key
  // would go hunting in the wrong place.
  assert.ok(/full forty/.test(r.stderr), r.stderr);
  assert.ok(!/absent proof/.test(r.stderr), r.stderr);
});

test('the merge brought CONTENT: refused, with both tree shas in the message', () => {
  const fx = carryRepo({ move: 'content' });
  const r = carry(fx);
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null, `the trailer was rewritten anyway:\n${r.edited}`);
  assert.ok(r.stderr.includes(fx.fromTree), `the judged tree is not named: ${r.stderr}`);
  assert.ok(r.stderr.includes(fx.toTree), `the candidate tree is not named: ${r.stderr}`);
  assert.notStrictEqual(fx.fromTree, fx.toTree, 'the fixture must actually move the tree');
});

test('the BASE tree moved under an identical head tree: refused', () => {
  // The condition that makes this a proof rather than a heuristic. A retarget
  // moves the base under an unchanged tree, and the same code against a
  // different base is a different diff — measured on T-25-03, where one tree
  // showed 7 files against its own base and 12 against the epic.
  //
  // MUTATION NOTE. This fixture's two base trees differ in trailing whitespace
  // only, so `git diff -w` calls them identical while the objects differ. That is
  // deliberate: replace the object comparison with a whitespace-tolerant diff
  // comparison and this test is the one that fails. It is the disagreement the
  // acceptance criterion asks for — a rename does not produce one, because both
  // renderings of a rename are non-empty, while a whitespace-only difference
  // renders as no difference at all.
  const fx = carryRepo({ base: 'whitespace' });
  assert.notStrictEqual(fx.judgedBaseTree, fx.newBaseTree, 'the fixture must move the base tree');
  assert.strictEqual(fx.fromTree, fx.toTree, 'and it must NOT move the head tree');
  assert.strictEqual(
    spawnSync('git', ['-C', fx.repo, 'diff', '-w', '--quiet', fx.judgedBaseTree, fx.newBaseTree]).status, 0,
    'the fixture must be a case an object comparison and a diff comparison disagree on'
  );
  const r = carry(fx);
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(r.stderr.includes(fx.judgedBaseTree), `the judged base tree is not named: ${r.stderr}`);
  assert.ok(r.stderr.includes(fx.newBaseTree), `the new base tree is not named: ${r.stderr}`);
});

test('a trailer written for a THIRD head is not carried onto a fourth', () => {
  const fx = carryRepo();
  const r = carry(fx, { body: conformTrailerFor(SHA_B, fx.judgedBaseTree) });
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/def456d/.test(r.stderr), r.stderr);
});

test('a non-conform trailer has no verdict to carry', () => {
  const fx = carryRepo();
  const r = carry(fx, {
    body: `${PREAMBLE}gate_status: arch-review=violation, base_tree=${fx.judgedBaseTree}, head=${fx.from}`,
  });
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/arch-review=conform/.test(r.stderr), r.stderr);
});

test('a PR that has moved past the judged head is refused, not carried forward', () => {
  // The carry re-binds head=, so it must not re-bind onto a branch someone has
  // pushed to in the meantime: that push is unjudged content, and the trailer
  // being stale is the correct state.
  const fx = carryRepo();
  const r = carry(fx, { headRefOid: SHA_B });
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/def456d/.test(r.stderr), r.stderr);
});

test('a sha the repository does not have refuses rather than assuming', () => {
  const fx = carryRepo();
  const r = carry(fx, { to: TREE_ZERO });
  assert.strictEqual(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.strictEqual(r.edited, null);
  assert.ok(/--to/.test(r.stderr), r.stderr);
});

test('an identical tree from rewritten or unrelated ancestry refuses carry', () => {
  const fx = carryRepo();
  g(fx.repo, ['checkout', '-q', '--orphan', 'unrelated']);
  g(fx.repo, ['rm', '-q', '-r', '--cached', '.']);
  fs.rmSync(path.join(fx.repo, 'a.txt'));
  fs.rmSync(path.join(fx.repo, 'child.txt'));
  fs.writeFileSync(path.join(fx.repo, 'a.txt'), 'x\ny\n');
  fs.writeFileSync(path.join(fx.repo, 'child.txt'), 'child\n');
  g(fx.repo, ['add', '.']);
  g(fx.repo, ['commit', '-qm', 'unrelated same tree']);
  const unrelated = g(fx.repo, ['rev-parse', 'HEAD']);
  assert.equal(g(fx.repo, ['rev-parse', `${unrelated}^{tree}`]), fx.fromTree);
  const r = carry(fx, { to: unrelated });
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.edited, null);
  assert.match(r.stderr, /not a descendant|ancestry/);
});

test('a live response for another PR number refuses carry', () => {
  const fx = carryRepo();
  const r = carry(fx, { prNumber: 10 });
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.edited, null);
  assert.match(r.stderr, /another PR|requested for #9/);
});

test('a usage error is a usage error, and costs no PR read', () => {
  const fx = carryRepo();
  for (const [what, args, expected] of [
    ['no ticket', ['carry', '--pr', '9'], /ticket/],
    ['no --pr', ['carry', 'T-01-01', '--from', fx.from, '--to', fx.to], /--pr/],
    ['no --from', ['carry', 'T-01-01', '--pr', '9', '--to', fx.to], /--from/],
    ['an unknown flag', ['carry', 'T-01-01', '--pr', '9', '--from', fx.from, '--to', fx.to, '--basetree', 'x'], /--basetree/],
    ['a duplicate flag', ['carry', 'T-01-01', '--pr', '9', '--pr', '10', '--from', fx.from, '--to', fx.to], /more than once/],
    ['a flag with no value', ['carry', 'T-01-01', '--pr', '--from', fx.from, '--to', fx.to], /--pr needs a value/],
  ]) {
    const r = carry(fx, { args });
    assert.strictEqual(r.status, 2, `${what}: expected exit 2, got ${r.status}\n${r.stderr}`);
    assert.strictEqual(r.edited, null, `${what}: the PR body was edited anyway`);
    assert.ok(expected.test(r.stderr), `${what}: ${r.stderr}`);
    assert.ok(/usage: /.test(r.stderr), `${what}: a usage error must print the usage: ${r.stderr}`);
  }
});

suite('gate-trailer carry: exact-head policy');

for (const bodyKind of ['ordinary', 'longest', 'repeated']) test(`a ${bodyKind} retained verdict cannot authorize a new head`, () => {
  const fx = carryRepo();
  const body = bodyKind === 'longest' ? `gate_status: arch-review=conform, drift-check=skipped, degenerate-green=skipped, base_tree=${fx.judgedBaseTree}, head=${fx.from}` : undefined;
  const r = carry(fx, { ...(body ? {body} : {}) });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).carried, false);
  assert.match(r.stderr, /fresh authenticated architecture verdict/);
  assert.deepStrictEqual(r.posted, []);
  assert.strictEqual(r.edited, null);
});

test('carry validates the live PR in the supplied worktree before refusing new-head authority', () => {
  const fx = carryRepo();
  const cwdLog = path.join(W, 'carry-cwd.txt');
  const r = carry(fx, {cwdLog});
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(fs.realpathSync(fs.readFileSync(cwdLog, 'utf8').trim()), fs.realpathSync(fx.repo));
  assert.deepStrictEqual(r.posted, []);
});

for (const jira of [null, 'PRJ-42']) test(`verify prints code_review and follows the project graph mode (${jira})`, () => {
  const cp = require('node:child_process');
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(W, 'code-verify-')));
  const root = path.join(temporary, 'project'), linked = path.join(temporary, 'linked'), unrelated = path.join(temporary, 'unrelated');
  fs.mkdirSync(root);
  const git = (...args) => cp.execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  git('config', 'commit.gpgsign', 'false');
  const graphDir = path.join(root, '.planning/graph'); fs.mkdirSync(graphDir, { recursive: true });
  const branch = jira ? 'feat/PRJ-42-review' : 'epic/52-review';
  const graph = { epics: { 52: { branch, phaseDir: '52-review', repos: [null], jira } },
    tickets: { 'T-52-01': { phase: 52, phaseDir: '52-review', plan: '.planning/phases/52-review/52-01-PLAN.md',
      epic: branch, branch: 'feat/review-ticket', repo: null } } };
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify(graph));
  fs.writeFileSync(path.join(graphDir, 'delivery-state.json'), '{}');
  const config = (directory, mode) => fs.writeFileSync(path.join(directory, '.planning/config.json'),
    JSON.stringify({ git: { base_branch: 'main' }, delivery_pipeline: { code_review: mode } }));
  config(root, 'report'); git('add', '.'); git('commit', '--quiet', '-m', 'seed');
  const head = git('rev-parse', 'HEAD');
  git('worktree', 'add', '--quiet', '-b', branch, linked);
  cp.execFileSync('git', ['clone', '--quiet', root, unrelated]);
  cp.execFileSync('git', ['-C', unrelated, 'checkout', '--quiet', branch]);
  fs.rmSync(path.join(unrelated, '.planning'), { recursive: true, force: true });
  const preload = path.join(temporary, 'architecture.cjs');
  fs.writeFileSync(preload, `
    const Module = require('node:module'), originalLoad = Module._load;
    Module._load = function(request, parent, isMain) {
      const loaded = originalLoad.call(this, request, parent, isMain);
      if (parent?.filename === ${JSON.stringify(path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/gate-trailer.cjs'))}
          && request === './role-artifact.cjs') {
        Module._load = originalLoad;
        return { ...loaded, currentArchitectureVerdict: () => ({verdict:'conform'}) };
      }
      return loaded;
    };
  `);
  const live = { number: 9, state: 'OPEN', headRefName: branch, headRefOid: head, baseRefName: 'main', baseRefOid: head };
  const run = (worktree, patch = {}) => {
    fs.writeFileSync(PRVIEW, JSON.stringify({ ...live, ...patch }));
    return spawnSync(process.execPath, [path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/gate-trailer.cjs'),
      'verify', '9', '--worktree', worktree, '--graph', graphDir], { cwd: worktree, encoding: 'utf8',
      env: { ...process.env, PATH: BIN + path.delimiter + process.env.PATH, SHIPYARD_TRAILER_PRVIEW: PRVIEW,
        NODE_OPTIONS: '--require=' + preload } });
  };
  for (const mode of ['hold', 'report']) {
    config(root, mode); config(linked, mode === 'hold' ? 'report' : 'hold');
    for (const worktree of [linked, unrelated]) {
      const result = run(worktree);
      assert.strictEqual(result.status, mode === 'hold' ? 1 : 0, result.stderr);
      const state = JSON.parse(result.stdout).code_review;
      assert.strictEqual(state.state, 'owed'); assert.strictEqual(state.mode, mode);
      assert.strictEqual(state.ok, mode === 'report');
      const unmatched = run(worktree, { headRefName: 'unknown' });
      assert.strictEqual(unmatched.status, mode === 'hold' ? 1 : 0, unmatched.stderr);
      assert.strictEqual(JSON.parse(unmatched.stdout).code_review.state, 'unmatched');
      if (mode === 'hold') assert.ok(JSON.parse(unmatched.stdout).code_review.reason.includes(path.join(root, '.planning/config.json')));
      for (const patch of [{ headRefName: 'feat/review-ticket' }, { baseRefName: 'ticket-base' }]) {
        const skipped = run(worktree, patch);
        assert.strictEqual(skipped.status, 0, skipped.stderr);
        assert.strictEqual(JSON.parse(skipped.stdout).code_review, null);
      }
    }
  }
});

function architectureRemote() {
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  const file = process.env.ARCHITECTURE_REMOTE;
  const remote = JSON.parse(fs.readFileSync(file, 'utf8'));
  const answer = value => process.stdout.write(JSON.stringify(value));
  if (process.env.GH_HOST !== 'github.com' || process.env.GH_REPO) process.exit(19);
  if (args[0] === 'repo') return process.stdout.write('main\n');
  if (args[0] === 'pr' && args[1] === 'view') return answer(remote.view);
  const endpoint = args[1];
  if (endpoint === 'graphql') {
    const nodes = remote.openThread ? [{ id: 'Thread1', isResolved: false, path: 'src/thing.js', line: 1,
      comments: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } } }] : [];
    return answer({ data: { repository: { pullRequest: {
      reviewThreads: { nodes, pageInfo: { hasNextPage: false } },
    } } } });
  }
  if (endpoint.endsWith('/pulls/' + remote.view.number)) return answer(remote.rest);
  if (endpoint.endsWith('/statuses') && endpoint.includes('/commits/')) return answer(remote.statuses);
  if (endpoint.includes('/statuses/')) {
    const fields = Object.fromEntries(args.filter(value => /^(?:state|context|description|target_url)=/.test(value))
      .map(value => value.split(/=(.*)/s).slice(0, 2)));
    remote.statuses.unshift({ id: remote.statuses[0].id + 1, ...fields });
    const lost = remote.lostAcknowledgement;
    delete remote.lostAcknowledgement;
    fs.writeFileSync(file, JSON.stringify(remote));
    if (lost) process.exit(21);
    return answer(remote.statuses[0]);
  }
  return answer([]);
}

let statusFixture = Promise.resolve();
function statusTest(name, exercise) {
  test(name, () => {
    const result = statusFixture.then(exercise);
    statusFixture = result.catch(() => {});
    return result;
  });
}

statusTest('the status CLI publishes the exact completed Codex and Claude architecture reviews', async () => {
  const codex = require('./helpers/codex-arch-review-fixtures.cjs');
  const claude = require('./helpers/claude-role-fixtures.cjs');
  const load = name => require(path.join(path.dirname(TRAILER), name + '.cjs'));
  const { bindEpic, bindRemotePrTarget, createRunController, digest } = load('run-controller');
  const { createGraphRunStore, createRepositoryEffectStore, epicKey } = load('run-store');
  const repo = 'acme/demo';
  const { homedir, userInfo } = os;
  for (const runtime of ['codex', 'claude']) {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(W, runtime + '-status-')));
    const f = runtime === 'codex' ? codex.fixture() : claude.setupRepository('arch-review');
    const view = runtime === 'codex' ? f.pr : claude.livePr(f);
    const ticket = codex.TICKET;
    const graphDir = path.join(f.root, '.planning', 'graph');
    const remotePath = path.join(temp, 'remote.json');
    os.homedir = () => temp;
    os.userInfo = () => ({ homedir: temp });
    try {
      codex.git(f.root, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
      const completed = runtime === 'codex' ? (await codex.unitJudgment(f)).result
        : await load('claude-role-host').createClaudeRoleHost(claude.hostOptions(f)).run(claude.request(f));
      assert.equal(completed.artifact.outcome, 'conform');
      const dispatchId = completed.dispatch.dispatch_id;
      const receiptDigest = digest(completed.dispatch);
      const scope = bindEpic({ graphDir, phase: 38 });
      const controller = createRunController({ observeEffect: () => ({ owner_quiescent: true, disposition: 'applied',
        evidence: { receipt_digest: receiptDigest } }) });
      const { binding: owner } = controller.beginEpic(scope);
      const duty = 'duty-' + require('node:crypto').randomUUID();
      const target = bindRemotePrTarget({ repo, number: view.number, ticket, branch: view.headRefName });
      const { claim } = controller.reserveEffect(owner, { intentId: duty, target, action: 'arch-review',
        head: f.head, base: 'main' });
      assert.equal(controller.linkEffect(owner, duty).granted, true);
      const member = { slug: repo, repository: 'github:' + repo, ticket, pr: view.number,
        head: view.headRefName, canonical_branch: view.headRefName, head_oid: f.head, base: 'main', base_oid: f.base };
      controller.updateEpic(owner, checkpoint => {
        checkpoint.recovery.admission = { attempts: { [duty]: { kind: 'duty', status: 'native', action: 'arch-review',
          epoch: owner.epoch, ticket, fingerprint: claim.fingerprint, member,
          native_dispatch: { dispatch_id: dispatchId, receipt_digest: receiptDigest, result_digest: digest(completed),
            quiescent: true } } } };
      });
      const entry = () => controller.readEpic(scope).checkpoint.recovery.admission.attempts[duty];
      trailerReader.recordArchitectureCompletion({ dispatchId, liveRepair: () => member,
        fence: (_stages, callback) => controller.updateEpic(owner, checkpoint => callback(checkpoint.recovery.admission.attempts[duty])) },
      completed.result, dispatchId);
      assert.deepStrictEqual(entry().native_dispatch.architecture_status, { dispatch_id: dispatchId, base_tree: completed.result.base_tree });

      const rest = { number: view.number, state: 'open', draft: false, title: view.title, body: view.body,
        html_url: `https://github.com/${repo}/pull/${view.number}`,
        head: { ref: view.headRefName, sha: f.head, repo: { full_name: repo } },
        base: { ref: 'main', sha: f.base, repo: { full_name: repo } } };
      const description = `arch-review=conform, drift-check=fresh, degenerate-green=clean, checks=green, base_tree=${completed.result.base_tree}`;
      const remote = { view, rest, statuses: [{ id: 1, context: 'merge-gate', state: 'success', description }],
        lostAcknowledgement: true };
      const readRemote = () => JSON.parse(fs.readFileSync(remotePath, 'utf8'));
      const setRemote = state => fs.writeFileSync(remotePath, JSON.stringify(state));
      setRemote(remote);
      const preload = path.join(temp, 'authority.cjs');
      fs.writeFileSync(preload, `const os = require('node:os'); os.homedir = () => ${JSON.stringify(temp)};
os.userInfo = () => ({ homedir: os.homedir() });\n`);
      fs.writeFileSync(path.join(temp, 'gh'), `#!${process.execPath}\n(${architectureRemote.toString()})();\n`, { mode: 0o755 });
      const invoke = (extra = {}) => spawnSync(process.execPath, [TRAILER, 'write', String(view.number), '--repo', repo,
        '--graph', graphDir, '--ticket', ticket, '--duty', duty, '--arch-review', 'conform', '--drift-check', 'fresh',
        '--degenerate-green', 'clean', '--base-tree', completed.result.base_tree], { cwd: f.root, encoding: 'utf8',
        env: { ...process.env, PATH: temp + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
          ARCHITECTURE_REMOTE: remotePath, SHIPYARD_EPIC_BINDING: JSON.stringify(owner),
          GH_HOST: 'enterprise.example.invalid', GH_REPO: 'other/repo', ...extra } });
      assert.match(invoke().stderr, /durable member duty/);
      controller.settleEffect(owner, duty);
      controller.updateEpic(owner, checkpoint => { checkpoint.recovery.admission.attempts[duty].status = 'settled'; });
      if (runtime === 'claude') {
        createGraphRunStore(graphDir).transact(state => {
          const epic = state.epics[epicKey(owner)];
          epic.mode = 'legacy';
          epic.restart = { stage: 'complete' };
        });
        createRepositoryEffectStore().transact(state => {
          const marker = state.protections[epicKey(owner)];
          marker.legacy_targets = marker.targets;
          marker.targets = [{ repository: 'git:' + path.join(graphDir, 'runs', '.legacy-binding'),
            kind: 'ref', value: 'refs/shipyard/legacy/' + digest(marker.identity) }];
        });
      }
      assert.match(invoke({ SHIPYARD_EPIC_BINDING: JSON.stringify({ ...owner, epoch: owner.epoch + 1 }) }).stderr, /epoch|lease|owner/);
      setRemote({ ...remote, openThread: true });
      assert.match(invoke().stderr, /unresolved review thread/);
      setRemote({ ...remote, rest: { ...rest, base: { ...rest.base, sha: 'f'.repeat(40) } } });
      assert.match(invoke().stderr, /durable member duty|verified verdict target/);
      setRemote(remote);
      assert.notEqual(invoke().status, 0);
      const recovered = invoke();
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(invoke().status, 0);
      const statuses = readRemote().statuses;
      assert.equal(statuses.length, 2);
      assert.equal(statuses[0].description, description);
      const url = new URL(statuses[0].target_url);
      assert.equal(url.pathname, `/${repo}/pull/${view.number}/commits/${f.head}`);
      assert.equal(url.searchParams.get('base'), f.base);
      assert.equal(url.searchParams.get('shipyard_review'), dispatchId);
    } finally {
      if (runtime === 'codex') codex.cleanupJudgment(f);
      else claude.cleanupFixture(f);
      os.homedir = homedir;
      os.userInfo = userInfo;
    }
  }
});

for (const interruption of ['lost acknowledgement', 'pre-submission interruption']) {
  statusTest(`the legacy status CLI reconciles a ${interruption}`, async () => {
    const codex = require('./helpers/codex-arch-review-fixtures.cjs');
    const load = name => require(path.join(path.dirname(TRAILER), name + '.cjs'));
    const { createRepositoryEffectStore } = load('run-store');
    const { effectProcessPresent } = load('run-controller');
    const f = codex.fixture();
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(W, 'legacy-status-')));
    const { homedir, userInfo } = os;
    os.homedir = () => temp;
    os.userInfo = () => ({ homedir: temp });
    try {
      const repo = 'acme/demo';
      codex.git(f.root, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
      const completed = (await codex.unitJudgment(f)).result;
      assert.equal(completed.artifact.outcome, 'conform');
      const { pr: view, head, base } = f;
      const graphDir = path.join(f.root, '.planning', 'graph');
      const rest = { number: view.number, state: 'open', draft: false, title: view.title, body: view.body,
        html_url: `https://github.com/${repo}/pull/${view.number}`,
        head: { ref: view.headRefName, sha: head, repo: { full_name: repo } },
        base: { ref: 'main', sha: base, repo: { full_name: repo } } };
      const remotePath = path.join(temp, 'remote.json');
      const readRemote = () => JSON.parse(fs.readFileSync(remotePath, 'utf8'));
      const setRemote = state => fs.writeFileSync(remotePath, JSON.stringify(state));
      const lost = interruption === 'lost acknowledgement';
      setRemote({ view, rest, statuses: [{ id: 21, context: 'merge-gate', state: 'pending', description: 'baseline' }],
        lostAcknowledgement: lost });
      const preload = path.join(temp, 'legacy.cjs');
      fs.writeFileSync(preload, `const os = require('node:os'); os.homedir = () => ${JSON.stringify(temp)};
os.userInfo = () => ({ homedir: os.homedir() });
if (process.env.ARCHITECTURE_STOP_BEFORE_SUBMISSION === '1' && process.argv[1] === ${JSON.stringify(TRAILER)}) {
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  cp.spawn = (...args) => {
    const child = spawn(...args);
    if (args[1]?.[0] === '-e' && args[2]?.detached && child.connected) child.send = () => {
      child.once('close', () => process.kill(process.pid, 'SIGKILL'));
      child.kill('SIGKILL');
    };
    return child;
  };
}
`);
      fs.writeFileSync(path.join(temp, 'gh'), `#!${process.execPath}\n(${architectureRemote.toString()})();\n`, { mode: 0o755 });
      const invoke = (stop = false) => spawnSync(process.execPath, [TRAILER, 'write', String(view.number), '--repo', repo,
        '--graph', graphDir, '--arch-review', 'conform', '--drift-check', 'fresh', '--degenerate-green', 'clean',
        '--base-tree', completed.result.base_tree], { cwd: f.root, encoding: 'utf8', env: { ...process.env,
          PATH: temp + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
          ARCHITECTURE_REMOTE: remotePath, SHIPYARD_EPIC_BINDING: '',
          ARCHITECTURE_STOP_BEFORE_SUBMISSION: stop ? '1' : '' } });
      const claim = () => {
        const claims = Object.values(createRepositoryEffectStore().read().intents);
        assert.equal(claims.length, 1);
        return claims[0];
      };
      const first = invoke(!lost);
      if (lost) assert.equal(first.status, 1, first.stderr);
      else assert.equal(first.signal, 'SIGKILL', first.stderr);
      const pending = claim();
      assert.equal(pending.status, 'linked');
      assert.equal(pending.runner.submitted, lost ? true : undefined);
      assert.equal(effectProcessPresent(pending.runner.pid), false);
      assert.equal(effectProcessPresent(-pending.runner.group), false);
      assert.equal(readRemote().statuses.length, lost ? 2 : 1);
      if (lost) {
        const applied = readRemote();
        setRemote({ ...applied, statuses: applied.statuses.slice(1) });
        assert.match(invoke().stderr, /the live status does not confirm the requested verdict/);
        assert.equal(readRemote().statuses.length, 1);
        assert.equal(claim().status, 'linked');
        setRemote(applied);
      }
      const retry = invoke();
      assert.equal(retry.status, 0, retry.stderr);
      const settled = claim();
      const after = readRemote();
      assert.equal(settled.status, 'settled');
      assert.equal(settled.settlement.evidence.status_id, 22);
      assert.equal(settled.settlement.evidence.status_id, after.statuses[0].id);
      const url = new URL(settled.settlement.evidence.target_url);
      assert.match(url.searchParams.get('shipyard_status'), new RegExp(`^${settled.intent_id}-[0-9a-f]{32}$`));
      assert.equal(url.searchParams.get('base'), base);
      assert.equal(after.statuses.length, 2);
      assert.equal(invoke().status, 0);
      assert.equal(readRemote().statuses.length, 2);
      setRemote({ ...after, statuses: [{ ...after.statuses[0], id: 23 }, ...after.statuses] });
      assert.match(invoke().stderr, /confirmed architecture status changed/);
      assert.equal(readRemote().statuses.length, 3);
    } finally {
      codex.cleanupJudgment(f);
      os.homedir = homedir;
      os.userInfo = userInfo;
    }
  });
}

done();
