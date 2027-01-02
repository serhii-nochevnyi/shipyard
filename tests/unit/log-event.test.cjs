'use strict';

// The journal is only readable beside its graph — pipeline-stats requires
// tickets.json next to it. So WHERE an event lands is not cosmetic: an event
// filed elsewhere is uncounted, and the directory it creates pollutes whatever
// repository the agent happened to be standing in. That is not hypothetical —
// a ci-fix on a cross-repo ticket left a one-event journal inside a borrowed
// checkout, invisible to every metric that mattered.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));

const SCRIPT = path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'log-event.cjs'
);

function run(cwd, args, env = {}) {
  return spawnSync('node', [SCRIPT, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, SHIPYARD_GRAPH_DIR: undefined, ...env },
  });
}

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-logevent-'));
  const project = path.join(dir, 'project');
  const borrowed = path.join(dir, 'borrowed');
  fs.mkdirSync(path.join(project, '.planning', 'graph'), { recursive: true });
  fs.mkdirSync(borrowed, { recursive: true });
  fs.writeFileSync(path.join(project, '.planning', 'graph', 'tickets.json'), '{"tickets":{}}');
  return { dir, project, borrowed, graph: path.join(project, '.planning', 'graph') };
}

const lines = (g) => {
  const f = path.join(g, 'delivery-log.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
};

// One sha format, used by every fixture below: a head is the full forty
// characters, because that is what `gate_status` records and a reader holding
// only the journal cannot lengthen an abbreviation.
const FULL = 'a'.repeat(39) + '1';
const EVIDENCE = ['verification_evidence', 'merged_tree'];

suite('log-event — the journal lands beside its graph');

test('manual remedy dispatch is refused even with complete metadata', () => {
  const { project, graph } = scratch();
  const fields = ['ticket=T-43-18', 'pr=43', 'repo=owner/repo', 'entry_index=0',
    'signature=abc123', 'workflow=repair.yml', 'ref=ticket/T-43-18',
    'bot=github-actions[bot]', `inputs_digest=${'b'.repeat(64)}`, `head=${FULL}`];
  for (const missing of ['workflow=', 'bot=', 'inputs_digest=', 'head=']) {
    const args = fields.filter((field) => !field.startsWith(missing));
    assert.notStrictEqual(run(project, ['remedy_dispatch', ...args]).status, 0, missing);
  }
  assert.strictEqual(lines(graph).length, 0);
  const result = run(project, ['remedy_dispatch', ...fields]);
  assert.notStrictEqual(result.status, 0, 'only repo-remedy run can record a dispatch');
  assert.match(result.stderr, /repo-remedy\.cjs run/);
  assert.strictEqual(lines(graph).length, 0);
});

test('logging from a checkout with no graph refuses, and creates nothing', () => {
  const { borrowed } = scratch();
  const r = run(borrowed, ['attempt', 'ticket=T-12-03', 'role=ci-fix']);
  assert.notStrictEqual(r.status, 0, 'it must fail rather than start a second journal');
  assert.ok(/no ticket graph/.test(r.stderr), r.stderr);
  assert.ok(/--graph/.test(r.stderr), 'the error must name the way out');
  assert.strictEqual(fs.existsSync(path.join(borrowed, '.planning')), false,
    'refusing must not leave a .planning/ behind in a borrowed repository');
});

test('logging from the project writes next to the graph', () => {
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-01-01', 'role=ci-fix']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(lines(graph).length, 1);
});

test('--graph files the event with the project, from anywhere, in any position', () => {
  const { borrowed, graph } = scratch();
  // Deliberately FIRST: positional parsing that only tolerates a trailing flag
  // would swallow it as the event name.
  const r = run(borrowed, ['--graph', graph, 'attempt', 'ticket=T-12-03', 'role=ci-fix']);
  assert.strictEqual(r.status, 0, r.stderr);
  const rec = JSON.parse(lines(graph)[0]);
  assert.strictEqual(rec.event, 'attempt');
  assert.strictEqual(rec.ticket, 'T-12-03');
  assert.strictEqual('--graph' in rec, false, 'the flag is ours, not telemetry');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(rec, graph), false);
});

test('SHIPYARD_GRAPH_DIR does the same without touching the command line', () => {
  const { borrowed, graph } = scratch();
  const r = run(borrowed, ['attempt', 'ticket=T-12-04'], { SHIPYARD_GRAPH_DIR: graph });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).ticket, 'T-12-04');
});

test('events the scripts own are refused, not duplicated', () => {
  const { project, graph } = scratch();
  // `sentinel.cjs merge` and `state-sync.cjs` append these themselves, so a
  // hand-written one is always a duplicate — and a duplicate is not harmless:
  // two merges logged twice in one morning inflated "sentinel landed N" and put
  // an empty base in the summary, because the hand-written copy carries neither
  // `by` nor `base`. deliver.md had forbidden it in prose the whole time.
  for (const ev of ['merge', 'status_change']) {
    const r = run(project, [ev, 'ticket=T-01-01', 'pr=1']);
    assert.notStrictEqual(r.status, 0, `${ev} must be refused`);
    assert.ok(/refusing to add a duplicate/.test(r.stderr), r.stderr);
    assert.ok(/sentinel\.cjs|state-sync\.cjs/.test(r.stderr), 'the error must name the real writer');
  }
  // `escalation` is refused for a DIFFERENT defect — it would record the fact
  // without parking the ticket, leaving the next session a metric and no verdict.
  // So it must not borrow the duplicate wording: that would send the reader
  // looking for a second record that was never written.
  const esc = run(project, ['escalation', 'ticket=T-01-01', 'pr=1']);
  assert.notStrictEqual(esc.status, 0, 'escalation must be refused');
  assert.ok(/half-recorded/.test(esc.stderr), esc.stderr);
  assert.ok(!/duplicate/.test(esc.stderr), 'and must NOT call it a duplicate');
  assert.ok(/escalation-record\.cjs mark/.test(esc.stderr), 'it must name the command that does both');
  assert.strictEqual(lines(graph).length, 0, 'nothing may reach the journal');
});

test('a bad event name still reports usage, not the graph error', () => {
  const { project } = scratch();
  const r = run(project, ['NotAnEvent']);
  assert.strictEqual(r.status, 2);
  assert.ok(/usage:/.test(r.stderr), r.stderr);
});

test('the plan_defect verdict is refused for the escalation reason, not the duplicate one', () => {
  // Journalling it by hand records the CONCLUSION without parking the ticket —
  // and without the plan hash that lets the park lift when the plan is
  // re-decomposed. The next session inherits a metric and no verdict.
  const { project, graph } = scratch();
  const r = run(project, ['plan_defect', 'ticket=T-20-03', 'pr=1']);
  assert.notStrictEqual(r.status, 0, 'must be refused');
  assert.ok(/half-recorded/.test(r.stderr), r.stderr);
  assert.ok(!/duplicate/.test(r.stderr), 'an incomplete act, not a duplicate');
  assert.ok(/escalation-record\.cjs mark-plan-defect/.test(r.stderr),
    'it must name the command that parks AND journals');
  assert.strictEqual(lines(graph).length, 0, 'nothing may reach the journal');
});

test('the flake trio is refused — those events ARE the quarantine store', () => {
  // failure-signature.cjs has no store of its own: `verdict` reads these lines
  // back. A hand-written one is therefore neither a duplicate nor half an act —
  // it is invented state, outside the lock and outside the (ticket, signature,
  // head) bookkeeping the rules match on, and the loop would believe it.
  const { project, graph } = scratch();
  for (const ev of ['flake', 'flake_rerun', 'flake_lift']) {
    const r = run(project, [ev, 'ticket=T-20-01', 'signature=9f2a', `head=${FULL}`]);
    assert.notStrictEqual(r.status, 0, `${ev} must be refused`);
    assert.ok(/failure-signature\.cjs/.test(r.stderr), `${ev}: the error must name the owning script`);
    assert.ok(!/duplicate/.test(r.stderr), `${ev}: there is no second record to duplicate`);
  }
  assert.strictEqual(lines(graph).length, 0, 'nothing may reach the journal');
});

test('the dispatch event is refused — marking and journalling are ONE act', () => {
  // The claim this repository got WRONG once, which is why the test is the
  // record: T-25-05's plan asserted that `log-event.cjs` already refused
  // `dispatch`; a reviewer reproduced the opposite by running it. A hand-written
  // line lands with no `by`, no durable record for the front to read, and none of
  // `dispatch-record.cjs mark`'s validation — so the audit trail that store exists
  // to make trustworthy can be written around, and the front hands the ticket
  // straight back to a run that has already dispatched it.
  const { project, graph } = scratch();
  const r = run(project, ['dispatch', 'ticket=T-25-05', 'role=executor', 'model=opus']);
  assert.notStrictEqual(r.status, 0, 'dispatch must be refused');
  assert.ok(/half-recorded/.test(r.stderr), r.stderr);
  assert.ok(!/duplicate/.test(r.stderr), 'an incomplete act, not a duplicate');
  assert.ok(/dispatch-record\.cjs mark/.test(r.stderr), 'it must name the command that does both');
  assert.strictEqual(lines(graph).length, 0, 'nothing may reach the journal');
});

test('the jira_transition event is refused — the watermark and the line are ONE act', () => {
  // A hand-written line records that somebody's issue was moved and leaves
  // `jira-projection.json` untouched, so the planner offers the identical item
  // next round and the agent transitions the issue a SECOND time — on a board
  // outside this repository, where nothing here can undo it. It is also the one
  // line that would carry a `transition_id` nobody checked, which is the evidence
  // ADR-008 D5 exists to demand.
  const { project, graph } = scratch();
  const r = run(project, ['jira_transition', 'ticket=T-29-05', 'key=SHIP-5', 'to=merged', 'transition_id=31']);
  assert.notStrictEqual(r.status, 0, 'jira_transition must be refused');
  assert.ok(/half-recorded/.test(r.stderr), r.stderr);
  assert.ok(!/duplicate/.test(r.stderr), 'an incomplete act, not a duplicate');
  assert.ok(/jira-project\.cjs record/.test(r.stderr), 'it must name the command that does both');
  assert.ok(/--transition-id/.test(r.stderr), 'and the flag that carries the evidence');
  assert.ok(/--to <item-to>/.test(r.stderr), 'and the status of the item actually performed');
  assert.ok(/watermark/i.test(r.stderr), 'and the half a hand-written line skips');
  assert.strictEqual(lines(graph).length, 0, 'nothing may reach the journal');
});

test('the tracker_override event is refused — the recorder owns the cache and journal act', () => {
  const { project, graph } = scratch();
  const r = run(project, ['tracker_override', 'ticket=T-31-06', 'jira_key=MYD-6', 'verdict=unknown']);
  assert.notStrictEqual(r.status, 0, 'tracker_override must be refused');
  assert.ok(/half-recorded/.test(r.stderr), r.stderr);
  assert.ok(!/duplicate/.test(r.stderr), 'an incomplete act, not a duplicate');
  assert.ok(/tracker-record\.cjs override/.test(r.stderr), 'it must name the sole writer');
  assert.ok(/tracker override/.test(r.stderr), 'it must name the refused event plainly');
  assert.ok(!/PARKING the tracker override/.test(r.stderr), 'the event name is not a parking state');
  assert.strictEqual(lines(graph).length, 0, 'nothing may reach the journal');
});

suite('log-event — one sha format: the full forty characters');

// `gate_status` records a head as the full forty and a reader that only has the
// journal cannot lengthen an abbreviation, so the two formats can never be
// compared. Measured in this project's own journal before the rule existed:
// `head` appeared at 40, 7 AND 6 characters across `attempt`, `base_merge` and
// `arch_review` — and ADR-002 D5 binds an architecture verdict to the head it
// judged, so the first reader to compare one of those against a `headRefOid`
// gets a false mismatch, which is the failure that gate exists to prevent.


test('a full sha is accepted and stored as the forty characters it was given', () => {
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-27-05', 'pr=1', `head=${FULL}`]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).head, FULL);
});

test('an abbreviated sha is REFUSED — never padded, never accepted', () => {
  const { project, graph } = scratch();
  for (const short of ['deadbee', '9f2ab1c', 'deadbe', FULL.slice(0, 39)]) {
    const r = run(project, ['attempt', 'ticket=T-27-05', `head=${short}`]);
    assert.notStrictEqual(r.status, 0, `"${short}" must be refused`);
    assert.ok(/head/.test(r.stderr), `the refusal names the key: ${r.stderr}`);
    assert.ok(/40/.test(r.stderr), `and the format it wants: ${r.stderr}`);
    assert.ok(/rev-parse/.test(r.stderr), `and the command that produces one: ${r.stderr}`);
  }
  assert.strictEqual(lines(graph).length, 0, 'and nothing reaches the journal');
});

test('a sha is normalised to lower case, because two spellings do not compare', () => {
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-27-05', `head=${FULL.toUpperCase()}`]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).head, FULL, 'stored lower-cased');
});

test('a 40-digit sha stays a STRING — the number coercion would destroy it', () => {
  // `coerce` turns a decimal run into a Number, and a forty-digit one JSON-encodes
  // as 1.1111111111111111e+39: the field survives as a value nothing can match a
  // head against. Validating the raw text and writing it verbatim is what keeps
  // the sha rule from creating the loss it exists to prevent.
  const { project, graph } = scratch();
  const digits = '1'.repeat(40);
  const r = run(project, ['attempt', 'ticket=T-27-05', `head=${digits}`]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).head, digits);
});

test('a short hash that is NOT a sha is untouched — the rule is keyed, not guessed', () => {
  // `signature` is failure-signature.cjs's four hex characters and appears on
  // nineteen journal lines. A rule that matched hex-looking VALUES, or key names
  // by pattern, would refuse every one of them.
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-27-05', 'signature=9f2a', 'base=epic/27-x', 'n=2']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).signature, '9f2a');
});

test('an empty head is absence, not a bad sha — the declared-field warning owns it', () => {
  const { project, graph } = scratch();
  const r = run(project, ['base_merge', 'ticket=T-27-05', 'pr=1', 'base=epic/27-x', 'head=']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(/WARNING/.test(r.stderr), r.stderr);
  assert.strictEqual(lines(graph).length, 1);
});

suite('log-event — base_merge is a declared event, and never an attempt');

// The guard's base-merge push had no journal event of its own: logging it as
// `attempt` would have charged a mechanical merge to the ticket's REPAIR record,
// so it went out under an ad-hoc slug instead. Declaring it costs nothing and
// buys one name every reader already knows.

const BASE_MERGE = ['base_merge', 'ticket=T-24-06', 'pr=42', 'base=epic/24-x', `head=${FULL}`];

test('base_merge is accepted and written with the four fields that make it readable', () => {
  const { project, graph } = scratch();
  const r = run(project, BASE_MERGE);
  assert.strictEqual(r.status, 0, r.stderr);
  const rec = JSON.parse(lines(graph)[0]);
  assert.strictEqual(rec.event, 'base_merge');
  assert.strictEqual(rec.ticket, 'T-24-06');
  assert.strictEqual(rec.pr, 42);
  assert.strictEqual(rec.base, 'epic/24-x');
  assert.strictEqual(rec.head, FULL);
});

test('a base_merge missing a declared field is logged, and warned about', () => {
  // Same rule as an unknown `role` right below it in the script: telemetry must
  // not lose a real event over its label, but it stops being silent. A
  // base_merge with no `base` cannot be read back as "which base moved in".
  const { project, graph } = scratch();
  const r = run(project, ['base_merge', 'ticket=T-24-06', 'pr=42', `head=${FULL}`]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(/WARNING/.test(r.stderr), r.stderr);
  assert.ok(/base/.test(r.stderr), 'the warning must name the missing field');
  assert.strictEqual(lines(graph).length, 1, 'and the event is still recorded');
});

test('attempt-history does not charge a mechanical merge to the repair record', () => {
  const { project } = scratch();
  assert.strictEqual(run(project, BASE_MERGE).status, 0);
  const AH = path.join(
    __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'attempt-history.cjs'
  );
  const h = spawnSync('node', [AH, 'T-24-06', '--json'], {
    cwd: project, encoding: 'utf8', env: { ...process.env, SHIPYARD_GRAPH_DIR: undefined },
  });
  assert.strictEqual(h.status, 0, h.stderr);
  const out = JSON.parse(h.stdout);
  assert.strictEqual(out.attempts, 0, 'a base merge is not a repair attempt');
  assert.strictEqual(out.next_n, 1);
  assert.deepStrictEqual(out.events, [], 'and it is not rendered to the next fixer as one');
});

suite('log-event — `effort_applied` is the depth an escalation rests on');

// ADR-007 D2. `repeat_exhausted` claims the deeper effort has already been spent
// on one failure signature, and the only thing that can prove it is the attempt
// row for the round that spent it. So the field is part of THIS writer's
// vocabulary, checked against the same `EFFORTS` list `dispatch-record.cjs`
// checks `--effort-applied` against — one vocabulary, two writers, or the rows
// cannot be read together.

test('an effort level is recorded verbatim, and quietly', () => {
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-28-02', 'n=2', 'role=ci-fix',
    'signature=9f2a', 'effort_applied=max']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).effort_applied, 'max');
  assert.ok(!/WARNING/.test(r.stderr), `a valid level must not be warned about: ${r.stderr}`);
});

test('`unknown` is a legitimate value — the honest record of a spawn that carried no effort', () => {
  // The Agent tool has no `effort` parameter, so an Agent-dispatched fixer runs at
  // the session's own depth whatever the ladder chose. `unknown` says exactly
  // that, and the verdict reads it as no evidence — which is why it must be
  // accepted here rather than warned into looking like a mistake.
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-28-02', 'n=2', 'effort_applied=unknown']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).effort_applied, 'unknown');
  assert.ok(!/WARNING/.test(r.stderr), r.stderr);
});

test('`unsupported` distinguishes a backend without effort from an unobserved value', () => {
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-28-02', 'n=2', 'effort_applied=unsupported']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(lines(graph)[0]).effort_applied, 'unsupported');
  assert.ok(!/WARNING/.test(r.stderr), r.stderr);
});

test('a value outside the vocabulary is warned about — and the attempt is still charged', () => {
  // Warned, never refused. A refusal loses the whole `attempt` row, and that row
  // is what charges the attempt: `attempt-history.cjs` derives `next_n` from it,
  // so a lost row freezes the counter the oscillation backstop reads and the loop
  // gains rounds it never spends. The value is kept as written — the reader's own
  // rule then treats a level it does not recognise as no evidence, which errs
  // toward rethinking again rather than escalating early.
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-28-02', 'n=2', 'effort_applied=maximum']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(/WARNING/.test(r.stderr), r.stderr);
  assert.ok(/effort_applied/.test(r.stderr), 'the warning must name the field');
  assert.ok(/repeat_exhausted/.test(r.stderr), 'and what reads it, so the cost is legible');
  const rec = JSON.parse(lines(graph)[0]);
  assert.strictEqual(lines(graph).length, 1, 'the round still happened, so the row is still written');
  assert.strictEqual(rec.effort_applied, 'maximum', 'kept as written — this writer does not correct claims');
});

test('omitting it writes no key and says nothing', () => {
  // Absence means UNMEASURED and is the normal state on the Agent path, so it is
  // not a declared field: warning about it would fire on every honest row.
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-28-02', 'n=1', 'role=ci-fix']);
  assert.strictEqual(r.status, 0, r.stderr);
  const rec = JSON.parse(lines(graph)[0]);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(rec, 'effort_applied'), false);
  assert.ok(!/WARNING/.test(r.stderr), r.stderr);
});

test('an empty value is absence too, not a bad level', () => {
  // Presence, not merely silence, is what a reader checks: `"effort_applied" in
  // e` (deliver.md's ladder query) must not read a `""` key as CONFIRMED. So
  // "empty" and "omitted" have to produce the identical record.
  const { project, graph } = scratch();
  const r = run(project, ['attempt', 'ticket=T-28-02', 'n=1', 'effort_applied=']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!/WARNING/.test(r.stderr), r.stderr);
  assert.strictEqual(lines(graph).length, 1);
  const rec = JSON.parse(lines(graph)[0]);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(rec, 'effort_applied'), false,
    'an empty value must be omitted, not stored as ""');
});

suite('log-event — ci_rerun must come from an applied-action owner');

test('direct ci_rerun is refused even with every field because no rerun was verified', () => {
  const { project, graph } = scratch();
  const r = run(project, ['ci_rerun', 'ticket=T-43-07', 'pr=7', `head=${FULL}`, 'run_id=123']);
  assert.notStrictEqual(r.status, 0, 'a complete-looking journal line is not evidence of a GH action');
  assert.ok(/ci-wait\.cjs/.test(r.stderr), r.stderr);
  assert.ok(/verified|applied/i.test(r.stderr), r.stderr);
  assert.strictEqual(lines(graph).length, 0, 'an unverified event never reaches the journal');
});

test('ci_rerun without run_id is refused and writes nothing', () => {
  const { project, graph } = scratch();
  const r = run(project, ['ci_rerun', 'ticket=T-43-07', 'pr=7', `head=${FULL}`]);
  assert.notStrictEqual(r.status, 0);
  assert.ok(/run_id/.test(r.stderr), r.stderr);
  assert.strictEqual(lines(graph).length, 0);
});

test('review_rerequest without head is refused and writes nothing', () => {
  const { project, graph } = scratch();
  const r = run(project, ['review_rerequest', 'ticket=T-43-08', 'pr=7']);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /head/);
  assert.strictEqual(lines(graph).length, 0);
});

test('epic duty refuses a standalone journal selector with no bound target', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'duty-log-'));
  try {
    const entry = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/log-event.cjs');
    const result = require('node:child_process').spawnSync(process.execPath, [entry, 'base_merge',
      'ticket=T-55-14', 'pr=7', 'base=epic/55', 'head=' + 'a'.repeat(40),
      '--graph', dir, '--duty', 'duty-00000000-0000-0000-0000-000000000001'], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /duty|authority/);
    assert.equal(fs.existsSync(path.join(dir, 'delivery-log.jsonl')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('epic duty fences standalone verdicts and accepts one authenticated post-push journal row', () => {
  const { dir, project, graph } = scratch();
  const original = os.userInfo;
  const scripts = path.dirname(SCRIPT);
  const { bindEpic, bindRemotePrTarget, createRunController, digest } = require(path.join(scripts, 'run-controller.cjs'));
  const child = 'T-55-14', legacy = 'T-56-01';
  const protectedPrePr = 'T-55-15', legacyPrePr = 'T-56-02';
  const prePrBranch = ticket => `ticket/${ticket}-pending`;
  const repo = 'acme/demo';
  const baseOid = 'b'.repeat(40);
  const childBranch = 'ticket/T-55-14-guard', legacyBranch = 'ticket/T-56-01-legacy';
  const git = (...args) => require('node:child_process').execFileSync('git', ['-C', project, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const prs = [[14, child, childBranch, FULL], [15, legacy, legacyBranch, 'c'.repeat(40)]]
    .map(([number, ticket, branch, head]) => ({ number, title: `${ticket}: tests`, state: 'open', draft: false,
      html_url: `https://github.com/${repo}/pull/${number}`, body: 'Ticket: ' + ticket,
      head: { ref: branch, sha: head, repo: { full_name: repo } }, base: { ref: 'main', sha: baseOid, repo: { full_name: repo } } }));
  const reviews = prs.map(pr => ({
    authenticated: true, verdict: 'conform', pr: pr.number, head: pr.head.sha, base: pr.base.ref,
    base_commit: pr.base.sha, subject: pr.title.split(':')[0], dispatch_id: 'fixture-arch-' + pr.number,
  }));
  const [review] = reviews;
  const receipt = { dispatch_id: review.dispatch_id, role: 'arch-review' };
  const receiptDigest = digest(receipt);
  const bin = path.join(dir, 'bin'), posted = path.join(dir, 'statuses.json');
  fs.mkdirSync(bin);
  fs.writeFileSync(posted, '[]');
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const prs = ${JSON.stringify(prs)};
const status = ${JSON.stringify(posted)};
const rows = JSON.parse(fs.readFileSync(status));
const endpoint = args.find(arg => arg.startsWith('repos/')) || '';
const ref = endpoint.split('/').at(-1);
const result = value => console.log(JSON.stringify(value));
if (args[0] === 'repo') args.includes('--jq') ? console.log('main') : result({ nameWithOwner: 'acme/demo' });
else if (args[0] === 'pr' && args[1] === 'view') {
  const pr = prs.find(row => row.number === Number(args[2]));
  result({ number: pr.number, state: 'OPEN', headRefName: pr.head.ref, headRefOid: pr.head.sha,
    baseRefName: pr.base.ref, baseRefOid: pr.base.sha, body: pr.body, isCrossRepository: false });
} else if (endpoint.includes('/pulls/')) result(prs.find(row => row.number === Number(ref)));
else if (endpoint.includes('/statuses/')) {
  const description = args.find(value => value.startsWith('description=')).slice('description='.length);
  const targetUrl = args.find(value => value.startsWith('target_url='))?.slice('target_url='.length);
  rows.unshift({ id: rows.length + 1, sha: ref, context: 'merge-gate', state: 'success', description, target_url: targetUrl });
  fs.writeFileSync(status, JSON.stringify(rows));
} else if (endpoint.includes('/commits/')) result(rows.filter(row => row.sha === endpoint.split('/').at(-2)));
else process.exit(1);
`, { mode: 0o755 });
  const gate = path.join(scripts, 'gate-trailer.cjs');
  const preload = path.join(dir, 'authority.cjs');
  fs.writeFileSync(preload, `
require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(dir)} });
const Module = require('node:module');
const load = Module._load;
Module._load = function(request, parent, ...args) {
  const loaded = load.call(this, request, parent, ...args);
  if (parent?.filename === ${JSON.stringify(gate)} && request === './role-artifact.cjs') {
    const prs = ${JSON.stringify(prs)};
    const reviews = ${JSON.stringify(reviews)};
    return { ...loaded, currentArchitectureVerdict: ({ repo, pr, head, headBranch, baseName, baseCommit }) =>
      repo === ${JSON.stringify(repo)} && reviews.find(review => review.pr === pr && review.head === head
        && prs.find(row => row.number === pr)?.head.ref === headBranch
        && review.base === baseName && review.base_commit === baseCommit) || null };
  }
  if (parent?.filename === ${JSON.stringify(gate)} && request === 'child_process') return {
    ...loaded,
    spawnSync(file, argv, options) {
      if (argv[0]?.endsWith('/reviewers.cjs')) return { status: 0, stdout: '{"unresolved_count":0}' };
      return loaded.spawnSync(file, argv, options);
    },
  };
  return loaded;
};
`);
  try {
    git('init', '-qb', 'main');
    git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), '{"git":{"base_branch":"main"}}');
    fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
      [child]: { phase: 55, branch: childBranch, epic: 'epic/55-a', repo },
      [legacy]: { phase: 56, branch: legacyBranch, epic: 'epic/56-b', repo },
      [protectedPrePr]: { phase: 55, branch: prePrBranch(protectedPrePr), epic: 'epic/55-a' },
      [legacyPrePr]: { phase: 56, branch: prePrBranch(legacyPrePr), epic: 'epic/56-b' },
    } }));
    const boardPath = path.join(graph, 'delivery-state.json');
    const board = Object.fromEntries(prs.map(pr => {
      const ticket = pr.title.split(':')[0];
      return [ticket, { pr: pr.number, status: 'pr-open', matched_by: 'head', branch: pr.head.ref, head_sha: pr.head.sha,
        pr_base: 'main', repo, pr_binding: { ticket, number: pr.number, repo, branch: pr.head.ref } }];
    }));
    board[protectedPrePr] = { status: 'pending', branch: prePrBranch(protectedPrePr), base: 'epic/55-a' };
    board[legacyPrePr] = { status: 'pending', branch: prePrBranch(legacyPrePr), base: 'epic/56-b' };
    fs.writeFileSync(boardPath, JSON.stringify(board));
    os.userInfo = () => ({ homedir: dir });
    let observed;
    const controller = createRunController({ observeEffect: () => observed });
    const owner = controller.beginEpic(bindEpic({ graphDir: graph, phase: 55 })).binding;
    const registration = (id, action) => {
      const target = bindRemotePrTarget({ repo, number: 14, ticket: child, branch: childBranch });
      const { claim } = controller.reserveEffect(owner, { intentId: id, target, action, head: FULL, base: 'main' });
      assert.strictEqual(controller.linkEffect(owner, id).granted, true);
      controller.updateEpic(owner, checkpoint => {
        checkpoint.recovery.admission ??= { attempts: {} };
        checkpoint.recovery.admission.attempts[id] = { attempt: id, ticket: child, kind: 'duty', status: 'native',
          epoch: owner.epoch, action, fingerprint: claim.fingerprint,
          member: { ticket: child, repository: 'github:' + repo, slug: repo, pr: 14, head: childBranch, head_oid: FULL,
            base: 'main', base_oid: baseOid, canonical_branch: childBranch } };
      });
    };
    const arch = 'duty-00000000-0000-0000-0000-000000000001';
    const fix = 'duty-00000000-0000-0000-0000-000000000002';
    const env = { PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload, SHIPYARD_GRAPH_DIR: graph };
    const current = { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(owner) };
    const stale = { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify({ ...owner, epoch: owner.epoch + 1 }) };
    const verdict = (number, binding = env, selectors = []) => spawnSync(process.execPath, [gate, 'write', String(number),
      '--repo', repo, '--arch-review', 'conform', '--drift-check', 'fresh', '--degenerate-green', 'clean', ...selectors],
    { cwd: project, env: { ...process.env, ...binding }, encoding: 'utf8', timeout: 30000 });
    registration(arch, 'arch-review');
    const selector = ['--graph', graph, '--ticket', child, '--duty', arch];
    controller.updateEpic(owner, checkpoint => {
      checkpoint.recovery.admission.attempts[arch].native_dispatch = {
        dispatch_id: review.dispatch_id, receipt_digest: receiptDigest,
        result_digest: digest({ dispatch: receipt, result: review }), quiescent: true,
      };
    });
    observed = { owner_quiescent: true, disposition: 'applied', evidence: { receipt_digest: receiptDigest } };
    controller.settleEffect(owner, arch);
    controller.updateEpic(owner, checkpoint => { checkpoint.recovery.admission.attempts[arch].status = 'settled'; });
    assert.notStrictEqual(verdict(14).status, 0);
    assert.notStrictEqual(verdict(14, stale, selector).status, 0);
    assert.notStrictEqual(verdict(15, current, selector).status, 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(posted, 'utf8')), []);
    for (const result of [verdict(14, current, selector), verdict(14, current, selector), verdict(15)]) {
      assert.strictEqual(result.status, 0, result.stderr);
    }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(posted, 'utf8')).map(row => row.sha), ['c'.repeat(40), FULL]);
    registration(fix, 'ci-fix');
    const row = ['base_merge', 'ticket=' + child, 'pr=14', 'repo=' + repo, 'base=main', 'head=' + FULL, '--graph', graph];
    assert.notStrictEqual(run(project, row, env).status, 0);
    assert.notStrictEqual(run(project, [...row, '--duty', fix], current).status, 0);
    assert.deepStrictEqual(lines(graph), []);
    observed = { owner_quiescent: true, disposition: 'applied', evidence: { ticket: child, repo, pr: 14,
      branch: childBranch, base: 'main', base_oid: baseOid, head: FULL } };
    controller.settleEffect(owner, fix);
    assert.notStrictEqual(run(project, [...row, '--duty', fix], stale).status, 0);
    for (let i = 0; i < 2; i++) {
      const result = run(project, [...row, '--duty', fix], current);
      assert.strictEqual(result.status, 0, result.stderr);
    }
    assert.strictEqual(lines(graph).length, 1);
    assert.strictEqual(JSON.parse(lines(graph)[0]).intent_id, fix);
    assert.deepStrictEqual(EVIDENCE.filter(key => key in JSON.parse(lines(graph)[0])), []);

    const checked = 'duty-00000000-0000-0000-0000-000000000003';
    const proven = { verification_evidence: '1'.repeat(64), merged_tree: 'd'.repeat(40) };
    registration(checked, 'review-fix');
    observed = { owner_quiescent: true, disposition: 'applied', evidence: { ticket: child, repo, pr: 14,
      branch: childBranch, base: 'main', base_oid: baseOid, head: FULL, ...proven } };
    controller.settleEffect(owner, checked);
    for (const [key, value] of Object.entries(proven)) {
      const refused = run(project, [...row, `${key}=${value}`, '--duty', checked], current);
      assert.notStrictEqual(refused.status, 0, key);
      assert.match(refused.stderr, /from the settled claim, not from the caller/);
    }
    assert.strictEqual(lines(graph).length, 1);
    for (let i = 0; i < 2; i++) {
      const result = run(project, [...row, '--duty', checked], current);
      assert.strictEqual(result.status, 0, result.stderr);
    }
    assert.strictEqual(lines(graph).length, 2);
    const verified = JSON.parse(lines(graph)[1]);
    assert.deepStrictEqual([verified.intent_id, verified.verification_evidence, verified.merged_tree],
      [checked, proven.verification_evidence, proven.merged_tree]);
    fs.writeFileSync(path.join(graph, 'delivery-log.jsonl'), lines(graph)[0] + '\n');

    const reuseScan = ticket => ['reuse_scan', 'ticket=' + ticket, 'hits=0', 'verdict=fresh', '--graph', graph];
    assert.notStrictEqual(run(project, reuseScan(protectedPrePr), env).status, 0);
    assert.notStrictEqual(run(project, reuseScan(legacyPrePr), current).status, 0);
    assert.notStrictEqual(run(project, [...reuseScan(legacyPrePr), 'repo=other/demo'], env).status, 0);
    board[legacyPrePr].base = 'epic/55-a';
    fs.writeFileSync(boardPath, JSON.stringify(board));
    assert.notStrictEqual(run(project, reuseScan(legacyPrePr), env).status, 0);
    assert.strictEqual(lines(graph).length, 1);
    board[legacyPrePr].base = 'epic/56-b';
    fs.writeFileSync(boardPath, JSON.stringify(board));
    const scan = run(project, reuseScan(legacyPrePr), env);
    assert.strictEqual(scan.status, 0, scan.stderr);
    assert.strictEqual(lines(graph).length, 2);
    const [dutyRow, scanRow] = lines(graph).map(line => JSON.parse(line));
    assert.strictEqual(dutyRow.intent_id, fix);
    assert.strictEqual(scanRow.event, 'reuse_scan');
    assert.strictEqual(scanRow.ticket, legacyPrePr);
    assert.strictEqual(scanRow.hits, 0);
  } finally {
    os.userInfo = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

suite('log-event — a claimless base_merge carries only authenticated verification evidence');

function evidenceFixture() {
  const { dir, project, graph } = scratch();
  const ticket = 'T-62-01', planFile = '.planning/phases/62-x/62-01-PLAN.md';
  const planText = '## Verification commands\n\n- `node -e 1`\n';
  fs.mkdirSync(path.dirname(path.join(project, planFile)), { recursive: true });
  fs.writeFileSync(path.join(project, planFile), planText);
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: { [ticket]: { plan: planFile } } }));
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ [ticket]: { pr: 41 } }));
  const git = (...args) => require('node:child_process').execFileSync('git', ['-C', project,
    '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-qb', 'main');
  git('add', '-A');
  git('commit', '-qm', 'merged');
  const head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  const preload = path.join(dir, 'home.cjs');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(dir)} });\n`);
  const { evidence } = require(path.join(path.dirname(SCRIPT), 'host-verification.cjs'));
  const passed = { argv: ['node', '-e', '1'], outcome: 'passed', tree_after: tree };
  const record = ({ results = [passed], ...meta } = {}) => evidence(results, {
    stateRoot: path.join(fs.realpathSync(dir), '.local', 'state', 'shipyard', 'delivery-effects'), ticket,
    plan_sha256: require('node:crypto').createHash('sha256').update(planText).digest('hex'), ...meta,
  }).digest;
  const journal = (pairs) => run(project, ['base_merge', 'ticket=' + ticket, 'base=main', 'head=' + head, ...pairs],
    { NODE_OPTIONS: '--require=' + preload, SHIPYARD_EPIC_BINDING: undefined });
  return { dir, project, graph, tree, passed, record, journal };
}

test('a claimless record with a passing run is accepted with and without the recorded PR, once each', () => {
  const f = evidenceFixture();
  const pairs = ['verification_evidence=' + f.record(), 'merged_tree=' + f.tree];
  for (const args of [pairs, pairs, [...pairs, 'pr=41'], [...pairs, 'pr=41']]) {
    const result = f.journal(args);
    assert.strictEqual(result.status, 0, result.stderr);
  }
  const rows = lines(f.graph).map(line => JSON.parse(line));
  assert.deepStrictEqual(rows.map(row => [row.pr, row.merged_tree, 'verification_evidence=' + row.verification_evidence]),
    [[undefined, f.tree, pairs[0]], [41, f.tree, pairs[0]]]);
});

test('a claimless record that no authenticated evidence supports is refused', () => {
  const f = evidenceFixture();
  const good = f.record(), tree = 'merged_tree=' + f.tree;
  const proof = (digest) => 'verification_evidence=' + digest;
  const cases = {
    'one field only': [proof(good)],
    'the other field only': [tree],
    'unknown digest': [proof('2'.repeat(64)), tree],
    'another ticket': [proof(f.record({ ticket: 'T-62-02' })), tree],
    'another PLAN': [proof(f.record({ plan_sha256: '3'.repeat(64) })), tree],
    'another tree in the run': [proof(f.record({ results: [{ ...f.passed, tree_after: 'd'.repeat(40) }] })), tree],
    'a failed result': [proof(f.record({ results: [f.passed, { ...f.passed, outcome: 'failed' }] })), tree],
    'nothing configured': [proof(f.record({ results: [], configured: false })), tree],
    'a tree the head does not have': [proof(f.record({ results: [{ ...f.passed, tree_after: 'e'.repeat(40) }] })),
      'merged_tree=' + 'e'.repeat(40)],
    'a PR of another ticket': [proof(good), tree, 'pr=42'],
  };
  for (const [name, args] of Object.entries(cases)) {
    const result = f.journal(args);
    assert.notStrictEqual(result.status, 0, name);
    assert.match(result.stderr, /verification evidence refused/, name);
  }
  assert.deepStrictEqual(lines(f.graph), []);
});

test('a routine base_merge records neither evidence field', () => {
  const f = evidenceFixture();
  const result = f.journal(['pr=41', 'verification_evidence=', 'merged_tree=']);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(EVIDENCE.filter(key => key in JSON.parse(lines(f.graph)[0])), []);
});

done();
