'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pushFixture } = require('./rc55-fixture.cjs');

const ROOT = path.resolve(__dirname, '../..');

const EPIC = 'feat/PDF-1-epic';

function epicFixture(t, { epics = { 29: { branch: EPIC, repos: [null], base: null } }, baseBranch = 'main' } = {}) {
  const f = pushFixture(t);
  f.git('checkout', '-q', 'main');
  f.write('.planning/graph/tickets.json', JSON.stringify({ epics, tickets: {} }));
  f.write('.planning/config.json', JSON.stringify(baseBranch ? { git: { base_branch: baseBranch } } : {}));
  f.commit('graph');
  f.git('push', '--no-verify', '-q', 'origin', 'main');
  f.git('checkout', '-q', '-b', EPIC);
  f.write('epic.js', 'const epic = 1;\n');
  f.commit('epic work');
  f.git('push', '--no-verify', '-q', 'origin', EPIC);
  const published = f.git('rev-parse', 'HEAD');
  delete f.env.SHIPYARD_COMMENT_BASE;
  delete f.env.SHIPYARD_SCRIPTS;
  f.env.SHIPYARD_GRAPH_DIR = path.join(f.root, '.planning/graph');
  f.env.SHIPYARD_PUBLISH_GATE = path.join(ROOT, 'plugins/delivery-pipeline/scripts/publish-gate.cjs');
  const source = path.join(ROOT, 'scripts/shipyard-pre-push-gate.sh');
  fs.writeFileSync(path.join(f.root, '.git/hooks/pre-push'),
    '#!/bin/sh\nexec bash ' + "'" + source.replace(/'/g, "'\\''") + "'" + ' "$@"\n', { mode: 0o755 });
  return { ...f, published };
}

function advanceMain(f) {
  f.git('checkout', '-q', 'main');
  f.write('lib.js', 'const lib = 1;\n// commentary that already landed on main\n');
  f.commit('main advances');
  f.git('push', '--no-verify', '-q', 'origin', 'main');
  f.git('checkout', '-q', EPIC);
}

function refresh(f, ref = 'origin/main') {
  f.git('fetch', '-q', 'origin');
  f.git('merge', '-q', '--no-edit', ref);
}

const push = (f) => f.push('push', 'origin', EPIC);

test('the fixture hook blocks a forbidden comment pushed without any refresh', (t) => {
  const f = epicFixture(t);
  f.write('epic.js', 'const epic = 2;\n// epic commentary\n');
  f.commit('epic comment');
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /epic\.js:2/);
});

test('a clean epic refresh to main passes without an open PR', (t) => {
  const f = epicFixture(t);
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('an epic refresh with the epic own commits passes', (t) => {
  const f = epicFixture(t);
  advanceMain(f);
  refresh(f);
  f.write('epic.js', 'const epic = 2;\n');
  f.commit('more epic work');
  const result = push(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a forbidden comment in the epic own change is still blocked, inherited main lines are not', (t) => {
  const f = epicFixture(t);
  advanceMain(f);
  refresh(f);
  f.write('epic.js', 'const epic = 2;\n// epic commentary\n');
  f.commit('epic comment');
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /base=origin\/main base_source=epic-integration/);
  assert.match(result.stderr, /epic\.js:2/);
  assert.doesNotMatch(result.stderr, /lib\.js/);
});

test('a substituted base in the environment cannot widen what the epic inherits', (t) => {
  const f = epicFixture(t);
  f.git('checkout', '-q', 'main');
  f.git('checkout', '-q', '-b', 'side');
  f.write('side.js', 'const side = 1;\n// commentary on a side branch\n');
  f.commit('side');
  f.git('push', '--no-verify', '-q', 'origin', 'side');
  f.git('checkout', '-q', EPIC);
  refresh(f, 'origin/side');
  for (const key of ['SHIPYARD_COMMENT_BASE', 'COMMENT_POLICY_BASE']) f.env[key] = 'origin/side';
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /base=origin\/main base_source=epic-integration/);
  assert.match(result.stderr, /side\.js:2/);
});

test('a configured base that is not an origin branch gives no trust and keeps the remote range', (t) => {
  const f = epicFixture(t, { baseBranch: 'not-on-origin' });
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes('base=' + f.published + ' base_source=remote-oid'), result.stderr);
  assert.match(result.stderr, /lib\.js:2/);
});

test('a branch that is not a graph epic gets no integration trust', (t) => {
  const f = epicFixture(t, { epics: { 29: { branch: 'feat/PDF-1-other', repos: [null], base: null } } });
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes('base=' + f.published + ' base_source=remote-oid'), result.stderr);
  assert.match(result.stderr, /lib\.js:2/);
});

test('an epic listed only for another repository gets no integration trust', (t) => {
  const f = epicFixture(t, { epics: { 29: { branch: EPIC, repos: ['acme/other'], base: null } } });
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /lib\.js:2/);
});

test('the first push of a new epic resolves git.base_branch without an environment base', (t) => {
  const NEW = 'feat/PDF-2-new-epic';
  const f = epicFixture(t, { epics: { 29: { branch: EPIC, repos: [null], base: null }, 30: { branch: NEW, repos: [null], base: null } } });
  f.git('checkout', '-q', '-b', NEW, 'origin/main');
  f.write('new.js', 'const fresh = 1;\n');
  f.commit('new epic work');
  const clean = f.push('push', 'origin', NEW);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  f.write('new.js', 'const fresh = 2;\n// new epic commentary\n');
  f.commit('new epic comment');
  const blocked = f.push('push', 'origin', 'HEAD:refs/heads/feat/PDF-2-second');
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /new\.js:2/);
});

const EPIC_B = 'feat/PDF-2-epic';
const EPIC_SCRIPT = path.join(ROOT, 'plugins/delivery-pipeline/scripts/epic-branch.sh');
const { reviewFreshness } = require('../../plugins/delivery-pipeline/scripts/reviewers.cjs');

function independentEpics(t, scenario = 'compatible') {
  const f = epicFixture(t, { epics: {
    29: { branch: EPIC, repos: [null], base: null },
    30: { branch: EPIC_B, repos: [null], base: null },
  } });
  f.git('checkout', '-q', 'main');
  f.write('api.cjs', 'exports.current = () => 42;\n');
  f.commit('shared API');
  f.git('push', '--no-verify', 'origin', 'main');
  f.git('checkout', '-q', EPIC);
  f.git('merge', '--no-edit', 'origin/main');
  f.write('api.cjs', 'exports.current = () => 6 * 7;\n');
  f.commit('epic A changes the API implementation');
  f.git('push', '--no-verify', 'origin', EPIC);
  f.git('checkout', '-qb', EPIC_B, 'origin/main');
  f.write('consumer.cjs', [
    "const assert = require('node:assert/strict');",
    "const api = require('./api.cjs');",
    `assert.equal(api.${scenario === 'missing' ? 'missing' : 'current'}(), 42);`,
    '',
  ].join('\n'));
  if (scenario === 'conflict') f.write('api.cjs', 'exports.current = () => 24;\n');
  f.commit('epic B adds its consumer');
  f.git('push', '--no-verify', 'origin', EPIC_B);
  f.git('checkout', '-q', 'main');
  return f;
}

function refreshEpic(f, epic) {
  return spawnSync('bash', [EPIC_SCRIPT, 'refresh', epic, 'main'], {
    cwd: f.root, env: f.env, encoding: 'utf8',
  });
}

function land(f, epic) {
  f.git('merge', '--no-edit', `origin/${epic}`);
  f.git('push', '--no-verify', 'origin', 'main');
  return f.git('rev-parse', 'HEAD');
}

function checkCombined(f, head, providerOnly = false) {
  const checkout = path.join(f.extra, `checks-${head.slice(0, 12)}`);
  f.git('worktree', 'add', '--detach', checkout, head);
  const check = providerOnly
    ? ['-e', "require('node:assert/strict').equal(require('./api.cjs').current(), 42)"]
    : ['consumer.cjs'];
  return spawnSync(process.execPath, check, { cwd: checkout, encoding: 'utf8' });
}

function reviewFor(head, reviewedHead) {
  return reviewFreshness({
    number: 42, reviewDecision: 'APPROVED', headRefOid: head,
    author: { login: 'author' }, baseRefName: 'main', files: [{ path: 'consumer.cjs' }],
  }, [{ state: 'APPROVED', user: { login: 'reviewer' }, commit_id: reviewedHead, submitted_at: '2026-01-01T00:00:00Z' }],
  true, [], 'acme/app');
}

for (const [first, later] of [[EPIC, EPIC_B], [EPIC_B, EPIC]]) {
  test(`later epic refreshes and requires checks and reviews on its new head after ${first}`, (t) => {
    const f = independentEpics(t);
    const old = f.git('rev-parse', `origin/${later}`);
    const oldCheck = checkCombined(f, old, later === EPIC);
    assert.equal(oldCheck.status, 0, oldCheck.stderr);
    const integration = land(f, first);
    const refreshed = refreshEpic(f, later);
    assert.equal(refreshed.status, 0, refreshed.stderr);
    const result = JSON.parse(refreshed.stdout);
    assert.equal(result.epic_before, old);
    assert.notEqual(result.epic_after, old);
    assert.equal(result.integration_oid, integration);
    f.git('merge-base', '--is-ancestor', integration, result.epic_after);
    assert.equal(f.git('ls-remote', 'origin', `refs/heads/${later}`).split('\t')[0], result.epic_after);
    assert.equal(reviewFor(result.epic_after, old).fresh, false);
    const checks = new Map([[old, oldCheck.status]]);
    assert.equal(checks.has(result.epic_after), false);
    const actual = checkCombined(f, result.epic_after);
    checks.set(result.epic_after, actual.status);
    assert.equal(checks.get(result.epic_after), 0, actual.stderr);
    assert.equal(reviewFor(result.epic_after, result.epic_after).fresh, true);
  });
}

test('a later epic stops at a real conflict and leaves its published head intact', (t) => {
  const f = independentEpics(t, 'conflict');
  const old = f.git('rev-parse', `origin/${EPIC_B}`);
  land(f, EPIC);
  const result = refreshEpic(f, EPIC_B);
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).conflicts, ['api.cjs']);
  assert.equal(f.git('ls-remote', 'origin', `refs/heads/${EPIC_B}`).split('\t')[0], old);
});

test('missing API fails the combined-head check while the other epic can land independently', (t) => {
  const f = independentEpics(t, 'missing');
  f.git('checkout', '-q', EPIC_B);
  const oldCheck = spawnSync(process.execPath, ['consumer.cjs'], { cwd: f.root, encoding: 'utf8' });
  assert.equal(oldCheck.status, 1);
  assert.match(oldCheck.stderr, /api\.missing is not a function/);
  f.git('checkout', '-q', EPIC);
  const independent = spawnSync(process.execPath, ['-e',
    "require('node:assert/strict').equal(require('./api.cjs').current(), 42)"], { cwd: f.root, encoding: 'utf8' });
  assert.equal(independent.status, 0, independent.stderr);
  f.git('checkout', '-q', 'main');
  const integration = land(f, EPIC);
  const result = refreshEpic(f, EPIC_B);
  assert.equal(result.status, 0, result.stderr);
  const head = JSON.parse(result.stdout).epic_after;
  f.git('merge-base', '--is-ancestor', integration, head);
  const failed = checkCombined(f, head);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /api\.missing is not a function/);
});

test('a rejected refresh push leaves the published and local epic heads intact', (t) => {
  const f = independentEpics(t);
  const prior = f.git('rev-parse', `refs/heads/${EPIC_B}`);
  land(f, EPIC);
  fs.writeFileSync(path.join(f.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = refreshEpic(f, EPIC_B);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /push to origin.*was rejected/);
  assert.equal(f.git('ls-remote', 'origin', `refs/heads/${EPIC_B}`).split('\t')[0], prior);
  assert.equal(f.git('rev-parse', `refs/heads/${EPIC_B}`), prior);
});

function aggregateReadyFixture(t, { legacy = false } = {}) {
  const f = epicFixture(t);
  const scripts = path.dirname(EPIC_SCRIPT);
  const graphDir = f.env.SHIPYARD_GRAPH_DIR;
  const repo = 'acme/app';
  const base = f.git('rev-parse', 'main');
  const refs = { main: base, [EPIC]: f.published };
  const effects = [];
  const member = { phase: 29, branch: 'ticket/T-29-01-aggregate', epic: EPIC, title: 'Aggregate work' };
  f.write('.planning/graph/tickets.json', JSON.stringify({
    epics: { 29: { phaseDir: '29-aggregate', branch: EPIC, repos: [null] } },
    tickets: { 'T-29-01': member },
  }));
  f.git('remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  const userInfo = os.userInfo;
  os.userInfo = () => ({ homedir: f.extra });
  t.after(() => { os.userInfo = userInfo; });
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { createGraphRunStore, createRepositoryEffectStore, PUBLICATION_HEAD_SCHEMA } = require(path.join(scripts, 'run-store.cjs'));
  const scope = bindEpic({ graphDir, phase: 29 });
  const controller = createRunController();
  let owner;
  if (legacy) {
    const { restart: { id } } = controller.requestRestart(scope, 'bind-legacy', {});
    owner = controller.takeRestart(scope, id, { quiescence: { transition: id }, ownerPid: process.pid });
    controller.prepareRestartPublication(scope, id, owner, { parks: {}, continuations: {}, observation: {},
      inventory: controller.restartInventory(scope, id) });
    const store = createGraphRunStore(graphDir);
    const anchor = { schema: PUBLICATION_HEAD_SCHEMA, version: 1, graph_dir: graphDir, metadata_digest: 'a'.repeat(64) };
    store.transact(state => { state.publication_head = anchor; });
    controller.recordRestartPublication(scope, id, anchor);
    owner = controller.finishRestart(scope, id, () => {}).binding;
  } else owner = controller.beginEpic(scope).binding;
  const source = (ref, slug = repo) => ({ ref, sha: refs[ref], repo: { full_name: slug } });
  const pull = (number, slug, body) => ({ number, state: 'open', draft: true, title: 'Aggregate', body,
    html_url: `https://github.com/${repo}/pull/${number}`, head: source(EPIC, slug), base: source('main') });
  const pulls = [pull(8, 'fork/app', '')];
  const { aggregatePr } = require(path.join(scripts, 'deliver-dispatch.cjs'));
  let unreadable = 0;
  const run = (action, { head = refs[EPIC], number = 77, move, blockUndo = false, readFailures = 0,
    applied = true, lostAck = false, verdict = true } = {}) => aggregatePr([
    action, ...(action === 'reconcile' ? [] : [EPIC]),
    '--graph-dir', graphDir, '--phase', '29', '--repo', repo, '--binding', owner.lease_id,
    ...(action === 'ready' ? ['--pr', String(number), '--head', head] : []),
  ], {
    cwd: f.root, env: { ...f.env, SHIPYARD_EPIC_BINDING: JSON.stringify(owner) },
    aggregateReview: args => verdict && args.live.headRefOid === refs[EPIC] && args.live.baseRefOid === refs.main,
    run(file, args) {
      if (file === 'git') {
        if (args[0] !== 'ls-remote') return f.git(...args);
        const ref = args.at(-1);
        return `${refs[ref.slice('refs/heads/'.length)]}\t${ref}`;
      }
      if (file === process.execPath && path.basename(args[0]) === 'pr-hygiene.cjs') return 'feat: aggregate';
      assert.equal(file, 'gh');
      const flag = name => args[args.indexOf(name) + 1];
      const endpoint = args.find(arg => arg.startsWith('repos/'));
      if (endpoint?.endsWith('/pulls')) return JSON.stringify([pulls]);
      if (endpoint?.includes('/pulls/')) {
        if (unreadable > 0) {
          unreadable--;
          throw new Error('pull request detail is temporarily unavailable');
        }
        return JSON.stringify(pulls.find(row => endpoint.endsWith('/' + row.number)));
      }
      if (endpoint?.includes('/compare/')) return JSON.stringify({ ahead_by: 1, base_commit: { sha: refs.main } });
      if (args[0] === 'pr' && args[1] === 'create') {
        pulls.push(pull(77, repo, fs.readFileSync(flag('--body-file'), 'utf8')));
        effects.push('create');
        return pulls.at(-1).html_url;
      }
      assert.deepEqual(args.slice(0, 3), ['pr', 'ready', '77']);
      const pr = pulls.find(row => row.number === 77);
      if (args.includes('--undo')) {
        effects.push('undo');
        if (blockUndo) throw new Error('draft restoration unavailable');
        pr.draft = true;
      } else {
        effects.push('ready');
        if (move) {
          refs[move] = 'b'.repeat(40);
          if (move === EPIC) pr.head = source(EPIC);
          else pr.base = source('main');
        }
        if (applied) pr.draft = false;
        unreadable = readFailures;
        if (lostAck) throw new Error('ready acknowledgement is unavailable');
      }
      return '';
    },
  });
  const claim = () => Object.values(createRepositoryEffectStore().read().intents)
    .find(intent => intent.operation.action === 'aggregate-ready');
  return { run, pulls, refs, effects, claim };
}

test('a verified upgraded legacy owner creates and readies its own aggregate alongside a same-name fork', async t => {
  const f = aggregateReadyFixture(t, { legacy: true });
  const fork = f.pulls[0];
  const repository = fork.head.repo;
  delete fork.head.repo;
  await assert.rejects(() => f.run('create'), { code: 'PR_UNVERIFIED' });
  assert.deepEqual(f.effects, []);
  fork.head.repo = repository;
  assert.equal((await f.run('create')).draft, true);
  await assert.rejects(() => f.run('ready', { number: 8 }), { code: 'PR_UNVERIFIED' });
  const aggregate = f.pulls.find(row => row.number === 77);
  f.pulls[0].body = aggregate.body;
  await assert.rejects(() => f.run('ready'), { code: 'PR_UNVERIFIED' });
  f.pulls[0].body = '';
  assert.equal((await f.run('ready')).state, 'ready');
  assert.deepEqual(f.effects, ['create', 'ready']);
  assert.equal(f.pulls[0].draft, true);
});

test('a transient readiness read adopts the original ready revision without compensation', async t => {
  const f = aggregateReadyFixture(t);
  await f.run('create');
  const result = await f.run('ready', { readFailures: 1 });
  assert.equal(result.state, 'ready');
  assert.equal(result.draft, false);
  assert.deepEqual(f.claim().settlement, {
    disposition: 'applied', evidence: { pr: 77, head: f.refs[EPIC], draft: false },
  });
  assert.equal((await f.run('ready')).state, 'ready');
  assert.deepEqual(f.effects, ['create', 'ready']);
});

for (const applied of [true, false]) test(`unavailable readiness keeps the exact intent pending until an unchanged ${applied ? 'ready PR' : 'draft'} is verified`, async t => {
  const f = aggregateReadyFixture(t);
  await f.run('create');
  await assert.rejects(() => f.run('ready', { applied, lostAck: true, readFailures: 2 }), { code: 'EFFECT_HELD' });
  const original = f.claim();
  assert.equal(original.status, 'linked');
  assert.equal(original.progress.ready, 'running');
  assert.equal(original.operation.details.head, f.refs[EPIC]);
  assert.equal(original.operation.details.baseOid, f.refs.main);
  assert.equal(original.settlement, undefined);
  assert.deepEqual(f.effects, ['create', 'ready']);
  const reconciled = await f.run('reconcile');
  assert.equal(reconciled.state, applied ? 'ready' : 'pending');
  assert.equal(reconciled.draft, !applied);
  assert.deepEqual(f.effects, ['create', 'ready']);
  if (!applied) {
    await assert.rejects(() => f.run('ready', { verdict: false }), { code: 'REVIEW_UNVERIFIED' });
    assert.equal(f.claim().status, 'linked');
    assert.deepEqual(f.effects, ['create', 'ready']);
  }
  assert.equal((await f.run('ready')).state, 'ready');
  assert.equal(f.claim().intent_id, original.intent_id);
  assert.deepEqual(f.claim().operation, original.operation);
  assert.equal(f.claim().settlement.disposition, 'applied');
  assert.deepEqual(f.effects, applied ? ['create', 'ready'] : ['create', 'ready', 'ready']);
});

for (const move of [EPIC, 'main']) test(`aggregate readiness restores draft after ${move} moves during submission`, async t => {
  const f = aggregateReadyFixture(t);
  await f.run('create');
  const result = await f.run('ready', { move });
  assert.equal(result.state, 'superseded');
  assert.equal(result.draft, true);
  assert.equal(f.claim().settlement.disposition, 'not_applied');
  assert.deepEqual(f.effects, ['create', 'ready', 'undo']);
  assert.equal((await f.run('ready')).state, 'ready');
  assert.deepEqual(f.effects, ['create', 'ready', 'undo', 'ready']);
});

test('unverified draft restoration durably blocks aggregate handoff', async t => {
  const f = aggregateReadyFixture(t);
  await f.run('create');
  await assert.rejects(() => f.run('ready', { move: EPIC, blockUndo: true }), { code: 'EFFECT_HELD' });
  assert.equal(f.claim().progress.ready, 'blocked');
  assert.equal(f.claim().status, 'linked');
  await assert.rejects(() => f.run('reconcile'), { code: 'EFFECT_HELD' });
  await assert.rejects(() => f.run('create'), { code: 'EFFECT_HELD' });
  assert.deepEqual(f.effects, ['create', 'ready', 'undo']);
});
