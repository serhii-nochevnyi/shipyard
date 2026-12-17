'use strict';

// Ticket↔PR matching decides `status`, and `status: merged` is what the reaper
// acts on — it force-deletes the branch. So the ranking here is a data-safety
// property, not a preference.

const path = require('path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { matchTicketPr, matchPositiveTicketPr, titleSimilarity } =
  require(path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'ticket-pr-match.cjs'));

const ticket = { branch: 'ticket/T-01-02-add-undo-endpoint', title: 'Add undo endpoint' };
const pr = (over) => ({
  number: 1, state: 'OPEN', title: 'T-01-02: Add undo endpoint',
  headRefName: ticket.branch, createdAt: '2026-01-01T00:00:00Z', ...over,
});

suite('matchTicketPr — branch match');

test('an exact branch match wins and is labelled `head`', () => {
  const m = matchTicketPr('T-01-02', ticket, [pr({ number: 7 })]);
  assert.strictEqual(m.matchedBy, 'head');
  assert.strictEqual(m.pr.number, 7);
});

test('an OPEN follow-up outranks an older MERGED PR on the same branch', () => {
  // The regression: preferring MERGED made the ticket read as delivered, and the
  // reaper then removed the worktree and force-deleted a branch that still had an
  // open PR with unmerged commits.
  const rows = [
    pr({ number: 10, state: 'MERGED', createdAt: '2026-01-01T00:00:00Z' }),
    pr({ number: 11, state: 'OPEN', createdAt: '2026-02-01T00:00:00Z' }),
  ];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows).pr.number, 11);
  // order of the input must not matter
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows.slice().reverse()).pr.number, 11);
});

test('with only a MERGED PR the ticket is still recognised as merged', () => {
  const m = matchTicketPr('T-01-02', ticket, [pr({ number: 9, state: 'MERGED' })]);
  assert.strictEqual(m.pr.state, 'MERGED');
});

test('MERGED outranks CLOSED', () => {
  const rows = [pr({ number: 3, state: 'CLOSED' }), pr({ number: 4, state: 'MERGED' })];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows).pr.number, 4);
});

test('same state → the newest row wins', () => {
  const rows = [
    pr({ number: 5, createdAt: '2026-01-01T00:00:00Z' }),
    pr({ number: 6, createdAt: '2026-03-01T00:00:00Z' }),
  ];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows).pr.number, 6);
});

suite('matchTicketPr — recorded (pr-ledger)');

test('the recorded number wins over a same-branch PR from another workspace', () => {
  const recorded = { number: 5, head: ticket.branch };
  const rows = [
    pr({ number: 5, state: 'MERGED', createdAt: '2026-01-01T00:00:00Z' }),
    pr({ number: 9, state: 'OPEN', createdAt: '2026-02-01T00:00:00Z' }),
  ];
  const m = matchTicketPr('T-01-02', ticket, rows, recorded);
  assert.strictEqual(m.matchedBy, 'recorded');
  assert.strictEqual(m.pr.number, 5);
});

test('a re-decompose rename: the recorded number still matches on its old head', () => {
  const renamed = { branch: 'ticket/T-01-02-new-slug', title: 'Add undo endpoint' };
  const recorded = { number: 7, head: 'ticket/T-01-02-old-slug' };
  const rows = [pr({ number: 7, headRefName: 'ticket/T-01-02-old-slug' })];
  const m = matchTicketPr('T-01-02', renamed, rows, recorded);
  assert.strictEqual(m.matchedBy, 'recorded');
  assert.strictEqual(m.pr.number, 7);
});

test('a recorded number whose PR head matches neither recorded.head nor the branch is a mismatch, not a fallback', () => {
  const recorded = { number: 5, head: 'ticket/T-01-02-old-slug' };
  const rows = [
    pr({ number: 5, headRefName: 'some/unrelated-branch' }),
    pr({ number: 6, headRefName: ticket.branch }),
  ];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows, recorded), null);
});

suite('matchTicketPr — neutral branches (D-08)');

test('a neutral `feat/<slug>` PR with no id anywhere still matches by head', () => {
  const neutral = { branch: 'feat/add-undo-endpoint', title: 'Add undo endpoint' };
  const rows = [pr({ number: 3, headRefName: neutral.branch, title: 'Add undo endpoint' })];
  const m = matchTicketPr('T-01-02', neutral, rows);
  assert.strictEqual(m.matchedBy, 'head');
  assert.strictEqual(m.pr.number, 3);
});

suite('matchTicketPr — legacy-marker fallback (renamed branch)');

test('a title marker matches when the branch was renamed', () => {
  const rows = [pr({ number: 42, headRefName: 'ticket/T-01-02-old-slug' })];
  const m = matchTicketPr('T-01-02', ticket, rows);
  assert.strictEqual(m.matchedBy, 'legacy-marker');
  assert.strictEqual(m.pr.number, 42);
});

test('a colliding ticket id from another workspace is rejected by title similarity', () => {
  const rows = [pr({ number: 99, headRefName: 'other/branch', title: 'T-01-02: totally unrelated billing rewrite' })];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows), null);
});

test('a ticket-id substring does not match a different id', () => {
  const rows = [pr({ number: 50, headRefName: 'x', title: 'T-01-020: Add undo endpoint' })];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows), null);
});

test('a neutral-branch PR whose title carries the id no longer matches by marker', () => {
  const rows = [pr({ number: 51, headRefName: 'neutral/some-other-branch', title: 'T-01-02: Add undo endpoint' })];
  assert.strictEqual(matchTicketPr('T-01-02', ticket, rows), null);
});

test('no PR at all → null', () => {
  assert.strictEqual(matchTicketPr('T-01-02', ticket, []), null);
});

suite('titleSimilarity');

test('identical titles score 1, unrelated ones score 0', () => {
  assert.strictEqual(titleSimilarity('Add undo endpoint', 'Add undo endpoint'), 1);
  assert.strictEqual(titleSimilarity('Add undo endpoint', 'Rewrite billing module'), 0);
});

test('an empty ticket title scores 0 rather than dividing by zero', () => {
  assert.strictEqual(titleSimilarity('', 'anything'), 0);
});

suite('matchPositiveTicketPr — identity used for publication and handoff');

const historicalHead = 'ticket/T-01-02-old-slug';
const repository = 'acme/shipyard';
const recorded = { number: 7, head: historicalHead, repo: repository };
const strictMatch = (options) => matchPositiveTicketPr({ ticket, repo: repository, ...options });

test('a same-title historical merge is advisory without independent identity', () => {
  const decoy = pr({ number: 7, state: 'MERGED', headRefName: historicalHead });
  assert.equal(strictMatch({ prs: [decoy] }), null);
});

test('a repository-scoped recorded head preserves its precise historical binding', () => {
  const old = pr({ number: 7, headRefName: historicalHead });
  assert.deepEqual(strictMatch({ prs: [], recorded, numberPrs: [old] }), { pr: old, matchedBy: 'recorded' });
});

test('missing, conflicting or forked number observations cannot claim the ledger binding', () => {
  const conflicts = [
    pr({ number: 8, headRefName: historicalHead }),
    pr({ number: 7, headRefName: 'ticket/unrelated' }),
    pr({ number: 7, headRefName: historicalHead, repo: 'other/shipyard' }),
    pr({ number: 7, headRefName: historicalHead, isCrossRepository: true }),
  ];
  for (const observed of conflicts) {
    assert.equal(strictMatch({ prs: [], recorded, numberPrs: [observed] }), null);
  }
  const canonical = pr({ number: 9 });
  assert.deepEqual(strictMatch({ prs: [canonical], recorded, numberPrs: conflicts }), {
    pr: canonical, matchedBy: 'head',
  });
  assert.equal(strictMatch({ prs: [], numberPrs: [canonical], recorded }), null);
  assert.equal(strictMatch({ prs: [], numberPrs: [pr({ number: 7, headRefName: historicalHead })],
    recorded: { ...recorded, repo: 'other/shipyard' } }), null);
});

test('live canonical work supersedes a positively recorded historical merge', () => {
  const canonical = pr({ number: 9 });
  const old = pr({ number: 7, state: 'MERGED', headRefName: historicalHead });
  assert.deepEqual(strictMatch({ prs: [old, canonical], recorded }), { pr: canonical, matchedBy: 'head' });
});

test('a marker-only prior row cannot be laundered through a number lookup', () => {
  const old = pr({ number: 7, state: 'MERGED', headRefName: historicalHead });
  const previous = { pr: 7, branch: ticket.branch, pr_branch: historicalHead, matched_by: 'marker' };
  assert.equal(strictMatch({ prs: [], previous, recorded, numberPrs: [old] }), null);
});

test('a legacy recovered rename without positive provenance cannot authorize a merge on repeat', () => {
  const old = pr({ number: 7, state: 'MERGED', headRefName: historicalHead });
  const previous = { pr: 7, branch: ticket.branch, pr_branch: historicalHead, matched_by: 'previous-merged' };
  assert.equal(strictMatch({ previous, recorded, numberPrs: [old] }), null);
});

test('a recorded number conflicts with a prior positive binding in a different repository', () => {
  const old = pr({ number: 7, headRefName: historicalHead });
  const id = 'T-01-02';
  const previous = { pr: 7, pr_binding: { ticket: id, number: 7, branch: historicalHead, repo: 'other/shipyard' } };
  assert.equal(strictMatch({ id, previous, recorded, numberPrs: [old] }), null);
  const exact = pr({ number: 8 });
  assert.deepEqual(strictMatch({ id, previous, recorded, prs: [exact] }), { pr: exact, matchedBy: 'head' });
});

test('prior landing recovery checks the exact number, head, target and squash', () => {
  const squash = 'a'.repeat(40);
  const previous = {
    repo: repository, pr: 7, status: 'merged', branch: historicalHead, merged_into: 'epic/1', merge_sha: squash,
  };
  const old = pr({ number: 7, state: 'MERGED', headRefName: historicalHead,
    baseRefName: previous.merged_into, mergeCommit: { oid: squash } });
  assert.deepEqual(strictMatch({ previous, numberPrs: [old] }), { pr: old, matchedBy: 'previous-merged' });
  for (const change of [{ number: 9 }, { headRefName: 'ticket/other' }, { baseRefName: 'main' },
    { mergeCommit: { oid: 'b'.repeat(40) } }, { mergeCommit: null }]) {
    assert.equal(strictMatch({ previous, numberPrs: [{ ...old, ...change }] }), null);
    assert.equal(strictMatch({ previous, recorded, numberPrs: [{ ...old, ...change }] }), null);
  }
});

done();
