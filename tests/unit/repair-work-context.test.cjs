'use strict';
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { currentRepairInventory, repairWorkContext, claudeRepairFeedback } = require('../../plugins/delivery-pipeline/scripts/repair-work-context.cjs');

suite('repair work context — archive custody is separate from task input');

test('closed threads, PR prose and non-actionable review states do not become repair obligations', () => {
  const inventory = [
    { kind: 'pr-body', id: 'pr', body: 'Task prose' },
    { kind: 'thread', id: 'closed', resolved: true },
    { kind: 'thread-comment', id: 'old', thread_id: 'closed', body: 'Old problem' },
    { kind: 'thread', id: 'open', resolved: false, path: 'src/code.cjs', line: 42 },
    { kind: 'thread-comment', id: 'problem', thread_id: 'open', body: 'Current problem' },
    { kind: 'review', id: 'approved', state: 'APPROVED', body: 'Approved' },
    { kind: 'review', id: 'empty', state: 'COMMENTED', body: '' },
    { kind: 'review', id: 'request', state: 'CHANGES_REQUESTED', body: 'Please fix the guard' },
    { kind: 'comment', id: 'unthreaded', body: 'A separate finding' },
  ];
  assert.deepEqual(currentRepairInventory(inventory).map(item => item.id), ['open', 'problem', 'request', 'unthreaded']);
  assert.equal(inventory.length, 9);
});

test('over 1 MiB of authenticated archive produces a small complete work package without clipping current bodies', () => {
  const body = 'Поточна проблема: перевірте умову повністю.';
  const inventory = [
    ...Array.from({ length: 6 }, (_, index) => ({ kind: 'thread', id: 'closed-' + index, resolved: true, body: 'x'.repeat(180000) })),
    { kind: 'thread', id: 'open', resolved: false, path: 'src/guard.cjs', line: 17, body: '' },
    { kind: 'thread-comment', id: 'finding', thread_id: 'open', body, body_sha256: 'digest', author_id: 'actor', author: 'human' },
  ];
  const subject = { pr: 377, live: { headRefOid: 'head' }, feedback: { inventory },
    actionable_feedback: { inventory_ids: currentRepairInventory(inventory).map(item => item.id), coverage: 'secret host history'.repeat(10000) },
    prior_attempts: [{ hypothesis: 'Prior failed guard', outcome: 'fixed', notes: 'old notes'.repeat(10000) },
      { hypothesis: 'Prior failed guard', outcome: 'fixed' }], journal: { path: '/private/host/journal' } };
  const before = JSON.stringify(subject);
  assert.ok(Buffer.byteLength(before) > 1024 * 1024);
  const work = repairWorkContext(subject);
  assert.ok(Buffer.byteLength(JSON.stringify(work)) < 1024);
  assert.equal(work.feedback.inventory[1].body, body);
  assert.deepEqual(work.prior_attempts, [{ hypothesis: 'Prior failed guard', outcome: 'fixed' }]);
  assert.equal(JSON.stringify(subject), before);
  assert.ok(!JSON.stringify(work).includes('/private/host'));
});

test('unknown and unthreaded findings remain complete; an outdated open thread stays work', () => {
  const inventory = [{ kind: 'thread', id: 'outdated', resolved: false, outdated: true },
    { kind: 'thread-comment', id: 'unknown', thread_id: 'outdated', body: 'Do not guess this is settled' },
    { kind: 'comment', id: 'comment', body: 'Unclassified feedback' }];
  assert.deepEqual(currentRepairInventory(inventory), inventory);
});

test('Claude sends current review feedback and retains the original history outside the prompt', () => {
  const feedback = { pr: 380, threads: [{ id: 'live', comments: ['Full current finding'] }],
    bot_comments: [{ body: 'Current standalone finding' }],
    current_reviews: [{ author: 'reviewer', state: 'CHANGES_REQUESTED', body: 'Current verdict' }],
    reviews: [{ body: 'Archived review'.repeat(100000) }], engagement: { old: 'host metadata' } };
  const work = claudeRepairFeedback(feedback);
  assert.deepEqual(work.threads, feedback.threads);
  assert.deepEqual(work.bot_comments, feedback.bot_comments);
  assert.deepEqual(work.current_reviews, feedback.current_reviews);
  assert.ok(Buffer.byteLength(JSON.stringify(work)) < 1024);
  assert.ok(feedback.reviews[0].body.length > 1024 * 1024);
});

test('a newer or future-dated commit cannot settle an unanswered human finding', () => {
  const inventory = [{ kind: 'comment', id: 'human', author: 'human', body: 'Still broken' },
    { kind: 'review', id: 'remark', author: 'human', state: 'COMMENTED', body: 'Please fix' }];
  assert.deepEqual(currentRepairInventory(inventory, { activity: { human: '2026-01-01', remark: '2026-01-01' }, headAt: '2027-01-01' }), inventory);
});

test('a later explicit approval supersedes an old changes-requested verdict, not separate comments', () => {
  const inventory = [{ kind: 'review', id: 'request', author: 'human', state: 'CHANGES_REQUESTED', body: 'Old verdict' },
    { kind: 'review', id: 'approval', author: 'human', state: 'APPROVED', body: 'Approved' },
    { kind: 'comment', id: 'separate', author: 'human', body: 'A separate concern' }];
  assert.deepEqual(currentRepairInventory(inventory, { activity: { request: '2026-01-01', approval: '2026-02-01' } }).map(item => item.id), ['separate']);
});

test('an empty current changes-requested verdict stays actionable until explicitly cleared', () => {
  const inventory = [{ kind: 'review', id: 'old', author: 'human', state: 'CHANGES_REQUESTED', body: '' },
    { kind: 'review', id: 'current', author: 'human', state: 'CHANGES_REQUESTED', body: '' }];
  assert.deepEqual(currentRepairInventory(inventory, { activity: { old: '2026-01-01', current: '2026-02-01' } }).map(item => item.id), ['current']);
});

test('equal submission timestamps cannot suppress a changes-requested verdict by opaque ID order', () => {
  const inventory = [{ kind: 'review', id: 'A', author: 'human', state: 'APPROVED', body: 'Approved' },
    { kind: 'review', id: 'B', author: 'human', state: 'CHANGES_REQUESTED', body: 'Still broken' }];
  assert.deepEqual(currentRepairInventory(inventory, { activity: { A: '2026-01-01', B: '2026-01-01' } }).map(item => item.id), ['B']);
});

test('authenticated journal and legacy finding IDs retain only relevant failed approaches without retry credit', () => {
  const subject = { pr: 390, signature: 'current', live: { headRefOid: 'head' },
    feedback: { inventory: [{ kind: 'thread', id: 'open', resolved: false, body: '' }] },
    actionable_feedback: { inventory_ids: ['open'] }, prior_attempts: [
      { dispatch_id: 'journal', hypothesis: 'Prior journal hypothesis', outcome: 'escalate' },
      { dispatch_id: 'legacy', hypothesis: 'Prior legacy hypothesis', outcome: 'fixed' },
      { dispatch_id: 'other', hypothesis: 'Unrelated approach', outcome: 'fixed' },
    ] };
  const history = [{ attempt: { dispatch_id: 'journal', feedback_ids: ['open'] } },
    { attempt: { dispatch_id: 'legacy', subject: { feedback: { inventory: [{ id: 'open' }] } } } },
    { attempt: { dispatch_id: 'other', feedback_ids: ['other'] } }];
  const work = repairWorkContext(subject, history);
  assert.deepEqual(work.prior_attempts.map(item => item.hypothesis), ['Prior journal hypothesis', 'Prior legacy hypothesis']);
  assert.ok(!JSON.stringify(work).includes('receipt'));
});

done();
