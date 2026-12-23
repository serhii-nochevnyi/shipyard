'use strict';

// reviewers.cjs is the ONE place the guard, the board and every fixer read the
// review state through, so a wrong answer here is not a wrong answer in one
// place. Three of its answers were wrong, and each cost a different thing:
//
//   * `unresolved` handed gh the literal `{owner}/{repo}` placeholder inside a
//     `--repo` flag. gh expands placeholders in `gh api` paths and NOT in
//     `--repo`, where it is a slug — so the call errored, the review decision
//     came back `null`, and `clean` read `false` over ZERO unresolved threads.
//     Measured on 2026-09-07: `reviewers.cjs unresolved 27` said `clean: false`
//     while the same call with an explicit `--repo` said `clean: true`. A false
//     "review not settled" keeps a green PR out of `merge` forever.
//   * `feedback` reported a bot's comments over the PR's whole life, so a fixer
//     on round 4 read rounds 1–3's already-addressed findings as live work.
//   * `changes_requested` was `some(state === 'CHANGES_REQUESTED')` over EVERY
//     historical review, so a reviewer who later APPROVED still read as
//     blocking. GitHub's own `reviewDecision` reduces to the last state per
//     author; the bot verdicts this script aggregates must be reduced the same
//     way or the two disagree about the same PR.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));

const REVIEWERS = path.join(
  __dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'reviewers.cjs'
);
const dirs = [];

const HEAD_AT = '2026-09-07T12:00:00Z';
const BEFORE = '2026-09-07T09:00:00Z';
const AFTER = '2026-09-07T13:00:00Z';
const HEAD_OID = '5555555555555555555555555555555555555555';

// A `gh` that answers exactly the calls reviewers.cjs makes — and that REFUSES a
// `--repo {owner}/{repo}` the way the real one does. Without that refusal the
// placeholder bug is invisible to a test: the stub would happily answer a call
// gh rejects, and the assertion would pass on the broken code.
function stubGh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-reviewers-gh-'));
  dirs.push(dir);
  const script = [
    '#!/bin/sh',
    'argv="$*"',
    'if [ -n "${STUB_LOG:-}" ]; then printf \'%s\\n\' "$argv" >> "$STUB_LOG"; fi',
    // gh does not expand {owner}/{repo} in --repo: it wants an OWNER/REPO slug
    // there and errors on anything else. This is the real 2026-09-07 failure.
    'case "$argv" in',
    '  *"--repo {owner}/{repo}"*)',
    '    echo \'gh: expected the "[HOST/]OWNER/REPO" format, got "{owner}/{repo}"\' >&2; exit 1 ;;',
    'esac',
    'case "$argv" in',
    '  "repo view --json owner,name"*) echo \'{"owner":{"login":"acme"},"name":"demo"}\' ;;',
    '  "api graphql"*)',
    '    echo "${STUB_THREADS:-{\\"data\\":{\\"repository\\":{\\"pullRequest\\":{\\"reviewThreads\\":{\\"nodes\\":[],\\"pageInfo\\":{\\"hasNextPage\\":false,\\"endCursor\\":null}}}}}}}" ;;',
    '  "pr view "*)  echo "$STUB_PR_VIEW" ;;',
    '  "api repos/"*"/issues/"*"/comments"*) echo "${STUB_COMMENTS:-[]}" ;;',
    '  "api repos/"*"/pulls/"*"/reviews"*) echo "${STUB_REVIEWS:-[]}" ;;',
    '  "api repos/"*"/rules/branches/"*)',
    '    if [ -n "${STUB_RULES_FAIL:-}" ]; then echo "HTTP 403" >&2; exit 1; fi',
    '    echo "${STUB_RULES:-[]}" ;;',
    '  "api repos/"*"/branches/"*)',
    '    if [ -n "${STUB_BRANCH_FAIL:-}" ]; then echo "HTTP 403" >&2; exit 1; fi',
    '    if [ -n "${STUB_BRANCH:-}" ]; then echo "$STUB_BRANCH"; else echo \'{"protected":false}\'; fi ;;',
    '  "api repos/"*"/commits/"*) echo "${STUB_COMMIT_DATE:-}" ;;',
    '  *) echo "stub gh: unhandled call: $argv" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'gh'), script, { mode: 0o755 });
  return dir;
}

const prView = (over = {}) => JSON.stringify({
  number: 27,
  reviewDecision: null,
  mergeStateStatus: 'CLEAN',
  baseRefName: 'epic/24-x',
  headRefName: 'ticket/T-24-06',
  headRefOid: HEAD_OID,
  commits: [
    { oid: '1111111111111111111111111111111111111111', committedDate: BEFORE },
    { oid: HEAD_OID, committedDate: HEAD_AT },
  ],
  ...over,
});

const comment = (login, at, body) => ({
  user: { login }, created_at: at, html_url: `https://example/c/${at}`, body,
});
const review = (login, state, at, commit_id, type = 'Bot') => ({
  user: { login, type }, state, submitted_at: at, html_url: `https://example/r/${at}`, body: '',
  ...(commit_id ? { commit_id } : {}),
});

function logFile(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `shipyard-reviewers-log-${tag}-`));
  dirs.push(dir);
  return path.join(dir, 'argv.log');
}
const callsIn = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

function run(args, env = {}) {
  const dir = stubGh();
  const r = spawnSync(process.execPath, [REVIEWERS, ...args], {
    cwd: env.TEST_PROJECT_ROOT || os.tmpdir(),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: dir + path.delimiter + process.env.PATH,
      STUB_PR_VIEW: prView(),
      ...env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const json = (r) => {
  try { return JSON.parse(r.stdout); } catch (e) {
    throw new Error(`not JSON (${e.message}); stdout=${r.stdout.slice(0, 400)} stderr=${r.stderr.slice(0, 400)}`);
  }
};

suite('reviewers unresolved — a repo nobody named is not the literal placeholder');

test('with no --repo, gh is never handed {owner}/{repo}, and zero threads read as clean', () => {
  const log = logFile('placeholder');
  const r = run(['unresolved', '27'], { STUB_LOG: log });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = json(r);
  assert.strictEqual(out.unresolved_count, 0);
  // The whole harm in one assertion: a green PR with no threads read as unsettled.
  assert.strictEqual(out.clean, true, `clean must be true at zero threads: ${JSON.stringify(out)}`);
  const bad = callsIn(log).filter((c) => /--repo \{owner\}\/\{repo\}/.test(c));
  assert.deepStrictEqual(bad, [], `gh does not expand placeholders in --repo: ${bad.join(' | ')}`);
});

test('an explicit --repo is still pinned onto every call that takes one', () => {
  const log = logFile('explicit');
  const out = json(run(['unresolved', '27', '--repo', 'acme/other'], { STUB_LOG: log }));
  assert.strictEqual(out.clean, true);
  const view = callsIn(log).find((c) => c.startsWith('pr view '));
  assert.ok(view && /--repo acme\/other/.test(view), `${view}`);
});

test('an approved review must name the current head', () => {
  const out = json(run(['unresolved', '27'], {
    STUB_PR_VIEW: prView({ reviewDecision: 'APPROVED' }),
    STUB_REVIEWS: JSON.stringify([review('coderabbitai[bot]', 'APPROVED', AFTER, '1111111111111111111111111111111111111111')]),
    STUB_RULES_FAIL: '1',
  }));
  assert.strictEqual(out.review_fresh, false, JSON.stringify(out));
  assert.match(out.review_freshness_reason, /current head/);
});

test('an approved review on the current head is fresh', () => {
  const out = json(run(['unresolved', '27'], {
    STUB_PR_VIEW: prView({ reviewDecision: 'APPROVED' }),
    STUB_REVIEWS: JSON.stringify([review('coderabbitai[bot]', 'APPROVED', AFTER, HEAD_OID)]),
  }));
  assert.strictEqual(out.review_fresh, true, JSON.stringify(out));
});

test('current approval rows preserve the state and positively observed GitHub user identity', () => {
  const out = json(run(['unresolved', '27'], {
    STUB_PR_VIEW: prView({ reviewDecision: 'APPROVED' }),
    STUB_REVIEWS: JSON.stringify([review('alice', 'APPROVED', AFTER, HEAD_OID, 'User')]),
  }));
  assert.deepStrictEqual(out.approved_reviews, [{
    author: 'alice',
    state: 'APPROVED',
    commit_id: HEAD_OID,
    submitted_at: AFTER,
    user: { login: 'alice', type: 'User' },
  }]);
});

test('an approved decision without readable review evidence is stale', () => {
  const out = json(run(['unresolved', '27'], {
    STUB_PR_VIEW: prView({ reviewDecision: 'APPROVED' }),
    STUB_REVIEWS: 'not json',
  }));
  assert.strictEqual(out.review_fresh, false, JSON.stringify(out));
});

// @contract: only declared stale bots may use positive current-head or branch-rule evidence.
suite('reviewers — stale approval identity and branch evidence');
const stale = (login, type = 'Bot') => review(login, 'APPROVED', BEFORE, '1'.repeat(40), type);
const headReview = (login, type = 'User') => review(login, 'APPROVED', AFTER, HEAD_OID, type);
const freshness = (rows, env = {}) => json(run(['unresolved', '27', '--repo', 'acme/demo'], {
  STUB_PR_VIEW: prView({ reviewDecision: 'APPROVED' }),
  STUB_REVIEWS: JSON.stringify(rows), ...env,
}));

test('declared stale bot plus current human approval is fresh', () => {
  const out = freshness([stale('coderabbitai[bot]'), headReview('alice')], { STUB_RULES_FAIL: '1' });
  assert.strictEqual(out.review_fresh, true, JSON.stringify(out));
  assert.strictEqual(out.review_freshness_reason, 'stale-bot-ignored');
});

test('declared stale bot on a branch with no rules is fresh', () => {
  const out = freshness([stale('coderabbitai[bot]')]);
  assert.strictEqual(out.review_fresh, true, JSON.stringify(out));
  assert.strictEqual(out.review_freshness_reason, 'stale-bot-ignored');
});

for (const [name, env] of [
  ['protected branch', { STUB_BRANCH: '{"protected":true}' }],
  ['unreadable branch', { STUB_BRANCH_FAIL: '1' }],
  ['unreadable rules', { STUB_RULES_FAIL: '1' }],
]) test(`declared stale bot with ${name} stays stale`, () => {
  const out = freshness([stale('coderabbitai[bot]')], env);
  assert.strictEqual(out.review_fresh, false, JSON.stringify(out));
  assert.strictEqual(out.remedy, null);
  assert.deepStrictEqual(out.stale_authors, ['coderabbitai[bot]']);
});

test('stale human approval still blocks despite a head bot approval', () => {
  const out = freshness([stale('alice', 'User'), headReview('coderabbitai[bot]', 'Bot')]);
  assert.strictEqual(out.review_fresh, false, JSON.stringify(out));
});

test('unconfigured stale login counts as human', () => {
  const out = freshness([stale('mystery[bot]')]);
  assert.strictEqual(out.review_fresh, false, JSON.stringify(out));
});

test('configured bot login is treated as a bot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-reviewer-config-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    pipeline: { reviewer_bots: { 'acme/demo': ['acme-bot[bot]'] } },
  }));
  const out = freshness([stale('acme-bot[bot]')], { TEST_PROJECT_ROOT: root });
  assert.strictEqual(out.review_fresh, true, JSON.stringify(out));
  assert.strictEqual(out.review_freshness_reason, 'stale-bot-ignored');
});

test('configured wildcard matches a prefix and does not declare other logins', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-reviewer-wildcard-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    pipeline: { reviewer_bots: { 'acme/demo': ['acme-*'] } },
  }));
  const env = { TEST_PROJECT_ROOT: root };
  assert.strictEqual(freshness([stale('acme-reviewer[bot]')], env).review_fresh, true);
  assert.strictEqual(freshness([stale('mystery[bot]')], env).review_fresh, false);
});

test('freshness and branch probes are exported without running the CLI', () => {
  const exported = require(REVIEWERS);
  assert.strictEqual(typeof exported.reviewFreshness, 'function');
  assert.strictEqual(typeof exported.branchRequiresNoReview, 'function');
  assert.strictEqual(typeof exported.effectiveBotPolicy, 'function');
  assert.strictEqual(typeof exported.isHumanHeadApproval, 'function');
});

test('effective bots use the target repository and keep built-ins with an explicit empty list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-reviewer-target-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    pipeline: { reviewer_bots: { 'acme/demo': ['alice'], 'foreign/target': [] } },
  }));
  const { effectiveBotPolicy, isHumanHeadApproval } = require(REVIEWERS);
  const bots = effectiveBotPolicy('foreign/target', undefined, root);
  assert.ok(bots.includes('coderabbitai*') && bots.includes('copilot*'));
  assert.ok(!bots.includes('alice'), JSON.stringify(bots));
  assert.strictEqual(isHumanHeadApproval(headReview('alice'), HEAD_OID, 'author', bots), true);
  assert.strictEqual(isHumanHeadApproval(headReview('coderabbitai[bot]', 'User'), HEAD_OID, 'author', bots), false);
  assert.strictEqual(isHumanHeadApproval(headReview('alice'), HEAD_OID, 'alice', bots), false);
  assert.strictEqual(isHumanHeadApproval(headReview('alice', null), HEAD_OID, 'author', bots), false);
});

test('unknown target cannot establish a no-review waiver but a verified human head approval can', () => {
  const { reviewFreshness } = require(REVIEWERS);
  const view = JSON.parse(prView({ reviewDecision: 'APPROVED', author: { login: 'author' } }));
  assert.strictEqual(reviewFreshness(view, [stale('coderabbitai[bot]')], true, [], null).review_fresh, false);
  assert.strictEqual(reviewFreshness(view, [stale('coderabbitai[bot]'), headReview('alice')], true, [], null).review_fresh, true);
  assert.strictEqual(reviewFreshness(view, [stale('alice', 'User'), headReview('bob')], true, [], null).review_fresh, false);
  assert.strictEqual(reviewFreshness(view, [{ ...headReview('alice'), submitted_at: 'unreadable' }], true, [], null).review_fresh, false);
});

test('a head approval with user.type Bot is not human evidence', () => {
  const out = freshness([stale('coderabbitai[bot]'), headReview('mystery[bot]', 'Bot')], { STUB_RULES_FAIL: '1' });
  assert.strictEqual(out.review_fresh, false, JSON.stringify(out));
});

test('the guard reads the merge state off the same call, so it costs no extra query', () => {
  // `duty` has to know whether the base moved under the branch, and the review
  // decision is already fetched with one `gh pr view`. Adding the field there is
  // free; a second call per PR per round is not (state-sync's wall time is the
  // conveyor's tick rate).
  const log = logFile('mergestate');
  const out = json(run(['unresolved', '27'], { STUB_PR_VIEW: prView({ mergeStateStatus: 'BEHIND' }), STUB_LOG: log }));
  assert.strictEqual(out.merge_state, 'BEHIND');
  assert.strictEqual(out.base, 'epic/24-x');
  assert.strictEqual(out.head, 'ticket/T-24-06');
  assert.strictEqual(callsIn(log).filter((c) => c.startsWith('pr view ')).length, 1,
    'one PR view, not two');
});

test('a decision gh could not answer stays unknown, and unknown is not clean', () => {
  const out = json(run(['unresolved', '27'], { STUB_PR_VIEW: 'not json at all' }));
  assert.strictEqual(out.review_decision, null);
  assert.strictEqual(out.clean, false, 'unknown must never read as a clean bill of health');
});

suite('reviewers feedback — the review state SINCE the last push');

const twoRounds = {
  STUB_COMMENTS: JSON.stringify([
    comment('coderabbitai[bot]', BEFORE, 'round 1: rename this'),
    comment('coderabbitai[bot]', AFTER, 'round 4: this null check is unreachable'),
  ]),
};

test('a bot comment older than the head commit is not live feedback', () => {
  const out = json(run(['feedback', '27'], twoRounds));
  assert.strictEqual(out.since_head, new Date(HEAD_AT).toISOString(), JSON.stringify(out.since_head));
  assert.deepStrictEqual(out.bot_comments.map((c) => c.created_at), [AFTER],
    `only the comment filed after the head commit is live: ${JSON.stringify(out.bot_comments)}`);
  assert.strictEqual(out.bot_comment_count, 1);
  // Dropping evidence silently is its own defect: say how much was left out.
  assert.strictEqual(out.bot_comments_before_head, 1);
});

const commandReply = (summary) => '<!-- coderabbit-ai-generated:v1 --> <!-- This is an auto-generated reply by CodeRabbit --> '
  + '<!-- CodeRabbit review command invocation: v2:3c5dca0faa2ad81e562ee578b26e099bf09aac83d8976dd6bf834866011aaeca --> '
  + '<details><summary>' + summary + '</summary></details>';

test('CodeRabbit replies to a review command are not feedback, a real CodeRabbit comment still is', () => {
  const out = json(run(['feedback', '27'], { STUB_COMMENTS: JSON.stringify([
    comment('coderabbitai[bot]', AFTER, commandReply('Action performed')),
    comment('coderabbitai[bot]', AFTER, commandReply('Action not completed')),
    comment('coderabbitai[bot]', AFTER, '<!-- coderabbit-ai-generated:v1 --> <!-- CodeRabbit review command invocation: v2:1d2373fdfd46b21b8a25c3a0c3ddd3833b3664e258dcee07598ef5c2d6aaf13b --> I received your request.'),
    comment('coderabbitai[bot]', AFTER, 'round 4: this null check is unreachable'),
  ]) }));
  assert.deepStrictEqual(out.bot_comments.map((c) => c.body), ['round 4: this null check is unreachable'],
    JSON.stringify(out.bot_comments));
});

test('the review command marker from anyone other than CodeRabbit stays feedback', () => {
  const out = json(run(['feedback', '27'], { STUB_COMMENTS: JSON.stringify([
    comment('copilot-pull-request-reviewer[bot]', AFTER, commandReply('Action performed')),
  ]) }));
  assert.strictEqual(out.bot_comment_count, 1);
});

test('--no-since-head restores the whole history for a human who asks for it', () => {
  const out = json(run(['feedback', '27', '--no-since-head'], twoRounds));
  assert.deepStrictEqual(out.bot_comments.map((c) => c.created_at), [BEFORE, AFTER]);
  assert.strictEqual(out.since_head, null, 'and says the filter was not applied');
});

test('when the head date cannot be read, nothing is hidden', () => {
  // Fail OPEN here, deliberately: the cost of showing an addressed comment is a
  // wasted paragraph, the cost of hiding a live one is an unaddressed finding.
  const out = json(run(['feedback', '27'], { ...twoRounds, STUB_PR_VIEW: 'not json at all' }));
  assert.strictEqual(out.since_head, null);
  assert.deepStrictEqual(out.bot_comments.map((c) => c.created_at), [BEFORE, AFTER]);
});

suite('reviewers — a verdict is the reviewer\'s LAST word, not their first');

const verdicts = (rows) => ({ STUB_REVIEWS: JSON.stringify(rows) });

test('CHANGES_REQUESTED that the same bot later APPROVED is not blocking', () => {
  const out = json(run(['feedback', '27'], verdicts([
    review('coderabbitai[bot]', 'CHANGES_REQUESTED', BEFORE),
    review('coderabbitai[bot]', 'APPROVED', AFTER),
  ])));
  assert.strictEqual(out.changes_requested, false, JSON.stringify(out.current_reviews));
  assert.deepStrictEqual(out.current_reviews.map((v) => [v.author, v.state]), [['coderabbitai[bot]', 'APPROVED']]);
  // The raw history is still reported — the reduction is a verdict, not a purge.
  assert.strictEqual(out.reviews.length, 2);
});

test('a later COMMENTED review does not lift a CHANGES_REQUESTED', () => {
  // GitHub's own rule: only a newer APPROVED or DISMISSED supersedes it. A
  // reduction that took the plain last row would call this PR settled.
  const out = json(run(['feedback', '27'], verdicts([
    review('coderabbitai[bot]', 'CHANGES_REQUESTED', BEFORE),
    review('coderabbitai[bot]', 'COMMENTED', AFTER),
  ])));
  assert.strictEqual(out.changes_requested, true, JSON.stringify(out.current_reviews));
});

test('one reviewer approving does not speak for another still requesting changes', () => {
  const out = json(run(['feedback', '27'], verdicts([
    review('coderabbitai[bot]', 'APPROVED', AFTER),
    review('copilot-pull-request-reviewer[bot]', 'CHANGES_REQUESTED', BEFORE),
  ])));
  assert.strictEqual(out.changes_requested, true);
});

for (const verb of ['reinit', 'request', 'status']) test(`${verb} is not a reviewers verb any more`, () => {
  const log = logFile('retired-' + verb);
  const result = run([verb, '27', '--repo', 'acme/demo', '--json'], { STUB_LOG: log });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /^usage: reviewers\.cjs/);
  assert.doesNotMatch(result.stderr, /reinit|request <pr>|status/);
  assert.deepStrictEqual(callsIn(log), []);
});

test('epic duty selectors are required to authorize the matching reviewer action', () => {
  const log = logFile('epic-duty');
  const result = run(['comment', '27', '--repo', 'acme/demo', '--body', 'x', '--effect', 'publish-foreign'], { STUB_LOG: log });
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /binding|graph|effect|owner/i);
  assert.deepStrictEqual(callsIn(log), []);
});

test('epic duty CLI fences alternate graphs, stale selectors and renamed protected PRs while allowing verified disjoint legacy PRs', () => {
  const { bindEpic, bindRemotePrTarget, createRunController } = require(path.join(path.dirname(REVIEWERS), 'run-controller.cjs'));
  const { createGraphRunStore, epicKey } = require(path.join(path.dirname(REVIEWERS), 'run-store.cjs'));
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reviewer-duty-boundary-')));
  dirs.push(area);
  const root = path.join(area, 'project');
  const graph = path.join(root, '.planning', 'graph');
  const realUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  const a = 'acme/demo', b = 'foreign/demo', canonical = 'ticket/T-01-01-a', renamed = 'ticket/renamed';
  const baseOid = 'a'.repeat(40);
  const ticket = 'T-01-01';
  const runGit = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  try {
    fs.mkdirSync(graph, { recursive: true });
    runGit(['init', '-qb', 'main']);
    runGit(['remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
    fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
      [ticket]: { phase: 1, repo: a, branch: canonical, epic: 'epic/demo' },
    } }));
    fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ [ticket]: { pr: 27, pr_branch: renamed } }));
    const controller = createRunController();
    const scope = bindEpic({ graphDir: graph, phase: 1 });
    const owner = controller.beginEpic(scope).binding;
    const id = 'duty-00000000-0000-4000-8000-000000000001';
    const target = bindRemotePrTarget({ repo: a, number: 27, ticket, branch: renamed, canonicalBranch: canonical });
    const reservation = controller.reserveEffect(owner, { intentId: id, target, action: 'review-fix', head: HEAD_OID, base: 'main' });
    assert.equal(controller.linkEffect(owner, id).granted, true);
    controller.updateEpic(owner, checkpoint => {
      checkpoint.recovery.admission = { attempts: { [id]: {
        kind: 'duty', action: 'review-fix', status: 'registered', epoch: owner.epoch, ticket,
        fingerprint: reservation.claim.fingerprint, member: { ticket, repository: 'github:' + a, pr: 27,
          canonical_branch: canonical, head: renamed, head_oid: HEAD_OID, base: 'main', base_oid: baseOid },
      } } };
    });
    const preload = path.join(area, 'authority.cjs');
    fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(area)} });\n`);
    const effects = path.join(area, 'effects.log'), requested = path.join(area, 'requested');
    const replied = path.join(area, 'replied'), resolved = path.join(area, 'resolved');
    const bin = path.join(area, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const endpoint = args.find(arg => arg.startsWith('repos/')) || '';
const repo = endpoint.match(/^repos\\/([^/]+\\/[^/]+)/)?.[1] || args[args.indexOf('--repo') + 1]?.replace(/^github.com\\//, '');
const reply = value => process.stdout.write(JSON.stringify(value));
if (process.env.GH_HOST !== 'github.com' || process.env.GH_REPO) process.exit(19);
if (args[0] === 'repo') return reply({ owner: { login: 'acme' }, name: 'demo' });
if (endpoint.endsWith('/pulls/27')) return reply({ number: 27, state: 'open', draft: true,
  title: 'Reviewed change', body: 'PR body', html_url: 'https://github.com/' + repo + '/pull/27',
  head: { ref: repo === 'acme/demo' ? 'ticket/renamed' : 'ticket/foreign', sha: process.env.REVIEWER_HEAD, repo: {full_name: repo} },
  base: { ref: 'main', sha: ${JSON.stringify(baseOid)}, repo: {full_name: repo} } });
if (endpoint.endsWith('/requested_reviewers') && !args.includes('POST')) {
  return reply({ users: fs.existsSync(process.env.REVIEWER_REQUESTED) ? [{login: 'person'}] : [] });
}
if (endpoint.endsWith('/pulls/27/comments')) {
  const comments = [{ id: 21, body: 'Please address this' }];
  if (fs.existsSync(process.env.REVIEWER_REPLIED)) comments.push(JSON.parse(fs.readFileSync(process.env.REVIEWER_REPLIED)));
  return reply([comments]);
}
if (endpoint.endsWith('/comments/21/replies')) {
  fs.appendFileSync(process.env.REVIEWER_EFFECTS, repo + ' reply\\n');
  fs.writeFileSync(process.env.REVIEWER_REPLIED, JSON.stringify({
    id: 22, in_reply_to_id: 21, body: args.find(arg => arg.startsWith('body=')).slice(5),
  }));
  return reply({});
}
if (args[1] === 'graphql') {
  if (args.some(arg => arg.startsWith('query=mutation'))) {
    fs.appendFileSync(process.env.REVIEWER_EFFECTS, 'acme/demo resolve\\n');
    if (process.env.REVIEWER_LOST) process.exit(61);
    fs.writeFileSync(process.env.REVIEWER_RESOLVED, '');
    return reply({});
  }
  return reply({ data: { node: { id: 'Thread1', isResolved: fs.existsSync(process.env.REVIEWER_RESOLVED),
    pullRequest: { number: 27, headRefOid: process.env.REVIEWER_HEAD, repository: { nameWithOwner: 'acme/demo' } } } } });
}
if (endpoint.endsWith('/issues/27/comments') && fs.existsSync(process.env.REVIEWER_REQUESTED)) {
  return reply([[{ id: 30, body: fs.readFileSync(process.env.REVIEWER_REQUESTED, 'utf8') }]]);
}
if (args.includes('POST') || ['comment', 'ready'].includes(args[1])) {
  if (args[1] === 'comment') fs.writeFileSync(process.env.REVIEWER_REQUESTED, args[args.indexOf('--body') + 1]);
  fs.appendFileSync(process.env.REVIEWER_EFFECTS, repo + ' ' + (endpoint ? 'request' : 'comment') + '\\n');
  if (process.env.REVIEWER_LOST) process.exit(61);
  return reply({});
}
if (args[0] === 'pr' && args[1] === 'view') return reply({ files: [{ path: 'src/thing.js' }] });
if (args.includes('--paginate')) return reply(args.includes('--slurp') ? [[]] : []);
process.exit(8);
`, { mode: 0o755 });
    const call = (args, reference, extra = {}) => spawnSync(process.execPath, [REVIEWERS, ...args], { cwd: root, encoding: 'utf8',
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
        SHIPYARD_EPIC_BINDING: reference ? JSON.stringify(reference) : '', REVIEWER_HEAD: HEAD_OID,
        REVIEWER_EFFECTS: effects, REVIEWER_REQUESTED: requested, REVIEWER_REPLIED: replied, REVIEWER_RESOLVED: resolved,
        ...extra }, timeout: 10000 });
    const checked = ['reply', '27', '--repo', a, '--duty', id, '--graph', graph, '--comment', '21', '--body', 'Fixed first.'];
    const alias = path.join(area, 'alien-graph');
    fs.mkdirSync(alias);
    for (const [command, binding, env] of [
      [['comment', '27', '--body', 'Please look.'], null],
      [['comment', '27', '--repo', a, '--body', 'Please look.'], owner],
      [checked, { ...owner, epoch: owner.epoch + 1 }],
      [checked.map(value => value === graph ? alias : value), owner],
      [checked, owner, { REVIEWER_HEAD: 'b'.repeat(40) }],
      [checked.map(value => value === id ? 'duty-00000000-0000-4000-8000-000000000002' : value), owner],
    ]) { const r = call(command, binding, env); assert.notEqual(r.status, 0, JSON.stringify(command) + ' ' + r.stdout + r.stderr); }
    assert.deepEqual(callsIn(effects), []);
    const allowed = call(checked, owner);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(call(checked, owner).status, 0);
    const reply = ['reply', '27', '--repo', a, '--duty', id, '--graph', graph, '--comment', '21', '--body', 'Fixed.'];
    const resolve = ['resolve', '27', 'Thread1', '--repo', a, '--duty', id, '--graph', graph];
    const repliedResult = call(reply, owner);
    assert.equal(repliedResult.status, 0, repliedResult.stderr);
    assert.notEqual(call(resolve, owner, { REVIEWER_LOST: 'true' }).status, 0);
    const interrupted = controller.readEffect(owner, id);
    assert.equal(interrupted.claim.status, 'linked');
    assert.notDeepEqual(interrupted.claim, interrupted.local);
    for (const command of [resolve, reply, resolve]) {
      const result = call(command, owner);
      assert.equal(result.status, 0, result.stderr);
    }
    const { claim, local } = controller.readEffect(owner, id);
    assert.equal(claim.status, 'linked');
    assert.deepEqual(claim, local);
    const actions = Object.values(claim.progress.review_actions);
    assert.equal(actions.filter(step => step.complete).length, 3);
    assert.deepEqual(actions.find(action => action.steps.reply).steps.reply.observation, { comment_id: 22 });
    assert.deepEqual(actions.find(action => action.steps.Thread1).steps.Thread1.observation, { thread_id: 'Thread1' });
    const legacy = call(['comment', '27', '--repo', b, '--body', 'Hello.'], null,
      { GH_HOST: 'enterprise.example', GH_REPO: 'enterprise.example/acme/demo' });
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.deepEqual(callsIn(effects), [`${a} reply`, `${a} reply`, `${a} resolve`, `${a} resolve`, `${b} comment`]);
    createGraphRunStore(graph).transact(state => {
      const current = state.epics[epicKey(owner)].owner;
      current.expires_at = Date.now() - 1;
      current.acquired_at = current.heartbeat_at = current.expires_at - 1;
    });
    assert.notEqual(call(checked, owner).status, 0);
    assert.equal(callsIn(effects).length, 5);
  } finally { os.userInfo = realUserInfo; }
});

for (const d of dirs) {
  try { execFileSync('rm', ['-rf', d]); } catch { /* best effort */ }
}

done();
