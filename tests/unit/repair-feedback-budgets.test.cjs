'use strict';

const path = require('node:path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { completeRepairFeedback, normalizedRepairFeedback } = require(path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'codex-delivery-host.cjs'));

const PREPARED = { repo: 'fixture/repository', commit: { worktree: '/unused-read-only-fixture' } };
const author = { login: 'coderabbitai', id: 'BOT_1' };

function github({ threads = 0, commentsPerThread = 1, longThread = 0, conversation = 0, reviews = 0, body = 'finding', bodyFor = null }) {
  const requests = [];
  const threadNodes = Array.from({ length: threads }, (_, t) => ({ id: `thread-${t}`, isResolved: t % 2 === 0, path: 'src/a.js', line: t + 1 }));
  const commentsOf = (t) => Array.from({ length: t === 0 && longThread ? longThread : commentsPerThread },
    (_, c) => ({ id: `thread-${t}-comment-${c}`, body: bodyFor ? bodyFor(t, c) : body, author }));
  const page = (nodes, offset, size) => {
    const slice = nodes.slice(offset, offset + size);
    const more = offset + size < nodes.length;
    return { nodes: slice, pageInfo: { hasNextPage: more, endCursor: more ? String(offset + size) : null } };
  };
  const execFileSync = (program, args) => {
    assert.equal(program, 'gh');
    const value = (key) => args.find((arg) => arg.startsWith(key + '='))?.slice(key.length + 1);
    const query = value('query');
    const offset = Number(value('cursor') || 0);
    requests.push(query.includes('node(id:') ? 'thread-comments' : query.includes('reviewThreads(') ? 'threads'
      : query.includes('reviews(') ? 'reviews' : query.includes('{id body title}') ? 'pr' : 'comments');
    if (query.includes('{id body title}')) {
      return JSON.stringify({ data: { repository: { pullRequest: { id: 'pr-1', title: 'title', body: 'pr body' } } } });
    }
    if (query.includes('node(id:')) {
      const t = Number(value('id').split('-')[1]);
      return JSON.stringify({ data: { node: { comments: page(commentsOf(t), offset, 100) } } });
    }
    if (query.includes('reviewThreads(')) {
      const size = Number(/reviewThreads\(first:(\d+)/.exec(query)[1]);
      const embed = Number(/comments\(first:(\d+)/.exec(query)[1]);
      const p = page(threadNodes, offset, size);
      p.nodes = p.nodes.map((node) => ({ ...node, comments: page(commentsOf(Number(node.id.split('-')[1])), 0, embed) }));
      return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: p } } } });
    }
    const field = query.includes('reviews(') ? 'reviews' : 'comments';
    const nodes = Array.from({ length: field === 'reviews' ? reviews : conversation },
      (_, i) => ({ id: `${field}-${i}`, body, author, ...(field === 'reviews' ? { state: 'COMMENTED' } : {}) }));
    return JSON.stringify({ data: { repository: { pullRequest: { [field]: page(nodes, offset, 100) } } } });
  };
  return { execFileSync, requests };
}

const overflow = (fn) => {
  try { fn(); } catch (error) { return error; }
  return null;
};

suite('complete repair feedback — separate budgets, not one shared page counter');

test('109 short threads with comments, conversation comments and reviews are collected completely', () => {
  const gh = github({ threads: 109, commentsPerThread: 2, conversation: 69, reviews: 102 });
  const result = completeRepairFeedback(gh, PREPARED, 873);
  const kinds = (kind) => result.inventory.filter((item) => item.kind === kind).length;
  assert.equal(kinds('thread'), 109);
  assert.equal(kinds('thread-comment'), 218);
  assert.equal(kinds('comment'), 69);
  assert.equal(kinds('review'), 102);
  assert.equal(gh.requests.filter((r) => r === 'thread-comments').length, 0, 'embedded first comment pages need no extra request');
  assert.ok(gh.requests.length < 15, `requests: ${gh.requests.length}`);
});

test('a thread with more than 100 comments has every comment page included', () => {
  const gh = github({ threads: 3, longThread: 250 });
  const result = completeRepairFeedback(gh, PREPARED, 873);
  const ids = result.inventory.filter((item) => item.thread_id === 'thread-0').map((item) => item.id);
  assert.equal(ids.length, 250);
  assert.equal(new Set(ids).size, 250);
  assert.equal(gh.requests.filter((r) => r === 'thread-comments').length, 3, 'the rest of the long thread is paged after the embedded page');
});

test('more than 100 threads have every thread page and nested comment included', () => {
  const result = completeRepairFeedback(github({ threads: 230, commentsPerThread: 1 }), PREPARED, 873);
  assert.equal(result.inventory.filter((item) => item.kind === 'thread').length, 230);
  assert.equal(result.inventory.filter((item) => item.kind === 'thread-comment').length, 230);
});

test('individually valid pages whose total exceeds 512 KiB are collected', () => {
  const result = completeRepairFeedback(github({ threads: 120, commentsPerThread: 1, body: 'x'.repeat(5000) }), PREPARED, 873);
  const bytes = Buffer.byteLength(JSON.stringify(result.inventory));
  assert.ok(bytes > 512 * 1024, `inventory bytes ${bytes}`);
});

test('a single over-limit body refuses and names the body budget', () => {
  const error = overflow(() => completeRepairFeedback(github({ threads: 2, bodyFor: (t) => (t === 1 ? 'x'.repeat(300 * 1024) : 'ok') }), PREPARED, 873));
  assert.equal(error && error.code, 'REPAIR_FEEDBACK_OVERFLOW');
  assert.match(error.message, /body \(thread-1-comment-0\) budget exhausted/);
});

test('an archive over its total cap refuses and names the archive budget with observed counts', () => {
  const error = overflow(() => completeRepairFeedback(github({ threads: 400, commentsPerThread: 1, body: 'x'.repeat(5000) }), PREPARED, 873));
  assert.equal(error && error.code, 'REPAIR_FEEDBACK_OVERFLOW');
  assert.match(error.message, /archive budget exhausted \(limit \d+\); observed \d+ items, \d+ requests, \d+ archive bytes/);
});

test('a stalled embedded comment page still refuses', () => {
  const gh = github({ threads: 1 });
  const original = gh.execFileSync;
  gh.execFileSync = (program, args) => {
    const response = JSON.parse(original(program, args));
    const threads = response.data?.repository?.pullRequest?.reviewThreads;
    if (threads) threads.nodes[0].comments.pageInfo = { hasNextPage: true, endCursor: null };
    return JSON.stringify(response);
  };
  const error = overflow(() => completeRepairFeedback(gh, PREPARED, 873));
  assert.equal(error && error.code, 'REPAIR_FEEDBACK_INVALID');
});

test('a duplicated comment identity still refuses', () => {
  const gh = github({ threads: 2 });
  const original = gh.execFileSync;
  gh.execFileSync = (program, args) => {
    const response = JSON.parse(original(program, args));
    const threads = response.data?.repository?.pullRequest?.reviewThreads;
    if (threads) threads.nodes[1].comments.nodes = threads.nodes[0].comments.nodes;
    return JSON.stringify(response);
  };
  const error = overflow(() => completeRepairFeedback(gh, PREPARED, 873));
  assert.equal(error && error.code, 'REPAIR_FEEDBACK_INVALID');
});

suite('the actionable set — a comment carrying a review-command marker is an ordinary comment');

test('a comment with a review-command marker keeps its place and needs a disposition', () => {
  const marker = '<!-- CodeRabbit review command invocation: v2:3c5dca0faa2ad81e562ee578b26e099bf09aac83d8976dd6bf834866011aaeca -->';
  const item = (id, kind, author, body) => ({ kind, id, body, body_sha256: 'x', author, author_id: null });
  const inventory = [
    item('ack-1', 'comment', 'coderabbitai', '<!-- This is an auto-generated reply by CodeRabbit -->\n' + marker + '\nFull review finished.'),
    item('ack-2', 'comment', 'coderabbitai', marker + '\nI received your request.'),
    item('finding', 'comment', 'coderabbitai', 'Actionable comments posted: 2'),
    item('spoof', 'comment', 'someone', marker + '\nplease fix the race in sync()'),
    item('thread-reply', 'thread-comment', 'coderabbitai', marker),
  ];
  const result = normalizedRepairFeedback({}, { inventory }, { history: [] }, {});
  assert.deepEqual(result.inventory.map((entry) => entry.id), ['ack-1', 'ack-2', 'finding', 'spoof', 'thread-reply']);
});

done();
