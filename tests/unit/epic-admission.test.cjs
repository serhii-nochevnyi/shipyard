'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createCapacityCoordinator } = require('../../plugins/delivery-pipeline/scripts/capacity-lease.cjs');
const { candidateRevisions } = require('../../plugins/delivery-pipeline/scripts/wait-events.cjs');
const { bindEpic, createRunController } = require('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
const { advanceDispatch, confirmSetup, prepare, reconcileAttempt, recordTracker, scopedFront, trackerChallenge } = require('../../plugins/delivery-pipeline/scripts/epic-admission.cjs');
const { transitionGitGuard } = require('../../plugins/delivery-pipeline/scripts/lock.cjs');
const { createGraphRunStore } = require('../../plugins/delivery-pipeline/scripts/run-store.cjs');

test('unrelated publications preserve a candidate revision while a change and revert advances it', () => {
  const initial = candidateRevisions(null, { A: 'a'.repeat(64), B: 'b'.repeat(64) });
  let current = initial;
  for (const digit of ['2', '3', '4']) current = candidateRevisions(current, { A: 'a'.repeat(64), B: digit.repeat(64) });
  assert.deepEqual(current.candidates.A, initial.candidates.A);
  assert.equal(current.reset_epoch, initial.reset_epoch);

  const changed = candidateRevisions(current, { A: '5'.repeat(64) });
  const reverted = candidateRevisions(changed, { A: 'a'.repeat(64), B: '4'.repeat(64) });
  assert.notEqual(reverted.candidates.A.revision, initial.candidates.A.revision);
  assert.notEqual(reverted.candidates.B.revision, current.candidates.B.revision);
  assert.notEqual(candidateRevisions(null, { A: 'a'.repeat(64) }).reset_epoch, reverted.reset_epoch);
});

test('shared attempt reservations survive heartbeat expiry and exclude other graphs from the last slot', t => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epic-capacity-'));
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));
  let now = 100;
  const scope = { storeDir, provider: 'openai', accountScope: 'shared', max: 1, now: () => now, ttlMs: 1 };
  const graphA = createCapacityCoordinator({ ...scope, projectId: 'graphA' });
  const graphB = createCapacityCoordinator({ ...scope, projectId: 'graphB' });
  assert.equal(graphA.reserveAttempt({ attempt: 'a', fingerprint: 'facts-a', role: 'executor' }).created, true);
  now += 1000;
  assert.deepEqual(graphB.reserveAttempt({ attempt: 'b', fingerprint: 'facts-b', role: 'executor' }),
    { admitted: false, reason: 'capacity-full', coverage: 'shared' });
  assert.deepEqual(graphB.reserveAttempt({ attempt: 'a', fingerprint: 'facts-a', role: 'executor' }),
    { admitted: false, reason: 'attempt-conflict', coverage: 'shared' });
  assert.deepEqual(graphB.hasAttempt('a', 'facts-a'),
    { reserved: false, reason: 'attempt-conflict', coverage: 'shared' });
  assert.deepEqual(graphB.releaseAttempt('a', 'facts-a'),
    { released: false, reason: 'attempt-conflict', coverage: 'shared' });
  assert.equal(graphB.acquire({ agent_id: 'a', role: 'executor' }).admitted, false);
  assert.equal(graphA.reserveAttempt({ attempt: 'a', fingerprint: 'facts-a', role: 'executor' }).created, false);
  assert.equal(graphA.snapshot().in_flight, 1);
  assert.equal(graphA.release('a').released, false);
  assert.equal(graphA.releaseAttempt('a', 'facts-a').released, true);
  assert.equal(graphB.reserveAttempt({ attempt: 'b', fingerprint: 'facts-b', role: 'executor' }).admitted, true);
});

test('independent graph processes racing the shared last slot produce one durable reservation', async t => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epic-capacity-race-'));
  t.after(() => fs.rmSync(storeDir, { recursive: true, force: true }));
  const modulePath = require.resolve('../../plugins/delivery-pipeline/scripts/capacity-lease.cjs');
  const program = [
    'const { createCapacityCoordinator } = require(process.argv[1]);',
    'const [storeDir, projectId] = process.argv.slice(2);',
    'const settings = { storeDir, projectId, provider: "openai", accountScope: "shared", max: 1 };',
    'process.stdin.on("end", () => {',
    '  const slot = createCapacityCoordinator(settings).reserveAttempt({ attempt: projectId, fingerprint: projectId, role: "successor" });',
    '  console.log(JSON.stringify(slot));',
    '});',
    'process.stdin.resume();',
    'console.log("ready");',
  ].join('\n');
  const contenders = ['graph-a', 'graph-b'].map(projectId => {
    const child = spawn(process.execPath, ['-e', program, modulePath, storeDir, projectId]);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    const ready = once(child.stdout, 'data');
    const outcome = once(child, 'close').then(([status]) => {
      assert.equal(status, 0, output);
      return JSON.parse(output.trim().split('\n').at(-1));
    });
    return { child, ready, outcome };
  });
  await Promise.all(contenders.map(contender => contender.ready));
  for (const { child } of contenders) child.stdin.end();
  const outcomes = await Promise.all(contenders.map(contender => contender.outcome));
  assert.equal(outcomes.filter(outcome => outcome.admitted && outcome.created).length, 1);
  assert.equal(outcomes.filter(outcome => !outcome.admitted && outcome.reason === 'capacity-full').length, 1);
  const scope = { storeDir, projectId: 'observer', provider: 'openai', accountScope: 'shared', max: 1 };
  assert.equal(createCapacityCoordinator(scope).snapshot().in_flight, 1);
});

test('the production publisher preserves one A claim across B publishes and fences interrupted A lineage', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-publication-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Shipyard Unit Tests');
  git('config', 'user.email', 'unit-tests@shipyard.invalid');
  git('config', 'commit.gpgsign', 'false');
  const graphDir = path.join(root, '.planning', 'graph');
  const foreign = path.join(root, 'foreign');
  const graphFile = path.join(graphDir, 'tickets.json');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  git('init', '-q', '-b', 'main', foreign);
  git('-C', foreign, 'remote', 'add', 'origin', 'https://github.com/acme/foreign.git');
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
    pipeline: { integration_mode: 'epic-stacked', jira_todo_statuses: 'To Do', max_concurrent_agents: 1,
      repos: { 'acme/foreign': foreign } },
  }));
  const row = (phase, side) => ({
    phase, title: side, branch: 'ticket/' + side, epic: 'epic/' + side, pr_base: 'epic/' + side,
    depends_on: [], files: [side + '.txt'], plan: '.planning/' + side + '.md', jira: 'DEMO-' + phase,
  });
  const graph = {
    tickets: { 'T-01-01': row('1', 'a'), 'T-01-02': {
      ...row('1', 'a'), branch: 'ticket/foreign', repo: 'acme/foreign',
    }, 'T-02-01': row('2', 'b') },
    epics: { 1: { branch: 'epic/a', base: 'main', repos: [null, 'acme/foreign'] },
      2: { branch: 'epic/b', base: 'main', repos: [null] } },
  };
  fs.writeFileSync(graphFile, JSON.stringify(graph));
  fs.writeFileSync(path.join(root, '.planning', 'a.md'), 'A plan\n');
  fs.writeFileSync(path.join(root, '.planning', 'b.md'), 'B plan\n');
  git('add', '.planning');
  git('commit', '-qm', 'seed planning sources');
  const pinned = git('rev-parse', 'HEAD');
  const origin = path.join(root, 'origin.git');
  const worktrees = path.join(root, 'worktrees');
  git('init', '--bare', '-q', origin);
  git('remote', 'add', 'origin', origin);
  git('branch', 'epic/a', pinned);
  git('branch', 'epic/b', pinned);
  git('push', '-q', 'origin', 'main', 'epic/a', 'epic/b');
  git('remote', 'set-url', 'origin', 'git@github.com:acme/demo.git');
  const preload = path.join(root, 'authority-home.cjs');
  const ssh = path.join(root, 'offline-ssh');
  fs.writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$T5507_TEST_ORIGIN"\n', { mode: 0o755 });
  fs.writeFileSync(preload, "require('node:os').userInfo = () => ({ homedir: " + JSON.stringify(root) + " });\n");
  fs.writeFileSync(path.join(root, 'bin', 'gh'), [
    '#!/bin/sh',
    'case "$1 $2" in',
    '  "pr list"|"pr view") printf "[]";;',
    '  "repo view") case "$*" in *--jq*) printf "main\\n";; *) printf \'{"owner":{"login":"acme"},"name":"demo"}\';; esac;;',
    '  api*branches) printf "main\\t%s\\nepic/a\\t%s\\nepic/b\\t%s\\n" "$BASE_OID" "$BASE_OID" "$BASE_OID";;',
    '  api*compare*) printf "1\\n";;',
    '  *) printf "[]";;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  const controller = createRunController({ leaseTtlMs: 120_000 });
  const a = controller.beginEpic(bindEpic({ graphDir, phase: 1 }));
  controller.beginEpic(bindEpic({ graphDir, phase: 2 }));
  assert.equal(transitionGitGuard(root, facts => ({
    ...facts, intakeClosed: true, inventoryComplete: true, processes: [],
  })).mode, 'active');
  const env = {
    ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
    NODE_OPTIONS: '--require=' + preload, SHIPYARD_EPIC_BINDING: JSON.stringify(a.binding),
    GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh', T5507_TEST_ORIGIN: origin,
    BASE_OID: pinned, SHIPYARD_WORKTREE_ROOT: worktrees, SHIPYARD_CAPACITY_STORE: path.join(root, 'capacity'),
    SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test',
  };
  const script = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/state-sync.cjs');
  function publish(extra = {}) {
    return spawnSync(process.execPath, [script, '--graph', graphDir], {
      cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 15_000,
    });
  }
  const first = publish();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes(`--graph '${graphDir}' --phase 1 --binding`), first.stdout);
  assert.ok(first.stdout.includes(`from '${foreign}' run '${path.resolve(__dirname,
    '../../plugins/delivery-pipeline/scripts/epic-branch.sh')}' pr 'epic/a' 'main'`), first.stdout);
  assert.ok(first.stdout.includes("--repo 'acme/foreign'"), first.stdout);
  assert.ok(!first.stdout.includes('epic-branch.sh pr epic/a'));
  const ticket = 'T-01-01';
  const challenge = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env });
  for (const change of ['B2', 'B3', 'B4']) {
    fs.writeFileSync(path.join(root, '.planning', 'b.md'), change);
    const result = publish();
    assert.equal(result.status, 0, result.stderr);
  }
  const response = { graphDir, ticket, claim: challenge.claim, challenge: challenge.challenge, status: 'To Do', assignee: 'none' };
  assert.equal(recordTracker(response, { env }).eligible, true);
  assert.throws(() => recordTracker(response, { env }), { code: 'TRACKER_STALE' });
  const claim = { graphDir, ticket, claim: challenge.claim, runtime: 'codex' };
  const capacityScope = { storeDir: env.SHIPYARD_CAPACITY_STORE, provider: 'openai', accountScope: 'test', max: 1 };
  const neighbor = createCapacityCoordinator({ ...capacityScope, projectId: 'neighbor' });
  const otherSlot = { attempt: 'neighbor-attempt', fingerprint: 'neighbor-fingerprint', role: 'successor' };
  assert.equal(neighbor.reserveAttempt(otherSlot).created, true);
  await assert.rejects(() => prepare(claim, { env }), { code: 'CAPACITY_HELD' });
  assert.equal(neighbor.releaseAttempt(otherSlot.attempt, otherSlot.fingerprint).released, true);
  const prepared = await prepare(claim, { env });
  assert.equal(prepared.claim, challenge.claim);
  assert.equal(prepared.base.oid, pinned);
  assert.equal(prepared.status, 'setup');
  assert.equal(git('-C', prepared.worktree, 'rev-parse', 'HEAD'), pinned);
  assert.ok(!scopedFront({ graphDir }, { env }).tracker_candidates.includes(ticket));
  assert.throws(() => reconcileAttempt(claim, { env }), { code: 'RECONCILE_REQUIRED' });
  assert.equal(reconcileAttempt(claim, { env, observeReceipt: () => ({
    attempt: challenge.claim, quiescent: true, disposition: 'applied', receipt_digest: 'f'.repeat(64),
  }) }).status, 'settled');
  const capacity = createCapacityCoordinator({ ...capacityScope, projectId: graphDir });
  const observeTracker = (attempt, challenge, assignee, options = { env }) =>
    recordTracker({ ...attempt, challenge: challenge.challenge, status: 'To Do', assignee }, options);
  for (const startingDispatch of [false, true]) {
    const fresh = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env });
    const attempt = { ...claim, claim: fresh.claim };
    assert.equal(observeTracker(attempt, fresh, 'none').eligible, true);
    await prepare(attempt, { env });
    const [slot] = capacity.snapshot().leases;
    assert.equal(slot.lease_id, fresh.claim);
    assert.equal(neighbor.reserveAttempt(otherSlot).reason, 'capacity-full');
    const setup = trackerChallenge({ ...attempt, stage: 'setup' }, { env });
    assert.equal(observeTracker(attempt, setup, 'none').eligible, true);
    assert.equal(confirmSetup(attempt, { env }).status, 'prepared');
    let options = { env };
    let native = trackerChallenge({ ...attempt, stage: 'native' }, options);
    if (startingDispatch) {
      assert.equal(observeTracker(attempt, native, 'none').eligible, true);
      advanceDispatch({ ...attempt, dispatchId: 'interrupted-spawn' }, options);
      const retryAt = native.expires_at;
      options = { env, now: () => retryAt };
      native = trackerChallenge({ ...attempt, stage: 'native' }, options);
    }
    assert.equal(observeTracker(attempt, native, 'assigned', options).eligible, false);
    if (startingDispatch) {
      assert.throws(() => reconcileAttempt(attempt, options), { code: 'RECONCILE_REQUIRED' });
      assert.equal(capacity.hasAttempt(fresh.claim, slot.attempt_fingerprint).reserved, true);
      assert.equal(neighbor.reserveAttempt(otherSlot).reason, 'capacity-full');
      reconcileAttempt(attempt, { ...options, observeReceipt: () => ({
        attempt: fresh.claim, quiescent: true, disposition: 'not_applied', receipt_digest: 'd'.repeat(64),
      }) });
    } else {
      assert.equal(reconcileAttempt(attempt, options).status, 'settled');
      const settled = controller.readEffect(a.binding, fresh.claim);
      assert.deepEqual(settled.claim.settlement, { disposition: 'not_applied',
        evidence: { no_dispatch_journal: true, preparation_quiescent: true } });
      assert.equal(capacity.hasAttempt(fresh.claim, slot.attempt_fingerprint).reserved, false);
      assert.equal(neighbor.reserveAttempt(otherSlot).created, true);
      assert.equal(reconcileAttempt(attempt, options).status, 'settled');
      assert.equal(neighbor.hasAttempt(otherSlot.attempt, otherSlot.fingerprint).reserved, true);
      assert.equal(neighbor.releaseAttempt(otherSlot.attempt, otherSlot.fingerprint).released, true);
    }
  }
  const effects = path.join(root, '.local', 'state', 'shipyard', 'delivery-effects', 'effects.json');
  const graphRuns = path.join(graphDir, 'runs', 'runs.json');
  for (const cut of [effects, graphRuns]) {
    const fresh = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env });
    const attempt = { ...claim, claim: fresh.claim };
    assert.equal(recordTracker({ ...response, claim: fresh.claim, challenge: fresh.challenge }, { env }).eligible, true);
    const rename = fs.renameSync;
    const failure = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === cut) {
        const proposed = JSON.parse(fs.readFileSync(from, 'utf8'));
        const acquiring = cut === effects ? Object.values(proposed.intents).some(row => row.intent_id === fresh.claim)
          : Object.values(proposed.epics).some(row =>
            row.checkpoint.recovery.admission?.attempts[fresh.claim]?.status === 'claimed');
        if (acquiring) throw Object.assign(new Error('interrupted claim write'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    try { await assert.rejects(() => prepare(attempt, { env }), { code: 'EIO' }); }
    finally { failure.mock.restore(); }
    assert.equal(capacity.snapshot().leases.find(lease => lease.lease_id === fresh.claim)?.project_id, graphDir);
    assert.throws(() => trackerChallenge({ ticket, stage: 'claim', graphDir }, { env }), { code: 'RECONCILE_REQUIRED' });
    if (cut === graphRuns) {
      assert.throws(() => reconcileAttempt(attempt, { env }), { code: 'RECONCILE_REQUIRED' });
      assert.equal(reconcileAttempt(attempt, { env, observeReceipt(before) {
        assert.equal(before.local, null);
        assert.equal(before.shared.intent_id, fresh.claim);
        return { attempt: fresh.claim, quiescent: true, disposition: 'not_applied', receipt_digest: 'e'.repeat(64) };
      } }).status, 'settled');
    } else {
      assert.equal(reconcileAttempt(attempt, { env }).status, 'settled');
    }
    assert.equal(capacity.snapshot().in_flight, 0);
  }
  const interrupted = publish({ SHIPYARD_STATE_SYNC_FAIL_AFTER: 'anchor' });
  assert.notEqual(interrupted.status, 0);
  assert.throws(() => trackerChallenge({ ticket, stage: 'claim', graphDir }, { env }), { code: 'RESYNC_REQUIRED' });
  const recovered = publish();
  assert.equal(recovered.status, 0, recovered.stderr);
  const pending = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env });
  assert.notEqual(pending.claim, challenge.claim);
  assert.throws(() => recordTracker({ ...response, claim: pending.claim, challenge: pending.challenge },
    { env, now: () => pending.expires_at }), { code: 'TRACKER_STALE' });
  for (const change of ['modified A', 'A plan\n']) {
    fs.writeFileSync(path.join(root, '.planning', 'a.md'), change);
    const result = publish();
    assert.equal(result.status, 0, result.stderr);
  }
  assert.throws(() => recordTracker({ ...response, claim: pending.claim, challenge: pending.challenge }, { env }),
    { code: 'TRACKER_STALE' });
});

for (const crash of [null, 'worktree moved', 'branch archived']) {
  test('a retired stale attempt is archived and re-cut on the moved epic' + (crash ? ' after a crash with the ' + crash : ''), async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-retire-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(os, 'userInfo', () => ({ homedir: root }));
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    for (const [key, value] of [['user.name', 'Shipyard Unit Tests'], ['user.email', 'unit-tests@shipyard.invalid'],
      ['commit.gpgsign', 'false']]) git('config', key, value);
    const graphDir = path.join(root, '.planning', 'graph');
    fs.mkdirSync(graphDir, { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
      git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
      pipeline: { integration_mode: 'epic-stacked', max_concurrent_agents: 1 },
    }));
    const ticket = 'T-01-01';
    fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({
      tickets: { [ticket]: { phase: '1', title: 'a', branch: 'ticket/a', epic: 'epic/a', pr_base: 'epic/a',
        depends_on: [], files: ['a.txt'], plan: '.planning/a.md' } },
      epics: { 1: { branch: 'epic/a', base: 'main', repos: [null] } },
    }));
    fs.writeFileSync(path.join(root, '.planning', 'a.md'), 'A plan\n');
    git('add', '.planning');
    git('commit', '-qm', 'seed planning sources');
    const pinned = git('rev-parse', 'HEAD');
    const origin = path.join(root, 'origin.git');
    const worktrees = path.join(root, 'worktrees');
    git('init', '--bare', '-q', origin);
    git('remote', 'add', 'origin', origin);
    git('branch', 'epic/a', pinned);
    git('push', '-q', 'origin', 'main', 'epic/a');
    git('remote', 'set-url', 'origin', 'git@github.com:acme/demo.git');
    const preload = path.join(root, 'authority-home.cjs');
    const ssh = path.join(root, 'offline-ssh');
    fs.writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$T5507_TEST_ORIGIN"\n', { mode: 0o755 });
    fs.writeFileSync(preload, "require('node:os').userInfo = () => ({ homedir: " + JSON.stringify(root) + " });\n");
    fs.writeFileSync(path.join(root, 'bin', 'gh'), [
      '#!/bin/sh',
      'case "$1 $2" in',
      '  "pr list"|"pr view") printf "[]";;',
      '  "repo view") case "$*" in *--jq*) printf "main\\n";; *) printf \'{"owner":{"login":"acme"},"name":"demo"}\';; esac;;',
      '  api*branches) printf "main\\t%s\\nepic/a\\t%s\\n" "$MAIN_OID" "$EPIC_OID";;',
      '  api*compare*) printf "1\\n";;',
      '  *) printf "[]";;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 });
    const controller = createRunController({ leaseTtlMs: 120_000 });
    const { binding } = controller.beginEpic(bindEpic({ graphDir, phase: 1 }));
    assert.equal(transitionGitGuard(root, facts => ({
      ...facts, intakeClosed: true, inventoryComplete: true, processes: [],
    })).mode, 'active');
    const env = {
      ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
      NODE_OPTIONS: '--require=' + preload, SHIPYARD_EPIC_BINDING: JSON.stringify(binding),
      GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh', T5507_TEST_ORIGIN: origin, MAIN_OID: pinned, EPIC_OID: pinned,
      SHIPYARD_WORKTREE_ROOT: worktrees, SHIPYARD_CAPACITY_STORE: path.join(root, 'capacity'),
      SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test',
    };
    const script = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/state-sync.cjs');
    const publish = () => {
      const result = spawnSync(process.execPath, [script, '--graph', graphDir], { cwd: root, env, encoding: 'utf8', timeout: 15_000 });
      assert.equal(result.status, 0, result.stderr);
    };
    const options = { env, ensureDependencies() {} };
    const launch = async () => {
      const { claim } = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env });
      return { claim, prepared: await prepare({ graphDir, ticket, claim, runtime: 'codex' }, options) };
    };
    publish();
    const stale = await launch();
    assert.equal(stale.prepared.base.oid, pinned);
    const worktree = stale.prepared.worktree;
    const request = { graphDir, ticket, claim: stale.claim, runtime: 'codex' };
    trackerChallenge({ ...request, stage: 'setup' }, { env });
    confirmSetup(request, { env });
    trackerChallenge({ ...request, stage: 'native' }, { env });
    advanceDispatch({ ...request, dispatchId: 'dd-' + stale.claim.slice('successor-'.length) }, { env });
    advanceDispatch({ ...request, dispatchId: 'dd-' + stale.claim.slice('successor-'.length), pid: process.pid }, { env });
    assert.equal(reconcileAttempt(request, { env, observeReceipt: () => ({
      attempt: stale.claim, quiescent: true, disposition: 'applied', receipt_digest: 'f'.repeat(64),
    }) }).status, 'settled');
    createGraphRunStore(graphDir).transact(facts => {
      const record = Object.values(facts.epics).find(epic => epic.checkpoint.recovery.admission?.attempts[stale.claim]);
      record.checkpoint.recovery.admission.attempts[stale.claim].native_dispatch = {
        spawn_started: true, quiescent: true, receipt_digest: 'f'.repeat(64), result_digest: 'a'.repeat(64),
      };
    });
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'executor work\n');
    execFileSync('git', ['-C', worktree, 'add', 'a.txt']);
    execFileSync('git', ['-C', worktree, 'commit', '-qm', 'executor result']);
    const head = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(path.join(worktree, '.shipyard-role-artifacts', 'dd-x'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.shipyard-role-artifacts', 'dd-x', 'manifest.json'), '{}\n');
    fs.writeFileSync(path.join(worktree, '.shipyard-pr-body.md'), 'Ticket: T-01-01\n');

    const moved = git('commit-tree', pinned + '^{tree}', '-p', pinned, '-m', 'sibling ticket landed');
    git('push', '-q', origin, moved + ':refs/heads/epic/a');
    git('update-ref', 'refs/remotes/origin/epic/a', moved);
    env.EPIC_OID = moved;
    publish();
    assert.ok(!scopedFront({ graphDir }, { env }).candidates.includes(ticket));
    assert.throws(() => trackerChallenge({ ticket, stage: 'claim', graphDir }, { env }), { code: 'PUBLICATION_REQUIRED' });

    const archive = 'archive/' + ticket + '-stale-' + head.slice(0, 12);
    const archived = path.join(worktrees, ticket + '.stale-' + head.slice(0, 12));
    controller.updateEpic(binding, checkpoint => {
      checkpoint.recovery.retired_attempts = { [stale.claim]: { ticket, branch: 'refs/heads/ticket/a', worktree, head, archive,
        epoch: binding.epoch, sealed_base: { base: 'epic/a', oid: pinned }, live_base: { base: 'epic/a', oid: moved } } };
    });
    assert.ok(scopedFront({ graphDir }, { env }).candidates.includes(ticket));

    fs.writeFileSync(path.join(worktree, 'notes.txt'), 'unsaved\n');
    const refused = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env }).claim;
    await assert.rejects(() => prepare({ graphDir, ticket, claim: refused, runtime: 'codex' }, options),
      { code: 'WORKTREE_PROOF_REQUIRED' });
    assert.equal(reconcileAttempt({ graphDir, ticket, claim: refused }, { env }).status, 'settled');
    assert.equal(execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head);
    assert.throws(() => git('rev-parse', '--verify', '-q', 'refs/heads/' + archive));
    fs.rmSync(path.join(worktree, 'notes.txt'));
    if (crash) git('worktree', 'move', worktree, archived);
    if (crash === 'branch archived') git('branch', '-m', 'ticket/a', archive);

    const fresh = await launch();
    assert.notEqual(fresh.claim, stale.claim);
    assert.equal(fresh.prepared.worktree, worktree);
    assert.equal(fresh.prepared.base.oid, moved);
    assert.equal(execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), moved);
    assert.equal(git('rev-parse', 'refs/heads/ticket/a'), moved);
    assert.equal(git('rev-parse', 'refs/heads/' + archive), head);
    assert.equal(execFileSync('git', ['-C', archived, 'symbolic-ref', 'HEAD'], { encoding: 'utf8' }).trim(), 'refs/heads/' + archive);
    assert.equal(fs.readFileSync(path.join(archived, '.shipyard-pr-body.md'), 'utf8'), 'Ticket: T-01-01\n');
    assert.equal(fs.readFileSync(path.join(archived, 'a.txt'), 'utf8'), 'executor work\n');
  });
}

const hintScript = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/epic-branch.sh');
const quotedHintScript = `'${hintScript}'`;

function hintFixture(t, { protect, missingRepo = false }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-hint-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Shipyard Unit Tests'], ['user.email', 'unit-tests@shipyard.invalid'],
    ['commit.gpgsign', 'false']]) git('config', key, value);
  const graphDir = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
    pipeline: { integration_mode: 'epic-stacked', max_concurrent_agents: 1,
      ...(missingRepo && { repos: { 'acme/missing': path.join(root, 'absent') } }) },
  }));
  const row = { phase: '1', title: 'a', branch: 'ticket/a', epic: 'epic/a', pr_base: 'epic/a',
    depends_on: [], files: ['a.txt'], plan: '.planning/a.md' };
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({
    tickets: { 'T-01-01': row, ...(missingRepo && { 'T-01-02': { ...row, branch: 'ticket/b', repo: 'acme/missing' } }) },
    epics: { 1: { branch: 'epic/a', base: 'main', repos: missingRepo ? [null, 'acme/missing'] : [null] } },
  }));
  fs.writeFileSync(path.join(root, '.planning', 'a.md'), 'A plan\n');
  git('add', '.planning');
  git('commit', '-qm', 'seed planning sources');
  const base = git('rev-parse', 'HEAD');
  const head = git('commit-tree', base + '^{tree}', '-p', base, '-m', 'ticket work');
  git('branch', 'epic/a', head);
  const origin = path.join(root, 'origin.git');
  git('init', '--bare', '-q', origin);
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main', 'epic/a');
  git('remote', 'set-url', 'origin', 'git@github.com:acme/demo.git');
  const preload = path.join(root, 'authority-home.cjs');
  const ssh = path.join(root, 'offline-ssh');
  const store = path.join(root, 'pull.json');
  fs.writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$T5507_TEST_ORIGIN"\n', { mode: 0o755 });
  fs.writeFileSync(preload, "require('node:os').userInfo = () => ({ homedir: " + JSON.stringify(root) + " });\n");
  fs.writeFileSync(path.join(root, 'bin', 'gh'), [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    'const argv = process.argv.slice(2);',
    "const line = argv.join(' ');",
    `const store = ${JSON.stringify(store)}, base = ${JSON.stringify(base)}, head = ${JSON.stringify(head)};`,
    "const pull = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : null;",
    'const flag = name => argv[argv.indexOf(name) + 1];',
    "const out = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));",
    "const repo = { full_name: 'acme/demo' };",
    "const live = () => ({ number: 7, state: 'open', draft: true, merged_at: null, merge_commit_sha: null,",
    "  title: pull.title, body: pull.body, html_url: 'https://github.com/acme/demo/pull/7',",
    "  head: { ref: 'epic/a', sha: head, repo }, base: { ref: 'main', sha: base, repo } });",
    "if (line.startsWith('pr create')) {",
    "  fs.writeFileSync(store, JSON.stringify({ title: flag('--title'), body: fs.readFileSync(flag('--body-file'), 'utf8') }));",
    "  out('https://github.com/acme/demo/pull/7\\n');",
    "} else if (line.startsWith('repo view')) out(line.includes('--jq') ? 'main\\n' : { owner: { login: 'acme' }, name: 'demo' });",
    "else if (/^api \\S+\\/branches /.test(line)) out('main\\t' + base + '\\nepic/a\\t' + head + '\\n');",
    "else if (line.includes('/compare/')) out(line.includes('--jq') ? '1\\n' : { ahead_by: 1, base_commit: { sha: base } });",
    "else if (line.startsWith('api --method GET')) out(pull ? [live()] : []);",
    "else if (line.startsWith('api repos/acme/demo/pulls/7')) out(live());",
    "else out('[]');",
    '',
  ].join('\n'), { mode: 0o755 });
  const env = {
    ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
    NODE_OPTIONS: '--require=' + preload, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh', T5507_TEST_ORIGIN: origin,
    SHIPYARD_WORKTREE_ROOT: path.join(root, 'worktrees'), SHIPYARD_CAPACITY_STORE: path.join(root, 'capacity'),
    SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test',
  };
  for (const key of ['SHIPYARD_EPIC_BINDING', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  if (protect) {
    const { binding } = createRunController({ leaseTtlMs: 120_000 }).beginEpic(bindEpic({ graphDir, phase: 1 }));
    assert.equal(transitionGitGuard(root, facts => ({
      ...facts, intakeClosed: true, inventoryComplete: true, processes: [],
    })).mode, 'active');
    env.SHIPYARD_EPIC_BINDING = JSON.stringify(binding);
  }
  const script = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/state-sync.cjs');
  const publish = (overrides = {}) => {
    const result = spawnSync(process.execPath, [script, '--graph', graphDir],
      { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const runPrinted = stdout => {
    const printed = /no PR into main — .*?from (.+?) run (.+)$/m.exec(stdout);
    assert.ok(printed, stdout);
    return spawnSync('bash', ['-c', `cd ${printed[1]} && ${printed[2]}`], { env, encoding: 'utf8', timeout: 60_000 });
  };
  return { root, graphDir, env, store, publish, runPrinted };
}

for (const protect of [false, true]) {
  test(`the printed epic PR command of ${protect ? 'a protected' : 'an unprotected'} phase runs unchanged`, t => {
    const fixture = hintFixture(t, { protect });
    const stdout = fixture.publish();
    const line = stdout.split('\n').find(text => text.includes('but no PR into'));
    assert.ok(line.includes(`from '${fixture.root}' run ${quotedHintScript} pr 'epic/a' 'main' --graph '${fixture.graphDir}' --phase 1`), line);
    assert.equal(line.includes('--binding "${SHIPYARD_EPIC_BINDING:?current epic owner binding required}"'), protect, line);
    for (const attempt of ['creates', 'returns']) {
      const result = fixture.runPrinted(stdout);
      assert.equal(result.status, 0, attempt + ': ' + result.stderr);
      assert.match(result.stdout, /\b7\b/);
    }
    assert.ok(fs.existsSync(fixture.store));
  });
}

test('a protected phase synced without its owner never prints the unprotected command', t => {
  const fixture = hintFixture(t, { protect: true });
  const stdout = fixture.publish({ SHIPYARD_EPIC_BINDING: '' });
  const line = stdout.split('\n').find(text => text.includes('but no PR into'));
  assert.ok(line.includes('recover the current epic owner'), line);
  assert.ok(!line.includes('epic-branch.sh'), line);
});

test('an unknown sibling checkout is named instead of printing an incomplete command', t => {
  const fixture = hintFixture(t, { protect: false, missingRepo: true });
  const stdout = fixture.publish();
  const line = stdout.split('\n').find(text => text.includes('[acme/missing]') && text.includes('but no PR into'));
  assert.ok(line.includes('a local checkout of acme/missing'), stdout);
  assert.ok(!line.includes('epic-branch.sh'), line);
});

function retryLedgerFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-comment-retry-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Shipyard Unit Tests'], ['user.email', 'unit-tests@shipyard.invalid'],
    ['commit.gpgsign', 'false']]) git('config', key, value);
  git('remote', 'add', 'origin', 'git@github.com:acme/demo.git');
  const graphDir = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
    pipeline: { integration_mode: 'epic-stacked', max_concurrent_agents: 1 },
  }));
  fs.writeFileSync(path.join(root, '.planning', 'a.md'), 'A plan\n');
  fs.writeFileSync(path.join(root, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'seed');
  const head = git('rev-parse', 'HEAD');
  const ticket = 'T-01-01';
  const tickets = { [ticket]: { phase: '1', title: 'A', branch: 'ticket/a', epic: 'epic/a', pr_base: 'epic/a',
    depends_on: [], files: ['a.txt'], plan: '.planning/a.md' } };
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({ tickets }));
  const controller = createRunController({ leaseTtlMs: 120_000 });
  const { binding } = controller.beginEpic(bindEpic({ graphDir, phase: 1 }));
  transitionGitGuard(root, facts => ({ ...facts, intakeClosed: true, inventoryComplete: true, processes: [] }));

  const script = name => require('../../plugins/delivery-pipeline/scripts/' + name + '.cjs');
  const { publicationHead, digest, SCHEMA_VERSION } = script('wait-events');
  const { config } = script('pipeline-config').loadConfig(root);
  const row = tickets[ticket];
  const state = { [ticket]: { status: 'pending', branch: row.branch, base: 'epic/a', base_oid: head, ready: true,
    dependency_epoch: binding.epoch, dependency_mode: 'independent',
    dependency_digest: script('run-store').digest([row.branch, row.epic, null, row.depends_on, undefined]) } };
  const observation = { scheduling: { admission_policy: script('epic-admission').policyFingerprint(config),
    maxConcurrentAgents: 1, autoMerge: false }, tickets: { [ticket]: { status: 'pending', pr: null, head: null } } };
  const projected = script('phase-dependencies').projectPhaseDependencies(tickets,
    new Set([{ identity: { phase: 1 }, membership: [ticket], owner: { epoch: binding.epoch } }])).tickets;
  observation.admission = candidateRevisions(null, script('epic-admission').candidateDigests({
    graphDir, tickets: projected, state, observation, ids: [ticket] }));
  const board = JSON.stringify(state);
  const front = JSON.stringify({ actionable: {}, waiting: {} });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(graphDir, 'delivery-state.json'), board);
  fs.writeFileSync(path.join(graphDir, 'delivery-front.json'), front);
  fs.writeFileSync(path.join(graphDir, 'delivery-state-meta.json'), JSON.stringify({
    schema_version: SCHEMA_VERSION, generation: 1, observed_at: at, generated_at: at,
    observation_generation: 1, observation_projection: observation,
    binding: { schema_version: SCHEMA_VERSION, state_digest: digest(board), front_digest: digest(front),
      observation_digest: digest(observation), observation_generation: 1 },
  }));
  const store = createGraphRunStore(graphDir);
  store.transact(facts => { facts.publication_head = publicationHead(graphDir); });

  const env = { ...process.env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding) };
  const key = script('run-store').epicKey(binding);
  const attempts = () => store.read().epics[key].checkpoint.recovery.admission.attempts;
  return {
    attempts,
    claim() {
      const { claim } = trackerChallenge({ ticket, stage: 'claim', graphDir }, { env });
      return attempts()[claim];
    },
    settle(attempt, fields = {}) {
      store.transact(facts => {
        Object.assign(facts.epics[key].checkpoint.recovery.admission.attempts[attempt], { status: 'settled', ...fields });
      });
    },
  };
}

const commentFinding = { findings: [{ path: 'a.txt', line: 1, text: '// narrate' }], head: 'a'.repeat(40), tree: 'b'.repeat(40) };

test('a settled comment finding is carried by exactly one next successor of the same ticket and plan', t => {
  const f = retryLedgerFixture(t);
  const first = f.claim();
  assert.equal(first.comment_retry, undefined);
  f.settle(first.attempt, { comment_finding: commentFinding });

  const retry = f.claim();
  assert.notEqual(retry.attempt, first.attempt);
  assert.deepEqual(retry.comment_retry, { previous: first.attempt, ...commentFinding });
  assert.throws(() => f.claim(), { code: 'TRACKER_PENDING' });
  assert.equal(Object.keys(f.attempts()).length, 2, 'a pending retry claim is not duplicated');
  f.settle(retry.attempt);

  const after = f.claim();
  assert.equal(after.comment_retry, undefined, 'the subject already used its one retry');
  assert.equal(Object.values(f.attempts()).filter(entry => entry.comment_retry).length, 1);
});

test('the comment retry of a successor is counted across epochs and only for its own plan', t => {
  const f = retryLedgerFixture(t);
  const first = f.claim();
  f.settle(first.attempt, { comment_finding: commentFinding, plan: 'another-plan' });
  const second = f.claim();
  assert.equal(second.comment_retry, undefined, 'a finding of another PLAN is not carried');

  f.settle(second.attempt, { comment_finding: commentFinding, epoch: second.epoch + 7 });
  const retry = f.claim();
  assert.deepEqual(retry.comment_retry, { previous: second.attempt, ...commentFinding }, 'an earlier epoch still counts');

  f.settle(retry.attempt, { epoch: retry.epoch + 7 });
  assert.equal(f.claim().comment_retry, undefined, 'a retry used in another epoch is still used');
});
