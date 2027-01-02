'use strict';

// The sentinel decides two things a run must never improvise: who owns each open
// PR, and whether a PR may be merged. `duty` is pure (state in, verdict out) so
// it is tested end to end; `merge` refuses before it ever calls gh for every
// mandate violation, and those refusals are the safety property worth pinning —
// an auto-merge that fires on the wrong PR is not recoverable.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));
const { nativeModel, transcriptEvidence: testTranscriptEvidence } = require('./claude-test-evidence.cjs');
const {
  createDurableRecorder,
} = require('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
const {
  CLAUDE_MODEL_ALIASES,
  createClaudeWorkflowDispatch,
} = require('../../plugins/delivery-pipeline/scripts/claude-dispatch-adapter.cjs');

const SENTINEL = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'sentinel.cjs');
const roots = [];

// `configRaw` writes the config file BYTE FOR BYTE, which is the only way to
// build the one fixture that matters here: a config that cannot be parsed at all.
// JSON.stringify cannot produce one.
function project({ tickets, state, config, configRaw }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-sentinel-'));
  roots.push(root);
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets, epics: {} }));
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify(state));
  fs.writeFileSync(
    path.join(root, '.planning', 'config.json'),
    configRaw !== undefined ? configRaw : JSON.stringify(config || { pipeline: {} })
  );
  return root;
}

function run(root, args, opts = {}) {
  const graph = args.includes('--graph') ? [] : ['--graph', path.join(root, '.planning', 'graph')];
  const r = spawnSync(process.execPath, [SENTINEL, ...args, ...graph], {
    cwd: root,
    encoding: 'utf8',
    // The merge path re-reads the PR from LIVE GitHub by design, so every case
    // past the pre-gh refusals needs a `gh` on PATH that answers. `stubGh`
    // below builds one; the cases that must stay hermetic pass the deny-all.
    env: { ...process.env, ...(opts.env || {}) },
  });
  return { pid: r.pid, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const checks = (failing = 0, pending = 0, total = 3) => ({ total, failing, pending, none_reported: total === 0 });
const conform = { 'arch-review': 'conform', 'drift-check': 'fresh', checks: 'green' };
const green = {
  status: 'pr-open', pr: 9, draft: false, checks: checks(), gate: conform,
  merge_scope: 'stacked', pr_base: 'epic/01-x', epic: 'epic/01-x', branch: 'ticket/T-01-01-x',
};

suite('sentinel duty — one action per open PR');

test('failing checks are ci-fix, pending checks are wait-ci', () => {
  const root = project({
    tickets: { A: {}, B: {} },
    state: {
      A: { status: 'pr-open', pr: 1, checks: checks(2, 0), branch: 'ticket/A' },
      B: { status: 'pr-open', pr: 2, checks: checks(0, 3), branch: 'ticket/B' },
    },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.items.find((i) => i.ticket === 'A').action, 'ci-fix');
  assert.strictEqual(d.items.find((i) => i.ticket === 'B').action, 'wait-ci');
  assert.strictEqual(d.clear, false, 'a PR waiting on CI keeps the guard on duty');
});

test('a green PR with the conform trailer is a merge', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green } } });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.auto_merge, 'epic', 'auto-merge is the default');
  assert.strictEqual(d.items[0].action, 'merge');
  assert.strictEqual(d.actionable_count, 1);
});

test('without the trailer an epic PR merges without architecture dispatch', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green, gate: undefined } } });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  // Named for the role that does it, not for a stage. `finalize` bundled the
  // architecture verdict with readying the PR, so a `violation` and a clean pass
  // ended in the same action — and the name was not one the ladder could route.
  assert.strictEqual(d.items[0].action, 'merge');
});

test('duty holds a child whose base is an open human_checkpoint parent', () => {
  // The runs found this themselves: three of five escalations in one phase were
  // manual holds on exactly this, each citing the merge gate's base check. The
  // duty must say WHICH human and why — routing it to `human-merge` ("awaiting
  // merge") hides both.
  const root = project({
    tickets: { P: { human_checkpoint: true, branch: 'ticket/P' }, C: { primary_parent: 'P', branch: 'ticket/C' } },
    state: {
      P: { status: 'pr-open', pr: 1, draft: false, checks: checks(), branch: 'ticket/P' },
      C: { ...green, pr: 2, pr_base: 'ticket/P', branch: 'ticket/C' },
    },
  });
  const byId = Object.fromEntries(JSON.parse(run(root, ['duty', '--json']).stdout).items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId.C.action, 'wait-parent', byId.C.why);
  assert.ok(/human_checkpoint/.test(byId.C.why), byId.C.why);
});

test('and offers the merge again once that parent has landed', () => {
  // The control is the world AFTER the parent landed, which is not the same
  // state file with one status flipped: once P is merged its branch is a LIMB
  // (ADR-006 D3 — see the suite below), so a fixture that keeps `pr_base:
  // 'ticket/P'` here would be asserting the PR #52 shape as a pass. The real
  // retarget moves C's base onto the epic; that is the world this asserts.
  const root = project({
    tickets: { P: { human_checkpoint: true, branch: 'ticket/P' }, C: { primary_parent: 'P', branch: 'ticket/C' } },
    state: {
      P: { status: 'merged', pr: 1, branch: 'ticket/P' },
      C: { ...green, pr: 2, pr_base: 'epic/01-x', branch: 'ticket/C' },
    },
  });
  const byId = Object.fromEntries(JSON.parse(run(root, ['duty', '--json']).stdout).items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId.C.action, 'merge', byId.C.why);
});

test('a push onto an APPROVED PR is flagged as dismissing the approval', () => {
  // Field-observed: a conveyor push over a human approval dismissed it silently
  // and cost an apology plus a re-review round. The fix still must be pushed —
  // a red check on an approved PR is real work — so this is the duty CARRYING
  // the fact, not a refusal.
  const root = project({
    tickets: { A: {}, B: {} },
    state: {
      A: { status: 'pr-open', pr: 1, checks: checks(1, 0), branch: 'ticket/A', review_decision: 'APPROVED' },
      B: { status: 'pr-open', pr: 2, checks: checks(1, 0), branch: 'ticket/B' },
    },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  const byId = Object.fromEntries(d.items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId.A.action, 'ci-fix', 'the fix is still owed');
  assert.strictEqual(byId.A.dismisses_approval, true);
  assert.ok(/dismiss/.test(byId.A.why), 'the duty text must carry the warning to the fixer');
  assert.strictEqual(byId.B.dismisses_approval, undefined, 'an unapproved PR gets no such flag');
});

test('the merge action never carries the dismissal flag — merging is not a push', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, review_decision: 'APPROVED' } },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.items[0].action, 'merge');
  assert.strictEqual(d.items[0].dismisses_approval, undefined);
});

test('a child stacked on an open parent waits, and the parent is served first', () => {
  const root = project({
    tickets: { P: {}, C: { primary_parent: 'P' } },
    state: {
      P: { status: 'pr-open', pr: 1, checks: { failing: 1, pending: 0 } },
      C: { status: 'pr-open', pr: 2, checks: { failing: 1, pending: 0 } },
    },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  const byId = Object.fromEntries(d.items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId.P.action, 'ci-fix', 'the root is the work');
  // Anything done on the child now is provisional: the parent landing moves its
  // base, CI re-runs against different code, reviewers re-read a changed diff.
  assert.strictEqual(byId.C.action, 'wait-parent', byId.C.why);
  assert.strictEqual(d.items[0].ticket, 'P', 'shallowest first, so a caller taking the head gets the root');
  assert.strictEqual(d.actionable_count, 1, 'the child is not actionable while the parent moves');
});

test('a parent waiting on a PERSON does not freeze its subtree', () => {
  // The deadlock this guard exists for: a checkpointed parent can sit for hours,
  // and deferring behind it would stop the whole stack for exactly that long.
  const root = project({
    tickets: { P: { human_checkpoint: true }, C: { primary_parent: 'P' } },
    state: {
      P: { status: 'pr-open', pr: 1, pr_base: 'epic/01-x', epic: 'epic/01-x', checks: { failing: 0, pending: 0 }, gate: { 'arch-review': 'conform' } },
      C: { status: 'pr-open', pr: 2, checks: { failing: 1, pending: 0 } },
    },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  const byId = Object.fromEntries(d.items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId.P.action, 'human');
  assert.strictEqual(byId.C.action, 'ci-fix', 'the child keeps moving when its parent is a human\'s to unblock');
});

test('a certified draft is only owed the undraft — no agent, no model', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, draft: true, gate: { 'arch-review': 'conform' } } },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.items[0].action, 'undraft');
});

test('an epic draft is readied without architecture review', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, draft: true, gate: undefined } },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.items[0].action, 'undraft');
  assert.strictEqual(d.items[0].architecture.status, 'skipped-by-target');
});

test('auto_merge: off hands the merge back to a human', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green } },
    config: { pipeline: { auto_merge: 'off' } },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.auto_merge, 'off');
  assert.strictEqual(d.items[0].action, 'human-merge');
  assert.strictEqual(d.clear, true, 'nothing left for the guard once the human owns it');
});

test('direct-to-main never auto-merges: the ticket PR targets the integration branch', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, merge_scope: undefined, pr_base: 'main' } },
    config: { pipeline: { integration_mode: 'direct-to-main' } },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.auto_merge, 'off');
  assert.ok(/integration_mode is direct-to-main/.test(d.auto_merge_note));
});

test('a human_checkpoint ticket is the human\'s, whatever the gate says', () => {
  const root = project({ tickets: { A: { human_checkpoint: true } }, state: { A: { ...green } } });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.items[0].action, 'human');
});

test('a run-parked ticket stays parked instead of being re-offered forever', () => {
  const root = project({ tickets: { A: {} }, state: { A: { status: 'pr-open', pr: 1, checks: checks(1, 0), branch: 'x' } } });
  const d = JSON.parse(run(root, ['duty', '--json', '--parked', 'A']).stdout);
  assert.strictEqual(d.items[0].action, 'parked');
  assert.strictEqual(d.clear, true);
});

test('merged and pending tickets are not the guard\'s business', () => {
  const root = project({
    tickets: { A: {}, B: {} },
    state: { A: { status: 'merged', pr: 1 }, B: { status: 'pending', ready: true } },
  });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.strictEqual(d.guarded, 0);
  assert.strictEqual(d.clear, true);
});

test('no CI checks at all is reported as "nothing ran", not as verified', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green, checks: checks(0, 0, 0) } } });
  const d = JSON.parse(run(root, ['duty', '--json']).stdout);
  assert.ok(/nothing ran/.test(d.items[0].checks_note));
});

suite('sentinel merge — the refusals that must happen before any gh call');

test('auto_merge: off refuses outright', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green } },
    config: { pipeline: { auto_merge: 'off' } },
  });
  const { stdout } = run(root, ['merge', 'A', '--json']);
  const r = JSON.parse(stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.ok(/auto-merge refused/.test(r.blockers[0]));
});

test('a human_checkpoint ticket is refused by contract', () => {
  const root = project({ tickets: { A: { human_checkpoint: true } }, state: { A: { ...green } } });
  const r = JSON.parse(run(root, ['merge', 'A', '--json']).stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.ok(/human_checkpoint/.test(r.blockers[0]));
});

test('a ticket that is not pr-open is refused', () => {
  const root = project({ tickets: { A: {} }, state: { A: { status: 'branched', branch: 'x' } } });
  const r = JSON.parse(run(root, ['merge', 'A', '--json']).stdout).results[0];
  assert.ok(/not pr-open/.test(r.blockers[0]));
});

test('an unknown ticket is refused rather than guessed at', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green } } });
  const r = JSON.parse(run(root, ['merge', 'NOPE', '--json']).stdout).results[0];
  assert.ok(/unknown ticket/.test(r.blockers[0]));
});

test('merge --all with nothing mergeable is a no-op, not an error', () => {
  const root = project({ tickets: { A: {} }, state: { A: { status: 'pr-open', pr: 1, checks: checks(1, 0), branch: 'x' } } });
  const out = run(root, ['merge', '--all', '--json']);
  assert.strictEqual(out.status, 0);
  assert.deepStrictEqual(JSON.parse(out.stdout).results, []);
});

test('a refusal exits 0 — the guard keeps working on the other PRs', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green } },
    config: { pipeline: { auto_merge: 'off' } },
  });
  assert.strictEqual(run(root, ['merge', 'A']).status, 0);
});

suite('sentinel report');

test('the report lists what landed and what still needs a human', () => {
  const root = project({
    tickets: { A: {}, B: { human_checkpoint: true } },
    state: { A: { status: 'merged', pr: 1 }, B: { ...green, pr: 2 } },
  });
  fs.appendFileSync(
    path.join(root, '.planning', 'graph', 'delivery-log.jsonl'),
    JSON.stringify({ ts: new Date().toISOString(), event: 'merge', ticket: 'A', pr: 1, base: 'epic/01-x' }) + '\n'
  );
  const { stdout } = run(root, ['report']);
  assert.ok(stdout.includes('merged into the stack: A (PR #1 → epic/01-x)'));
  assert.ok(stdout.includes('needs a human'));
  assert.ok(/epic → integration PR stays a human merge/.test(stdout));
});

test('missing state is an actionable error, not a crash', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-sentinel-bare-'));
  roots.push(root);
  const r = run(root, ['duty']);
  assert.strictEqual(r.status, 1);
  assert.ok(/run state-sync/.test(r.stderr));
});


// ── pre-authorization (ADR-001 D6) ──────────────────────────────────────────
//
// `delivery.preauthorized` (T-21-01) records that the judgement a
// `human_checkpoint` asks for was supplied by a person while the ticket set was
// approved. Nothing read it until now. Two properties are non-negotiable, and
// each has its own case below: pre-authorization must never reach the
// epic → integration boundary, and the board and the guard must answer every
// combination the same way — through the same predicate, not through two copies
// of it.

const { parentIsMoving } = require(path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'parent-moving.cjs'
));
const { computeFront, needsHuman } = require(path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'front.cjs'
));

// A `gh` that answers exactly the calls `sentinel.cjs merge` makes. The gate
// re-reads the PR from LIVE GitHub by design, so every assertion past the
// pre-gh refusals needs one. Answers come from the environment so a single
// script serves every case.
function stubGh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-ghstub-'));
  roots.push(dir);
  const script = [
    '#!/bin/sh',
    'argv="$*"',
    // Two of this ticket's rules are about the ARGUMENTS of a gh call — the
    // `--match-head-commit` on the squash, and the ABSENCE of `--repo` on the
    // compare (`gh api` does not accept it) — and an argv log is the only place
    // a test can see them. Written only when a case asks for one.
    'if [ -n "${STUB_LOG:-}" ]; then printf \'%s\\n\' "$argv" >> "$STUB_LOG"; fi',
    'case "$argv" in',
    // `headRefOid` is the live head the conform trailer is bound to, and
    // STUB_TRAILER_HEAD is the head the trailer CLAIMS. Both are unset by
    // default — an absent head on both sides is the pre-head-binding case, and
    // `${VAR:+…}` adds nothing at all rather than an empty `head=`.
    '  "pr view "*)',
    '    printf \'{"number":%s,"state":"OPEN","isDraft":false,"isCrossRepository":false,"baseRefName":"%s","baseRefOid":"%s","headRefName":"%s","headRefOid":"%s","createdAt":"%s","mergeStateStatus":"%s","reviewDecision":%s,"author":{"login":"%s"},"body":"gate_status: arch-review=conform%s, checks=green","title":"%s","url":"%s"}\\n\' "${STUB_PR:-9}" "${STUB_BASE}" "${STUB_BASE_OID:-}" "${STUB_HEAD}" "${STUB_HEAD_OID:-}" "${STUB_CREATED_AT:-2026-09-30T12:00:00Z}" "${STUB_MERGE_STATE:-CLEAN}" "${STUB_REVIEW_DECISION:-null}" "${STUB_AUTHOR:-owner}" "${STUB_TRAILER_HEAD:+, head=$STUB_TRAILER_HEAD}" "${STUB_PR_TITLE:-}" "${STUB_PR_URL:-}" ;;',
    // The rows carry gh's own `bucket`, because check-state.cjs reads that
    // field and a row without one is PENDING by its fail-closed rule — a
    // bucket-less stub would leave every merge case waiting on CI forever.
    // STUB_CHECKS lets one case hand over a different pipeline; `${VAR:-json}`
    // cannot carry the default (the first `}` would close the expansion).
    // STUB_CHECKS_FAIL is the call that DOES NOT ANSWER: `gh` prints the cause to
    // stderr, nothing to stdout, and exits non-zero — a 503, a rate limit, an old
    // `gh` rejecting `--json bucket`. STUB_CHECKS_EXIT is separate on purpose,
    // because `gh pr checks` reports CI state through its exit code while still
    // printing the JSON (1 = a check failed OR the PR has no checks, 8 = pending),
    // so a non-zero exit WITH output is data and must stay tellable from this.
    '  "pr checks "*)',
    '    if [ -n "${STUB_CHECKS_FAIL:-}" ]; then echo "$STUB_CHECKS_FAIL" >&2; exit "${STUB_CHECKS_EXIT:-1}"; fi',
    '    if [ -n "${STUB_CHECKS:-}" ]; then echo "$STUB_CHECKS";',
    '    else echo \'[{"name":"test-fast","state":"SUCCESS","bucket":"pass"}]\'; fi',
    '    exit "${STUB_CHECKS_EXIT:-0}" ;;',
    '  "repo view --json owner,name"*) echo \'{"owner":{"login":"acme"},"name":"demo"}\' ;;',
    // Matches both the local form (`repo view --json …`) and the foreign one
    // (`repo view acme/other --json …`) — a ticket in a sibling repository asks
    // that repository for its default branch.
    '  "repo view "*"defaultBranchRef"*) echo "${STUB_DEFAULT_BRANCH:-main}" ;;',
    '  "api graphql"*) echo \'{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}}\' ;;',
    '  "api repos/"*"/issues/"*"/comments"*) echo "${STUB_COMMENTS:-[]}" ;;',
    '  "api repos/"*"/pulls/"*"/reviews"*) echo "${STUB_REVIEWS:-[]}" ;;',
    '  "api repos/"*"/pulls/"*)',
    '    if [ "$2" = "${STUB_PR_ENDPOINT:-}" ]; then printf \'%s\\n\' "$STUB_REST_PR"; exit 0; fi',
    '    number="${2##*/}"; repo="${2%/pulls/*}"; repo="${repo#repos/}"',
    '    printf \'{"number":%s,"state":"open","head":{"ref":"%s","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","repo":{"full_name":"%s"}},"base":{"ref":"%s","repo":{"full_name":"%s"}}}\\n\' "$number" "${STUB_CHILD_ONLY_HEAD:-ticket/T-C}" "$repo" "$STUB_HEAD" "$repo" ;;',
    '  "api repos/"*"/rules/branches/"*)',
    '    if [ -n "${STUB_RULES_FAIL:-}" ]; then echo "HTTP 403" >&2; exit 1; fi',
    '    echo "${STUB_RULES:-[]}" ;;',
    '  "api repos/"*"/branches/"*) echo \'{"protected":false}\' ;;',
    '  "api -X POST "*"/requested_reviewers"*)',
    '    if [ -n "${STUB_REQUEST_FAIL:-}" ]; then echo "HTTP 403" >&2; exit 1; fi',
    '    echo \'{}\' ;;',
    '  "pr comment "*)',
    '    if [ -n "${STUB_REQUEST_FAIL:-}" ]; then echo "HTTP 403" >&2; exit 1; fi',
    '    echo "commented" ;;',
    '  "api repos/"*"/contents/"*)',
    '    case "$argv" in',
    '      *"/contents/src?ref=$STUB_HEAD_OID"*) echo "$STUB_HEAD_CONTENTS" ;;',
    '      *"/contents/src?ref=epic%2F24-x"*) echo "$STUB_EPIC_CONTENTS" ;;',
    '      *"/contents/src/file.txt?ref=$STUB_HEAD_OID"*)',
    '        if [ -n "${STUB_HEAD_FILE:-}" ]; then echo "$STUB_HEAD_FILE"; else echo "gh: HTTP 404: Not Found" >&2; exit 1; fi ;;',
    '      *"/contents/src/file.txt?ref=epic%2F24-x"*)',
    '        if [ -n "${STUB_EPIC_FILE:-}" ]; then echo "$STUB_EPIC_FILE"; else echo "gh: HTTP 404: Not Found" >&2; exit 1; fi ;;',
    '      *) echo "gh: HTTP 404: Not Found" >&2; exit 1 ;;',
    '    esac ;;',
    '  "api repos/"*"/git/trees/"*) echo "$STUB_TREE_JSON" ;;',
    // The compare endpoint is repo-QUALIFIED now (`repos/<owner>/<name>/…`), so
    // the pattern must not name the `{owner}/{repo}` placeholders. STUB_COMPARE_FAIL
    // is the "gh could not answer" case, which must refuse rather than pass.
    '  "api repos/"*"/compare/"*)',
    '    if [ -n "${STUB_COMPARE_FAIL:-}" ]; then echo "gh: HTTP 404: Not Found" >&2; exit 1; fi',
    '    echo "${STUB_BEHIND:-0}" ;;',
    // The post-merge retarget asks GitHub for each child's OPEN PR instead of
    // trusting the last sync. STUB_CHILD_FAIL is the unreachable case, which
    // falls back to the cached board and says so.
    '  "pr list --head "*)',
    '    if [ -n "${STUB_CHILD_FAIL:-}" ]; then echo "gh: could not list" >&2; exit 1; fi',
    '    if [ -n "${STUB_CHILD_ONLY_HEAD:-}" ] && [ "$4" != "$STUB_CHILD_ONLY_HEAD" ]; then echo "[]"; else echo "${STUB_CHILD_PRS:-[]}"; fi ;;',
    '  "pr merge "*) echo "squash-merged" ;;',
    '  "pr edit "*) echo "retargeted" ;;',
    '  *) echo "stub gh: unhandled call: $argv" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'gh'), script, { mode: 0o755 });
  return dir;
}

// The opposite stub: a `gh` that answers nothing. A refusal that must happen
// BEFORE any network call is only pinned as such if the network cannot answer.
function denyGh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-ghdeny-'));
  roots.push(dir);
  fs.writeFileSync(
    path.join(dir, 'gh'),
    '#!/bin/sh\necho "gh: refused — this case must not need GitHub" >&2\nexit 1\n',
    { mode: 0o755 }
  );
  return dir;
}

const onPath = (dir, extra = {}) => ({ PATH: dir + path.delimiter + process.env.PATH, ...extra });

suite('pre-authorization — the board and the guard, driven from ONE state');

// Built once and handed to BOTH readers: the sentinel receives them through the
// project on disk, `computeFront` receives the very same objects. Two parallel
// tests, one per file, is exactly the shape this ticket exists to remove —
// `checkpointParent` lived twice (front.cjs:95, sentinel.cjs:233) and a second
// condition added to two copies is how a rule comes to contradict itself.
const agreeTickets = {
  'T-PRE': { human_checkpoint: true, preauthorized: true, branch: 'ticket/T-PRE', epic: 'epic/21-x' },
  'T-HOLD': { human_checkpoint: true, branch: 'ticket/T-HOLD', epic: 'epic/21-x' },
  'T-PLAIN': { branch: 'ticket/T-PLAIN', epic: 'epic/21-x' },
  'C-PRE': { primary_parent: 'T-PRE', branch: 'ticket/C-PRE', epic: 'epic/21-x' },
  'C-HOLD': { primary_parent: 'T-HOLD', branch: 'ticket/C-HOLD', epic: 'epic/21-x' },
  // The ORDINARY hold, added when `parentIsMoving` moved into its own module:
  // a child of a parent nobody is waiting on personally. The guard has always
  // answered `wait-parent` here; the board used to answer `merge`, so this row
  // is what puts the new `waiting.parent` bucket under the agreement invariant
  // below rather than under a table of its own.
  'C-PLAIN': { primary_parent: 'T-PLAIN', branch: 'ticket/C-PLAIN', epic: 'epic/21-x' },
};
const openGreen = (pr, branch, base) => ({
  status: 'pr-open', pr, draft: false, checks: checks(), gate: conform,
  merge_scope: 'stacked', pr_base: base, epic: 'epic/21-x', branch,
});
const agreeState = {
  'T-PRE': openGreen(11, 'ticket/T-PRE', 'epic/21-x'),
  'T-HOLD': openGreen(12, 'ticket/T-HOLD', 'epic/21-x'),
  'T-PLAIN': openGreen(13, 'ticket/T-PLAIN', 'epic/21-x'),
  'C-PRE': openGreen(14, 'ticket/C-PRE', 'ticket/T-PRE'),
  'C-HOLD': openGreen(15, 'ticket/C-HOLD', 'ticket/T-HOLD'),
  'C-PLAIN': openGreen(16, 'ticket/C-PLAIN', 'ticket/T-PLAIN'),
};

test('front and sentinel agree on every pre-authorization combination', () => {
  const root = project({ tickets: agreeTickets, state: agreeState });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  const duty = Object.fromEntries(d.items.map((i) => [i.ticket, i]));
  // project()'s default config leaves auto_merge at its 'epic' default and
  // integration_mode at 'epic-stacked', which is what AUTO_MERGE resolves to
  // inside the subprocess — so `{ autoMerge: true }` asks the board the SAME
  // question. Asserted, not assumed: a config drift here would make the two
  // sides disagree for a reason that has nothing to do with the predicate.
  assert.strictEqual(d.auto_merge, 'epic');
  const f = computeFront(agreeTickets, agreeState, { autoMerge: true });

  const bucketOf = (id) => {
    for (const [k, v] of Object.entries(f.actionable)) if (v.includes(id)) return `actionable.${k}`;
    for (const [k, v] of Object.entries(f.waiting)) if (v.includes(id)) return `waiting.${k}`;
    for (const [k, v] of Object.entries(f.parked)) if (v.includes(id)) return `parked.${k}`;
    return 'nowhere';
  };
  const expected = {
    // pre-authorized: the person answered at plan time, so the guard lands it
    'T-PRE': { action: 'merge', bucket: 'actionable.merge' },
    // an ordinary ticket — the positive control that keeps the merge sets below
    // from being trivially equal because nothing is ever mergeable
    'T-PLAIN': { action: 'merge', bucket: 'actionable.merge' },
    // un-authorized: unchanged, a person still holds the key
    'T-HOLD': { action: 'human', bucket: 'waiting.human' },
    // a child never lands into an OPEN checkpoint parent, authorized or not:
    // pre-authorization covers that parent's own merge, not merges INTO it
    'C-PRE': { action: 'wait-parent', bucket: 'waiting.human' },
    'C-HOLD': { action: 'wait-parent', bucket: 'waiting.human' },
    // …and a child of an ORDINARY open parent is the same refusal for a
    // different reason: nobody is being waited FOR, the guard is driving the
    // parent itself. Same action, a different bucket, because the remedies are
    // not the same.
    'C-PLAIN': { action: 'wait-parent', bucket: 'waiting.parent' },
  };
  for (const [id, want] of Object.entries(expected)) {
    assert.strictEqual(duty[id].action, want.action, `${id} duty says ${duty[id].action}: ${duty[id].why}`);
    assert.strictEqual(bucketOf(id), want.bucket, `${id} front says ${bucketOf(id)}: ${f.why[id]}`);
  }

  // The invariant, DERIVED from the two answers rather than restated as a third
  // table: whatever the rows above say, the guard's merge and the board's merge
  // bucket must name the same set. The front must never offer what the guard
  // refuses — nor withhold what it would take.
  const guardMerges = d.items.filter((i) => i.action === 'merge').map((i) => i.ticket).sort();
  assert.deepStrictEqual(guardMerges, f.actionable.merge.slice().sort(),
    `guard merges ${guardMerges} vs board merges ${f.actionable.merge}`);
  // Same for actionability as a whole — `wait-parent` and `human` are the
  // guard's two ways of saying "not now", and both must leave the board's
  // actionable buckets empty of that ticket.
  const GUARD_ACTIONABLE = new Set(['ci-fix', 'review-fix', 'arch-review', 'undraft', 'merge']);
  const guardActionable = d.items.filter((i) => GUARD_ACTIONABLE.has(i.action)).map((i) => i.ticket).sort();
  const boardActionable = Object.values(f.actionable).flat().sort();
  assert.deepStrictEqual(guardActionable, boardActionable,
    `guard actionable ${guardActionable} vs board actionable ${boardActionable}`);
  // Negative control for both deepStrictEquals: two empty lists are equal, so
  // the agreement above is only evidence if the sets are non-empty and are the
  // ones the table named.
  assert.deepStrictEqual(guardMerges, ['T-PLAIN', 'T-PRE']);

  // A hold is a hold, not a park: nobody owes work on a checkpoint child.
  assert.deepStrictEqual(f.parked.blocked, []);
  // Each held child's reason names WHICH parent, and the pre-authorized one
  // says the parent lands first rather than implying a person is reading it.
  assert.ok(/T-PRE/.test(f.why['C-PRE']), f.why['C-PRE']);
  assert.ok(/pre-authorized/.test(f.why['C-PRE']), f.why['C-PRE']);
  assert.ok(/T-PRE/.test(duty['C-PRE'].why), duty['C-PRE'].why);
  assert.ok(/pre-authorized/.test(duty['C-PRE'].why), duty['C-PRE'].why);
  assert.ok(/T-HOLD/.test(f.why['C-HOLD']), f.why['C-HOLD']);
  assert.ok(/human_checkpoint/.test(f.why['C-HOLD']), f.why['C-HOLD']);
  // The ordinary hold names its parent too, and the board says which parent
  // ci-wait.cjs should be watching.
  assert.ok(/T-PLAIN/.test(f.why['C-PLAIN']), f.why['C-PLAIN']);
  assert.strictEqual(f.parent_of['C-PLAIN'], 'T-PLAIN');
});

test('parentIsMoving is the one both files ask, and it answers over the caller\'s graph', () => {
  // The extraction's own assertion. Paired with the agreement test above, which
  // is what actually catches a second copy being reintroduced.
  assert.strictEqual(parentIsMoving('C-PLAIN', { tickets: agreeTickets, state: agreeState }), true);
  assert.strictEqual(parentIsMoving('T-PLAIN', { tickets: agreeTickets, state: agreeState }), false,
    'a root has no parent');
  assert.strictEqual(parentIsMoving('C-HOLD', { tickets: agreeTickets, state: agreeState }), false,
    'a checkpoint parent never holds its child from being driven to green');
  assert.strictEqual(parentIsMoving('C-PRE', { tickets: agreeTickets, state: agreeState }), false,
    'nor a PRE-AUTHORIZED one: the exception reads human_checkpoint, not needsHuman');
  assert.strictEqual(
    parentIsMoving('C-PLAIN', { tickets: agreeTickets, state: agreeState, parked: new Set(['T-PLAIN']) }),
    false,
    'a parked parent is not being driven — the guard reads its own PARKED set here',
  );
  assert.strictEqual(
    parentIsMoving('C-PLAIN', { tickets: agreeTickets, state: agreeState, parked: ['T-PLAIN'] }),
    false,
    'and an array is accepted as well as a Set, because the two callers hold it differently',
  );
  assert.strictEqual(
    parentIsMoving('C-PLAIN', {
      tickets: agreeTickets,
      state: { ...agreeState, 'T-PLAIN': { ...agreeState['T-PLAIN'], status: 'merged' } },
    }),
    false,
    'a landed parent has already moved the base',
  );
});

test('the shared predicate is the one both files import', () => {
  // The reduction to one home is the ticket's goal, not an aside. If a second
  // copy is ever reintroduced this assertion still passes — so it is paired
  // with the agreement test above, which is what actually catches divergence.
  assert.strictEqual(typeof needsHuman, 'function');
  assert.strictEqual(needsHuman({ human_checkpoint: true }), true);
  assert.strictEqual(needsHuman({ human_checkpoint: true, preauthorized: true }), false);
});

suite('pre-authorization — the epic → integration boundary is not negotiable');

const epicTickets = {
  'T-PRE': { human_checkpoint: true, preauthorized: true, branch: 'ticket/T-PRE', epic: 'epic/21-x' },
  'T-TWO': { human_checkpoint: true, preauthorized: true, branch: 'ticket/T-TWO', epic: 'epic/21-x' },
};
// `git.base_branch` makes integrationBranchOf() answer without asking gh, so
// the stub only has to serve the PR itself.
const epicConfig = { pipeline: {}, git: { base_branch: 'main' } };

test('a PR targeting the integration branch is refused though every ticket is pre-authorized', () => {
  const root = project({
    tickets: epicTickets,
    state: {
      'T-PRE': { ...openGreen(9, 'ticket/T-PRE', 'main'), merge_scope: 'integration' },
      'T-TWO': openGreen(10, 'ticket/T-TWO', 'epic/21-x'),
    },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'main', STUB_HEAD: 'ticket/T-PRE', STUB_PR: '9' });
  const r = JSON.parse(run(root, ['merge', 'T-PRE', '--json'], { env }).stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.strictEqual(r.would_merge, undefined, 'not even a dry run may say it would land');
  assert.ok(r.blockers.some((b) => /integration.*architecture|architecture.*integration|integration branch/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /human/.test(b)), r.blockers.join('; '));
});

test('direct integration duty counts current architecture as a human merge handoff', () => {
  const current = { authenticated: true, pr: 9, head: 'a'.repeat(40),
    base_commit: 'c'.repeat(40), base: 'main', verdict: 'conform' };
  const root = project({ tickets: { A: { branch: 'ticket/A', epic: 'epic/24-x' } },
    state: { A: { ...openGreen(9, 'ticket/A', 'main'), merge_scope: 'integration',
      head_sha: current.head, pr_base_sha: current.base_commit, authenticated_architecture: current } },
    config: epicConfig });
  const env = onPath(stubGh(), { STUB_BASE: 'main', STUB_HEAD: 'ticket/A', STUB_PR: '9' });
  const duty = JSON.parse(run(root, ['duty', '--json'], { env }).stdout);
  assert.strictEqual(duty.items[0].action, 'human-merge');
  assert.strictEqual(duty.human_count, 1);
  assert.strictEqual(duty.actionable_count, 0);
  assert.strictEqual(duty.waiting_count, 0);
  assert.strictEqual(duty.clear, true);
  for (const verdict of [null, { ...current, pr: 10 }, { ...current, head: 'b'.repeat(40) },
    { ...current, base_commit: 'd'.repeat(40) }, { ...current, base: 'another-base' }]) {
    const file = path.join(root, '.planning/graph/delivery-state.json');
    const state = JSON.parse(fs.readFileSync(file)); state.A.authenticated_architecture = verdict;
    fs.writeFileSync(file, JSON.stringify(state));
    const stale = JSON.parse(run(root, ['duty', '--json'], { env }).stdout);
    assert.strictEqual(stale.items[0].action, 'arch-review');
    assert.strictEqual(stale.actionable_count, 1);
    assert.strictEqual(stale.clear, false);
  }
});

test('foreign integration lookup uses planning Git identity and keeps checkout availability guard', () => {
  const repo = 'acme/other';
  const root = fs.realpathSync(project({
    tickets: { 'T-FR': { phase: 24, branch: 'ticket/T-FR', epic: 'epic/24-x', repo } },
    state: { 'T-FR': { ...openGreen(9, 'ticket/T-FR', 'main'), repo, merge_scope: 'integration' } },
    config: epicConfig,
  }));
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-foreign-'));
  roots.push(foreign);
  for (const checkout of [root, foreign]) execFileSync('git', ['-C', checkout, 'init'], {stdio:'ignore'});
  execFileSync('git', ['-C', foreign, 'remote', 'add', 'origin', 'https://github.com/' + repo + '.git']);
  const common = checkout => execFileSync('git', ['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {encoding:'utf8'}).trim();
  assert.notStrictEqual(common(root), common(foreign));
  const configPath = path.join(root,'.planning/config.json');
  fs.writeFileSync(configPath, JSON.stringify({...epicConfig,pipeline:{repos:{[repo]:foreign}}}));
  const observed = path.join(root,'verdict-call.json');
  const preload = path.join(root,'verdict-preload.cjs');
  const artifactModule = path.join(path.dirname(SENTINEL),'role-artifact.cjs');
  fs.writeFileSync(preload, `const fs=require('fs'),target=${JSON.stringify(artifactModule)};
const original=require(target);
const observe=(role,input)=>{fs.appendFileSync(${JSON.stringify(observed)},JSON.stringify({role,input})+'\\n');return process.env.STUB_ARCHITECTURE_MISSING==='1'?null:{authenticated:true,verdict:'conform'};};
require.cache[require.resolve(target)].exports={...original,currentArchitectureVerdict:input=>observe('architecture',input)};`);
  const env = onPath(stubGh(), {STUB_BASE:'main',STUB_BASE_OID:'c'.repeat(40),STUB_HEAD:'ticket/T-FR',STUB_PR:'9',STUB_HEAD_OID:'a'.repeat(40),STUB_ARCHITECTURE_MISSING:'0',NODE_OPTIONS:'--require=' + preload});
  const result = run(root,['merge','T-FR','--json','--dry-run'],{env});
  assert.strictEqual(result.status,0,result.stderr);
  assert.ok(fs.existsSync(observed),result.stdout);
  const observations = () => fs.readFileSync(observed,'utf8').trim().split('\n').map(JSON.parse);
  const inputs = observations();
  assert.deepStrictEqual(inputs.map(({role})=>role),['architecture']);
  for (const {input} of inputs) {
    assert.strictEqual(input.worktreePath,fs.realpathSync(root));
    assert.strictEqual(input.repo,repo);
    assert.strictEqual(input.graphDir,fs.realpathSync(path.join(root,'.planning/graph')));
    assert.strictEqual(input.pr,9);
    assert.strictEqual(input.head,'a'.repeat(40));
    assert.strictEqual(input.headBranch,'ticket/T-FR');
    assert.strictEqual(input.baseName,'main');
    assert.strictEqual(input.baseCommit,'c'.repeat(40));
  }
  const row = JSON.parse(result.stdout).results[0];
  assert.strictEqual(row.merged,false);
  assert.strictEqual(row.would_merge,undefined);
  assert.ok(row.blockers.some(b=>/human/.test(b)),row.blockers.join('; '));
  fs.unlinkSync(observed);
  const unavailableRole = run(root,['merge','T-FR','--json','--dry-run'],{env:{...env,STUB_ARCHITECTURE_MISSING:'1'}});
  assert.strictEqual(unavailableRole.status,0,unavailableRole.stderr);
  assert.deepStrictEqual(observations().map(({role})=>role),['architecture']);
  const roleRow = JSON.parse(unavailableRole.stdout).results[0];
  assert.strictEqual(roleRow.merged,false);
  assert.strictEqual(roleRow.would_merge,undefined);
  assert.ok(roleRow.blockers.some(b=>/fresh authenticated architecture/.test(b)),roleRow.blockers.join('; '));
  fs.unlinkSync(observed);
  const incomplete = run(root,['merge','T-FR','--json','--dry-run'],{env:{...env,STUB_BASE_OID:''}});
  assert.strictEqual(incomplete.status,0,incomplete.stderr);
  assert.strictEqual(fs.existsSync(observed),false);
  assert.ok(JSON.parse(incomplete.stdout).results[0].blockers.some(b=>/live current review PR identity is incomplete/.test(b)));
  const config = JSON.parse(fs.readFileSync(configPath));
  const absent = foreign + '-missing';
  fs.rmSync(foreign,{recursive:true,force:true});
  assert.strictEqual(fs.existsSync(foreign),false);
  assert.strictEqual(fs.existsSync(absent),false);
  const enclosing = spawnSync('git',['-C',path.dirname(absent),'rev-parse','--show-toplevel'],{encoding:'utf8'});
  assert.strictEqual(enclosing.status,128,enclosing.stderr);
  assert.match(enclosing.stderr,/not a git repository/);
  assert.ok(fs.existsSync(path.join(root,'.git')));
  for (const namespace of ['pipeline','delivery_pipeline']) {
    config[namespace] = {...config[namespace],repos:{...config[namespace]?.repos,[repo]:absent}};
  }
  fs.writeFileSync(configPath,JSON.stringify(config));
  const effective = require(path.join(path.dirname(SENTINEL),'pipeline-config.cjs')).loadConfig(root);
  assert.strictEqual(effective.valid,true);
  assert.strictEqual(effective.config.repos[repo],absent);
  const resolution = require(path.join(path.dirname(SENTINEL),'repo-resolve.cjs')).resolveRepository({
    ticket:'T-FR',repo,config:effective.config,configValid:effective.valid,projectRoot:root,
  });
  assert.strictEqual(resolution.executable,false);
  assert.strictEqual(resolution.resolution,'track-only');
  const missing = run(root,['merge','T-FR','--json','--dry-run'],{env});
  assert.strictEqual(missing.status,0,missing.stderr);
  assert.strictEqual(fs.existsSync(observed),false);
  const missingRow = JSON.parse(missing.stdout).results[0];
  assert.strictEqual(missingRow.merged,false);
  assert.strictEqual(missingRow.would_merge,undefined);
  assert.strictEqual(missingRow.architecture.verdict,undefined);
  assert.strictEqual(missingRow.integration,undefined);
  assert.ok(missingRow.blockers.some(b=>/fresh authenticated architecture/.test(b)));
});

test('...and the SAME pre-authorized ticket does land on its epic (the control)', () => {
  // Without this the refusal above proves nothing: a gate that refuses
  // everything would satisfy it.
  const root = project({
    tickets: epicTickets,
    state: { 'T-PRE': openGreen(9, 'ticket/T-PRE', 'epic/21-x'), 'T-TWO': openGreen(10, 'ticket/T-TWO', 'epic/21-x') },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-PRE', STUB_PR: '9' });
  const r = JSON.parse(run(root, ['merge', 'T-PRE', '--json', '--dry-run'], { env }).stdout).results[0];
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.preauthorized, true, 'the result records WHY the checkpoint was passable');
});

const DOGFOOD_ENV = { SHIPYARD_INSTALL_KIND: 'dogfood', SHIPYARD_SOURCE_SHA: 'a'.repeat(40), SHIPYARD_SOURCE_DIRTY: '1' };

test('a dogfood host is refused a merge into the integration branch', () => {
  const root = project({
    tickets: epicTickets,
    state: {
      'T-PRE': { ...openGreen(9, 'ticket/T-PRE', 'main'), merge_scope: 'integration' },
      'T-TWO': openGreen(10, 'ticket/T-TWO', 'epic/21-x'),
    },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { ...DOGFOOD_ENV, STUB_BASE: 'main', STUB_HEAD: 'ticket/T-PRE', STUB_PR: '9' });
  const r = JSON.parse(run(root, ['merge', 'T-PRE', '--json'], { env }).stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /integration.*architecture|architecture.*integration|integration branch/.test(b)), r.blockers.join('; '));
});

test('a dogfood host is not refused by the integration-branch guard on an epic base', () => {
  const root = project({
    tickets: epicTickets,
    state: { 'T-PRE': openGreen(9, 'ticket/T-PRE', 'epic/21-x'), 'T-TWO': openGreen(10, 'ticket/T-TWO', 'epic/21-x') },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { ...DOGFOOD_ENV, STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-PRE', STUB_PR: '9' });
  const r = JSON.parse(run(root, ['merge', 'T-PRE', '--json', '--dry-run'], { env }).stdout).results[0];
  assert.ok(!(r.blockers || []).some((b) => /integration.*architecture|architecture.*integration|integration branch/.test(b)), (r.blockers || []).join('; '));
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('an un-authorized checkpoint is still refused, in today\'s words, before any gh call', () => {
  const root = project({
    tickets: { 'T-HOLD': { human_checkpoint: true, branch: 'ticket/T-HOLD', epic: 'epic/21-x' } },
    state: { 'T-HOLD': openGreen(9, 'ticket/T-HOLD', 'epic/21-x') },
    config: epicConfig,
  });
  const r = JSON.parse(run(root, ['merge', 'T-HOLD', '--json'], { env: onPath(denyGh()) }).stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.deepStrictEqual(r.blockers, ['human_checkpoint ticket — the merge is the human\'s by contract']);
  assert.strictEqual(r.preauthorized, undefined, 'nothing to record — no pre-authorization was involved');
});

suite('review checkpoints — approval authorizes the guard on this head');

function reviewMerge(reviews, overrides = {}) {
  const root = project({
    tickets: { 'T-REVIEW': { human_checkpoint: true, checkpoint: 'review',
      branch: 'ticket/T-REVIEW', epic: 'epic/21-x' } },
    state: { 'T-REVIEW': openGreen(9, 'ticket/T-REVIEW', 'epic/21-x') },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-REVIEW',
    STUB_HEAD_OID: 'head-1', STUB_TRAILER_HEAD: 'head-1', STUB_PR: '9',
    STUB_REVIEW_DECISION: '"APPROVED"', STUB_REVIEWS: JSON.stringify(reviews), ...overrides });
  const result = JSON.parse(run(root, ['merge', 'T-REVIEW', '--json'], { env }).stdout).results[0];
  return { root, result };
}

const approval = (login, type = 'User') => ({ state: 'APPROVED', commit_id: 'head-1',
  user: { login, type }, submitted_at: '2026-09-29T01:00:00Z' });

test('a human head approval merges and journals checkpoint review', () => {
  const { root, result } = reviewMerge([approval('alice')]);
  assert.strictEqual(result.merged, true, result.blockers.join('; '));
  const journal = fs.readFileSync(path.join(root, '.planning', 'graph', 'delivery-log.jsonl'), 'utf8');
  assert.ok(journal.split('\n').some((line) => line && JSON.parse(line).checkpoint === 'review'));
});

test('a stale bot review is dropped and a person approval on the head still merges', () => {
  const staleBot = { ...approval('coderabbitai[bot]', 'Bot'), commit_id: 'old-head',
    submitted_at: '2026-09-28T01:00:00Z' };
  const { result } = reviewMerge([staleBot, approval('alice')]);
  assert.strictEqual(result.merged, true, result.blockers.join('; '));
});

test('foreign checkpoint keeps live person-head approval and drops a stale bot row', () => {
  const repo = 'foreign/target';
  const root = project({
    tickets: { A: { human_checkpoint: true, checkpoint: 'review', repo,
      branch: 'ticket/A', epic: 'epic/21-x' } },
    state: { A: { ...openGreen(9, 'ticket/A', 'epic/21-x'), repo } },
    config: epicConfig,
  });
  const log = path.join(root, 'gh-calls.log');
  const staleBot = { ...approval('coderabbitai[bot]', 'Bot'), commit_id: 'old-head',
    submitted_at: '2026-09-28T01:00:00Z' };
  const base = { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/A', STUB_HEAD_OID: 'head-1',
    STUB_PR: '9', STUB_REVIEW_DECISION: '"APPROVED"', STUB_LOG: log, STUB_RULES_FAIL: '1' };
  const approvedEnv = onPath(stubGh(), { ...base, STUB_REVIEWS: JSON.stringify([staleBot, approval('alice')]) });
  const approved = JSON.parse(run(root, ['duty', '--json'], { env: approvedEnv }).stdout).items[0];
  assert.strictEqual(approved.action, 'merge', approved.why);
  const staleEnv = onPath(stubGh(), { ...base, STUB_REVIEWS: JSON.stringify([staleBot]) });
  const stale = JSON.parse(run(root, ['duty', '--json'], { env: staleEnv }).stdout).items[0];
  assert.strictEqual(stale.action, 'human', stale.why);
  assert.ok(!fs.readFileSync(log, 'utf8').includes('/rules/branches/'));
});

test('unreadable live review history never authorizes checkpoint merge', () => {
  const { result } = reviewMerge([], { STUB_REVIEWS: 'not-json' });
  assert.strictEqual(result.merged, false);
  assert.ok(result.blockers.includes('awaiting human review'), result.blockers.join('; '));
});

test('preauthorization does not replace the PR approval in review mode', () => {
  const root = project({
    tickets: { A: { human_checkpoint: true, checkpoint: 'review', preauthorized: true,
      branch: 'ticket/A', epic: 'epic/21-x' } },
    state: { A: openGreen(9, 'ticket/A', 'epic/21-x') },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/A',
    STUB_HEAD_OID: 'head-1', STUB_PR: '9', STUB_REVIEW_DECISION: '"APPROVED"', STUB_REVIEWS: '[]' });
  const result = JSON.parse(run(root, ['merge', 'A', '--json'], { env }).stdout).results[0];
  assert.deepStrictEqual(result.blockers, ['awaiting human review']);
});

test('explicit merge mode keeps the human merge refusal', () => {
  const root = project({
    tickets: { A: { human_checkpoint: true, checkpoint: 'merge', branch: 'ticket/A', epic: 'epic/21-x' } },
    state: { A: openGreen(9, 'ticket/A', 'epic/21-x') },
    config: epicConfig,
  });
  const result = JSON.parse(run(root, ['merge', 'A', '--json'], { env: onPath(denyGh()) }).stdout).results[0];
  assert.deepStrictEqual(result.blockers, ['human_checkpoint ticket — the merge is the human\'s by contract']);
});

test('duty offers the guard merge after a live human head approval', () => {
  const root = project({
    tickets: { 'T-REVIEW': { human_checkpoint: true, checkpoint: 'review', branch: 'ticket/T-REVIEW', epic: 'epic/21-x' } },
    state: { 'T-REVIEW': openGreen(9, 'ticket/T-REVIEW', 'epic/21-x') },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-REVIEW',
    STUB_HEAD_OID: 'head-1', STUB_PR: '9', STUB_REVIEW_DECISION: '"APPROVED"',
    STUB_REVIEWS: JSON.stringify([approval('alice')]) });
  const item = JSON.parse(run(root, ['duty', '--json'], { env }).stdout).items[0];
  assert.strictEqual(item.action, 'merge', item.why);
});

for (const [label, reviews, overrides] of [
  ['built-in bot', [approval('coderabbitai[bot]', 'Bot')], {}],
  ['unconfigured Bot', [approval('arbitrary-reviewer', 'Bot')], {}],
  ['unknown user type', [approval('alice', null)], {}],
  ['PR author', [approval('owner')], {}],
  ['stale human', [{ ...approval('alice'), commit_id: 'old-head' }], {}],
  ['stale human beside another head approval', [
    { ...approval('alice'), commit_id: 'old-head', submitted_at: '2026-09-28T01:00:00Z' },
    approval('bob'),
  ], {}],
]) {
  test(`a ${label} approval does not authorize review checkpoint merge`, () => {
    const { result } = reviewMerge(reviews, overrides);
    assert.strictEqual(result.merged, false);
    assert.ok(result.blockers.some((reason) => /awaiting human review/.test(reason)), result.blockers.join('; '));
  });
}

test('a bot approval of the head does not satisfy a review checkpoint', () => {
  const { result } = reviewMerge([approval('reviewer-app[bot]', 'Bot'), approval('reviewer-app[bot]', 'User')]);
  assert.strictEqual(result.merged, false);
  assert.ok(result.blockers.includes('awaiting human review'), result.blockers.join('; '));
});

test('an open review checkpoint parent still holds its child', () => {
  const root = project({
    tickets: {
      P: { human_checkpoint: true, checkpoint: 'review', branch: 'ticket/P', epic: 'epic/21-x' },
      C: { primary_parent: 'P', branch: 'ticket/C', epic: 'epic/21-x' },
    },
    state: { P: openGreen(11, 'ticket/P', 'epic/21-x'), C: openGreen(14, 'ticket/C', 'ticket/P') },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'ticket/P', STUB_HEAD: 'ticket/C', STUB_PR: '14' });
  const result = JSON.parse(run(root, ['merge', 'C', '--json'], { env }).stdout).results[0];
  assert.strictEqual(result.merged, false);
  assert.ok(result.blockers.some((reason) => /human_checkpoint/.test(reason)), result.blockers.join('; '));
});

suite('pre-authorization — a child still waits for its parent to land');

const childTickets = {
  'T-PRE': { human_checkpoint: true, preauthorized: true, branch: 'ticket/T-PRE', epic: 'epic/21-x' },
  'C-PRE': { primary_parent: 'T-PRE', branch: 'ticket/C-PRE', epic: 'epic/21-x' },
};
const childEnv = () => onPath(stubGh(), { STUB_BASE: 'ticket/T-PRE', STUB_HEAD: 'ticket/C-PRE', STUB_PR: '14' });

test('the guard refuses a child whose base is an OPEN pre-authorized checkpoint parent', () => {
  const root = project({
    tickets: childTickets,
    state: { 'T-PRE': openGreen(11, 'ticket/T-PRE', 'epic/21-x'), 'C-PRE': openGreen(14, 'ticket/C-PRE', 'ticket/T-PRE') },
    config: epicConfig,
  });
  const r = JSON.parse(run(root, ['merge', 'C-PRE', '--json'], { env: childEnv() }).stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.ok(r.blockers.some((b) => /T-PRE/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /pre-authorized/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /lands first/.test(b)), r.blockers.join('; '));
});

test('...and takes it once that parent has ACTUALLY merged (the control)', () => {
  // The control is the world AFTER the parent landed, which is not the same
  // state file with one status flipped: the parent's merge retargets this PR
  // onto the epic (ADR-006 D3 — once the parent is merged its branch is a limb,
  // and the suite below refuses landing there). So the child's base is the epic
  // here, and what this asserts is the CHECKPOINT wait ending, which is what it
  // was written for. It used to keep `pr_base: ticket/T-PRE`, i.e. assert the
  // PR #52 shape as a pass, on a fixture whose own retarget had not happened.
  const root = project({
    tickets: childTickets,
    state: {
      'T-PRE': { ...openGreen(11, 'ticket/T-PRE', 'epic/21-x'), status: 'merged' },
      'C-PRE': openGreen(14, 'ticket/C-PRE', 'epic/21-x'),
    },
    config: epicConfig,
  });
  const env = onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/C-PRE', STUB_PR: '14' });
  const r = JSON.parse(run(root, ['merge', 'C-PRE', '--json', '--dry-run'], { env }).stdout).results[0];
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

suite('a base whose ticket has MERGED is a limb, not the stack (ADR-006 D3)');

// PR #52, as the two states that differ by ONE fact the guard must act on. The
// base is inside the stack in both — a same-phase ticket branch in the same repo
// — so the mandate boundary two rules up admits it either way; what decides is
// whether that branch is still where work lands.
const limbTickets = {
  'T-LIMB-P': { branch: 'ticket/T-LIMB-P', epic: 'epic/21-x' },
  'T-LIMB-C': { primary_parent: 'T-LIMB-P', branch: 'ticket/T-LIMB-C', epic: 'epic/21-x' },
};
const limbState = (parentStatus) => ({
  'T-LIMB-P': { ...openGreen(21, 'ticket/T-LIMB-P', 'epic/21-x'), status: parentStatus },
  'T-LIMB-C': openGreen(22, 'ticket/T-LIMB-C', 'ticket/T-LIMB-P'),
});
const limbEnv = () => onPath(stubGh(), { STUB_BASE: 'ticket/T-LIMB-P', STUB_HEAD: 'ticket/T-LIMB-C', STUB_PR: '22' });

test('the parent PR is still OPEN → the child lands on its branch (the cascade as designed)', () => {
  const root = project({ tickets: limbTickets, state: limbState('pr-open'), config: epicConfig });
  const r = JSON.parse(run(root, ['merge', 'T-LIMB-C', '--json', '--dry-run'], { env: limbEnv() }).stdout).results[0];
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('the parent has MERGED → the SAME PR is refused, and the refusal is a command', () => {
  const root = project({ tickets: limbTickets, state: limbState('merged'), config: epicConfig });
  const r = JSON.parse(run(root, ['merge', 'T-LIMB-C', '--json'], { env: limbEnv() }).stdout).results[0];
  assert.strictEqual(r.merged, false, 'a squash onto a merged parent branch strands the work');
  const why = r.blockers.join('; ');
  assert.ok(/T-LIMB-P/.test(why), why);
  assert.ok(/MERGED/.test(why), why);
  // The remedy, not a description of one: the retarget is a paste, and the base
  // merge after it is the script that keeps the diff a single slice.
  assert.ok(/gh pr edit 22 --base epic\/21-x/.test(why), why);
  assert.ok(/base-merge\.cjs T-LIMB-C/.test(why), why);
  // Refused BEFORE the merge call: this is the guard, not the post-mortem.
  assert.ok(!('reachability' in r), `nothing was merged, so nothing is asserted about the epic: ${JSON.stringify(r.reachability)}`);
});

const dmTickets = {
  'T-DM-P': { phase: '21', branch: 'ticket/T-DM-P', epic: 'epic/21-x' },
  'T-DM-Q': { phase: '21', branch: 'ticket/T-DM-Q', epic: 'epic/21-x' },
  'T-DM-C': { phase: '21', branch: 'ticket/T-DM-C', epic: 'epic/21-x', depends_on: ['T-DM-P', 'T-DM-Q'], primary_parent: 'T-DM-P' },
};
const dmState = (qStatus) => ({
  'T-DM-P': { status: 'merged', pr: 31, merged_into: 'epic/21-x', branch: 'ticket/T-DM-P' },
  'T-DM-Q': { ...openGreen(32, 'ticket/T-DM-Q', 'epic/21-x'), status: qStatus, ...(qStatus === 'merged' ? { merged_into: 'epic/21-x' } : {}) },
  'T-DM-C': openGreen(33, 'ticket/T-DM-C', 'epic/21-x'),
});
const dmEnv = () => onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-DM-C', STUB_PR: '33' });

test('a cascaded diamond child is refused until its non-primary parent lands, and duty says wait-parent', () => {
  const root = project({ tickets: dmTickets, state: dmState('pr-open'), config: epicConfig });
  const r = JSON.parse(run(root, ['merge', 'T-DM-C', '--json'], { env: dmEnv() }).stdout).results[0];
  assert.strictEqual(r.merged, false);
  assert.ok(/non-primary parent T-DM-Q/.test(r.blockers.join('; ')), r.blockers.join('; '));
  const byId = Object.fromEntries(JSON.parse(run(root, ['duty', '--json']).stdout).items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId['T-DM-C'].action, 'wait-parent', byId['T-DM-C'].why);
});

test('the same child is mergeable once its non-primary parent is in the epic', () => {
  const root = project({ tickets: dmTickets, state: dmState('merged'), config: epicConfig });
  const r = JSON.parse(run(root, ['merge', 'T-DM-C', '--json', '--dry-run'], { env: dmEnv() }).stdout).results[0];
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('a renamed verified carrier lets the sentinel merge after its non-primary parent reaches the epic', () => {
  const repo = 'acme/work';
  const carrier = 'T-DM-R';
  const child = 'T-DM-C';
  const alias = 'ticket/T-DM-R-renamed';
  const tickets = { ...dmTickets, [carrier]: { phase: '21', branch: 'ticket/T-DM-R', epic: 'epic/21-x' } };
  const state = dmState('merged');
  state['T-DM-Q'].merged_into = alias;
  Object.assign(state[child], { matched_by: 'head', pr_binding: { ticket: child, repo, number: 33, branch: 'ticket/T-DM-C' } });
  state[carrier] = { status: 'merged', branch: 'ticket/T-DM-R', pr_branch: alias, pr: 34, matched_by: 'recorded',
    head_sha: 'a'.repeat(40), merged_into: 'epic/21-x', pr_binding: { ticket: carrier, repo, number: 34, branch: alias } };
  const root = project({ tickets, state, config: epicConfig });
  const result = JSON.parse(run(root, ['merge', child, '--json', '--dry-run'], { env: dmEnv() }).stdout).results[0];
  assert.strictEqual(result.would_merge, true, (result.blockers || []).join('; '));
});

test('duty does not hand out a merge the gate above would refuse', () => {
  // Found by arch-review on this same ticket: the gate above refuses a limb
  // base, but `dutyItems()` had no matching arm, so it kept answering `merge`
  // for T-LIMB-C every round — the front offering exactly what the guard
  // declines, forever. `duty` reads the BOARD (no live `gh` call), so no stub is
  // needed here; only the merge gate re-verifies against live GitHub.
  const root = project({ tickets: limbTickets, state: limbState('merged') });
  const byId = Object.fromEntries(JSON.parse(run(root, ['duty', '--json']).stdout).items.map((i) => [i.ticket, i]));
  assert.notStrictEqual(byId['T-LIMB-C'].action, 'merge', byId['T-LIMB-C'].why);
  assert.ok(/T-LIMB-P/.test(byId['T-LIMB-C'].why), byId['T-LIMB-C'].why);
  assert.ok(/MERGED/.test(byId['T-LIMB-C'].why), byId['T-LIMB-C'].why);
});

test('...and the open-parent cascade is still wait-parent through duty, not the limb path (the control)', () => {
  // Same fixture, parent still open: `parentIsMoving` holds the child for the
  // ordinary "drive the parent first" reason, never the new limb branch — the
  // two must not be confused, since the limb rule is about a MERGED parent's
  // branch specifically.
  const root = project({ tickets: limbTickets, state: limbState('pr-open') });
  const byId = Object.fromEntries(JSON.parse(run(root, ['duty', '--json']).stdout).items.map((i) => [i.ticket, i]));
  assert.strictEqual(byId['T-LIMB-C'].action, 'wait-parent', byId['T-LIMB-C'].why);
});

suite('pre-authorization — the journal has to be able to tell the two apart');

test('the merge event carries preauthorized=true, and only when that is why', () => {
  // Design-time authorization is only defensible if it is auditable afterwards:
  // without this the board cannot distinguish "a human approved this in advance"
  // from "the guard merged a checkpoint it should have refused".
  const root = project({
    tickets: {
      'T-PRE': { human_checkpoint: true, preauthorized: true, branch: 'ticket/T-PRE', epic: 'epic/21-x' },
      'T-PLAIN': { branch: 'ticket/T-PLAIN', epic: 'epic/21-x' },
    },
    state: { 'T-PRE': openGreen(9, 'ticket/T-PRE', 'epic/21-x'), 'T-PLAIN': openGreen(10, 'ticket/T-PLAIN', 'epic/21-x') },
    config: epicConfig,
  });
  const gh = stubGh();
  const a = JSON.parse(run(root, ['merge', 'T-PRE', '--json'],
    { env: onPath(gh, { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-PRE', STUB_PR: '9' }) }).stdout).results[0];
  const b = JSON.parse(run(root, ['merge', 'T-PLAIN', '--json'],
    { env: onPath(gh, { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-PLAIN', STUB_PR: '10' }) }).stdout).results[0];
  assert.strictEqual(a.merged, true, (a.blockers || []).join('; '));
  assert.strictEqual(b.merged, true, (b.blockers || []).join('; '));

  const journal = fs.readFileSync(path.join(root, '.planning', 'graph', 'delivery-log.jsonl'), 'utf8')
    .split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const pre = journal.find((e) => e.event === 'merge' && e.ticket === 'T-PRE');
  const plain = journal.find((e) => e.event === 'merge' && e.ticket === 'T-PLAIN');
  assert.strictEqual(pre.preauthorized, true, JSON.stringify(pre));
  assert.ok(!Object.prototype.hasOwnProperty.call(plain, 'preauthorized'),
    `an ordinary merge must claim no pre-authorization: ${JSON.stringify(plain)}`);
});

suite('the merge gate reads gh\'s bucket, never a hand-written state list');

// One vocabulary, three consumers. The gate's own copy of the list named
// FAILURE/ERROR/CANCELLED/TIMED_OUT failing and PENDING/QUEUED/IN_PROGRESS/
// EXPECTED pending, so every OTHER state gh can report fell through both filters
// and counted as passed — `failing === 0 && pending === 0` is the green test.
// The merge path is the only place in this file that calls `gh pr checks` for
// real (`duty` reads state-sync's cached tallies), so it is where the change is
// observable.
const arRoot = () => project({
  tickets: { 'T-AR': { branch: 'ticket/T-AR', epic: 'epic/21-x' } },
  state: { 'T-AR': openGreen(9, 'ticket/T-AR', 'epic/21-x') },
  config: epicConfig,
});
const arEnv = (rows) => onPath(stubGh(), {
  STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-AR', STUB_PR: '9', STUB_CHECKS: JSON.stringify(rows),
});
const arMerge = (rows) => JSON.parse(
  run(arRoot(), ['merge', 'T-AR', '--json', '--dry-run'], { env: arEnv(rows) }).stdout
).results[0];

test('ACTION_REQUIRED is a failing check, and the merge is refused', () => {
  // gh calls this row bucket `fail`. The gate's list named neither the state nor
  // the bucket, saw 0 failing / 0 pending, and MERGED.
  const r = arMerge([{ name: 'x', state: 'ACTION_REQUIRED', bucket: 'fail' }]);
  assert.strictEqual(r.merged, false);
  assert.strictEqual(r.would_merge, undefined, 'not even a dry run may say it would land');
  assert.ok(r.blockers.some((b) => /1 failing check\(s\)/.test(b)), r.blockers.join('; '));
});

test('a cancelled check is still running — the merge is refused, never merged', () => {
  const r = arMerge([{ name: 'x', state: 'CANCELLED', bucket: 'cancel' }]);
  assert.strictEqual(r.merged, false);
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /1 check\(s\) still running/.test(b)), r.blockers.join('; '));
});

test('a row whose bucket the gate cannot read keeps it WAITING, not landing', () => {
  // Fail closed: an unreadable check cannot be green. Pending costs only time —
  // the ticket stays in `waiting.ci` and the next sync looks again.
  const r = arMerge([{ name: 'x', state: 'WAITING' }]);
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /1 check\(s\) still running/.test(b)), r.blockers.join('; '));
});

test('...and a green pipeline still lands (the control)', () => {
  // Without this the three refusals above prove nothing: a gate that refuses
  // everything would satisfy them.
  const r = arMerge([{ name: 'x', state: 'SUCCESS', bucket: 'pass' }]);
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('a skipped check is neither failing nor pending, and does not hold the merge', () => {
  const r = arMerge([
    { name: 'x', state: 'SUCCESS', bucket: 'pass' },
    { name: 'y', state: 'SKIPPED', bucket: 'skipping' },
  ]);
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.checks.total, 2, 'a skip is still a check that existed');
});

suite('a conform verdict is bound to the head it judged');

// Б1/D5. The trailer says WHICH diff arch-review judged; nothing used to check
// that the PR still carries that diff. The observed sequence: verdict → undraft
// → a bot review lands on the now-undrafted PR → review-fix pushes → CI goes
// green again → the untouched trailer still reads `conform`, and the guard lands
// a diff the architecture verdict never covered. The T-24-02 guard hit this and
// stripped the trailer by hand to force a re-review; this is that fix.

const SHA_JUDGED = '1111111111111111111111111111111111111111';
const SHA_LIVE = '2222222222222222222222222222222222222222';

test('duty: a superseded architecture trailer cannot block an epic ticket', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, gate: { ...conform, head: SHA_JUDGED }, head_sha: SHA_LIVE } },
  });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'merge', d.items[0].why);
  assert.strictEqual(d.items[0].architecture.status, 'skipped-by-target');
  // Both SHAs, or the remedy is a guess: "no conform trailer" would be a lie —
  // there IS one, for code that is no longer on the branch.

});

test('duty: the same head is a merge (the control)', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, gate: { ...conform, head: SHA_LIVE }, head_sha: SHA_LIVE } },
  });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'merge', d.items[0].why);
});

test('duty: a headless trailer on a board that knows the head is absent', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green, head_sha: SHA_LIVE } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'merge', d.items[0].why);
});

test('duty: neither side carries a head — the previous release\'s verdict stands', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'merge', d.items[0].why);
});

// The merge gate compares the trailer against the LIVE head, not against the
// board's: the cached head is minutes old, and "it was that diff last tick" is
// the same reasoning the whole live re-verification exists to refuse.
const hbRoot = () => project({
  tickets: { 'T-HB': { branch: 'ticket/T-HB', epic: 'epic/21-x' } },
  state: { 'T-HB': openGreen(9, 'ticket/T-HB', 'epic/21-x') },
  config: epicConfig,
});
const hbMerge = (trailerHead, liveHead) => JSON.parse(run(
  hbRoot(),
  ['merge', 'T-HB', '--json', '--dry-run'],
  {
    env: onPath(stubGh(), {
      STUB_BASE: 'epic/21-x',
      STUB_HEAD: 'ticket/T-HB',
      STUB_PR: '9',
      ...(trailerHead ? { STUB_TRAILER_HEAD: trailerHead } : {}),
      ...(liveHead ? { STUB_HEAD_OID: liveHead } : {}),
    }),
  }
).stdout).results[0];

test('merge ignores a stale architecture trailer on an epic target', () => {
  const r = hbMerge(SHA_JUDGED, SHA_LIVE);
  assert.strictEqual(r.would_merge, true);
  assert.strictEqual(r.architecture.status, 'skipped-by-target');
});

test('...and lands it when the trailer names the live head (the control)', () => {
  const r = hbMerge(SHA_LIVE, SHA_LIVE);
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('an epic merge ignores a headless architecture trailer', () => {
  assert.strictEqual(hbMerge(null, SHA_LIVE).would_merge, true);
});

test('merge still lands a pre-head-binding PR whose head nothing reports', () => {
  // The upgrade case, and the only direction compatibility runs in.
  const r = hbMerge(null, null);
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

suite('a PR where nothing ran is not a green PR');

// Б3. `none_reported` counted as green all the way through the duty and the
// merge gate, so a PR in a repo whose CI never registered was squashed into the
// epic with no test having run — state-sync's warning about it is a line nobody
// reads at 3am. The honest answer is that the merge is a human's, unless the
// project SAYS it has no CI.

const noCiChecks = { total: 0, failing: 0, pending: 0, none_reported: true };

test('duty: a green + conform PR where nothing ran is a human\'s merge', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green, checks: noCiChecks } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'human-merge', d.items[0].why);
  assert.ok(/merge_without_ci/.test(d.items[0].why), d.items[0].why);
  assert.strictEqual(d.actionable_count, 0, 'the guard has nothing it may do here');
});

test('duty: merge_without_ci hands the same PR back to the guard (the control)', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, checks: noCiChecks } },
    config: { pipeline: { merge_without_ci: true } },
  });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'merge', d.items[0].why);
});

test('duty: a certified draft where nothing ran is not readied either', () => {
  // `undraft` is one `gh pr ready`, and readying is the step that hands the PR
  // to the guard's own merge. Withholding it leaves the draft flag saying what a
  // draft says while nothing has verified the branch.
  const root = project({ tickets: { A: {} }, state: { A: { ...green, checks: noCiChecks, draft: true } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'human-merge', d.items[0].why);
  assert.ok(/merge_without_ci/.test(d.items[0].why), d.items[0].why);
});

test('duty: an UNCERTIFIED draft where nothing ran still owes the arch-review', () => {
  // Only the two LANDING actions are withheld. The architecture verdict and the
  // review threads are real work whatever CI did.
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, checks: noCiChecks, draft: true, gate: undefined } },
  });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'human-merge', d.items[0].why);
});

test('duty: with auto-merge off the draft is still readied for the human who will merge it', () => {
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, checks: noCiChecks, draft: true } },
    config: { pipeline: { auto_merge: 'off' } },
  });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'undraft', d.items[0].why);
});

const noCiEnv = () => onPath(stubGh(), {
  STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-NC', STUB_PR: '9', STUB_CHECKS: '[]',
});
const noCiMerge = (config) => JSON.parse(run(
  project({
    tickets: { 'T-NC': { branch: 'ticket/T-NC', epic: 'epic/21-x' } },
    state: { 'T-NC': openGreen(9, 'ticket/T-NC', 'epic/21-x') },
    config,
  }),
  ['merge', 'T-NC', '--json', '--dry-run'],
  { env: noCiEnv() }
).stdout).results[0];

test('merge refuses a PR with no reported checks, and names the setting that would allow it', () => {
  const r = noCiMerge(epicConfig);
  assert.strictEqual(r.merged, false);
  assert.strictEqual(r.would_merge, undefined, 'not even a dry run may say it would land');
  assert.ok(r.blockers.some((b) => /merge_without_ci/.test(b)), r.blockers.join('; '));
});

test('...and lands it when the project has declared it has no CI (the control)', () => {
  const r = noCiMerge({ ...epicConfig, pipeline: { merge_without_ci: true } });
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
  assert.ok(/nothing ran/.test(r.checks_note || ''), r.checks_note);
});

suite('a check state that could not be READ is neither empty nor green');

// The fourth state, on both of the guard's paths. `duty` reads it off the board
// state-sync wrote; `merge` reads it LIVE, and that read is the one that lands
// PRs. An unreadable `gh pr checks` used to arrive as an empty list (all-zero
// tallies — the exact shape the merge gate treats as unblocked) and then as a
// synthetic unknown-bucket row, which waits for the right reason while telling
// the operator that one check is still running on a PR nobody read.
//
// Every assertion below therefore pins the TALLY and the WORDS, not only the
// action: `wait-ci` was already the answer under the synthetic row, so a test
// that checked the action alone would pass on the code this replaces.

const unread = (note = 'gh: HTTP 503: Service Unavailable') =>
  ({ total: 0, failing: 0, pending: 0, none_reported: false, unavailable: true, note });

test('duty: an unreadable check state is wait-ci, and the reason names the cause', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green, checks: unread() } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  const i = d.items[0];
  assert.strictEqual(i.action, 'wait-ci', i.why);
  assert.ok(/unreadable/.test(i.why), i.why);
  assert.ok(/HTTP 503/.test(i.why), 'the cause gh printed is what makes it actionable');
  assert.ok(!/still running/.test(i.why), 'the synthetic row said exactly that about a check nobody saw');
  assert.strictEqual(d.actionable_count, 0, 'the guard has nothing it may do — and nothing to ask a person');
  assert.strictEqual(d.clear, false, 'nor is the guard done: the next sync reads again');
});

test('duty: it is not the no-CI hold — nobody is asked to confirm a reading that did not happen', () => {
  const root = project({ tickets: { A: {} }, state: { A: { ...green, checks: unread() } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.notStrictEqual(d.items[0].action, 'human-merge', d.items[0].why);
  assert.ok(!/merge_without_ci/.test(d.items[0].why), d.items[0].why);
});

test('duty: merge_without_ci does not lift it either', () => {
  // The setting is a person saying "this repository has no CI". It says nothing
  // about a call that failed.
  const root = project({
    tickets: { A: {} },
    state: { A: { ...green, checks: unread() } },
    config: { pipeline: { merge_without_ci: true } },
  });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'wait-ci', d.items[0].why);
});

test('duty: a certified draft is not readied on an unreadable answer', () => {
  // `undraft` is the step that hands the PR to this guard's own merge, so it is
  // withheld for the same reason the merge is.
  const root = project({ tickets: { A: {} }, state: { A: { ...green, checks: unread(), draft: true } } });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'wait-ci', d.items[0].why);
});

test('duty: a MOVED BASE still outranks it — the same order the board holds', () => {
  // The permanent case is an old `gh` that cannot answer `--json bucket` at all;
  // routing to `wait-ci` ahead of this would freeze base-merge for the whole run.
  // `merge_state` rides on the review read, which no `pr checks` failure touches.
  const root = project({
    tickets: { 'T-BM': { branch: 'ticket/T-BM', epic: 'epic/21-x' } },
    state: { 'T-BM': { ...openGreen(9, 'ticket/T-BM', 'epic/21-x'), checks: unread() } },
    config: epicConfig,
  });
  const d = JSON.parse(run(root, ['duty', '--json'], {
    env: onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-BM', STUB_PR: '9', STUB_MERGE_STATE: 'BEHIND' }),
  }).stdout);
  assert.strictEqual(d.items[0].action, 'base-merge', d.items[0].why);
});

test('Codex red-check duty refreshes a proven stale base before offering CI repair again', () => {
  const head = 'a'.repeat(40);
  const baseHead = 'b'.repeat(40);
  const root = project({
    tickets: { 'T-BM': { branch: 'ticket/T-BM', epic: 'epic/21-x', pr_base: 'epic/21-x' } },
    state: { 'T-BM': { ...openGreen(9, 'ticket/T-BM', 'epic/21-x'), checks: checks(1), head_sha: head } },
    config: epicConfig,
  });
  const duty = (runtime, status, extra = {}) => {
    const result = run(root, ['duty', '--json', '--runtime', runtime], {
      env: onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-BM',
        STUB_HEAD_OID: head, STUB_BASE_OID: baseHead, STUB_PR: '9', STUB_MERGE_STATE: status, ...extra }),
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).items[0];
  };
  const eligible = duty('codex', 'BEHIND');
  assert.equal(eligible.action, 'base-merge');
  assert.deepEqual(eligible.base_refresh, { pr: 9, base: 'epic/21-x', head, base_head: baseHead });
  for (const change of [{ STUB_BASE: 'epic/21-retargeted' }, { STUB_HEAD_OID: 'c'.repeat(40) }, { STUB_BASE_OID: '' }]) {
    const held = duty('codex', 'BEHIND', change);
    assert.equal(held.action, 'wait-ci');
    assert.equal(held.base_refresh, undefined);
  }
  assert.equal(duty('claude', 'BEHIND').action, 'ci-fix');
  assert.equal(duty('codex', 'CLEAN').action, 'ci-fix');
  const stateFile = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const board = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  board['T-BM'].pr_base = 'epic/21-retargeted';
  fs.writeFileSync(stateFile, JSON.stringify(board));
  assert.equal(duty('codex', 'BEHIND', { STUB_BASE: 'epic/21-retargeted' }).action, 'wait-ci');
});

// The live read, and the path that actually lands PRs.
const unreadMerge = (env, config) => JSON.parse(run(
  project({
    tickets: { 'T-UR': { branch: 'ticket/T-UR', epic: 'epic/21-x' } },
    state: { 'T-UR': openGreen(9, 'ticket/T-UR', 'epic/21-x') },
    config: config || epicConfig,
  }),
  ['merge', 'T-UR', '--json', '--dry-run'],
  { env: onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-UR', STUB_PR: '9', ...env }) }
).stdout).results[0];

test('merge refuses when the live check read fails, and quotes what gh said', () => {
  const r = unreadMerge({ STUB_CHECKS_FAIL: 'gh: HTTP 503: Service Unavailable (api.github.com)' });
  assert.strictEqual(r.merged, false);
  assert.strictEqual(r.would_merge, undefined, 'not even a dry run may say it would land');
  assert.ok(r.blockers.some((b) => /HTTP 503/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /could not be read/.test(b)), r.blockers.join('; '));
  assert.strictEqual((r.checks || {}).unavailable, true, 'the fact is recorded, not just refused');
  assert.strictEqual((r.checks || {}).pending, 0, 'no phantom check: nothing was read');
  assert.strictEqual((r.checks || {}).none_reported, false, 'and it is not "this PR has no checks"');
});

test('...and it is refused even where the project declared it has no CI', () => {
  const r = unreadMerge(
    { STUB_CHECKS_FAIL: 'gh: HTTP 503: Service Unavailable' },
    { ...epicConfig, pipeline: { merge_without_ci: true } }
  );
  assert.strictEqual(r.merged, false);
  assert.ok(r.blockers.some((b) => /HTTP 503/.test(b)), r.blockers.join('; '));
});

test('an old gh that rejects --json bucket is the same refusal, not a green', () => {
  // This is the case that made the state permanent rather than transient: the
  // binary cannot answer at all, so every round reads the same nothing.
  const r = unreadMerge({ STUB_CHECKS_FAIL: 'unknown JSON field: "bucket"', STUB_CHECKS_EXIT: '1' });
  assert.strictEqual(r.merged, false);
  assert.ok(r.blockers.some((b) => /bucket/.test(b)), r.blockers.join('; '));
});

test('EXIT CODE IS DATA: exit 1 with a valid [] is an observed empty list, not a failure', () => {
  // `gh pr checks` exits 1 both for a failing check and for a PR with no checks
  // at all, so this is the ordinary no-CI path. It must reach the no-CI hold —
  // the refusal that names the setting — and not the unreadable one.
  const r = unreadMerge({ STUB_CHECKS: '[]', STUB_CHECKS_EXIT: '1' });
  assert.strictEqual(r.merged, false);
  assert.ok(r.blockers.some((b) => /merge_without_ci/.test(b)), r.blockers.join('; '));
  assert.strictEqual((r.checks || {}).none_reported, true);
  assert.strictEqual((r.checks || {}).unavailable, false);
});

test('...and exit 1 with a PASSING row still lands (the exit-code-is-data control)', () => {
  const r = unreadMerge({ STUB_CHECKS: '[{"name":"build","state":"SUCCESS","bucket":"pass"}]', STUB_CHECKS_EXIT: '1' });
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

suite('the squash pins the head the gate was checked against');

// Б5. Every gate above the merge was measured against a head a concurrent push
// can replace between the check and the `gh pr merge`. `gh` has the flag for
// exactly this race, and after T-24-04 the head is already in hand.

function logFile(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `shipyard-ghlog-${tag}-`));
  roots.push(dir);
  return path.join(dir, 'argv.log');
}
const callsIn = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

test('gh pr merge carries --match-head-commit for the head the live view reported', () => {
  const root = project({
    tickets: { 'T-MH': { branch: 'ticket/T-MH', epic: 'epic/21-x' } },
    state: { 'T-MH': openGreen(9, 'ticket/T-MH', 'epic/21-x') },
    config: epicConfig,
  });
  const log = logFile('match');
  const r = JSON.parse(run(root, ['merge', 'T-MH', '--json'], {
    env: onPath(stubGh(), {
      STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-MH', STUB_PR: '9',
      STUB_HEAD_OID: SHA_LIVE, STUB_TRAILER_HEAD: SHA_LIVE, STUB_LOG: log,
    }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  const merge = callsIn(log).find((c) => c.startsWith('pr merge '));
  assert.ok(merge, callsIn(log).join(' | '));
  assert.ok(merge.includes(`--match-head-commit ${SHA_LIVE}`), merge);
});

test('a PR whose head nothing reports still merges — the flag needs a value to pin', () => {
  // The upgrade case: `--match-head-commit ''` would be a malformed call, and a
  // pre-head-binding PR is the one direction compatibility runs in.
  const root = project({
    tickets: { 'T-MH': { branch: 'ticket/T-MH', epic: 'epic/21-x' } },
    state: { 'T-MH': openGreen(9, 'ticket/T-MH', 'epic/21-x') },
    config: epicConfig,
  });
  const log = logFile('nomatch');
  const r = JSON.parse(run(root, ['merge', 'T-MH', '--json'], {
    env: onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-MH', STUB_PR: '9', STUB_LOG: log }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  const merge = callsIn(log).find((c) => c.startsWith('pr merge '));
  assert.ok(!/--match-head-commit/.test(merge), merge);
});

suite('the stack a child may land into is its OWN phase\'s stack');

// The allowed set was every ticket branch in the repository, from every phase. A
// `pr_base` naming another phase's branch — hand-edited, or read off a stale
// graph by a resumed run — passed the stack check and would have been squashed
// there. A phase is the unit the epic quarantines, so it is the unit the
// boundary measures.

const phaseTickets = {
  'T-24-01': { phase: 24, branch: 'ticket/T-24-01', epic: 'epic/24-x' },
  'T-24-02': { phase: 24, branch: 'ticket/T-24-02', epic: 'epic/24-x', primary_parent: 'T-24-01' },
  'T-23-09': { phase: 23, branch: 'ticket/T-23-09', epic: 'epic/23-x' },
};
const inPhase = (pr, branch, base, epic) => ({ ...openGreen(pr, branch, base), epic });
const phaseMerge = (base) => JSON.parse(run(
  project({
    tickets: phaseTickets,
    state: {
      'T-24-01': inPhase(1, 'ticket/T-24-01', 'epic/24-x', 'epic/24-x'),
      'T-24-02': inPhase(2, 'ticket/T-24-02', base, 'epic/24-x'),
      'T-23-09': inPhase(3, 'ticket/T-23-09', 'epic/23-x', 'epic/23-x'),
    },
    config: epicConfig,
  }),
  ['merge', 'T-24-02', '--json', '--dry-run'],
  { env: onPath(stubGh(), { STUB_BASE: base, STUB_HEAD: 'ticket/T-24-02', STUB_PR: '2' }) }
).stdout).results[0];

test('a base that is another phase\'s ticket branch is outside the stack', () => {
  const r = phaseMerge('ticket/T-23-09');
  assert.strictEqual(r.would_merge, undefined, 'not even a dry run may say it would land');
  assert.ok(r.blockers.some((b) => /outside the stack/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /ticket\/T-23-09/.test(b)), r.blockers.join('; '));
});

test('...and a parent branch from its own phase is accepted (the control)', () => {
  const r = phaseMerge('ticket/T-24-01');
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

const observedParent = 'ticket/T-OBS-P-canonical';
const observedParentLive = 'ticket/T-OBS-P-live';
const observedChild = 'ticket/T-OBS-C-canonical';
const observedChildLive = 'ticket/T-OBS-C-live';
const observedTickets = {
  'T-OBS-P': { phase: 24, branch: observedParent, epic: 'epic/24-x' },
  'T-OBS-C': { phase: 24, branch: observedChild, epic: 'epic/24-x', primary_parent: 'T-OBS-P' },
};
const observedRoot = ({ checkpoint = false, parentStatus = 'pr-open', base = observedParentLive } = {}) => project({
  tickets: {
    ...observedTickets,
    'T-OBS-P': { ...observedTickets['T-OBS-P'], ...(checkpoint ? { human_checkpoint: true } : {}) },
  },
  state: {
    'T-OBS-P': { ...openGreen(1, observedParent, 'epic/24-x'), status: parentStatus, pr_branch: observedParentLive },
    'T-OBS-C': { ...openGreen(2, observedChild, base), pr_branch: observedChildLive },
  },
  config: epicConfig,
});
const observedMerge = (root, extra = {}) => JSON.parse(run(root, ['merge', 'T-OBS-C', '--json', '--dry-run'], {
  env: onPath(stubGh(), {
    STUB_BASE: extra.STUB_BASE || observedParentLive,
    STUB_HEAD: extra.STUB_HEAD || observedChildLive,
    STUB_PR: '2',
    ...extra,
  }),
}).stdout).results[0];

test('a same-phase parent PR is accepted through its observed branch identity', () => {
  const r = observedMerge(observedRoot());
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('an observed branch of an open checkpoint parent remains a human hold', () => {
  const r = observedMerge(observedRoot({ checkpoint: true }));
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /base "ticket\/T-OBS-P-live" is T-OBS-P/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /human_checkpoint/.test(b)), r.blockers.join('; '));
  assert.ok(!r.blockers.some((b) => /outside the stack/.test(b)), r.blockers.join('; '));
});

test('a merged parent observed branch is still protected as a limb', () => {
  const r = observedMerge(observedRoot({ parentStatus: 'merged' }));
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /base "ticket\/T-OBS-P-live" is T-OBS-P, whose ticket is already MERGED/.test(b)), r.blockers.join('; '));
});

test('an observed branch from another phase remains outside the stack', () => {
  const root = project({
    tickets: {
      'T-OBS-C': observedTickets['T-OBS-C'],
      'T-OTHER': { phase: 23, branch: 'ticket/T-OTHER-canonical', epic: 'epic/23-x' },
    },
    state: {
      'T-OBS-C': { ...openGreen(2, observedChild, 'ticket/T-OTHER-live'), pr_branch: observedChildLive },
      'T-OTHER': { ...openGreen(3, 'ticket/T-OTHER-canonical', 'epic/23-x'), pr_branch: 'ticket/T-OTHER-live' },
    },
    config: epicConfig,
  });
  const r = observedMerge(root, { STUB_BASE: 'ticket/T-OTHER-live' });
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /outside the stack/.test(b)), r.blockers.join('; '));
  assert.ok(r.blockers.some((b) => /ticket\/T-OTHER-live/.test(b)), r.blockers.join('; '));
});

test('an observed branch from another repository remains outside the stack', () => {
  const root = project({
    tickets: {
      'T-OBS-C': observedTickets['T-OBS-C'],
      'T-OTHER': { phase: 24, repo: 'acme/other', branch: 'ticket/T-OTHER-canonical', epic: 'epic/24-x' },
    },
    state: {
      'T-OBS-C': { ...openGreen(2, observedChild, 'ticket/T-OTHER-live'), pr_branch: observedChildLive },
      'T-OTHER': { ...openGreen(3, 'ticket/T-OTHER-canonical', 'epic/24-x'), repo: 'acme/other', pr_branch: 'ticket/T-OTHER-live' },
    },
    config: epicConfig,
  });
  const r = observedMerge(root, { STUB_BASE: 'ticket/T-OTHER-live' });
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /outside the stack/.test(b)), r.blockers.join('; '));
});

suite('a base that moved on does not refuse a merge inside the stack');

// External audit 2026-09-07, F06. `behindBy` ran `gh api repos/{owner}/{repo}/…
// --repo <o/n>`: `gh api` does not accept `--repo`, and the placeholders resolve
// from the CURRENT repository — so the call errored, `behindBy` returned null,
// and the gate read null as "not behind". The stale-base check was silently
// absent for every foreign-repo ticket.

const foreignRoot = () => project({
  tickets: { 'T-FR': { phase: 24, branch: 'ticket/T-FR', epic: 'epic/24-x', repo: 'acme/other' } },
  state: { 'T-FR': { ...inPhase(9, 'ticket/T-FR', 'epic/24-x', 'epic/24-x'), repo: 'acme/other' } },
  config: epicConfig,
});
const foreignMerge = (env) => JSON.parse(run(foreignRoot(), ['merge', 'T-FR', '--json', '--dry-run'], {
  env: onPath(stubGh(), { STUB_BASE: 'epic/24-x', STUB_HEAD: 'ticket/T-FR', STUB_PR: '9', ...env }),
}).stdout).results[0];

test('a branch behind its epic base still merges and no compare is asked', () => {
  const log = logFile('compare');
  const r = foreignMerge({ STUB_LOG: log, STUB_BEHIND: '3' });
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
  assert.ok(!callsIn(log).some((c) => c.includes('/compare/')), callsIn(log).join(' | '));
});

test('GitHub\'s own BEHIND verdict still refuses the merge', () => {
  const r = foreignMerge({ STUB_MERGE_STATE: 'BEHIND' });
  assert.strictEqual(r.would_merge, undefined);
  assert.ok(r.blockers.some((b) => /the base moved/.test(b)), r.blockers.join('; '));
});

suite('the children retargeted after a merge are the ones GitHub has NOW');

// The loop walked cached `state`, so a child whose PR opened after the last sync
// was never retargeted: it went DIRTY on the next sync and waited for a person.
// One `gh pr list --head` per child, on the merge path only — the conveyor's tick
// rate is state-sync's, and this is not it.

const cascadeTickets = {
  'T-P': { phase: 24, branch: 'ticket/T-P', epic: 'epic/24-x' },
  'T-C': { phase: 24, branch: 'ticket/T-C', epic: 'epic/24-x', primary_parent: 'T-P' },
};
const cascadeRoot = (childState) => project({
  tickets: cascadeTickets,
  state: { 'T-P': inPhase(9, 'ticket/T-P', 'epic/24-x', 'epic/24-x'), 'T-C': childState },
  config: epicConfig,
});
const cascadeMerge = (root, log, env) => JSON.parse(run(root, ['merge', 'T-P', '--json'], {
  env: onPath(stubGh(), {
    STUB_BASE: 'epic/24-x', STUB_HEAD: env.STUB_PARENT_HEAD || 'ticket/T-P', STUB_PR: '9', STUB_LOG: log, ...env,
  }),
}).stdout).results[0];

test('children of a parent merged into an open ticket branch follow it there, not to the epic', () => {
  const log = logFile('cascade-stack');
  const root = project({
    tickets: {
      'T-D': { phase: 24, branch: 'ticket/T-D', epic: 'epic/24-x' },
      'T-P': { phase: 24, branch: 'ticket/T-P', epic: 'epic/24-x', primary_parent: 'T-D' },
      'T-C': { phase: 24, branch: 'ticket/T-C', epic: 'epic/24-x', primary_parent: 'T-P' },
    },
    state: {
      'T-D': inPhase(8, 'ticket/T-D', 'epic/24-x', 'epic/24-x'),
      'T-P': inPhase(9, 'ticket/T-P', 'ticket/T-D', 'epic/24-x'),
      'T-C': { status: 'branched', branch: 'ticket/T-C', epic: 'epic/24-x', ready: true },
    },
    config: epicConfig,
  });
  const r = JSON.parse(run(root, ['merge', 'T-P', '--json'], {
    env: onPath(stubGh(), { STUB_BASE: 'ticket/T-D', STUB_HEAD: 'ticket/T-P', STUB_PR: '9', STUB_LOG: log,
      STUB_CHILD_PRS: JSON.stringify([{ number: 78, baseRefName: 'ticket/T-P' }]) }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.deepStrictEqual(r.retargeted.map((x) => [x.ticket, x.pr, x.base]), [['T-C', 78, 'ticket/T-D']]);
  assert.ok(/pr edit 78 --base ticket\/T-D/.test(callsIn(log).join('\n')), callsIn(log).join('\n'));
});

test('a child whose PR the board has never seen is retargeted from the live query', () => {
  // As far as the board knows T-C is only branched — its PR is younger than the
  // last sync, which is precisely the case the cached loop could not see.
  const log = logFile('cascade');
  const r = cascadeMerge(
    cascadeRoot({ status: 'branched', branch: 'ticket/T-C', epic: 'epic/24-x', ready: true }),
    log,
    { STUB_CHILD_PRS: JSON.stringify([{ number: 77, baseRefName: 'ticket/T-P' }]) }
  );
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.deepStrictEqual(
    r.retargeted.map((x) => [x.ticket, x.pr, x.base, x.ok, x.from]),
    [['T-C', 77, 'epic/24-x', true, 'live']]
  );
  const calls = callsIn(log).join('\n');
  assert.ok(/pr list --head ticket\/T-C/.test(calls), calls);
  assert.ok(/pr edit 77 --base epic\/24-x/.test(calls), calls);
});

test('a child already pointed elsewhere is left alone', () => {
  const log = logFile('cascade-elsewhere');
  const r = cascadeMerge(
    cascadeRoot({ status: 'branched', branch: 'ticket/T-C', epic: 'epic/24-x', ready: true }),
    log,
    { STUB_CHILD_PRS: JSON.stringify([{ number: 77, baseRefName: 'epic/24-x' }]) }
  );
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.deepStrictEqual(r.retargeted, [], 'it is already on the epic — retargeting is idempotent, not repeated');
});

test('a child PR under branch drift is found through its observed head branch', () => {
  const log = logFile('cascade-observed-branch');
  const r = cascadeMerge(
    cascadeRoot({
      status: 'pr-open', pr: 88, branch: 'ticket/T-C', pr_branch: 'ticket/T-C-live',
      epic: 'epic/24-x', pr_base: 'ticket/T-P-live', draft: false,
    }),
    log,
    {
      STUB_PARENT_HEAD: 'ticket/T-P-live',
      STUB_CHILD_ONLY_HEAD: 'ticket/T-C-live',
      STUB_CHILD_PRS: JSON.stringify([{ number: 77, baseRefName: 'ticket/T-P-live' }]),
    }
  );
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.deepStrictEqual(
    r.retargeted.map((x) => [x.ticket, x.pr, x.base, x.ok, x.from]),
    [['T-C', 77, 'epic/24-x', true, 'live']]
  );
  const calls = callsIn(log).join('\n');
  assert.ok(/pr list --head ticket\/T-C --state/.test(calls), calls);
  assert.ok(/pr list --head ticket\/T-C-live/.test(calls), calls);
  assert.ok(/pr edit 77 --base epic\/24-x/.test(calls), calls);
});

test('when the live query fails the cached board is used, and the result says so', () => {
  const log = logFile('cascade-fallback');
  const r = cascadeMerge(
    cascadeRoot({
      status: 'pr-open', pr: 88, branch: 'ticket/T-C', epic: 'epic/24-x', pr_base: 'ticket/T-P', draft: false,
    }),
    log,
    { STUB_CHILD_FAIL: '1' }
  );
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.deepStrictEqual(
    r.retargeted.map((x) => [x.ticket, x.pr, x.base, x.ok, x.from]),
    [['T-C', 88, 'epic/24-x', true, 'cache']]
  );
  // A silent fallback is how a stale base becomes a person's problem.
  assert.ok((r.retarget_warnings || []).some((w) => /T-C/.test(w)), JSON.stringify(r.retarget_warnings));
});

suite('epic reachability reads only declared paths');

function reachabilityRoot(files) {
  const ticket = {
    repo: 'acme/demo', phase: 43, branch: 'ticket/T-43-04', epic: 'epic/24-x', files,
  };
  const stateRow = {
    ...openGreen(9, 'ticket/T-43-04', 'epic/24-x'), epic: 'epic/24-x', repo: 'acme/demo',
  };
  const root = project({ tickets: { 'T-43-04': ticket }, state: { 'T-43-04': stateRow }, config: epicConfig });
  const configFile = path.join(root, '.planning', 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config.pipeline.repos = { 'acme/demo': path.join(root, 'not-checked-out') };
  fs.writeFileSync(configFile, JSON.stringify(config));
  return root;
}

function gitIn(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
}

function writeIn(root, relative, value) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

function reachabilityEnv(log, extra = {}) {
  return onPath(stubGh(), {
    STUB_BASE: 'epic/24-x', STUB_HEAD: 'ticket/T-43-04', STUB_PR: '9',
    STUB_HEAD_OID: '0123456789012345678901234567890123456789',
    STUB_TRAILER_HEAD: '0123456789012345678901234567890123456789',
    STUB_LOG: log,
    ...extra,
  });
}

function localCheckoutMerge(prep) {
  const root = project({
    tickets: { 'T-43-04': { repo: 'acme/demo', phase: 43, branch: 'ticket/T-43-04', epic: 'epic/24-x', files: ['src/declared.txt'] } },
    state: { 'T-43-04': { ...openGreen(9, 'ticket/T-43-04', 'epic/24-x'), epic: 'epic/24-x', repo: 'acme/demo' } },
    config: epicConfig,
  });
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-sentinel-checkout-'));
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-sentinel-origin-'));
  roots.push(checkout, origin);
  gitIn(origin, ['init', '--bare', '-q']);
  gitIn(checkout, ['init', '-q', '-b', 'main']);
  gitIn(checkout, ['config', 'user.email', 'sentinel@example.com']);
  gitIn(checkout, ['config', 'user.name', 'Sentinel']);
  gitIn(checkout, ['remote', 'add', 'origin', origin]);
  writeIn(checkout, 'src/declared.txt', 'same declared blob\n');
  writeIn(checkout, 'outside.txt', 'base blob\n');
  gitIn(checkout, ['add', 'src/declared.txt', 'outside.txt']);
  gitIn(checkout, ['commit', '-qm', 'base']);
  gitIn(checkout, ['branch', 'epic/24-x']);
  gitIn(checkout, ['checkout', '-q', 'epic/24-x']);
  writeIn(checkout, 'outside.txt', 'epic-only blob\n');
  gitIn(checkout, ['add', 'outside.txt']);
  gitIn(checkout, ['commit', '-qm', 'epic change']);
  gitIn(checkout, ['checkout', '-q', 'main']);
  writeIn(checkout, 'outside.txt', 'head-only blob\n');
  gitIn(checkout, ['add', 'outside.txt']);
  gitIn(checkout, ['commit', '-qm', 'head change']);
  gitIn(checkout, ['push', '-q', 'origin', 'main', 'epic/24-x']);
  const headSha = gitIn(checkout, ['rev-parse', 'HEAD']);
  const configFile = path.join(root, '.planning', 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config.pipeline.repos = { 'acme/demo': checkout };
  fs.writeFileSync(configFile, JSON.stringify(config));
  prep(root);
  const log = logFile('reachability-local');
  const r = JSON.parse(run(root, ['merge', 'T-43-04', '--json'], {
    env: reachabilityEnv(log, { STUB_HEAD_OID: headSha, STUB_TRAILER_HEAD: headSha }),
  }).stdout).results[0];
  return { r, log };
}

test('a local checkout compares declared blobs even when unrelated blobs differ', () => {
  const { r, log } = localCheckoutMerge(() => {});
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.reachability.ok, true, r.reachability.why);
  assert.strictEqual(r.reachability.checked, 1);
  assert.ok(!callsIn(log).some((call) => call.includes('/contents/') || call.includes('/git/trees/')), callsIn(log).join('\n'));
});

test('a recorded scope extension is checked by epic reachability', () => {
  const { addScopeExtension } = require('../../plugins/delivery-pipeline/scripts/graph-dir.cjs');
  const { r } = localCheckoutMerge((root) => addScopeExtension(path.join(root, '.planning', 'graph'), 'T-43-04', ['outside.txt']));
  assert.strictEqual(r.reachability.checked, 2, JSON.stringify(r.reachability));
});

test('a corrupt scope extension record makes reachability unknown and keeps the merge', () => {
  const { r } = localCheckoutMerge((root) => fs.writeFileSync(path.join(root, '.planning', 'graph', 'scope-extensions.json'), '{not json'));
  assert.strictEqual(r.reachability.ok, null);
  assert.match(r.reachability.why, /scope-extensions\.json/);
});

test('a truncated path-scoped API tree returns unknown and never requests the full tree', () => {
  const root = reachabilityRoot(['src']);
  const log = logFile('reachability-truncated');
  const headOid = '0123456789012345678901234567890123456789';
  const r = JSON.parse(run(root, ['merge', 'T-43-04', '--json'], {
    env: reachabilityEnv(log, {
      STUB_HEAD_OID: headOid,
      STUB_TRAILER_HEAD: headOid,
      STUB_HEAD_CONTENTS: '[{"path":"src/nested","type":"dir","sha":"tree-src-nested"}]',
      STUB_TREE_JSON: '{"tree":[],"truncated":true}',
    }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.reachability.ok, null);
  assert.match(r.reachability.why, /truncated listing/);
  const calls = callsIn(log);
  assert.ok(!calls.some((call) => /\/git\/trees\/.*\?recursive=1/.test(call)), calls.join('\n'));
});

test('the API fallback resolves a glob from its literal prefix directory', () => {
  const root = reachabilityRoot(['src/*.txt']);
  const log = logFile('reachability-api-glob');
  const headOid = '0123456789012345678901234567890123456789';
  const entries = '[{"name":"file.txt","path":"src/file.txt","type":"file","sha":"blob-same"}]';
  const r = JSON.parse(run(root, ['merge', 'T-43-04', '--json'], {
    env: reachabilityEnv(log, {
      STUB_HEAD_OID: headOid,
      STUB_TRAILER_HEAD: headOid,
      STUB_HEAD_CONTENTS: entries,
      STUB_EPIC_CONTENTS: entries,
    }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.reachability.ok, true, r.reachability.why);
  assert.strictEqual(r.reachability.checked, 1);
  const calls = callsIn(log);
  assert.ok(calls.some((call) => /\/contents\/src\?ref=/.test(call)), calls.join('\n'));
  assert.ok(!calls.some((call) => /\/git\/trees\/.*\?recursive=1/.test(call)), calls.join('\n'));
});

test('a declared path missing from the epic is reported as absent', () => {
  const root = reachabilityRoot(['src/file.txt']);
  const log = logFile('reachability-absent');
  const headOid = '0123456789012345678901234567890123456789';
  const r = JSON.parse(run(root, ['merge', 'T-43-04', '--json'], {
    env: reachabilityEnv(log, {
      STUB_HEAD_OID: headOid,
      STUB_TRAILER_HEAD: headOid,
      STUB_HEAD_FILE: '{"path":"src/file.txt","type":"file","sha":"blob-head"}',
    }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.reachability.ok, false);
  assert.deepStrictEqual(r.reachability.unreachable.map((row) => [row.path, row.why]), [
    ['src/file.txt', 'absent from the epic'],
  ]);
  assert.ok(!callsIn(log).some((call) => /\/git\/trees\/.*\?recursive=1/.test(call)), callsIn(log).join('\n'));
});

test('a declared deletion is compared as absent from the merged head', () => {
  const root = reachabilityRoot(['src/file.txt']);
  const log = logFile('reachability-head-absent');
  const headOid = '0123456789012345678901234567890123456789';
  const r = JSON.parse(run(root, ['merge', 'T-43-04', '--json'], {
    env: reachabilityEnv(log, {
      STUB_HEAD_OID: headOid,
      STUB_TRAILER_HEAD: headOid,
      STUB_EPIC_FILE: '{"path":"src/file.txt","type":"file","sha":"blob-epic"}',
    }),
  }).stdout).results[0];
  assert.strictEqual(r.merged, true, (r.blockers || []).join('; '));
  assert.strictEqual(r.reachability.ok, false);
  assert.deepStrictEqual(r.reachability.unreachable.map((row) => [row.path, row.why]), [
    ['src/file.txt', 'absent from the merged head'],
  ]);
});

suite('duty — a CHANGES_REQUESTED nobody can service belongs to a person');

// A10. `review_decision === 'CHANGES_REQUESTED'` routed to review-fix regardless
// of the thread count. A reviewer who requested changes in a summary comment (or
// a bot whose threads were all resolved while its verdict stood) leaves ZERO
// threads, so review-fix returned having done nothing, the failure signature
// repeated, and the attempt budget escalated a ticket nobody owed work on.

const crRoot = () => project({
  tickets: { 'T-CR': { branch: 'ticket/T-CR', epic: 'epic/24-x' } },
  state: {
    'T-CR': {
      status: 'pr-open', pr: 9, draft: false, checks: checks(), gate: conform,
      merge_scope: 'stacked', pr_base: 'epic/24-x', epic: 'epic/24-x',
      branch: 'ticket/T-CR', review_decision: 'CHANGES_REQUESTED',
    },
  },
  config: epicConfig,
});
const crEnv = (extra = {}) => onPath(stubGh(), {
  STUB_BASE: 'epic/24-x', STUB_HEAD: 'ticket/T-CR', STUB_PR: '9', ...extra,
});

test('zero unresolved threads → wait-human, with the remedy a person can act on', () => {
  const d = JSON.parse(run(crRoot(), ['duty', '--json'], { env: crEnv() }).stdout);
  const i = d.items[0];
  assert.strictEqual(i.action, 'wait-human', i.why);
  assert.ok(/re-review or dismiss/.test(i.why), i.why);
  assert.strictEqual(d.actionable_count, 0, 'it must not be offered as work');
  assert.strictEqual(d.human_count, 1, 'and it is counted as a PR waiting on a human');
});

test('an account verdict with no open thread parks as wait-human on every base and is never requested again', () => {
  const head = 'b'.repeat(40);
  const review = (login, type) => ({ user: { login, type }, state: 'CHANGES_REQUESTED', commit_id: head, submitted_at: '2026-10-01T00:00:00Z' });
  const duty = (root, base, ...reviews) => JSON.parse(run(root, ['duty', '--json'], { env: crEnv({
    STUB_BASE: base, STUB_HEAD_OID: head, STUB_REVIEW_DECISION: '"CHANGES_REQUESTED"', STUB_REVIEWS: JSON.stringify(reviews) }) }).stdout);
  const bot = review('coderabbitai[bot]', 'Bot');
  const root = crRoot();
  for (const base of ['epic/24-x', 'main']) {
    for (const reviews of [[bot], [bot, review('alice', 'User')]]) {
      const d = duty(root, base, ...reviews);
      assert.strictEqual(d.items[0].action, 'wait-human', d.items[0].why);
      assert.ok(/re-review or dismiss/.test(d.items[0].why), d.items[0].why);
      assert.strictEqual(d.actionable_count, 0);
      assert.strictEqual(d.human_count, 1);
    }
  }
});

test('the guard knows no rerequest action and refuses one', () => {
  const duty = JSON.parse(run(crRoot(), ['duty', '--json'], { env: crEnv() }).stdout);
  assert.ok(!JSON.stringify(duty).includes('rerequest'));
  const out = run(crRoot(), ['act', 'T-CR', '--action', 'rerequest'], { env: crEnv() });
  assert.notStrictEqual(out.status, 0);
  assert.match(String(out.stderr) + String(out.stdout), /unknown Sentinel action/);
});

test('threads that cannot be read are NOT zero threads — review-fix stands', () => {
  // Fail towards the work: an API hiccup must not park a PR on a human.
  const d = JSON.parse(run(crRoot(), ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.items[0].action, 'review-fix', d.items[0].why);
});

suite('duty — a base that moved is a duty with a remedy, not a refusal');

// Б7. `mergeOne` refused DIRTY/BEHIND with a message and no action; `duty` had no
// action for it at all, so the board offered the merge the gate was about to
// refuse and the documented fix (`base-merge.cjs`) was reachable by prose alone.

const bmRoot = () => project({
  tickets: { 'T-BM': { branch: 'ticket/T-BM', epic: 'epic/24-x' } },
  state: {
    'T-BM': {
      status: 'pr-open', pr: 9, draft: false, checks: checks(), gate: conform,
      merge_scope: 'stacked', pr_base: 'epic/24-x', epic: 'epic/24-x', branch: 'ticket/T-BM',
    },
  },
  config: epicConfig,
});
const bmDuty = (extra = {}) => JSON.parse(run(bmRoot(), ['duty', '--json'], {
  env: onPath(stubGh(), { STUB_BASE: 'epic/24-x', STUB_HEAD: 'ticket/T-BM', STUB_PR: '9', ...extra }),
}).stdout);

test('mergeStateStatus BEHIND is an actionable base-merge naming the script', () => {
  const d = bmDuty({ STUB_MERGE_STATE: 'BEHIND' });
  const i = d.items[0];
  assert.strictEqual(i.action, 'base-merge', i.why);
  assert.ok(/base-merge\.cjs/.test(i.why), i.why);
  assert.ok(/NEVER rebase|never rebase/.test(i.why), 'the rule travels with the remedy: ' + i.why);
  assert.strictEqual(d.actionable_count, 1, 'the guard can do this one now');
});

const mainDuty = (extra, gh = stubGh()) => JSON.parse(run(project({
  tickets: { 'T-BM': { branch: 'ticket/T-BM', epic: 'epic/24-x' } },
  state: { 'T-BM': { status: 'pr-open', pr: 9, draft: false, checks: checks(), gate: conform,
    pr_base: 'main', integration_branch: 'main', epic: 'epic/24-x', branch: 'ticket/T-BM' } },
  config: epicConfig,
}), ['duty', '--json'], {
  env: onPath(gh, { STUB_BASE: 'main', STUB_HEAD: 'ticket/T-BM', STUB_PR: '9', ...extra }),
}).stdout).items[0];

test('a stale-but-clean branch is caught by the compare only where it targets the integration branch', () => {
  // GitHub only says BEHIND where branch protection requires up-to-date
  // branches; everywhere else a stale branch reports CLEAN.
  const log = logFile('duty');
  const stack = bmDuty({ STUB_BEHIND: '3', STUB_LOG: log }).items[0];
  assert.notStrictEqual(stack.action, 'base-merge', stack.why);
  assert.ok(!callsIn(log).some((c) => c.includes('/compare/')), callsIn(log).join(' | '));
  const main = mainDuty({ STUB_BEHIND: '3' });
  assert.strictEqual(main.action, 'base-merge', main.why);
  assert.strictEqual(main.behind_by, 3);
  assert.ok(/3 commit/.test(main.why), main.why);
});

test('DIRTY names the conflicts instead of a commit count', () => {
  const i = bmDuty({ STUB_MERGE_STATE: 'DIRTY' }).items[0];
  assert.strictEqual(i.action, 'base-merge', i.why);
  assert.ok(/conflict/.test(i.why), i.why);
});

test('an up-to-date branch still merges, and a stacked one does not claim a base check it skipped', () => {
  const i = bmDuty().items[0];
  assert.strictEqual(i.action, 'merge', i.why);
  assert.strictEqual(i.base_check, 'unknown');
  assert.strictEqual(mainDuty({ STUB_BEHIND: '0' }).base_check, 'clean');
});

test('an unreadable compare for a PR into the integration branch is unknown, not zero behind', () => {
  const i = mainDuty({ STUB_COMPARE_FAIL: '1' });
  assert.strictEqual(i.base_check, 'unknown');
  assert.notStrictEqual(i.action, 'base-merge', i.why);
});

test('a base freshness gh could not answer falls through rather than inventing work', () => {
  const i = JSON.parse(run(bmRoot(), ['duty', '--json'], { env: onPath(denyGh()) }).stdout).items[0];
  assert.strictEqual(i.action, 'merge', i.why);
  assert.strictEqual(i.base_check, 'unknown');
});

test('the board answers the same for the same PR — one predicate, two readers', () => {
  const tickets = { 'T-BM': { branch: 'ticket/T-BM', epic: 'epic/24-x' } };
  const state = {
    'T-BM': {
      status: 'pr-open', pr: 9, draft: false, checks: checks(), gate: conform,
      merge_scope: 'stacked', pr_base: 'epic/24-x', epic: 'epic/24-x', branch: 'ticket/T-BM',
      merge_state: 'BEHIND',
    },
  };
  const f = computeFront(tickets, state, { autoMerge: true });
  assert.deepStrictEqual(f.actionable.fix, ['T-BM']);
  assert.deepStrictEqual(f.actionable.merge, []);
  assert.ok(/base-merge/.test(f.why['T-BM']), f.why['T-BM']);
});

suite('the fix round carries the remedy the duty named');

// The other half of this ticket's rule, and it lives here because the two halves
// are one rule: a duty answer nobody can act on is the defect, so the `base-merge`
// action has to reach the fixer as an instruction. The workflow file cannot be
// imported or `node --check`ed on its own (top-level `return` — the Workflow
// runtime wraps the body in an async function), so it is evaluated exactly the
// way that runtime evaluates it, with `agent` stubbed to capture the prompt.

const FIX_ROUND = path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'workflows', 'fix-round.mjs'
);
const FIX_DISPATCH_STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-sentinel-dispatch-'));
const FIX_DISPATCH_RECORDER = createDurableRecorder(FIX_DISPATCH_STORE);
process.on('exit', () => {
  try { fs.rmSync(FIX_DISPATCH_STORE, { recursive: true, force: true }); } catch (_) { /* best effort */ }
});
const FIX_DISPATCH_CAPABILITIES = Object.freeze({
  supportedModels: Object.values(CLAUDE_MODEL_ALIASES),
  supportedEfforts: ['high', 'medium', 'max'],
  observedModel: true,
  observedEffort: true,
});
const fixHostEvidence = new WeakMap();
let fixLaunch = 0;
const fixApplicationEvidence = ({ result }) => {
  const evidence = fixHostEvidence.get(result);
  if (!evidence) throw new Error('test Claude host returned no application evidence');
  return testTranscriptEvidence(evidence);
};
const fixArtifactConsumer = ({ artifact, result, record }) => {
  const evidenceIndex = {
    path: '.shipyard-repair-evidence.md',
    bytes: 0,
    content_bytes: 0,
    sha256: '0'.repeat(64),
    digest: '0'.repeat(64),
  };
  const findingsIndex = {
    path: `.shipyard-role-artifacts/${record.receipt.dispatch_id}/findings.json`,
    bytes: 0,
    content_bytes: 0,
    sha256: '0'.repeat(64),
    digest: '0'.repeat(64),
  };
  const envelope = {
    schema: 'shipyard.repair-result.v1',
    version: 1,
    role: artifact.role,
    ticket: artifact.ticket,
    subject: artifact.ticket,
    pr: artifact.pr,
    status: result.status,
    pushed: result.pushed,
    notes: result.notes,
    hypothesis: result.hypothesis,
    summary: result.notes,
    evidence_index: evidenceIndex,
    evidence_index_ref: evidenceIndex,
    findings_index: findingsIndex,
    findings_index_ref: findingsIndex,
  };
  return {
    schema: 'shipyard.role-artifact.v1',
    artifact_ref: `${artifact.worktreePath}/.shipyard-role-artifact.json`,
    artifact_path: `${artifact.worktreePath}/.shipyard-role-artifact.json`,
    artifact_digest: '1'.repeat(64),
    envelope,
    evidence_index: evidenceIndex,
    findings_index: findingsIndex,
  };
};
const fixDispatchFactory = (options) => createClaudeWorkflowDispatch({
  ...options,
  capabilities: options.capabilities === undefined ? FIX_DISPATCH_CAPABILITIES : options.capabilities,
  recorder: options.recorder === undefined ? FIX_DISPATCH_RECORDER : options.recorder,
  applicationEvidence: options.applicationEvidence === undefined
    ? fixApplicationEvidence
    : options.applicationEvidence,
  artifactConsumer: options.artifactConsumer === undefined
    ? fixArtifactConsumer
    : options.artifactConsumer,
});

function runFixRound(args) {
  const src = fs.readFileSync(FIX_ROUND, 'utf8').replace(/^export const meta/m, 'const meta');
  // eslint-disable-next-line no-new-func
  const wf = new Function('agent', 'parallel', 'phase', 'log', 'args', '__createClaudeWorkflowDispatch',
    `return (async () => {\n${src}\n})()`);
  const prompts = [];
  const agent = (prompt, opts) => {
    prompts.push(prompt);
    const result = { pushed: true, status: 'fixed', notes: 'n', hypothesis: 'h' };
    fixHostEvidence.set(result, {
      launch_id: `test-fix-launch-${++fixLaunch}`,
      applied_model: opts.model,
      applied_effort: opts.effort,
      observed_model: nativeModel(opts.model),
      observed_effort: opts.effort,
    });
    return Promise.resolve(result);
  };
  const parallel = (fns) => Promise.all(fns.map((f) => f()));
  return {
    prompts,
    result: wf(agent, parallel, () => {}, () => {}, args, fixDispatchFactory),
  };
}

const FIX_ARGS = (over = {}) => ({
  prs: [{
    id: 'T-24-06', pr: 42, branch: 'ticket/T-24-06', worktreePath: '/wt/T-24-06',
    planPath: '/proj/.planning/phases/24/24-06-PLAN.md', needsCiFix: true,
    base: 'epic/24-x', model: 'claude-sonnet-5-6', effort: 'high', ...over,
  }],
  ciFixRefPath: '/refs/ci-fix.md',
  reviewFixRefPath: '/refs/review-fix.md',
  reinitScript: '/scripts/reviewers.cjs',
});

test('args that arrived as an unparseable string THROW instead of no-opping', async () => {
  // F25 (external audit 2026-09-07). The catch returned `{}`, so `prs` was
  // empty, the round returned `[]` — and `[]` is exactly what a healthy empty
  // round returns. A malformed dispatch reported success.
  // The message must be the PARSE error: "ciFixRefPath is required" is what the
  // file threw before, and it sent the reader looking at the wrong argument.
  await assert.rejects(() => runFixRound('{invalid').result, /JSON/);
});

test('...and so does a dispatch with no prs array at all', async () => {
  await assert.rejects(() => runFixRound({ ciFixRefPath: 'a', reviewFixRefPath: 'b', reinitScript: 'c' }).result, /prs/);
});

test('an EXPLICITLY empty round is still a success — two facts, two outcomes', async () => {
  assert.deepStrictEqual(await runFixRound({ prs: [] }).result, []);
});

test('needsBaseMerge makes the base merge the FIRST numbered step', async () => {
  const r = runFixRound(FIX_ARGS({ needsBaseMerge: true }));
  await r.result;
  const prompt = r.prompts[0];
  const first = prompt.split('\n').find((l) => /^\s*\d\)/.test(l));
  assert.ok(first, prompt);
  assert.ok(/base-merge\.cjs/.test(first + prompt), first);
  const cmd = prompt.split('\n').find((l) => /base-merge\.cjs/.test(l));
  assert.ok(/--worktree \/wt\/T-24-06/.test(cmd), cmd);
  assert.ok(/--base epic\/24-x/.test(cmd), cmd);
  // Before A) — the base merge is not one remedy among several, it is the step
  // that makes the others measure the right thing.
  assert.ok(prompt.indexOf(cmd) < prompt.indexOf('A) CI is failing'), prompt);
});

test('without it the prompt is byte-identical to the one the fixer got before', async () => {
  const plain = runFixRound(FIX_ARGS());
  await plain.result;
  const moved = runFixRound(FIX_ARGS({ needsBaseMerge: true }));
  await moved.result;
  assert.ok(!/base-merge/.test(plain.prompts[0]), 'no base-merge instruction where the base has not moved');
  const lines = moved.prompts[0].split('\n');
  const from = lines.findIndex((l) => /base-merge/.test(l));
  assert.ok(from >= 0, 'the moved-base prompt must actually carry the instruction');
  let to = from;
  while (to < lines.length && /base-merge/.test(lines[to])) to++;
  if (lines[to] === '') to++;
  assert.strictEqual(lines.slice(0, from).concat(lines.slice(to)).join('\n'), plain.prompts[0]);
});

suite('a corrupt configuration permits no mutation (ADR-004 D2)');

// The audit's own fixture, byte for byte: a config TRUNCATED mid-object that
// contained `auto_merge: "off"`. Before this ticket loadConfig turned it into the
// DEFAULTS — `auto_merge: epic` — dropped the warning, and the guard reported
// `would_merge: true` for a PR the file forbade merging. The ticket that could
// not be told apart from an absent file is the whole defect.
const TRUNCATED = '{"pipeline": {"auto_merge": "off"';
const cfgTickets = { 'T-OK': { branch: 'ticket/T-OK', epic: 'epic/21-x' } };
const cfgState = { 'T-OK': openGreen(9, 'ticket/T-OK', 'epic/21-x') };
const cfgEnv = () => onPath(stubGh(), { STUB_BASE: 'epic/21-x', STUB_HEAD: 'ticket/T-OK', STUB_PR: '9' });

test('the control: with a VALID config this very PR is a dry-run merge', () => {
  // Without this the refusal below proves nothing — a gate that refused
  // everything would satisfy it just as well.
  const root = project({ tickets: cfgTickets, state: cfgState, config: { pipeline: {}, git: { base_branch: 'main' } } });
  const r = JSON.parse(run(root, ['merge', 'T-OK', '--json', '--dry-run'], { env: cfgEnv() }).stdout).results[0];
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

test('merge --dry-run refuses on a truncated config and NAMES the file', () => {
  const root = project({ tickets: cfgTickets, state: cfgState, configRaw: TRUNCATED });
  const out = JSON.parse(run(root, ['merge', 'T-OK', '--json', '--dry-run'], { env: cfgEnv() }).stdout);
  const r = out.results[0];
  assert.strictEqual(r.would_merge, undefined, 'not even a dry run may say it would land');
  assert.strictEqual(r.merged, false);
  assert.ok(/config unreadable/.test(r.blockers[0]), r.blockers.join('; '));
  assert.ok(r.blockers[0].includes(path.join('.planning', 'config.json')),
    `the refusal must name the file a person can open: ${r.blockers[0]}`);
  assert.ok(/not valid JSON/.test(r.blockers[0]), r.blockers[0]);
  assert.strictEqual(out.auto_merge, 'off', 'the default epic policy must not be reported as in effect');
  assert.strictEqual(out.config_valid, false);
});

test('the config refusal comes FIRST — before the ticket lookup', () => {
  // `unknown ticket` would send a reader to the graph looking for a defect that
  // is in one file it can open.
  const root = project({ tickets: cfgTickets, state: cfgState, configRaw: TRUNCATED });
  const r = JSON.parse(run(root, ['merge', 'NOPE', '--json'], { env: onPath(denyGh()) }).stdout).results[0];
  assert.ok(/config unreadable/.test(r.blockers[0]), r.blockers.join('; '));
});

test('merge --all does not report an empty board — it reports the refusal', () => {
  // `results: []` alone reads as "nothing is mergeable right now", which is the
  // silent success this rule exists to forbid.
  const root = project({ tickets: cfgTickets, state: cfgState, configRaw: TRUNCATED });
  const out = run(root, ['merge', '--all', '--json'], { env: onPath(denyGh()) });
  assert.strictEqual(out.status, 0, 'a refusal is data, not a crash');
  const j = JSON.parse(out.stdout);
  assert.deepStrictEqual(j.results, []);
  assert.ok(/config unreadable/.test(j.refusal), j.refusal);
  const text = run(root, ['merge', '--all'], { env: onPath(denyGh()) }).stdout;
  assert.ok(/refused/.test(text) && /config unreadable/.test(text), text);
  assert.ok(!/nothing is mergeable/.test(text), text);
});

test('duty emits ONE config-invalid line and no actions at all', () => {
  const root = project({ tickets: cfgTickets, state: cfgState, configRaw: TRUNCATED });
  const d = JSON.parse(run(root, ['duty', '--json'], { env: onPath(denyGh()) }).stdout);
  assert.strictEqual(d.config_valid, false);
  assert.deepStrictEqual(d.items, [], 'every action is a dispatch decision taken from the policy');
  assert.strictEqual(d.actionable_count, 0);
  assert.strictEqual(d.auto_merge, 'off');
  assert.strictEqual(d.clear, false, 'nothing is finished — a person owes a one-line fix');
  const lines = run(root, ['duty'], { env: onPath(denyGh()) }).stdout.trim().split('\n');
  assert.strictEqual(lines.length, 1, `one line, not a board: ${lines.join(' | ')}`);
  assert.ok(/^config-invalid: /.test(lines[0]), lines[0]);
  assert.ok(lines[0].includes(path.join('.planning', 'config.json')), lines[0]);
});

test('a config that parses to null is a refusal, not a stack trace', () => {
  // `JSON.parse('null')` returns null and `raw.pipeline` threw a TypeError on it,
  // so this fixture used to take the whole guard down with a Node stack.
  const root = project({ tickets: cfgTickets, state: cfgState, configRaw: 'null' });
  const out = run(root, ['merge', 'T-OK', '--json'], { env: onPath(denyGh()) });
  assert.strictEqual(out.status, 0, out.stderr);
  const r = JSON.parse(out.stdout).results[0];
  assert.ok(/not a JSON object/.test(r.blockers[0]), r.blockers.join('; '));
});

test('an ABSENT config is untouched by all of this — the defaults still apply', () => {
  // The other half of the distinction. Nobody has configured this project yet,
  // and `epic` is the right answer.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-sentinel-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.planning', 'graph'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'graph', 'tickets.json'), JSON.stringify({ tickets: cfgTickets, epics: {} }));
  fs.writeFileSync(path.join(root, '.planning', 'graph', 'delivery-state.json'), JSON.stringify(cfgState));
  const r = JSON.parse(run(root, ['merge', 'T-OK', '--json', '--dry-run'], { env: cfgEnv() }).stdout).results[0];
  assert.strictEqual(r.would_merge, true, (r.blockers || []).join('; '));
});

// @contract: a stale declared bot gets one applied request per head, then an actionable escalation.
suite('merge — stale bot review recovery');
const staleBotEnv = (extra = {}) => {
  const repo = { full_name: 'acme/demo' };
  const pr = {
    number: 9, state: 'open', draft: false, title: 'T-AR',
    html_url: 'https://github.com/acme/demo/pull/9',
    body: `gate_status: arch-review=conform, head=${SHA_LIVE}, checks=green`,
    head: { ref: 'ticket/T-AR', sha: SHA_LIVE, repo },
    base: { ref: 'epic/21-x', sha: 'b'.repeat(40), repo },
  };
  return onPath(stubGh(), {
    STUB_BASE: pr.base.ref, STUB_BASE_OID: pr.base.sha,
    STUB_HEAD: pr.head.ref, STUB_HEAD_OID: pr.head.sha, STUB_TRAILER_HEAD: pr.head.sha,
    STUB_PR: String(pr.number), STUB_PR_TITLE: pr.title, STUB_PR_URL: pr.html_url,
    STUB_PR_ENDPOINT: `repos/${repo.full_name}/pulls/${pr.number}`,
    STUB_REST_PR: JSON.stringify(pr),
    STUB_REVIEW_DECISION: '"APPROVED"', STUB_RULES_FAIL: '1',
    STUB_REVIEWS: JSON.stringify([{
      user: { login: 'coderabbitai[bot]', type: 'Bot' }, state: 'APPROVED',
      submitted_at: '2026-09-07T09:00:00Z', commit_id: '1'.repeat(40),
    }]),
    ...extra,
  });
};
const mergeReview = (root, env) => JSON.parse(run(root, ['merge', 'T-AR', '--json'], { env }).stdout).results[0];

test('a stale bot approval blocks the merge without asking any reviewer', () => {
  const root = arRoot();
  const log = logFile('review-stale');
  const result = mergeReview(root, staleBotEnv({ STUB_LOG: log }));
  assert.strictEqual(result.merged, false);
  assert.doesNotMatch(result.blockers.join('; '), /re-request|reinit/);
  assert.strictEqual(callsIn(log).filter((line) => line.startsWith('pr comment ')).length, 0);
  assert.strictEqual(callsIn(log).filter((line) => /requested_reviewers/.test(line)).length, 0);
  const journal = path.join(root, '.planning', 'graph', 'delivery-log.jsonl');
  assert.strictEqual(fs.existsSync(journal) && /review_rerequest/.test(fs.readFileSync(journal, 'utf8')), false);
});

test('GitHub BLOCKED still refuses when stale bot evidence is ignorable', () => {
  const root = arRoot();
  const result = mergeReview(root, staleBotEnv({ STUB_RULES_FAIL: '', STUB_MERGE_STATE: 'BLOCKED' }));
  assert.match(result.blockers.join('; '), /BLOCKED/);
  assert.strictEqual(result.merged, false);
  assert.strictEqual(fs.existsSync(path.join(root, '.planning', 'graph', 'delivery-log.jsonl')), false);
});

suite('independent merge handoff');

const handoffParent = 'T-55-01';
const handoffChild = 'T-55-02';
const handoffCarrier = 'T-55-04';
const handoffEpic = 'epic/55-handoff';
const handoffRepo = 'acme/demo';
const handoffHead = 'a'.repeat(40);
const handoffLanding = 'b'.repeat(40);
const handoffTargetHead = 'c'.repeat(40);

function handoffRemote() {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const args = process.argv.slice(2);
  const file = process.env.HANDOFF_REMOTE;
  const remote = JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = () => fs.writeFileSync(file, JSON.stringify(remote));
  const answer = value => process.stdout.write(JSON.stringify(value));
  const endpoint = args.find(arg => arg.startsWith('repos/')) || args[1] || '';
  const number = Number(args[2]);
  const operation = args.slice(0, 2).join(' ');
  const exact = /^repos\/acme\/demo\/pulls\/(\d+)$/.exec(endpoint);
  if (args[0] === 'api' && endpoint === 'repos/acme/demo/pulls') {
    answer([Object.values(remote.prs)]);
  } else if (args[0] === 'api' && exact) {
    const row = remote.prs[exact[1]];
    if (!row) process.exit(1);
    answer(row);
  } else if (args[0] === 'api' && endpoint.startsWith('repos/acme/demo/pulls?')) {
    const query = new URLSearchParams(endpoint.split('?')[1]);
    const head = query.get('head')?.split(':').at(-1);
    if (query.get('state') === 'open' && remote.discoveryUnavailable) process.exit(1);
    answer([Object.values(remote.prs).filter(pr => (!head || pr.head.ref === head)
      && (query.get('state') === 'all' || pr.state === 'open'))]);
  } else if (remote.rerequest && args[0] === 'api' && endpoint.endsWith('/pulls/9/files')) {
    answer([[{ filename: 'src/thing.js' }]]);
  } else if (remote.rerequest && args[0] === 'api' && endpoint.endsWith('/issues/9/comments')) {
    answer(args.includes('--slurp') ? [remote.comments || []] : remote.comments || []);
  } else if (remote.rerequest && args[0] === 'api' && endpoint.endsWith('/pulls/9/reviews')) {
    answer(args.includes('--slurp') ? [remote.reviews] : remote.reviews);
  } else if (remote.rerequest && args[0] === 'api' && endpoint.endsWith('/pulls/9/requested_reviewers')) {
    if (args.includes('POST')) {
      remote.calls.push(args);
      remote.requested = [{ login: 'copilot-pull-request-reviewer[bot]' }];
      save();
    }
    answer({ users: remote.requested || [] });
  } else if (remote.rerequest && operation === 'pr comment') {
    remote.calls.push(args);
    const lost = remote.lostReview;
    delete remote.lostReview;
    remote.comments ??= [];
    if (lost !== 'absent') remote.comments.push({ id: 21, body: args[args.indexOf('--body') + 1] });
    save();
    if (lost) process.exit(61);
  } else if (remote.workflowRuns && args[0] === 'api' && endpoint.includes('/actions/runs/')) {
    answer(remote.workflowRuns[endpoint.split('/').at(-1)]);
  } else if (remote.workflowRuns && operation === 'run rerun') {
    remote.calls.push(args);
    remote.workflowRuns[args[2]].run_attempt++;
    save();
  } else if (remote.realGit && args[0] === 'api' && endpoint.endsWith('/pulls/10/files')) {
    answer([[{ filename: 'child.txt' }]]);
  } else if (remote.realGit && args[0] === 'api' && endpoint.endsWith('/issues/10/comments')) {
    answer([remote.comments || []]);
  } else if (remote.realGit && args[0] === 'api' && endpoint.endsWith('/pulls/10/reviews')) {
    answer([[]]);
  } else if (remote.realGit && args[0] === 'api' && endpoint.endsWith('/pulls/10/requested_reviewers')) {
    if (args.includes('POST')) {
      remote.reviewers = [{ login: 'copilot-pull-request-reviewer[bot]' }];
      save();
    }
    answer({ users: remote.reviewers || [] });
  } else if (remote.realGit && operation === 'pr comment') {
    remote.comments ??= [];
    remote.comments.push({ id: remote.comments.length + 1, body: args[args.indexOf('--body') + 1], created_at: new Date().toISOString(),
      user: { login: 'shipyard' } });
    save();
  } else if (args[0] === 'api' && endpoint.includes('/git/ref/heads/')) {
    answer({ ref: 'refs/heads/' + decodeURIComponent(endpoint.split('/').at(-1)),
      object: { type: 'commit', sha: remote.targetHead } });
  } else if (args[0] === 'api' && endpoint.includes('/compare/')) {
    answer({ status: remote.unreachable ? 'diverged' : 'ahead',
      merge_base_commit: { sha: remote.landing } });
  } else if (operation === 'pr view' && remote.prs[number]) {
    const pr = remote.prs[number];
    answer({ number, state: pr.state.toUpperCase(), headRefName: pr.head.ref, headRefOid: pr.head.sha,
      baseRefName: pr.base.ref, baseRefOid: pr.base.sha, mergeStateStatus: 'CLEAN',
      ...(remote.realGit ? { isCrossRepository: false } : {}),
      ...(remote.rerequest ? { reviewDecision: 'APPROVED' } : {}) });
  } else if (operation === 'pr merge') {
    remote.calls.push(args);
    if (remote.mergeMode !== 'queued') {
      const pr = remote.prs[number];
      Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: remote.landing });
    }
    save();
    if (remote.mergeMode === 'crash') process.kill(Number(process.env.HANDOFF_SENTINEL_PID), 'SIGKILL');
    if (remote.mergeMode === 'lost') process.exit(1);
  } else if (operation === 'pr edit') {
    remote.calls.push(args);
    remote.prs[number].base.ref = args[args.indexOf('--base') + 1];
    if (remote.realGit) remote.prs[number].base.sha = remote.targetHead;
    const mode = remote.editMode;
    delete remote.editMode;
    save();
    if (mode === 'crash') process.kill(Number(process.env.HANDOFF_SENTINEL_PID), 'SIGKILL');
    if (mode === 'lost') process.exit(1);
  } else {
    const r = spawnSync(process.env.HANDOFF_GATE_STUB, args, { stdio: 'inherit' });
    process.exitCode = r.status ?? 1;
  }
}

function handoffFixture({ historical = false, carrier = false, childCount = 1, membership, authorityHome, sharedRemote } = {}) {
  const scripts = path.dirname(SENTINEL);
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { projectPhaseDependencies } = require(path.join(scripts, 'phase-dependencies.cjs'));
  const { dependencyDigest } = require(path.join(scripts, 'front.cjs'));
  const { createGraphRunStore } = require(path.join(scripts, 'run-store.cjs'));
  const { SCHEMA_VERSION, digest, publicationHead } = require(path.join(scripts, 'wait-events.cjs'));
  const canonical = 'ticket/parent';
  const branch = historical ? 'ticket/old-parent' : canonical;
  const carrierBranch = 'ticket/carrier';
  const target = carrier ? carrierBranch : handoffEpic;
  const makeTicket = (branch, depends_on = []) => ({ phase: 55, branch, epic: handoffEpic, repo: handoffRepo, depends_on });
  const tickets = { [handoffParent]: makeTicket(canonical, carrier ? [handoffCarrier] : []) };
  const state = {};
  const root = fs.realpathSync(project({ tickets, state, config: epicConfig }));
  const graphDir = path.join(root, '.planning', 'graph');
  gitIn(root, ['init', '-q']);
  gitIn(root, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
  const pr = (number, ref, sha, base) => ({
    number, state: 'open', merged: false, head: { ref, sha, repo: { full_name: handoffRepo } },
    base: { ref: base, repo: { full_name: handoffRepo } },
  });
  const prs = { 9: pr(9, branch, handoffHead, target) };
  state[handoffParent] = { pr: 9, head_sha: handoffHead, pr_base: target };
  if (historical) state[handoffParent].pr_branch = branch;
  for (let i = 0; i < childCount; i++) {
    const id = `T-55-0${i + 2}`;
    const childBranch = `ticket/child-${i}`;
    tickets[id] = makeTicket(childBranch, [handoffParent]);
    prs[10 + i] = pr(10 + i, childBranch, 'd'.repeat(40), branch);
    state[id] = { pr: null, status: 'branched', base: canonical };
  }
  if (carrier) {
    tickets[handoffCarrier] = makeTicket(carrierBranch);
    prs[8] = pr(8, carrierBranch, handoffTargetHead, handoffEpic);
    state[handoffCarrier] = { pr: 8, head_sha: handoffTargetHead, pr_base: handoffEpic, base: handoffEpic };
  }
  writeIn(root, '.planning/graph/tickets.json', JSON.stringify({ tickets }));
  if (historical) require(path.join(scripts, 'pr-ledger.cjs')).recordPr({
    graphDir, ticket: handoffParent, number: 9, head: branch, repo: handoffRepo,
  });
  const scoped = fn => {
    const original = os.userInfo;
    os.userInfo = () => ({ homedir: authorityHome || root });
    try { return fn(); } finally { os.userInfo = original; }
  };
  const controller = scoped(() => createRunController());
  const scope = bindEpic({ graphDir, phase: 55, membership });
  const epic = scoped(() => controller.beginEpic(scope));
  const projection = projectPhaseDependencies(tickets, new Set([epic])).tickets;
  for (const [id, row] of Object.entries(state)) {
    Object.assign(row, { branch: tickets[id].branch, epic: handoffEpic, repo: handoffRepo,
      status: row.status || 'pr-open', dependency_mode: 'independent', dependency_epoch: epic.owner.epoch,
      dependency_digest: dependencyDigest(projection[id]), checks: checks() });
    if (row.pr && !(historical && id === handoffParent)) {
      row.matched_by = 'head';
      row.pr_binding = { ticket: id, number: row.pr, branch: row.branch, repo: handoffRepo };
    }
  }
  const publish = () => {
    const stateBody = JSON.stringify(state);
    const front = JSON.stringify({ actionable: {}, waiting: {} });
    const observation = { scheduling: { maxConcurrentAgents: 1 }, tickets: Object.fromEntries(
      Object.entries(state).map(([id, row]) => [id, { status: row.status, pr: row.pr, head: row.head_sha ?? null }])) };
    writeIn(root, '.planning/graph/delivery-state.json', stateBody);
    writeIn(root, '.planning/graph/delivery-front.json', front);
    writeIn(root, '.planning/graph/delivery-state-meta.json', JSON.stringify({
      schema_version: SCHEMA_VERSION, generation: 1, observation_generation: 1, generated_at: new Date().toISOString(),
      observation_projection: observation, binding: { schema_version: SCHEMA_VERSION, observation_generation: 1,
        state_digest: digest(stateBody), front_digest: digest(front), observation_digest: digest(observation) },
    }));
    scoped(() => {
      const store = createGraphRunStore(graphDir);
      assert.equal(store.compareAndSetPublicationHead(store.readPublicationHead(), publicationHead(graphDir)), true);
    });
  };
  publish();
  const file = sharedRemote || path.join(root, 'remote.json');
  if (!sharedRemote) fs.writeFileSync(file, JSON.stringify({ prs, calls: [], landing: handoffLanding, targetHead: handoffTargetHead }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const preload = path.join(bin, 'authority.cjs');
  fs.writeFileSync(preload, `
    require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(authorityHome || root)} });
    if (process.argv[1] === ${JSON.stringify(SENTINEL)}) process.env.HANDOFF_SENTINEL_PID = String(process.pid);
  `);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node\n(${handoffRemote.toString()})();\n`, { mode: 0o755 });
  const env = onPath(bin, { HANDOFF_REMOTE: file, HANDOFF_GATE_STUB: path.join(stubGh(), 'gh'),
    NODE_OPTIONS: `--require=${preload}` });
  const flags = ['--graph', graphDir, '--epic-binding', JSON.stringify(epic.binding)];
  const remote = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const change = callback => {
    const current = remote();
    callback(current);
    fs.writeFileSync(file, JSON.stringify(current));
  };
  const invoke = (args = ['merge', handoffParent]) => run(root, [...args, ...flags, '--json'], { env });
  const result = () => {
    const response = invoke();
    assert.strictEqual(response.status, 0, response.stderr);
    return JSON.parse(response.stdout).results[0];
  };
  const checkpoint = () => scoped(() => controller.readEpic(scope)).checkpoint.handoff[handoffParent];
  return { root, state, tickets, graphDir, env, flags, file, remote, change, invoke, checkpoint, result, publish, target, branch,
    proof: child => scoped(() => controller.readMergeHandoff(epic.binding, handoffParent, child)) };
}

test('merge handoff records a queued submission and releases only after the actual squash is reachable', () => {
  const f = handoffFixture();
  f.change(remote => { remote.mergeMode = 'queued'; });
  assert.strictEqual(f.result().merged, false);
  const submitted = f.checkpoint();
  assert.strictEqual(submitted.status, 'submitted');
  assert.strictEqual(submitted.submission, 'queued');
  assert.strictEqual(submitted.parent.headOid, handoffHead);
  assert.strictEqual(f.proof(handoffChild), null);
  const report = JSON.parse(f.invoke(['report']).stdout);
  assert.strictEqual(report.items.find(item => item.ticket === handoffParent).action, 'merge');
  assert.strictEqual(report.handoffs[handoffParent].submission, 'queued');
  assert.strictEqual(report.clear, false);
  assert.strictEqual(f.result().merged, false);
  f.change(remote => {
    Object.assign(remote.prs[9], { state: 'closed', merged: true, merge_commit_sha: handoffLanding });
    remote.unreachable = true;
  });
  assert.match(f.result().blockers.join(' '), /not proven/);
  assert.strictEqual(f.remote().calls.length, 1);
  f.change(remote => { remote.unreachable = false; });
  const landed = f.result();
  assert.strictEqual(landed.merged, true, landed.blockers.join(' '));
  assert.strictEqual(f.proof(handoffChild).landingOid, handoffLanding);
  assert.strictEqual(f.proof(handoffChild).childBases[handoffChild], handoffEpic);
  assert.strictEqual(JSON.parse(f.invoke(['report']).stdout).merged[0].intent_id, submitted.intentId);
  assert.deepStrictEqual(f.remote().calls.map(call => call[1]), ['merge', 'edit']);
  assert.ok(f.remote().calls[0].includes(handoffHead));
});

test('the merge check retires an unsettled review request as not_applied and then continues', () => {
  const src = fs.readFileSync(SENTINEL, 'utf8');
  const start = src.indexOf('if (pendingReviewRequest(live)) {');
  assert.ok(start > 0, 'the merge check must look for an unsettled review request');
  const body = src.slice(start, src.indexOf("if (live.state === 'MERGED')", start));
  assert.match(body, /would be retired before merging/);
  assert.match(body, /if \(owner\) retireReviewRequests\(live\)/);
  assert.ok(src.indexOf('pendingReviewRequest(live)') < src.indexOf("pr.reviewDecision === 'CHANGES_REQUESTED'"),
    'the retirement runs before the eligibility gates');
  assert.match(src, /settleObservedEffect\(pending\.id, \{ retired: true, observed: false \}, 'not_applied'\)/);
  assert.match(src, /readEpic\(epicScope\)\.checkpoint\?\.intents/);
  for (const dead of ['rerequestReviewOnce', 'currentReviewRequest', 'reviewRequested(', "'reinit'"]) {
    assert.ok(!src.includes(dead), `${dead} must be gone from the sentinel`);
  }
});

test('Sentinel reruns only the selected workflow and refuses another run on the same head', () => {
  const f = handoffFixture({ childCount: 0 });
  const checksFor = runs => JSON.stringify(runs.map(id => ({
    name: `workflow ${id}`, state: 'FAILURE', bucket: 'fail',
    link: `https://github.com/${handoffRepo}/actions/runs/${id}/job/44`,
  })));
  f.env.STUB_CHECKS = checksFor([41, 42]);
  f.change(remote => {
    remote.prs[9].base.sha = handoffTargetHead;
    remote.workflowRuns = Object.fromEntries([41, 42].map(id => [id, {
      id, head_sha: handoffHead, head_branch: f.branch, run_attempt: 1, status: 'completed', conclusion: 'failure',
      repository: { id: 10, full_name: handoffRepo }, head_repository: { full_name: handoffRepo },
    }]));
  });
  const act = run => f.invoke(['act', handoffParent, '--action', 'rerun', '--run', String(run)]);
  const first = act(41);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).details.run, '41');
  f.env.STUB_CHECKS = checksFor([42]);
  const other = act(42);
  assert.equal(other.status, 3, other.stderr);
  assert.match(other.stderr, /different workflow run/);
  const replay = act(41);
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepStrictEqual(JSON.parse(replay.stdout), JSON.parse(first.stdout));
  assert.deepStrictEqual(f.remote().calls.map(args => args.slice(0, 3)), [['run', 'rerun', '41']]);
});

test('merge handoff reopens after squash and after editing the first of two children', () => {
  const f = handoffFixture({ childCount: 2 });
  f.change(remote => { remote.mergeMode = remote.editMode = 'crash'; });
  assert.strictEqual(f.invoke().status, null);
  assert.strictEqual(f.checkpoint().status, 'pending');
  assert.strictEqual(f.remote().prs[9].merge_commit_sha, handoffLanding);
  assert.strictEqual(f.invoke().status, null);
  assert.strictEqual(f.checkpoint().children[handoffChild].status, 'pending');
  assert.strictEqual(f.remote().prs[10].base.ref, handoffEpic);
  const recovered = f.result();
  assert.strictEqual(recovered.merged, true, recovered.blockers.join(' '));
  assert.deepStrictEqual(f.remote().calls.map(call => [call[1], call[2]]), [['merge', '9'], ['edit', '10'], ['edit', '11']]);
});

test('historical parent PR from the exact ledger keeps its open carrier and repairs a lost edit acknowledgement', () => {
  const f = handoffFixture({ historical: true, carrier: true });
  f.change(remote => {
    Object.assign(remote.prs[9], { state: 'closed', merged: true, merge_commit_sha: handoffLanding });
    remote.editMode = 'lost';
  });
  const result = f.result();
  assert.strictEqual(result.merged, true, result.blockers.join(' '));
  const proof = f.proof(handoffChild);
  assert.strictEqual(proof.outcome, 'external');
  assert.strictEqual(proof.parent.branch, 'ticket/old-parent');
  assert.strictEqual(proof.targetRef, 'refs/remotes/origin/ticket/carrier');
  assert.deepStrictEqual(proof.carrier, { ticket: handoffCarrier, number: 8, branch: 'ticket/carrier', headOid: handoffTargetHead, base: handoffEpic });
  assert.strictEqual(proof.childBases[handoffChild], 'ticket/carrier');
  assert.deepStrictEqual(f.remote().calls.map(call => call[1]), ['edit']);
  const { resolveTicketBase } = require(path.join(path.dirname(SENTINEL), 'ticket-base.cjs'));
  f.tickets[handoffChild].primary_parent = handoffParent;
  f.tickets[handoffChild].pr_base = 'ticket/parent';
  Object.assign(f.state[handoffChild], { base: proof.target, pr_base: proof.target, pr: 10, status: 'pr-open' });
  Object.assign(f.state[handoffParent], {
    status: 'merged', merge_sha: proof.landingOid, merged_into: proof.target, matched_by: 'recorded',
    pr_binding: { ticket: handoffParent, number: 9, branch: proof.parent.branch, repo: handoffRepo },
  });
  const base = resolveTicketBase({ ticket: handoffChild, requestedBase: 'ticket/parent', graph: { tickets: f.tickets },
    state: f.state, graphDir: f.graphDir, authority: { ticket: handoffChild, repo: handoffRepo, graphDir: f.graphDir, handoff: proof },
    git: { resolveRef: ref => ref === proof.targetRef ? handoffTargetHead : null,
      isAncestor: (landing, head) => landing === handoffLanding && head === handoffTargetHead }, strict: true });
  assert.strictEqual(base.ref, proof.targetRef);
  assert.strictEqual(base.oid, handoffTargetHead);
  assert.strictEqual(base.proof.landingOid, handoffLanding);
});

test('merge handoff refuses changed head, repository and target before accepting an external last ticket', () => {
  const f = handoffFixture({ childCount: 0 });
  f.change(remote => { Object.assign(remote.prs[9], { state: 'closed', merged: true, merge_commit_sha: handoffLanding }); });
  for (const [part, field, wrong] of [
    ['head', 'sha', 'f'.repeat(40)], ['head', 'repo', { full_name: 'acme/fork' }], ['base', 'ref', 'epic/other'],
  ]) {
    const before = f.remote().prs[9][part][field];
    f.change(remote => { remote.prs[9][part][field] = wrong; });
    assert.strictEqual(f.result().merged, false);
    assert.strictEqual(f.proof(), null);
    f.change(remote => { remote.prs[9][part][field] = before; });
  }
  const result = f.result();
  assert.strictEqual(result.merged, true, result.blockers.join(' '));
  assert.strictEqual(f.proof().outcome, 'external');
  assert.deepStrictEqual(f.proof().children, {});
  assert.deepStrictEqual(f.remote().calls, []);
});

test('merge handoff holds when discovery fails or a live child is outside approved membership', () => {
  const f = handoffFixture({ membership: [handoffParent] });
  f.change(remote => { remote.discoveryUnavailable = true; remote.mergeMode = 'lost'; });
  assert.match(f.result().blockers.join(' '), /evidence unavailable/);
  assert.strictEqual(f.checkpoint().status, 'uncertain');
  f.change(remote => { remote.discoveryUnavailable = false; });
  assert.match(f.result().blockers.join(' '), /outside the approved child retarget scope/);
  assert.strictEqual(f.proof(), null);
  assert.deepStrictEqual(f.remote().calls.map(call => call[1]), ['merge']);
});

test('merge handoff protects the live PR from another graph and refuses raw independent retarget', () => {
  const f = handoffFixture();
  f.change(remote => { remote.mergeMode = 'queued'; });
  assert.strictEqual(f.result().merged, false);
  const other = project({ tickets: f.tickets, state: f.state, config: epicConfig });
  const legacy = run(other, ['merge', handoffParent, '--json'], { env: f.env });
  assert.match(JSON.parse(legacy.stdout).results[0].blockers.join(' '), /protected/);
  const helper = path.join(path.dirname(SENTINEL), 'epic-branch.sh');
  const raw = spawnSync('bash', [helper, 'retarget', '10', handoffEpic, ...f.flags], {
    cwd: f.root, env: { ...process.env, ...f.env }, encoding: 'utf8',
  });
  assert.notStrictEqual(raw.status, 0);
  assert.match(raw.stderr, /sentinel\.cjs merge/);
  const rawLegacy = spawnSync('bash', [helper, 'retarget', '10', handoffEpic, '--graph', path.join(other, '.planning', 'graph')],
    { cwd: f.root, env: { ...process.env, ...f.env }, encoding: 'utf8' });
  assert.notStrictEqual(rawLegacy.status, 0);
  assert.match(rawLegacy.stderr, /protected/);
  assert.deepStrictEqual(f.remote().calls.map(call => call[1]), ['merge']);
});

test('epic repair refuses an unknown standalone action', () => {
  const entry = require('node:path').resolve(__dirname, '../../plugins/delivery-pipeline/scripts/sentinel.cjs');
  const result = require('node:child_process').spawnSync(process.execPath, [entry, 'act', 'T-55-14', '--action', 'push-anything'], {
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown Sentinel action/);
});

for (const configuration of ['local', 'command']) test('protected repair uses the normal cascade with ' + configuration + ' fetch config', () => {
  const f = handoffFixture();
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-repair-')));
  roots.push(temp);
  const origin = path.join(temp, 'origin.git'), writer = path.join(temp, 'writer'), child = path.join(temp, 'child');
  const otherEpic = 'epic/56-neighbor', childBranch = f.tickets[handoffChild].branch;
  gitIn(temp, ['init', '--bare', '-q', origin]);
  gitIn(origin, ['config', 'receive.autogc', 'false']);
  gitIn(temp, ['init', '-qb', 'main', writer]);
  for (const dir of [writer, f.root]) {
    gitIn(dir, ['config', 'user.name', 'Cascade Test']);
    gitIn(dir, ['config', 'user.email', 'cascade@example.test']);
    gitIn(dir, ['config', 'commit.gpgsign', 'false']);
  }
  writeIn(writer, 'seed.txt', 'seed\n');
  gitIn(writer, ['add', 'seed.txt']);
  gitIn(writer, ['commit', '-qm', 'seed']);
  const seed = gitIn(writer, ['rev-parse', 'HEAD']);
  gitIn(writer, ['remote', 'add', 'origin', origin]);
  gitIn(writer, ['branch', otherEpic]);
  gitIn(writer, ['switch', '-qc', childBranch]);
  writeIn(writer, 'child.txt', 'child change\n');
  gitIn(writer, ['add', 'child.txt']);
  gitIn(writer, ['commit', '-qm', 'child']);
  const childOid = gitIn(writer, ['rev-parse', 'HEAD']);
  gitIn(writer, ['switch', '-qc', f.branch, seed]);
  writeIn(writer, 'parent.txt', 'parent change\n');
  gitIn(writer, ['add', 'parent.txt']);
  gitIn(writer, ['commit', '-qm', 'parent']);
  const parentOid = gitIn(writer, ['rev-parse', 'HEAD']);
  gitIn(writer, ['switch', '-qc', handoffEpic, seed]);
  const landing = gitIn(writer, ['commit-tree', parentOid + '^{tree}', '-p', seed, '-m', 'squashed parent']);
  gitIn(writer, ['reset', '--hard', landing]);
  writeIn(writer, 'new-base.txt', 'base advanced\n');
  gitIn(writer, ['add', 'new-base.txt']);
  gitIn(writer, ['commit', '-qm', 'advance base']);
  const baseOid = gitIn(writer, ['rev-parse', 'HEAD']);
  gitIn(writer, ['tag', 'origin-only']);
  gitIn(writer, ['switch', '-q', otherEpic]);
  writeIn(writer, 'neighbor.txt', 'neighbor update\n');
  gitIn(writer, ['add', 'neighbor.txt']);
  gitIn(writer, ['commit', '-qm', 'advance neighbor']);
  gitIn(writer, ['push', 'origin', f.branch, childBranch, handoffEpic, otherEpic, 'refs/tags/origin-only']);
  gitIn(writer, ['bundle', 'create', path.join(temp, 'remote.bundle'), otherEpic]);
  gitIn(f.root, ['fetch', '--no-tags', origin, `refs/heads/${childBranch}:refs/heads/${childBranch}`]);
  gitIn(f.root, ['update-ref', 'refs/heads/main', seed]);
  gitIn(f.root, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  gitIn(f.root, ['reset', '--hard', 'main']);
  gitIn(f.root, ['worktree', 'add', '-q', child, childBranch]);
  gitIn(f.root, ['update-ref', 'refs/remotes/origin/' + handoffEpic, seed]);
  gitIn(f.root, ['update-ref', 'refs/remotes/origin/' + otherEpic, seed]);
  gitIn(f.root, ['update-ref', 'refs/remotes/origin/deleted', seed]);
  gitIn(f.root, ['tag', 'local-only', seed]);
  const fetchHead = gitIn(child, ['rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD']);
  fs.writeFileSync(fetchHead, 'existing child FETCH_HEAD\n');
  gitIn(f.root, ['config', '--add', 'remote.origin.fetch', `+refs/heads/${handoffEpic}:refs/remotes/origin/${otherEpic}`]);
  for (const [key, value] of Object.entries({ 'fetch.prune': 'true', 'fetch.pruneTags': 'true', 'remote.origin.prune': 'true',
    'remote.origin.pruneTags': 'true', 'remote.origin.tagOpt': '--tags', 'maintenance.auto': 'true', 'gc.auto': '1',
    'fetch.unpackLimit': '1', 'fetch.bundleURI': path.join(temp, 'remote.bundle'), 'fetch.writeCommitGraph': 'true' })) {
    gitIn(f.root, ['config', key, value]);
  }
  if (configuration === 'local') gitIn(f.root, ['commit-graph', 'write', '--reachable', '--split']);
  const graphs = path.join(f.root, '.git', 'objects', 'info', 'commit-graphs');
  const graphContents = () => fs.existsSync(graphs)
    ? Object.fromEntries(fs.readdirSync(graphs).sort().map(name => [name, fs.readFileSync(path.join(graphs, name))])) : null;
  const before = graphContents();
  f.tickets[handoffParent].files = ['parent.txt'];
  f.tickets[handoffChild].files = ['child.txt'];
  f.tickets[handoffChild].primary_parent = handoffParent;
  f.tickets[handoffChild].pr_base = f.branch;
  f.state[handoffParent].head_sha = parentOid;
  const { projectPhaseDependencies } = require(path.join(path.dirname(SENTINEL), 'phase-dependencies.cjs'));
  const { dependencyDigest } = require(path.join(path.dirname(SENTINEL), 'front.cjs'));
  const projection = projectPhaseDependencies(f.tickets, new Set([{
    identity: { phase: 55 }, membership: Object.keys(f.tickets),
  }])).tickets;
  for (const [id, row] of Object.entries(f.state)) row.dependency_digest = dependencyDigest(projection[id]);
  writeIn(f.root, '.planning/graph/tickets.json', JSON.stringify({ tickets: f.tickets }));
  f.publish();
  f.change(remote => {
    remote.realGit = true;
    Object.assign(remote, { landing, targetHead: baseOid });
    for (const [number, row] of Object.entries(remote.prs)) {
      row.title = (number === '9' ? handoffParent : handoffChild) + ': Repair';
      row.body = 'Ticket: ' + row.title.split(':')[0];
      row.html_url = `https://github.com/acme/demo/pull/${number}`;
      row.draft = false;
    }
    Object.assign(remote.prs[9], { state: 'closed', merged: true, merge_commit_sha: landing });
    remote.prs[9].head.sha = parentOid;
    remote.prs[9].base.sha = baseOid;
    remote.prs[10].head.sha = childOid;
    remote.prs[10].base.sha = parentOid;
  });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitWrapper = path.join(f.root, 'bin', 'git');
  fs.writeFileSync(gitWrapper, `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const operation = args.find(arg => ['fetch', 'push', 'ls-remote'].includes(arg));
if (operation === 'fetch' && ${JSON.stringify([
  path.join(f.graphDir, '.locks/state.lock'), path.join(f.graphDir, 'runs/.locks/runs.lock'),
])}.some(lock => fs.existsSync(lock))) process.exit(11);
if (operation) for (let i = 0; i < args.length; i++) {
  if (i > args.indexOf(operation) && ['origin', 'https://github.com/acme/demo.git'].includes(args[i])) args[i] = ${JSON.stringify(origin)};
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
if (operation === 'push' && result.status === 0) {
  const [head, ref] = args.at(-1).split(':');
  if (ref !== ${JSON.stringify('refs/heads/' + childBranch)}) process.exit(9);
  const file = process.env.HANDOFF_REMOTE;
  const remote = JSON.parse(fs.readFileSync(file, 'utf8'));
  remote.prs[10].head.sha = head;
  remote.calls.push(['git', 'push', ref]);
  fs.writeFileSync(file, JSON.stringify(remote));
}
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  const trace = path.join(temp, 'git.jsonl');
  Object.assign(f.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TRACE2_EVENT: trace,
    GIT_TRACE2_CONFIG_PARAMS: 'fetch.bundleURI,fetch.writeCommitGraph,maintenance.auto,gc.auto',
    ...(configuration === 'command' ? { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'fetch.bundleURI',
      GIT_CONFIG_VALUE_0: path.join(temp, 'remote.bundle'), GIT_CONFIG_KEY_1: 'fetch.writeCommitGraph',
      GIT_CONFIG_VALUE_1: 'true' } : {}) });
  const result = f.result();
  assert.strictEqual(result.merged, true, result.blockers.join('; '));
  assert.strictEqual(gitIn(f.root, ['rev-parse', 'origin/' + handoffEpic]), baseOid, JSON.stringify(result.cascade));
  assert.strictEqual(gitIn(f.root, ['rev-parse', 'origin/' + otherEpic]), seed);
  assert.strictEqual(gitIn(child, ['merge-base', 'HEAD', baseOid]), baseOid);
  assert.strictEqual(gitIn(f.root, ['tag', '--list']), 'local-only');
  assert.strictEqual(gitIn(f.root, ['rev-parse', 'origin/deleted']), seed);
  assert.strictEqual(fs.readFileSync(fetchHead, 'utf8'), 'existing child FETCH_HEAD\n');
  assert.deepStrictEqual(graphContents(), before);
  const rows = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const fetches = rows.filter(row => row.event === 'start' && row.argv.includes('fetch'));
  const maintenance = rows.filter(row => row.event === 'child_start' && row.argv?.some(arg => /^(?:maintenance|gc)$/.test(arg)));
  assert.deepStrictEqual(maintenance.map(row => row.argv), []);
  const pushes = rows.filter(row => row.event === 'start' && row.argv.includes('push'));
  assert.strictEqual(pushes.length, 1);
  assert.ok(['maintenance.auto=false', 'gc.auto=0'].every(option => pushes[0].argv.includes(option)));
  assert.strictEqual(fetches.length, 3);
  assert.strictEqual(fetches.filter(row => row.argv.some(arg => arg.includes(':refs/shipyard/reachability/'))).length, 2);
  assert.ok(fetches.every(row => ['--refmap=', '--no-auto-maintenance', '--no-write-fetch-head', '--no-tags',
    '--no-prune', '--no-prune-tags', '--no-recurse-submodules', 'fetch.bundleURI=', 'fetch.writeCommitGraph=false']
    .every(option => row.argv.includes(option))));
  assert.strictEqual(gitIn(f.root, ['for-each-ref', 'refs/shipyard/reachability/']), '');
  assert.strictEqual(f.remote().calls.filter(call => call[1] === 'push').length, 1, JSON.stringify(result.cascade));
  assert.strictEqual(result.cascade[0].action, 'wait-ci', JSON.stringify(result.cascade));
  assert.strictEqual((f.remote().comments || []).length, 0, 'a base repair asks no reviewer');
  assert.strictEqual(f.remote().calls.filter(call => call.includes('POST')).length, 0);
  const journal = fs.readFileSync(path.join(f.graphDir, 'delivery-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.strictEqual(journal.filter(row => row.event === 'review_rerequest').length, 0);
  assert.strictEqual(journal.filter(row => row.event === 'base_merge' && row.ticket === handoffChild).length, 1);
});

test('a later base repair without --duty runs under the retained duty of a Sentinel run that is gone', () => {
  const f = handoffFixture({ childCount: 0 });
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-retained-')));
  roots.push(temp);
  const origin = path.join(temp, 'origin.git'), writer = path.join(temp, 'writer'), worktree = path.join(temp, 'ticket');
  gitIn(temp, ['init', '--bare', '-q', origin]);
  gitIn(origin, ['config', 'receive.autogc', 'false']);
  gitIn(temp, ['init', '-qb', 'main', writer]);
  for (const dir of [writer, f.root]) {
    gitIn(dir, ['config', 'user.name', 'Retained Test']);
    gitIn(dir, ['config', 'user.email', 'retained@example.test']);
    gitIn(dir, ['config', 'commit.gpgsign', 'false']);
  }
  const commit = (branch, from, file) => {
    gitIn(writer, ['switch', '-qc', branch, from]);
    writeIn(writer, file, file + '\n');
    gitIn(writer, ['add', file]);
    gitIn(writer, ['commit', '-qm', file]);
    return gitIn(writer, ['rev-parse', 'HEAD']);
  };
  writeIn(writer, 'seed.txt', 'seed\n');
  gitIn(writer, ['add', 'seed.txt']);
  gitIn(writer, ['commit', '-qm', 'seed']);
  const seed = gitIn(writer, ['rev-parse', 'HEAD']);
  const head = commit(f.branch, seed, 'parent.txt');
  const base = commit(handoffEpic, seed, 'new-base.txt');
  gitIn(writer, ['push', '-q', origin, 'main', f.branch, handoffEpic]);
  gitIn(f.root, ['fetch', '-q', '--no-tags', origin, `refs/heads/${f.branch}:refs/heads/${f.branch}`,
    'refs/heads/main:refs/remotes/origin/main']);
  gitIn(f.root, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  gitIn(f.root, ['update-ref', 'refs/heads/main', seed]);
  gitIn(f.root, ['reset', '-q', '--hard', 'main']);
  gitIn(f.root, ['worktree', 'add', '-q', worktree, f.branch]);
  gitIn(f.root, ['update-ref', 'refs/remotes/origin/' + handoffEpic, seed]);

  const scripts = path.dirname(SENTINEL);
  const binding = JSON.parse(f.flags[3]);
  const scoped = fn => {
    const original = os.userInfo;
    os.userInfo = () => ({ homedir: f.root });
    try { return fn(); } finally { os.userInfo = original; }
  };
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const epicRecord = () => scoped(() => createRunController().readEpic(bindEpic({ graphDir: f.graphDir, phase: 55 })));

  f.tickets[handoffParent].files = ['parent.txt'];
  Object.assign(f.state[handoffParent], { head_sha: head, base: handoffEpic, pr_base: handoffEpic, merge_scope: 'stacked',
    repo_resolution: { executable: true, repository_root: f.root } });
  writeIn(f.root, '.planning/graph/tickets.json', JSON.stringify({ tickets: f.tickets }));
  scoped(() => {
    const admission = require(path.join(scripts, 'epic-admission.cjs'));
    const wait = require(path.join(scripts, 'wait-events.cjs'));
    const { createGraphRunStore } = require(path.join(scripts, 'run-store.cjs'));
    const { dependencyDigest } = require(path.join(scripts, 'front.cjs'));
    const { projectPhaseDependencies } = require(path.join(scripts, 'phase-dependencies.cjs'));
    const config = require(path.join(scripts, 'pipeline-config.cjs')).loadConfig(f.root).config;
    const store = createGraphRunStore(f.graphDir);
    const tickets = projectPhaseDependencies(f.tickets,
      new Set(Object.values(store.read().epics).filter(epic => epic.mode === 'active'))).tickets;
    f.state[handoffParent].dependency_digest = dependencyDigest(tickets[handoffParent]);
    const observation = { tickets: Object.fromEntries(Object.entries(f.state).map(([id, row]) =>
      [id, { status: row.status, pr: row.pr, head: row.head_sha }])),
    scheduling: { maxConcurrentAgents: config.max_concurrent_agents, admission_policy: admission.policyFingerprint(config) } };
    observation.admission = wait.candidateRevisions(null, admission.candidateDigests({
      graphDir: f.graphDir, tickets, state: f.state, observation, ids: [handoffParent] }));
    const board = JSON.stringify(f.state), front = JSON.stringify({ actionable: {}, waiting: {} });
    const now = new Date().toISOString();
    const previous = store.readPublicationHead();
    writeIn(f.root, '.planning/graph/delivery-state.json', board);
    writeIn(f.root, '.planning/graph/delivery-front.json', front);
    writeIn(f.root, '.planning/graph/delivery-state-meta.json', JSON.stringify({ schema_version: wait.SCHEMA_VERSION,
      generation: 2, observation_generation: 2, generated_at: now, observed_at: now,
      observation_projection: observation, binding: { schema_version: wait.SCHEMA_VERSION, observation_generation: 2,
        state_digest: wait.digest(board), front_digest: wait.digest(front), observation_digest: wait.digest(observation) } }));
    assert.strictEqual(store.compareAndSetPublicationHead(previous, wait.publicationHead(f.graphDir)), true);
  });
  f.change(remote => {
    remote.realGit = true;
    remote.targetHead = base;
    Object.assign(remote.prs[9], { title: handoffParent + ': Repair', body: 'Ticket: ' + handoffParent,
      html_url: `https://github.com/${handoffRepo}/pull/9`, draft: false });
    remote.prs[9].head.sha = head;
    remote.prs[9].base.sha = base;
  });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(f.root, 'bin', 'git'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const operation = args.find(arg => ['fetch', 'push', 'ls-remote'].includes(arg));
if (operation) for (let i = args.indexOf(operation) + 1; i < args.length; i++) {
  if (['origin', 'https://github.com/${handoffRepo}.git'].includes(args[i])) args[i] = ${JSON.stringify(origin)};
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
if (operation === 'push' && result.status === 0) {
  const remote = JSON.parse(fs.readFileSync(process.env.HANDOFF_REMOTE, 'utf8'));
  remote.prs[9].head.sha = args.at(-1).split(':')[0];
  fs.writeFileSync(process.env.HANDOFF_REMOTE, JSON.stringify(remote));
}
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  Object.assign(f.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  const repair = () => f.invoke(['act', handoffParent, '--action', 'base-merge']);

  const refused = repair();
  assert.notStrictEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /repair requires the exact durable duty/);
  assert.strictEqual(epicRecord().checkpoint.recovery.sentinel_actions, undefined);

  const item = JSON.parse(f.invoke(['duty']).stdout).items.find(row => row.ticket === handoffParent);
  assert.ok(!['base-merge', 'ci-fix'].includes(item.action), item.action);
  const { duty } = scoped(() => require(path.join(scripts, 'epic-admission.cjs')).guardAdmit(
    { graphDir: f.graphDir, ticket: handoffParent, action: 'finalize' },
    { env: { ...process.env, ...f.env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding) },
      observePr: () => ({ number: 9, state: 'OPEN', headRefName: f.branch, headRefOid: head,
        baseRefName: handoffEpic, baseRefOid: base, isCrossRepository: false }) }));
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  scoped(() => {
    const controller = createRunController();
    controller.updateEpic(controller.attachEpic(f.graphDir, binding), checkpoint => {
      checkpoint.recovery.sentinel_actions = { [duty]: { pid: gone, epoch: binding.epoch } };
    });
  });

  const claimStatus = () => scoped(() => {
    const controller = createRunController();
    return controller.readEffect(controller.attachEpic(f.graphDir, binding), duty).claim.status;
  });
  const record = runner => scoped(() => {
    const controller = createRunController();
    controller.updateEpic(controller.attachEpic(f.graphDir, binding), checkpoint => {
      checkpoint.recovery.sentinel_actions = { [duty]: runner };
    });
  });

  record({ pid: process.pid, epoch: binding.epoch });
  const taken = f.invoke(['act', handoffParent, '--action', 'base-merge', '--duty', duty]);
  assert.notStrictEqual(taken.status, 0, taken.stdout);
  assert.match(taken.stderr, /is still running/);
  assert.deepStrictEqual(epicRecord().checkpoint.recovery.sentinel_actions[duty], { pid: process.pid, epoch: binding.epoch });
  record({ pid: gone, epoch: binding.epoch });

  gitIn(worktree, ['fetch', '-q', '--no-tags', origin, `refs/heads/${handoffEpic}`]);
  gitIn(worktree, ['merge', '-q', '--no-edit', base]);
  const local = gitIn(worktree, ['rev-parse', 'HEAD']);
  f.change(remote => { remote.prs[9].base.sha = seed; });
  const pushed = f.invoke(['act', handoffParent, '--action', 'push']);
  assert.notStrictEqual(pushed.status, 0, pushed.stdout);
  assert.strictEqual(gitIn(worktree, ['rev-parse', 'HEAD']), local, pushed.stderr);
  assert.strictEqual(gitIn(f.root, ['for-each-ref', 'refs/shipyard/unpublished']), '');
  assert.strictEqual(claimStatus(), 'linked');
  f.change(remote => { remote.prs[9].base.sha = base; });
  gitIn(worktree, ['reset', '-q', '--hard', head]);

  const reused = repair();
  assert.strictEqual(reused.status, 0, reused.stderr);
  const { recovery } = epicRecord().checkpoint;
  const { group, ...runner } = recovery.sentinel_actions[duty];
  assert.deepStrictEqual(runner, { pid: reused.pid, epoch: binding.epoch, returned: true });
  assert.ok(Number.isSafeInteger(group) && group > 1 && group !== reused.pid, String(group));
  assert.strictEqual(recovery.base_repairs[duty].push_started, true);
  assert.deepStrictEqual(Object.values(recovery.admission.attempts).map(entry => entry.attempt), [duty]);
  assert.strictEqual(gitIn(origin, ['merge-base', f.branch, base]), base);
});

suite('base-merge action — a resolved conflict is verified before it is pushed');

function resolutionProject({ removedByBase = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-resolution-')));
  roots.push(temp);
  const root = path.join(temp, 'project'), origin = path.join(temp, 'origin.git');
  const worktree = path.join(temp, 'ticket'), bin = path.join(temp, 'bin');
  const id = 'T-01-01', branch = 'ticket/T-01-01-x', base = 'epic/01-x', slug = 'acme/demo';
  const url = `https://github.com/${slug}.git`, plan = '.planning/phases/01-x/01-01-PLAN.md';
  const graph = path.join(root, '.planning', 'graph');
  const gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const git = (cwd, ...args) => execFileSync(gitBin, ['-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(root);
  fs.mkdirSync(bin);
  git(temp, 'init', '--bare', '-q', origin);
  git(root, 'init', '-qb', 'main');
  for (const [key, value] of [['user.name', 'Resolution Test'], ['user.email', 'resolution@example.test'],
    ['commit.gpgsign', 'false']]) git(root, 'config', key, value);
  writeIn(root, 'owned.txt', 'seed\n');
  writeIn(root, 'outside.txt', 'seed\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'seed');
  const seed = git(root, 'rev-parse', 'HEAD');
  git(root, 'branch', base);
  git(root, 'worktree', 'add', '-qb', branch, worktree);
  writeIn(worktree, 'owned.txt', 'ticket\n');
  git(worktree, 'commit', '-qam', 'ticket change');
  const initial = git(worktree, 'rev-parse', 'HEAD');
  git(root, 'switch', '-q', base);
  if (removedByBase) git(root, 'rm', '-q', 'owned.txt');
  else {
    writeIn(root, 'owned.txt', 'base\n');
    git(root, 'add', 'owned.txt');
  }
  git(root, 'commit', '-qm', 'base change');
  const tip = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', '-q', 'main');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', base, branch);
  git(root, 'update-ref', `refs/remotes/origin/${base}`, seed);
  git(root, 'config', 'remote.origin.url', url);
  fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '.planning/\n');

  const log = path.join(temp, 'verify.log'), failing = path.join(temp, 'verify-fail'), check = path.join(temp, 'check.cjs');
  fs.writeFileSync(check, `const fs = require('fs');
const head = require('child_process').execFileSync(${JSON.stringify(gitBin)}, ['rev-parse', 'HEAD'], { encoding: 'utf8' });
fs.appendFileSync(${JSON.stringify(log)}, head);
if (fs.existsSync(${JSON.stringify(failing)})) {
  console.error('verification broke');
  process.exit(1);
}
`);
  writeIn(root, plan, `## Verification commands\n\n- \`node ${check}\`\n`);
  writeIn(root, '.planning/config.json', JSON.stringify({ delivery_pipeline: {
    verification_commands: { default: [{ argv: ['node', check], profile: 'host' }] } } }));
  writeIn(root, '.planning/graph/tickets.json', JSON.stringify({ tickets: {
    [id]: { phase: 1, files: ['owned.txt'], branch, epic: base, plan } }, epics: {} }));
  writeIn(root, '.planning/graph/delivery-state.json', JSON.stringify({ [id]: { status: 'pr-open', pr: 9, branch,
    repo: slug, base, pr_base: base, epic: base, head_sha: initial, draft: false, checks: checks(),
    pr_binding: { ticket: id, number: 9, branch, repo: slug } } }));

  const preload = path.join(temp, 'home.cjs');
  fs.writeFileSync(preload, `const os = require('os');
os.userInfo = () => ({ homedir: ${JSON.stringify(temp)} });
os.homedir = () => ${JSON.stringify(temp)};
`);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    ls-remote|fetch|push) exec "${gitBin}" -c "url.${origin}.insteadOf=${url}" "$@" ;;
  esac
done
exec "${gitBin}" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const at = ref => require('child_process').execFileSync(${JSON.stringify(gitBin)},
  ['-C', ${JSON.stringify(origin)}, 'rev-parse', 'refs/heads/' + ref], { encoding: 'utf8' }).trim();
const branch = ${JSON.stringify(branch)}, base = ${JSON.stringify(base)}, slug = ${JSON.stringify(slug)};
const pr = { number: 9, state: 'open', draft: false, title: '${id}: resolution', body: 'Ticket: ${id}',
  html_url: 'https://github.com/' + slug + '/pull/9', head: { ref: branch, sha: at(branch), repo: { full_name: slug } },
  base: { ref: base, sha: at(base), repo: { full_name: slug } } };
const args = process.argv.slice(2);
const endpoint = (args.find(arg => arg.startsWith('repos/')) || '').split('?')[0];
const answer = value => console.log(JSON.stringify(value));
if (args[0] === 'pr' && args[1] === 'view') {
  answer({ number: 9, state: 'OPEN', headRefName: branch, headRefOid: pr.head.sha, baseRefName: base,
    baseRefOid: pr.base.sha, isCrossRepository: false, mergeStateStatus: 'DIRTY', reviewDecision: null,
    commits: [], files: [] });
} else if (args[1] === 'graphql') {
  answer({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
} else if (endpoint === 'repos/' + slug + '/pulls') answer(args.includes('--slurp') ? [[pr]] : [pr]);
else if (endpoint === 'repos/' + slug + '/pulls/9') answer(pr);
else if (endpoint === 'repos/' + slug + '/pulls/9/reviews') answer([]);
else { console.error('resolution gh: unhandled call: ' + args.join(' ')); process.exit(1); }
`, { mode: 0o755 });

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SHIPYARD_')));
  Object.assign(env, { PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload });
  const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  const act = (action = 'base-merge') => spawnSync(process.execPath,
    [SENTINEL, 'act', id, '--action', action, '--graph', graph], { cwd: root, env, encoding: 'utf8', timeout: 300000 });
  const head = () => git(worktree, 'rev-parse', 'HEAD');
  const remoteHead = () => git(origin, 'rev-parse', `refs/heads/${branch}`);
  const pending = () => fs.existsSync(git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'));
  const stages = () => git(worktree, 'ls-files', '--stage');
  const claims = () => {
    const { createRepositoryEffectStore } = require(path.join(path.dirname(SENTINEL), 'run-store.cjs'));
    const original = os.userInfo;
    try {
      os.userInfo = () => ({ homedir: temp });
      return Object.values(createRepositoryEffectStore().read().intents)
        .filter(entry => entry.operation.action === 'base-repair');
    } finally { os.userInfo = original; }
  };
  const conflict = () => {
    const refused = act();
    assert.notStrictEqual(refused.status, 0, refused.stdout);
    assert.ok(pending(), refused.stderr);
    assert.notStrictEqual(git(worktree, 'ls-files', '--unmerged'), '');
    return refused;
  };
  const untouched = (refused, before) => {
    assert.notStrictEqual(refused.status, 0, refused.stdout);
    assert.strictEqual(stages(), before, refused.stderr);
    assert.ok(pending(), refused.stderr);
    assert.strictEqual(remoteHead(), initial);
    assert.deepStrictEqual(lines(log), []);
  };
  return { root, origin, worktree, git, id, base, initial, tip, act, conflict, untouched, head, remoteHead, pending, stages,
    claims, runs: () => lines(log),
    journal: () => lines(path.join(graph, 'delivery-log.jsonl')).map(line => JSON.parse(line))
      .filter(row => row.event === 'base_merge'),
    fail: value => value ? fs.writeFileSync(failing, '') : fs.rmSync(failing, { force: true }),
    write: (relative, value) => writeIn(worktree, relative, value) };
}

const settledAsApplied = (f, result) => {
  const [claim, ...others] = f.claims();
  assert.deepStrictEqual(others, []);
  assert.deepStrictEqual([claim.status, claim.settlement?.disposition], ['settled', 'applied']);
  const { verification_evidence: evidence } = claim.settlement.evidence;
  assert.match(evidence, /^[0-9a-f]{64}$/);
  assert.deepStrictEqual(f.journal().map(row => [row.head, row.verification_evidence, row.merged_tree]),
    [[result, evidence, f.git(f.worktree, 'rev-parse', `${result}^{tree}`)]]);
};

const commitResolution = f => f.git(f.worktree, 'commit', '-q', '--no-edit');
const RESOLUTIONS = {
  unstaged: f => f.write('owned.txt', 'resolved\n'),
  staged: f => {
    f.write('owned.txt', 'resolved\n');
    f.git(f.worktree, 'add', 'owned.txt');
  },
  committed: f => {
    f.write('owned.txt', 'resolved\n');
    f.git(f.worktree, 'add', 'owned.txt');
    commitResolution(f);
  },
};
const REMOVALS = {
  unstaged: f => fs.rmSync(path.join(f.worktree, 'owned.txt')),
  staged: f => f.git(f.worktree, 'rm', '-q', 'owned.txt'),
  committed: f => {
    f.git(f.worktree, 'rm', '-q', 'owned.txt');
    commitResolution(f);
  },
};

function continuesResolution(resolve) {
  const f = resolutionProject();
  f.conflict();
  resolve(f);
  const done = f.act();
  assert.strictEqual(done.status, 0, done.stderr);
  const result = JSON.parse(done.stdout);
  assert.strictEqual(result.pushed, true, done.stdout);
  assert.strictEqual(f.remoteHead(), result.head);
  assert.strictEqual(f.git(f.worktree, 'show', '-s', '--format=%P', result.head), `${f.initial} ${f.tip}`);
  assert.deepStrictEqual(f.runs(), [result.head]);
  settledAsApplied(f, result.head);
}

for (const [form, resolve] of Object.entries(REMOVALS)) {
  test(`removal of the conflicted file (${form}) is verified, pushed and settles the claim`,
    () => continuesResolution(resolve));
}

for (const [form, resolve] of Object.entries(RESOLUTIONS)) {
  test(`${form} resolution is verified on the merged commit, pushed and settles the claim`,
    () => continuesResolution(resolve));

  test(`${form} resolution with a failing plan command stays local and is pushed only after it passes`, () => {
    const f = resolutionProject();
    f.conflict();
    resolve(f);
    f.fail(true);
    const refused = f.act();
    assert.notStrictEqual(refused.status, 0, refused.stdout);
    assert.match(refused.stderr, /check\.cjs: failed/);
    assert.match(refused.stderr, /verification broke/);
    const local = f.head();
    assert.notStrictEqual(local, f.initial);
    assert.strictEqual(f.remoteHead(), f.initial);
    assert.deepStrictEqual(f.runs(), [local]);
    assert.deepStrictEqual(f.journal(), []);
    assert.deepStrictEqual(f.claims().map(claim => claim.status), ['linked']);
    f.fail(false);
    const done = f.act();
    assert.strictEqual(done.status, 0, done.stderr);
    assert.strictEqual(f.remoteHead(), local);
    assert.deepStrictEqual(f.runs(), [local, local]);
    settledAsApplied(f, local);
  });
}

test('the reconcile action only reports a pending resolution', () => {
  const f = resolutionProject();
  f.conflict();
  f.write('owned.txt', 'resolved\n');
  const before = f.stages();
  const reported = f.act('reconcile');
  assert.strictEqual(reported.status, 0, reported.stderr);
  assert.strictEqual(JSON.parse(reported.stdout).disposition, 'resolution_pending', reported.stdout);
  assert.strictEqual(f.stages(), before);
  assert.strictEqual(f.head(), f.initial);
  assert.strictEqual(f.remoteHead(), f.initial);
  assert.ok(f.pending());
  assert.deepStrictEqual(f.runs(), []);
});

test('an untouched conflict keeps its index stages', () => {
  const f = resolutionProject();
  f.conflict();
  const before = f.stages();
  const refused = f.act();
  f.untouched(refused, before);
  assert.match(refused.stderr, /conflict markers remain.*owned\.txt/s);
});

test('a conflict that left no marker is not taken as resolved until a person says so', () => {
  const f = resolutionProject({ removedByBase: true });
  f.conflict();
  const before = f.stages();
  const refused = f.act();
  f.untouched(refused, before);
  assert.match(refused.stderr, /still unresolved.*owned\.txt/s);
  f.git(f.worktree, 'add', 'owned.txt');
  const done = f.act();
  assert.strictEqual(done.status, 0, done.stderr);
  assert.strictEqual(f.remoteHead(), f.head());
  assert.strictEqual(f.git(f.worktree, 'show', 'HEAD:owned.txt'), 'ticket');
});

test('a conflict that left no marker is resolved by removing the file', () => {
  const f = resolutionProject({ removedByBase: true });
  f.conflict();
  fs.rmSync(path.join(f.worktree, 'owned.txt'));
  const done = f.act();
  assert.strictEqual(done.status, 0, done.stderr);
  assert.strictEqual(f.remoteHead(), f.head());
  assert.strictEqual(f.git(f.worktree, 'ls-tree', '--name-only', 'HEAD', 'owned.txt'), '');
});

for (const staged of [false, true]) test(`a leftover conflict marker in ${
  staged ? 'a staged' : 'an unstaged'} resolution is refused before anything is staged`, () => {
  const f = resolutionProject();
  f.conflict();
  f.write('owned.txt', 'resolved\n>>>>>>> leftover\n');
  if (staged) f.git(f.worktree, 'add', 'owned.txt');
  const before = f.stages();
  const refused = f.act();
  f.untouched(refused, before);
  assert.match(refused.stderr, /conflict markers remain.*owned\.txt/s);
});

for (const staged of [false, true]) test(`${staged ? 'a staged' : 'an unstaged'} edit outside the conflict paths is refused`, () => {
  const f = resolutionProject();
  f.conflict();
  f.write('owned.txt', 'resolved\n');
  f.write('outside.txt', 'edited\n');
  if (staged) f.git(f.worktree, 'add', 'owned.txt', 'outside.txt');
  const before = f.stages();
  const refused = f.act();
  f.untouched(refused, before);
  assert.match(refused.stderr, staged ? /reserved non-conflict index changed/ : /outside the authorized conflict/);
});

test('a base that moved since the conflict keeps the resolution at its unpublished ref', () => {
  const f = resolutionProject();
  f.conflict();
  f.write('owned.txt', 'resolved\n');
  const [{ intent_id: earlier }] = f.claims();
  const later = f.git(f.root, 'commit-tree', `${f.tip}^{tree}`, '-p', f.tip, '-m', 'later base');
  f.git(f.root, 'push', '-q', f.origin, `${later}:refs/heads/${f.base}`);
  const again = f.act();
  assert.notStrictEqual(again.status, 0, again.stdout);
  assert.strictEqual(f.git(f.worktree, 'show', `refs/shipyard/unpublished/${earlier}:owned.txt`), 'resolved');
  assert.strictEqual(f.git(f.worktree, 'rev-parse', 'MERGE_HEAD'), later);
  assert.strictEqual(f.remoteHead(), f.initial);
  assert.deepStrictEqual(f.claims().find(claim => claim.intent_id === earlier).settlement.disposition, 'not_applied');
});

for (const r of roots) {
  try { execFileSync('rm', ['-rf', r]); } catch { /* best effort */ }
}

done();
