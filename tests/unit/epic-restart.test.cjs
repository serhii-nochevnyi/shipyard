'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const scripts = '../../plugins/delivery-pipeline/scripts/';
const { bindEpic, bindEffectTarget, createRunController, digest, effectProcessPresent, reviewRequestIntent } =
  require(scripts + 'run-controller.cjs');
const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey } = require(scripts + 'run-store.cjs');
const { createRestart, rolloutProof, readEnrolledEvidence, decodeTrackerIssue, coordinatorView } = require(scripts + 'epic-restart.cjs');
const { gitGuardStatus, transitionGitGuard } = require(scripts + 'lock.cjs');
const { authenticateEpicBinding, authenticateEpicObserver, dependencyDigest, readEpicView } = require(scripts + 'front.cjs');
const { projectPhaseDependencies } = require(scripts + 'phase-dependencies.cjs');
const { arm } = require(scripts + 'stop-gate-arm.cjs');
const publication = require(scripts + 'wait-events.cjs');

function fixture(t, tracked = true) {
  const area = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'shipyard-epic-restart-'));
  const gitSettings = {
    GIT_CONFIG_GLOBAL: path.join(area, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_ALLOW_PROTOCOL: undefined,
  };
  const previous = Object.entries(gitSettings).map(([key, value]) => {
    const original = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    return [key, original];
  });
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(area, { recursive: true, force: true });
  });
  t.mock.method(os, 'userInfo', () => ({ homedir: area }));
  const root = path.join(area, 'project');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '--initial-branch=main', '--object-format=sha1', '--template=');
  const origin = path.join(area, 'origin.git');
  git('init', '--bare', '-q', '--initial-branch=main', '--object-format=sha1', '--template=', origin);
  git('remote', 'add', 'origin', origin);
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Restart fixture');
  git('config', 'commit.gpgsign', 'false');
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  const rows = { 'T-55-01': { phase: 55, branch: 'ticket/a', epic: 'epic/a', depends_on: ['T-56-01'] },
    'T-55-02': { phase: 55, branch: 'ticket/a2', epic: 'epic/a' },
    'T-55-03': { phase: 55, branch: 'ticket/a3', epic: 'epic/a' },
    'T-56-01': { phase: 56, branch: 'ticket/b', epic: 'epic/b' } };
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: rows }));
  fs.writeFileSync(path.join(root, '.gitignore'), tracked
    ? ['.planning/graph/runs/', '.planning/graph/delivery-state*.json', '.planning/graph/delivery-front.json',
      '.planning/graph/delivery-log.jsonl', '.planning/graph/dispatches.json', ''].join('\n')
    : '.planning/\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture');
  assert.equal(git('ls-files', '--', '.planning/graph/tickets.json'), tracked ? '.planning/graph/tickets.json' : '');
  const common = path.join(root, '.git');
  const bound = bindEpic({ graphDir: graph, phase: 55 });
  return { area, root, graph, common, bound, git, rows };
}

function approval(identity, now) {
  return {
    approval: { kind: 'fixture', identity, approved_at: now, approved_by: 'fixture operator',
      reference: 'disposable rehearsal', abort_by: 'fixture operator' },
    pilot: { tracked: 'pass', ignored: 'pass' },
    platforms: { macos: 'quiescent', ci: 'quiescent' },
    bounds: Object.fromEntries(['idle_poll', 'gsd_rebuild', 'observer', 'quiescence'].map(key => [key, { measured: 1, accepted: 2 }])),
    deadline_at: now + 60_000, grace_ms: 1000,
  };
}

test('enrolled restart evidence is read only from its private host inventory', t => {
  const f = fixture(t);
  const inventory = path.join(f.area, '.local', 'state', 'shipyard', 'epic-restart');
  fs.mkdirSync(inventory, { recursive: true, mode: 0o700 });
  const file = path.join(inventory, 'phase-55.json');
  const data = approval(createRunController().readEpic(f.bound).identity, Date.now());
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  assert.deepEqual(readEnrolledEvidence(file), data);
  assert.throws(() => readEnrolledEvidence(path.join(f.root, 'phase-55.json')), { code: 'RESTART_EVIDENCE' });
  fs.chmodSync(file, 0o666);
  assert.throws(() => readEnrolledEvidence(file), { code: 'RESTART_EVIDENCE' });
  fs.chmodSync(file, 0o600);
  fs.symlinkSync(file, path.join(inventory, 'alias.json'));
  assert.throws(() => readEnrolledEvidence(path.join(inventory, 'alias.json')), { code: 'ELOOP' });
  fs.chmodSync(inventory, 0o755);
  assert.throws(() => readEnrolledEvidence(file), { code: 'RESTART_EVIDENCE' });
});

test('activation holds without written approval and when measured bounds are exceeded', t => {
  const f = fixture(t);
  const now = Date.now();
  const identity = createRunController().readEpic(f.bound).identity;
  const proof = approval(identity, now);
  assert.throws(() => rolloutProof({ ...proof, approval: null }, identity, 'activate', now), { code: 'ROLLOUT_DISABLED' });
  assert.throws(() => rolloutProof({ ...proof, bounds: { ...proof.bounds, idle_poll: { measured: 3, accepted: 2 } } },
    identity, 'activate', now), { code: 'ROLLOUT_DISABLED' });
  assert.throws(() => rolloutProof({ ...proof, grace_ms: proof.deadline_at }, identity, 'activate', now), { code: 'ROLLOUT_DISABLED' });
  assert.equal(rolloutProof(proof, identity, 'activate', now).approval.kind, 'fixture');
});

for (const tracked of [true, false]) {
  test(`drain closes intake, preserves the old epoch and reports unresolved work (${tracked ? 'tracked' : 'ignored'})`, async t => {
    const f = fixture(t, tracked);
    const linked = path.join(f.area, 'phase-b');
    f.git('worktree', 'add', '-qb', 'phase-b', linked);
    const now = Date.now();
    const legacy = createRunController();
    const identity = legacy.readEpic(f.bound).identity;
    const ticket = bindEffectTarget({ worktree: f.root, ticket: 'T-55-01', branch: 'ticket/a' });
    const otherScope = bindEpic({ graphDir: f.graph, phase: 56 });
    const neighbor = bindEffectTarget({ worktree: f.root, ticket: 'T-56-01', branch: 'ticket/b' });
    legacy.reserveEffect(f.bound, { intentId: 'legacy-dispatch', action: 'dispatch', target: ticket });
    const restart = createRestart({ graphDir: f.graph, phase: 55 });
    const proof = approval(identity, now);
    const drained = restart.request('activate', proof);
    assert.equal(drained.mode, 'draining');
    assert.equal(restart.request('activate', proof).restart.id, drained.restart.id);
    assert.throws(() => legacy.reserveEffect(f.bound, { intentId: 'late-launch', action: 'dispatch', target: ticket }),
      { code: 'EFFECT_HELD' });
    assert.equal(legacy.reserveEffect(otherScope, { intentId: 'b-launch', action: 'dispatch', target: neighbor }).created, true);

    const child = spawn(process.execPath, ['-e', 'process.stdout.write("started\\n"); setInterval(() => {}, 1000)'],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const exit = once(child, 'exit');
    t.after(() => { if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL'); });
    await once(child.stdout, 'data');
    const legacyLock = path.join(f.common, 'shipyard-git.lock');
    fs.mkdirSync(legacyLock);
    const old = Date.now() - 10 * 60_000;
    fs.writeFileSync(path.join(legacyLock, 'owner.json'), JSON.stringify({ pid: child.pid, at: new Date(old).toISOString() }));
    fs.utimesSync(legacyLock, new Date(old), new Date(old));
    const inventory = { common: f.common, worktrees: [f.root, linked], intake_closed: true, complete: true,
      processes: [{ pid: child.pid, pgid: child.pid }], observed_at: Date.now(), generation: null,
      legacy_lock: gitGuardStatus(f.root).lock.identity };
    const observations = { ...proof, transition: drained.restart.id, repositories: [inventory],
      epic: { intake_closed: true, complete: true, observed_at: Date.now(), processes: [] } };
    const held = await restart.reconcile(observations);
    assert.equal(held.mode, 'draining');
    assert.equal(held.restart.stage, 'draining');
    assert.equal(held.restart.holds[0].code, 'RESTART_QUIESCENCE');
    assert.equal(gitGuardStatus(f.root).mode, 'legacy');
    assert.ok(fs.existsSync(legacyLock));
    process.kill(-child.pid, 'SIGTERM');
    await exit;
    const record = Object.values(createGraphRunStore(f.graph).read().epics)[0];
    assert.equal(record.owner.epoch, drained.owner.epoch);
    assert.equal(record.restart.id, drained.restart.id);
    assert.equal(digest(record.restart.prior_checkpoint), digest(drained.restart.prior_checkpoint));
  });
}

test('restart retires the exact UUID-only preflight lock with the current dead-group inventory', async t => {
  const f = fixture(t);
  const prior = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
  await once(prior, 'exit');
  const guard = transitionGitGuard(f.root, challenge => ({ ...challenge,
    intakeClosed: true, inventoryComplete: true, processes: [] }));
  const lock = path.join(f.common, 'shipyard-git.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ protocol: guard.protocol,
    pid: prior.pid, token: require('node:crypto').randomUUID(), generation: guard.generation, quiescent: false }));
  const restart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, fixtureIO: { async step(script) {
    if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
    assert.equal(script, 'state-sync.cjs');
    return publishFixture(f, {});
  } } });
  publishFixture(f, {});
  const proof = approval(restart.status().identity, Date.now());
  const drained = restart.request('activate', proof);
  const evidence = inventory(f, drained, proof);
  const absentProof = await restart.reconcile(evidence);
  assert.equal(absentProof.restart.holds[0].code, 'GIT_GUARD_HELD');
  assert.equal(gitGuardStatus(f.root).lock.identity, evidence.repositories[0].legacy_lock);
  evidence.repositories[0].processes = [{ pid: prior.pid, pgid: prior.pid }];
  const rebuilt = await restart.reconcile(evidence);
  assert.deepEqual(rebuilt.restart.holds, []);
  assert.equal(gitGuardStatus(f.root).lock, null);
  assert.equal(restart.complete(inventory(f, rebuilt, proof)).mode, 'active');
});

function publishFixture(f, statuses, parked = []) {
  const store = createGraphRunStore(f.graph);
  const previous = store.readPublicationHead();
  const epics = new Set(Object.values(store.read().epics || {}).filter(record => record.mode === 'active'));
  const projection = epics.size ? projectPhaseDependencies(f.rows, epics).tickets : f.rows;
  const settings = f.admission;
  const state = Object.fromEntries(Object.entries(projection).map(([id, row]) => [id, {
    status: typeof statuses[id] === 'string' ? statuses[id] : 'pending', branch: row.branch, ready: true,
    dependency_mode: row.dependency_mode || 'legacy', dependency_epoch: row.dependency_epoch ?? null,
    dependency_digest: dependencyDigest(row),
    ...(settings ? { base: row.pr_base, base_oid: settings.oid } : {}),
    ...(typeof statuses[id] === 'object' ? statuses[id] : {}),
  }]));
  const write = (name, value) => fs.writeFileSync(path.join(f.graph, name), JSON.stringify(value));
  const stateBody = JSON.stringify(state);
  const front = { actionable: {}, waiting: {}, parked_by_run: parked };
  const observation = { scheduling: { maxConcurrentAgents: 4 }, tickets: Object.fromEntries(Object.entries(state)
    .map(([ticket, row]) => [ticket, { status: row.status, pr: row.pr ?? null, head: row.head_sha ?? null }])) };
  if (settings) {
    const admission = require(scripts + 'epic-admission.cjs');
    const config = require(scripts + 'pipeline-config.cjs').loadConfig(f.root).config;
    observation.scheduling = { ...observation.scheduling, admission_policy: admission.policyFingerprint(config) };
    const digests = admission.candidateDigests({ graphDir: f.graph, tickets: projection, state, observation, ids: Object.keys(state) });
    settings.lineage = publication.candidateRevisions(settings.lineage, digests);
    observation.admission = settings.lineage;
  }
  write('delivery-state.json', state);
  write('delivery-front.json', front);
  const generation = (statuses.generation || 0) + 1;
  statuses.generation = generation;
  write('delivery-state-meta.json', { schema_version: 1, generation, observation_generation: generation,
    generated_at: new Date().toISOString(), observed_at: new Date(settings?.now ?? Date.now()).toISOString(),
    observation_projection: observation,
    binding: { schema_version: 1, observation_generation: generation, state_digest: publication.digest(stateBody),
      front_digest: publication.digest(JSON.stringify(front)), observation_digest: publication.digest(observation) } });
  assert.equal(store.compareAndSetPublicationHead(previous, publication.publicationHead(f.graph)), true);
  return publication.readPublished({ graphDir: f.graph });
}

function inventory(f, drained, proof, extra = {}) {
  const guard = gitGuardStatus(f.root);
  const prior = drained.restart.prior_owner;
  return { ...proof, transition: drained.restart.id,
    epic: { intake_closed: true, complete: true, observed_at: Date.now(), processes: [],
      ...(prior ? { prior_lease: prior.lease_id, prior_epoch: prior.epoch } : {}) },
    repositories: [{ checkout: f.root, common: f.common, worktrees: [f.root], intake_closed: true,
      complete: true, observed_at: Date.now(), processes: [], generation: guard.generation, legacy_lock: guard.lock?.identity ?? null }],
    ...extra };
}


for (const mode of ['exact', 'foreign slot', 'ambiguous receipt']) {
  test(`restart releases only a protected settled admission capacity slot (${mode})`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const repo = 'fixture/disposable';
    const ticket = 'T-55-01';
    const { branch, epic } = f.rows[ticket];
    f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
    f.git('config', 'protocol.allow', 'never');
    const head = f.git('rev-parse', 'HEAD');
    f.git('update-ref', 'refs/remotes/origin/main', head);
    f.git('update-ref', 'refs/remotes/origin/' + epic, head);
    f.admission = { oid: head };
    const number = 31;
    const remoteRepo = { full_name: repo };
    const live = { number, state: 'OPEN', headRefName: branch, headRefOid: head,
      baseRefName: epic, baseRefOid: head, isCrossRepository: false };
    const statuses = { [ticket]: { status: 'pr-open', matched_by: 'head', branch, pr: number, draft: false,
      head_sha: head, base: epic, pr_base: epic, pr_base_sha: head, merge_state: 'CLEAN',
      checks: { total: 1, failing: 1, pending: 0 }, pr_binding: { ticket, repo, branch, number } } };
    const remote = startRetargetFixture(f, [{
      number, state: 'open', title: ticket + ': Parent', body: 'Ticket: ' + ticket,
      head: { ref: branch, sha: head, repo: remoteRepo }, base: { ref: epic, sha: head, repo: remoteRepo },
    }]);
    const controllerPath = path.resolve(__dirname, scripts, 'run-controller.cjs');
    const predecessor = spawn(process.execPath, ['-e', `
      const { bindEpic, createRunController } = require(${JSON.stringify(controllerPath)});
      const { binding } = createRunController().beginEpic(bindEpic({ graphDir: process.argv[1], phase: 55 }));
      console.log(JSON.stringify(binding));
      setInterval(() => {}, 1000);
    `, f.graph], { cwd: f.root, env: remote.env, stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(predecessor, 'exit');
    t.after(() => { if (predecessor.exitCode === null && predecessor.signalCode === null) predecessor.kill('SIGKILL'); });
    const [bound] = await Promise.race([once(predecessor.stdout, 'data'), exited]);
    const binding = JSON.parse(bound);
    publishFixture(f, statuses);
    const capacityPath = require.resolve(scripts + 'capacity-lease.cjs');
    const admissionPath = require.resolve(scripts + 'epic-admission.cjs');
    const store = path.join(f.area, 'capacity');
    const interrupted = spawnSync(process.execPath, ['-e', `
      const [graphDir, ticket, live] = JSON.parse(process.argv[1]);
      const coordinator = require(${JSON.stringify(capacityPath)});
      require.cache[${JSON.stringify(capacityPath)}].exports = { ...coordinator, createCapacityCoordinator(options) {
        return { ...coordinator.createCapacityCoordinator(options), releaseAttempt() { process.kill(process.pid, 'SIGKILL'); } };
      } };
      const admission = require(${JSON.stringify(admissionPath)});
      const options = { observePr: () => live };
      const { guard } = admission.guardAttempt({ graphDir, ticket, runtime: 'codex' }, options);
      console.log(guard);
      admission.reconcileAttempt({ graphDir, guard }, options);
    `, JSON.stringify([f.graph, ticket, live])], { cwd: f.root, encoding: 'utf8', timeout: 10000,
      env: { ...remote.env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding), SHIPYARD_CAPACITY_PROVIDER: 'openai',
        SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture', SHIPYARD_CAPACITY_STORE: store } });
    assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr);
    const id = interrupted.stdout.trim();
    const key = intentKey(binding, id);
    const graph = createGraphRunStore(f.graph);
    const checkpoint = graph.read().epics[epicKey(binding)].checkpoint;
    const attempt = checkpoint.recovery.admission.attempts[id];
    const effects = createRepositoryEffectStore();
    assert.equal(attempt.status, 'settled');
    assert.deepEqual(effects.read().intents[key], checkpoint.intents[key]);
    assert.equal(checkpoint.intents[key].settlement.disposition, 'not_applied');
    const { createCapacityCoordinator } = require(capacityPath);
    const settings = { provider: 'openai', accountScope: 'fixture', storeDir: store, max: 8 };
    const coordinator = createCapacityCoordinator({ ...settings, projectId: f.graph });
    const foreign = createCapacityCoordinator({ ...settings, projectId: path.join(f.area, 'foreign') });
    assert.equal(coordinator.hasAttempt(id, attempt.fingerprint).reserved, true);
    assert.equal(foreign.reserveAttempt({ attempt: 'neighbor-attempt', fingerprint: 'a'.repeat(64), role: 'guard' }).admitted, true);
    if (mode === 'foreign slot') {
      assert.equal(coordinator.releaseAttempt(id, attempt.fingerprint).released, true);
      assert.equal(foreign.reserveAttempt({ attempt: id, fingerprint: attempt.fingerprint, role: 'guard' }).admitted, true);
    }
    if (mode === 'ambiguous receipt') graph.transact(state => {
      state.epics[epicKey(binding)].checkpoint.intents[key].settlement.evidence = { altered: true };
    });
    predecessor.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    const restart = createRestart({ graphDir: f.graph, phase: 55, fixtureIO: { step(script, args) {
      if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      if (script === 'state-sync.cjs') return publishFixture(f, statuses);
      if (script === 'git') return true;
      assert.equal(script, 'gh');
      return JSON.parse(execFileSync('gh', args, { cwd: f.root, env: remote.env, encoding: 'utf8' }));
    } } });
    const proof = approval(restart.status().identity, Date.now());
    const drained = restart.request('resume', proof);
    const evidence = () => inventory(f, drained, proof, { capacity: { openai: { account: 'fixture', store } } });
    const result = await restart.reconcile(evidence());
    assert.equal(foreign.hasAttempt('neighbor-attempt', 'a'.repeat(64)).reserved, true);
    if (mode !== 'exact') {
      assert.equal(result.restart.holds[0]?.code, 'RESTART_CAPACITY', JSON.stringify(result.restart.holds));
      assert.equal((mode === 'foreign slot' ? foreign : coordinator).hasAttempt(id, attempt.fingerprint).reserved, true);
      return;
    }
    assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
    assert.equal(coordinator.hasAttempt(id, attempt.fingerprint).reserved, false);
    assert.deepEqual((await restart.reconcile(evidence())).restart.holds, []);
    assert.deepEqual(effects.read().intents[key], checkpoint.intents[key]);
    assert.equal(restart.complete(evidence()).mode, 'active');
  });
}

test('enrolled coordinator activates through a native restart and attaches the single completed lease', async t => {
  const f = fixture(t);
  const { completeNativeRestart } = require(scripts + 'epic-coordinator.cjs');
  const runtime = require(scripts + 'epic-runtime.cjs');
  const identity = { pid: process.pid, group: process.pid, started: 'fixture worker process' };
  const ownerId = 'epic-coordinator-v1-' + process.pid + '-' + runtime.digest(identity.started);
  const info = { common: f.common, scope: { graph_dir: f.graph, phase: 55 },
    members: ['T-55-01', 'T-55-02', 'T-55-03'] };
  const controller = runtime.controllerFor(info, { ownerId });
  const enrollment = { id: 'phase-55', digest: 'c'.repeat(64), integration_oid: f.git('rev-parse', 'HEAD') };
  const statuses = {};
  publishFixture(f, statuses);
  const fixtureIO = { async step(script) {
    if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
    assert.equal(script, 'state-sync.cjs');
    return publishFixture(f, statuses);
  } };
  const restart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, ownerId, enrollment, fixtureIO });
  const proof = { ...approval(restart.status().identity, Date.now()), direction: 'activate' };
  proof.approval.enrollment = enrollment;
  const directory = path.join(f.area, '.local', 'state', 'shipyard', 'epic-restart');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'phase-55.json');
  fs.writeFileSync(file, JSON.stringify(proof), { mode: 0o600 });
  let observed;
  const completed = await completeNativeRestart({ native: { restart, enrollment, readEvidence: () => readEnrolledEvidence(file) },
    controller, info, ownerId, identify: () => identity, direction: 'activate', deadline: Date.now() + 10_000,
    upperBound: proof.deadline_at, grace: proof.grace_ms, pollMs: 1,
    reauthorize() {
      const current = restart.status();
      if (!['draining', 'publishing'].includes(current.restart?.stage)) return;
      observed ??= current.restart.id;
      fs.writeFileSync(file, JSON.stringify(inventory(f, current, proof)), { mode: 0o600 });
    },
  });
  assert.equal(completed.restart.id, observed);
  assert.equal(completed.restart.stage, 'complete');
  assert.equal(completed.mode, 'active');
  assert.equal(completed.owner.owner_id, ownerId);
  assert.deepEqual(completed.restart.approval.approval.enrollment, enrollment);
  assert.equal(controller.read().owner.lease_id, completed.binding.lease_id);
  assert.throws(() => controller.begin({ mode: 'draining' }), { code: 'EFFECT_HELD' });
  const staleController = createRunController();
  const staleOwner = staleController.attachEpic(f.graph, completed.binding);
  controller.update(completed.binding, checkpoint => {
    checkpoint.recovery.coordinator = { enrollment_id: enrollment.id, intake: false, integration_oid: enrollment.integration_oid };
    checkpoint.recovery.rollback_authority = { native_restart: true, grant_digest: enrollment.digest, integration_oid: enrollment.integration_oid };
  }, { closeNativeIntake: true });
  assert.equal(controller.read().mode, 'rollback');
  const protection = () => createRepositoryEffectStore().read().protections[epicKey(completed.binding)];
  assert.equal(protection().mode, 'active', 'graph hold is durable before shared protection is updated');
  assert.throws(() => staleController.attachEpic(f.graph, completed.binding), { code: 'EPIC_OWNER_REQUIRED' });
  const target = bindEffectTarget({ worktree: f.root, branch: 'epic/a' });
  assert.throws(() => staleController.reserveEffect(staleOwner, { target, action: 'aggregate-create', intentId: 'stale-after-withdrawal' }),
    { code: 'EFFECT_HELD' });
  const rollback = { ...approval(restart.status().identity, Date.now()), direction: 'rollback' };
  rollback.approval.enrollment = enrollment;
  assert.equal(restart.request('rollback', rollback).restart.direction, 'rollback');
  assert.equal(protection().mode, 'rollback');
});

test('enrolled coordinator takes over published restart from a dead process before its lease expires', async t => {
  const f = fixture(t);
  const { completeNativeRestart } = require(scripts + 'epic-coordinator.cjs');
  const runtime = require(scripts + 'epic-runtime.cjs');
  const predecessor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e4)'], { detached: true, stdio: 'ignore' });
  const exited = once(predecessor, 'exit');
  t.after(() => { if (predecessor.exitCode === null && predecessor.signalCode === null) process.kill(-predecessor.pid, 'SIGKILL'); });
  const enrollment = { id: 'phase-55', digest: 'c'.repeat(64), integration_oid: f.git('rev-parse', 'HEAD') };
  const fixtureIO = { async step(script) {
    if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
    assert.equal(script, 'state-sync.cjs');
    return publishFixture(f, {});
  } };
  publishFixture(f, {});
  const first = createRestart({ graphDir: f.graph, phase: 55, ownerPid: predecessor.pid, enrollment, fixtureIO });
  const proof = { ...approval(first.status().identity, Date.now()), direction: 'activate' };
  proof.approval.enrollment = enrollment;
  const drained = first.request('activate', proof);
  const publishing = await first.reconcile(inventory(f, drained, proof));
  assert.ok(publishing.restart.publication);
  assert.equal(publishing.restart.stage, 'publishing');
  process.kill(-predecessor.pid, 'SIGKILL');
  await exited;
  assert.ok(publishing.owner.expires_at > Date.now());

  const identity = { pid: process.pid, group: process.pid, started: 'fixture successor process' };
  const ownerId = 'epic-coordinator-v1-' + process.pid + '-' + runtime.digest(identity.started);
  const info = { common: f.common, scope: { graph_dir: f.graph, phase: 55 },
    members: ['T-55-01', 'T-55-02', 'T-55-03'] };
  const controller = runtime.controllerFor(info, { ownerId });
  const restart = createRestart({ graphDir: f.graph, phase: 55, ownerId, ownerPid: process.pid, enrollment, fixtureIO });
  let reads = 0;
  const readEvidence = () => {
    if (++reads <= 2) throw Object.assign(new Error('inventory refresh pending'), { code: 'ENOENT' });
    const evidence = inventory(f, restart.status(), proof);
    evidence.epic.restart_epoch = publishing.owner.epoch;
    evidence.epic.restart_lease = publishing.owner.lease_id;
    return evidence;
  };
  const result = await completeNativeRestart({ native: { restart, enrollment, readEvidence }, controller, info, ownerId,
    identify: () => identity, direction: 'activate', deadline: Date.now() + 10_000,
    upperBound: proof.deadline_at, grace: proof.grace_ms, pollMs: 1, reauthorize() {} });
  assert.equal(result.restart.id, publishing.restart.id);
  assert.equal(result.owner.epoch, publishing.owner.epoch + 1);
  assert.equal(result.owner.pid, process.pid);
  assert.equal(result.restart.stage, 'complete');
});


function bindLegacyFixture(f, controller, statuses) {
  const scope = bindEpic({ graphDir: f.graph, phase: 56 });
  const identity = controller.readEpic(scope).identity;
  const proof = rolloutProof(approval(identity, Date.now()), identity, 'bind-legacy', Date.now());
  const { restart: { id } } = controller.requestRestart(scope, 'bind-legacy', proof);
  const owner = controller.takeRestart(scope, id, { quiescence: { transition: id }, ownerPid: process.pid });
  controller.prepareRestartPublication(scope, id, owner, { parks: {}, continuations: {}, observation: {},
    inventory: controller.restartInventory(scope, id) });
  publishFixture(f, statuses);
  controller.recordRestartPublication(scope, id, createGraphRunStore(f.graph).readPublicationHead());
  return controller.finishRestart(scope, id, () => {});
}

test('bind-legacy renews an expired coordinator through a reconciled legacy transition', async t => {
  const f = fixture(t);
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = once(old, 'exit');
  t.after(() => old.kill('SIGKILL'));
  const oldClock = Date.now() - 10_000;
  const original = createRunController({ now: () => oldClock, leaseTtlMs: 1000 });
  const scope = f.bound;
  const identity = original.readEpic(scope).identity;
  const proof = rolloutProof(approval(identity, oldClock), identity, 'bind-legacy', oldClock);
  const { restart: { id } } = original.requestRestart(scope, 'bind-legacy', proof);
  const owner = original.takeRestart(scope, id, { quiescence: { transition: id }, ownerPid: old.pid });
  original.prepareRestartPublication(scope, id, owner, { parks: {}, continuations: {}, observation: {},
    inventory: original.restartInventory(scope, id) });
  const statuses = {};
  publishFixture(f, statuses);
  original.recordRestartPublication(scope, id, createGraphRunStore(f.graph).readPublicationHead());
  const { binding: previousBinding } = original.finishRestart(scope, id, () => {});
  const prior = original.updateEpic(owner, checkpoint => { checkpoint.recovery.retained = { receipt: 'first legacy lease' }; });
  assert.equal(original.requestRestart(scope, 'bind-legacy', proof).restart.id, id);

  const restart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, fixtureIO: {
    step(script) {
      if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      assert.equal(script, 'state-sync.cjs');
      return publishFixture(f, statuses);
    },
  } });
  const renewedProof = approval(identity, Date.now());
  const requested = restart.request('bind-legacy', renewedProof);
  assert.notEqual(requested.restart.id, id);
  assert.equal(requested.mode, 'draining');
  assert.equal(requested.owner.epoch, prior.owner.epoch);
  assert.deepEqual(requested.restart.prior_checkpoint, prior.checkpoint);
  const observed = inventory(f, requested, renewedProof);
  const held = await restart.reconcile(observed);
  assert.equal(held.restart.stage, 'draining');
  assert.equal(held.restart.holds[0].code, 'RESTART_QUIESCENCE');
  old.kill('SIGTERM');
  await exited;
  const publishing = await restart.reconcile(inventory(f, requested, renewedProof));
  assert.equal(publishing.restart.stage, 'publishing', JSON.stringify(publishing.restart.holds));
  const renewed = restart.complete(inventory(f, requested, renewedProof));
  assert.equal(renewed.mode, 'legacy');
  assert.equal(renewed.owner.epoch, prior.owner.epoch + 1);
  assert.notEqual(renewed.binding.lease_id, previousBinding.lease_id);
  assert.deepEqual(renewed.checkpoint, prior.checkpoint);
  assert.equal(restart.request('bind-legacy', renewedProof).restart.id, renewed.restart.id);
  assert.throws(() => authenticateEpicObserver(f.graph, previousBinding), { code: 'EPIC_OWNER_REQUIRED' });
});

function aggregateFixture(f, repo, branches, { interruptReadyReadback = false, beforeReady = () => {}, beforeReview = () => {} } = {}) {
  const { aggregatePr } = require(scripts + 'deliver-dispatch.cjs');
  const pulls = [];
  const mutations = [];
  let unreadablePr;
  let afterReview;
  let checkedRefs;
  const heads = Object.fromEntries([...branches, 'main']
    .map(branch => [branch, f.git('rev-parse', branch)]));
  function moveRevision(pr, side, sha, draft) {
    const row = pulls.find(item => item.number === pr);
    heads[row[side].ref] = sha;
    row[side].sha = sha;
    row.draft = draft;
  }
  const run = (argv, { cwd, env }) => aggregatePr(argv, {
    cwd, env,
    aggregateReview({ live }) {
      beforeReview();
      if (afterReview) checkedRefs = 0;
      return live.headRefOid === heads[live.headRefName] && live.baseRefOid === heads.main;
    },
    run(command, args) {
      if (command === 'git' && args.includes('ls-remote')) {
        if (checkedRefs !== undefined && ++checkedRefs === 5) {
          afterReview();
          checkedRefs = undefined;
          afterReview = undefined;
        }
        const ref = args.at(-1);
        return heads[ref.slice('refs/heads/'.length)] + '\t' + ref;
      }
      if (command === 'git' && args[0] === 'rev-parse') return f.git(...args);
      if (command === process.execPath && path.basename(args[0]) === 'pr-hygiene.cjs' && args[1] === 'check') return 'ok';
      if (command !== 'gh') throw new Error('unexpected aggregate command');
      const endpoint = args.find(arg => arg.startsWith('repos/'));
      if (endpoint === 'repos/' + repo + '/pulls') return JSON.stringify(pulls);
      if (endpoint?.includes('/pulls/')) {
        const row = pulls.find(row => endpoint.endsWith('/' + row.number));
        if (row && row.number === unreadablePr) throw new Error('fixture ready readback unavailable');
        return JSON.stringify(row);
      }
      if (endpoint?.includes('/compare/')) return JSON.stringify({ ahead_by: 1, base_commit: { sha: heads.main } });
      if (args[0] !== 'pr') throw new Error('unexpected aggregate remote read');
      const flag = name => args[args.indexOf(name) + 1];
      assert.equal(flag('--repo'), repo);
      if (args[1] === 'create') {
        const ref = branch => ({ ref: branch, sha: heads[branch], repo: { full_name: repo } });
        const number = 80 + pulls.length;
        pulls.push({ number, state: 'open', draft: true, title: flag('--title'),
          head: ref(flag('--head')), base: ref(flag('--base')), html_url: `https://github.com/${repo}/pull/${number}`,
          body: fs.readFileSync(flag('--body-file'), 'utf8') });
        mutations.push(['create', flag('--head'), number]);
      } else {
        assert.equal(args[1], 'ready');
        const row = pulls.find(item => item.number === Number(args[2]));
        assert.equal(row.draft, true);
        beforeReady();
        row.draft = false;
        mutations.push(['ready', row.head.ref, row.number]);
        if (interruptReadyReadback) unreadablePr = row.number;
      }
      throw new Error('fixture lost the remote acknowledgement');
    },
  });
  const invoke = (binding, argv, graph = f.graph) => run([...argv, '--graph-dir', graph,
    '--phase', String(binding.phase), '--binding', JSON.stringify(binding), '--repo', repo], {
    cwd: f.root, env: { ...process.env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding) },
  });
  return { heads, mutations, run, invoke, withholdReadyReadback(pr) { unreadablePr = pr; },
    restoreReadyReadback() { unreadablePr = undefined; }, moveRevision,
    moveDuringPreflight(...args) { afterReview = () => moveRevision(...args); } };
}

function retainOfflineRepair() {
  const crypto = require('node:crypto');
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const [script, area, store, graphDir, ticket, worktree, duty, live] = process.argv.slice(1);
  os.userInfo = () => ({ homedir: area });
  os.homedir = () => area;
  const boundary = require(script);
  const runtime = 'codex';
  const role = 'review-fix';
  const epic = boundary.consumeEpicAdmission({ graphDir, ticket, worktree, runtime, role, duty },
    { observePr: () => JSON.parse(live) });
  const native = boundary.epicNativeSpawn(runtime, (_file, _argv, options) => {
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], options);
    if (child.status !== 0) throw new Error('offline repair child failed');
    return child;
  });
  function launch(resolution) {
    native('offline-codex', ['--ignore-user-config', 'default_permissions="shipyard-runtime"',
      'permissions.shipyard-runtime.filesystem={}'], { cwd: worktree, env: {} });
    return { receipt_type: 'adr-014.application', runtime, role, dispatch_id: resolution.dispatch_id,
      policy_hash: resolution.policy_hash, launch_id: 'offline-repair',
      requested_model: resolution.requested_model, requested_effort: resolution.requested_effort,
      applied_model: resolution.model, observed_model: resolution.model,
      applied_effort: resolution.effort, observed_effort: resolution.effort,
      ...(resolution.agent_file ? { agent_file: resolution.agent_file, agent_file_digest: resolution.agent_file_digest } : {}) };
  }
  const host = boundary.createDispatchBoundary({ recorder: boundary.createDurableRecorder(store), adapters: { codex: {
    launch, launchStatic: launch,
    validateGeneratedAgent(resolution) {
      const content = 'offline repair agent for ' + resolution.agent_file;
      return { valid: true, exists: true, content_verified: true, policy_hash: resolution.policy_hash, agent_file: resolution.agent_file,
        agent_file_digest: crypto.createHash('sha256').update(content).digest('hex'), agent_file_content: content };
    },
  } } });
  boundary.withEpicAdmission(epic, () => host.dispatch({ runtime, role, dispatch_id: epic.dispatchId },
    { ticket, worktreePath: worktree }));
}

async function rehearseCodexRepairGate(f, active, legacy, worktrees, statuses, live) {
  const ticket = 'T-56-01';
  const worktree = path.join(worktrees, ticket);
  const storageRoot = path.join(f.area, 'repair-host');
  const receiptStore = path.join(storageRoot, 'receipts');
  const env = { ...process.env, SHIPYARD_GRAPH_DIR: f.graph, SHIPYARD_RUNTIME: 'codex',
    SHIPYARD_EPIC_BINDING: JSON.stringify(legacy.binding), SHIPYARD_WORKTREE_ROOT: worktrees,
    SHIPYARD_CAPACITY_STORE: path.join(f.area, 'capacity'), SHIPYARD_CAPACITY_PROVIDER: 'openai',
    SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture' };
  delete env.SHIPYARD_EPIC_ATTEMPT;
  delete env.SHIPYARD_EPIC_DUTY;
  const options = { graphDir: f.graph, env, observePr: live, storageRoot,
    probe: { status: 'available' }, preflightStderr: { write() {} } };
  const admission = require(scripts + 'epic-admission.cjs');
  const boundary = require(scripts + 'dispatch-boundary.cjs');
  const codex = require(scripts + 'codex-delivery-host.cjs');
  const prior = statuses[ticket];
  f.git('-C', worktree, 'commit', '--allow-empty', '-qm', 'Fixture review subject');
  const reviewHead = f.git('-C', worktree, 'rev-parse', 'HEAD');
  statuses[ticket] = { ...prior, head_sha: reviewHead, checks: { total: 1, failing: 0, pending: 0 },
    review_decision: 'CHANGES_REQUESTED', unresolved_count: 1 };
  publishFixture(f, statuses);
  const { duty } = admission.guardAdmit({ graphDir: f.graph, ticket, action: 'review-fix' }, options);
  const dispatchId = 'dispatch-' + duty.slice('duty-'.length);
  const scope = { run_id: 'fixture-repair-recovery', phase: 56, ticket, worktree };
  const scopeFile = path.join(f.area, 'resume.json');
  fs.writeFileSync(scopeFile, JSON.stringify(scope));
  const recover = (id, settings = options) => codex.runCli(
    ['--resume-repair-actions', id, '--scope-file', scopeFile], { write() {} }, settings);
  const activeKey = epicKey(active.binding);
  const store = createGraphRunStore(f.graph);
  const untouched = structuredClone(store.read().epics[activeKey]);
  await assert.rejects(recover(dispatchId), { code: 'RECONCILE_REQUIRED' });
  const launch = spawn(process.execPath, ['-e', '(' + retainOfflineRepair.toString() + ')()',
    require.resolve(scripts + 'dispatch-boundary.cjs'), f.area, receiptStore, f.graph, ticket,
    worktree, duty, JSON.stringify(live(null, statuses[ticket].pr))], { detached: true, cwd: worktree, env });
  let stderr = '';
  launch.stderr.on('data', chunk => { stderr += chunk; });
  const [exit] = await once(launch, 'close');
  assert.equal(exit, 0, stderr);
  const recorder = boundary.createDurableRecorder(receiptStore);
  assert.equal(recorder.getVerifiedRecord(dispatchId).epic.attempt, duty);
  const ambient = { ...env, SHIPYARD_EPIC_BINDING: '' };
  await assert.rejects(recover(dispatchId, { ...options, env: ambient }), { code: 'EPIC_BINDING_REQUIRED' });
  const wrongGraph = fs.mkdtempSync(path.join(f.area, 'repair-wrong-graph-'));
  await assert.rejects(recover(dispatchId, { ...options, graphDir: wrongGraph }), { code: 'NATIVE_ADMISSION_REQUIRED' });
  const stale = JSON.stringify({ ...legacy.binding, epoch: legacy.binding.epoch + 1 });
  await assert.rejects(recover(dispatchId, { ...options, env: { ...env, SHIPYARD_EPIC_BINDING: stale } }),
    { code: 'EPIC_OWNER_REQUIRED' });
  for (const field of ['headRefOid', 'baseRefOid']) {
    await assert.rejects(recover(dispatchId, { ...options,
      observePr: (...args) => ({ ...live(...args), [field]: 'f'.repeat(40) }) }), { code: 'GUARD_CHANGED' });
  }
  await assert.rejects(recover('missing-original-dispatch'), { code: 'RECONCILE_REQUIRED' });
  await assert.rejects(recover(dispatchId), { code: 'REPAIR_PREDECESSOR_INVALID' });
  const foreignScope = { ...scope, ticket: 'T-55-01', phase: 55, worktree: path.join(worktrees, 'T-55-01') };
  fs.writeFileSync(scopeFile, JSON.stringify(foreignScope));
  await assert.rejects(recover(dispatchId), { code: 'EPIC_OWNER_REQUIRED' });
  await assert.rejects(recover(dispatchId, { ...options,
    env: { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(active.binding) } }), { code: 'RECONCILE_REQUIRED' });
  fs.writeFileSync(scopeFile, JSON.stringify(scope));
  const authority = boundary.consumeEpicAdmission({ ...scope, graphDir: f.graph, runtime: 'codex', role: 'review-fix',
    recoveryDispatchId: dispatchId }, options);
  const release = authority.beginRepairRecovery();
  try {
    await assert.rejects(recover(dispatchId), { code: 'RECONCILE_REQUIRED' });
    let effects = 0;
    authority.mutateRepair('fixture-review-reply', statuses[ticket].head_sha, () => { effects++; });
    assert.throws(() => authority.mutateRepair('fixture-review-reply', statuses[ticket].head_sha, () => { effects++; }),
      { code: 'RECONCILE_REQUIRED' });
    assert.equal(effects, 1);
    authority.complete({ recovered: true });
  } finally { release(); }
  assert.deepEqual(store.read().epics[activeKey], untouched);
  assert.equal(store.read().epics[epicKey(legacy.binding)].checkpoint.recovery.admission.attempts[duty].status, 'settled');
}

async function rehearseAggregate(f, repo, members) {
  const { heads, mutations, invoke } = aggregateFixture(f, repo, members.map(([ticket]) => f.rows[ticket].epic));
  const wrong = path.join(f.area, 'wrong-graph');
  fs.mkdirSync(wrong);
  fs.copyFileSync(path.join(f.graph, 'tickets.json'), path.join(wrong, 'tickets.json'));
  for (const [ticket, owner, , neighbor] of members) {
    const branch = f.rows[ticket].epic;
    const latest = () => createGraphRunStore(f.graph).read().epics[epicKey(neighbor.binding)];
    const untouched = structuredClone(latest());
    const before = mutations.length;
    const create = ['create', branch, 'main'];
    const late = { ...owner.binding, epoch: owner.binding.epoch - 1 };
    await assert.rejects(invoke(neighbor.binding, create));
    await assert.rejects(invoke(late, create));
    await assert.rejects(invoke(owner.binding, create, wrong));
    assert.equal(mutations.length, before);
    const created = await Promise.allSettled([invoke(owner.binding, create), invoke(owner.binding, create)]);
    assert.ok(created.some(result => /fixture lost the remote acknowledgement/.test(result.reason?.message)));
    assert.equal(mutations.length, before + 1);
    const draft = await invoke(owner.binding, ['reconcile']);
    assert.equal(draft.draft, true);
    assert.equal((await invoke(owner.binding, create)).pr, draft.pr);
    const ready = ['ready', branch, '--pr', String(draft.pr), '--head', heads[branch]];
    await assert.rejects(invoke(neighbor.binding, ready));
    await assert.rejects(invoke(late, ready));
    await assert.rejects(invoke(owner.binding, [...ready.slice(0, -1), 'f'.repeat(40)]), { code: 'REF_UNVERIFIED' });
    assert.equal(mutations.length, before + 1);
    const readied = await Promise.allSettled([invoke(owner.binding, ready), invoke(owner.binding, ready)]);
    assert.ok(readied.some(result => result.status === 'fulfilled'
      && result.value.pr === draft.pr && result.value.draft === false));
    assert.equal((await invoke(owner.binding, ['reconcile'])).draft, false);
    assert.equal((await invoke(owner.binding, ready)).pr, draft.pr);
    assert.deepEqual(mutations.slice(before), [['create', branch, draft.pr], ['ready', branch, draft.pr]]);
    assert.deepEqual(latest(), untouched);
  }
}

function startRetargetFixture(f, pulls, workflow = null) {
  const file = path.join(f.area, 'pulls.json');
  const bin = path.join(f.area, 'bin');
  const preload = path.join(f.area, 'retarget-authority.cjs');
  const dyingHost = path.join(f.area, 'interrupted-host');
  fs.mkdirSync(bin);
  fs.writeFileSync(file, JSON.stringify({ pulls, edits: [], workflow, reruns: [] }));
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.area)} });`);
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const file = ${JSON.stringify(file)};
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const endpoint = args.find(arg => arg.startsWith('repos/')) || '';
const match = /\\/pulls\\/(\\d+)$/.exec(endpoint);
const answer = value => process.stdout.write(JSON.stringify(value));
if (process.env.SHIPYARD_TEST_FAIL_PR_START === 'registered' && args[0] === 'pr'
    && ['merge', 'edit'].includes(args[1])) process.exit(44);
if (args[0] === 'repo' && args[1] === 'view' && args.includes('.defaultBranchRef.name')) {
  process.stdout.write('main');
} else if (args[0] === 'api' && match) {
  answer(data.pulls.find(row => row.number === Number(match[1])));
} else if (data.architectureStatus && args[0] === 'api' && endpoint.endsWith('/commits/' + data.architectureStatus.head + '/statuses')) {
  answer(data.architectureStatus.rows);
} else if (data.architectureStatus && args[0] === 'api' && endpoint.startsWith('repos/')) {
  const match = /\\/statuses\\/([a-f0-9]{40})$/.exec(endpoint);
  if (!match || match[1] !== data.architectureStatus.head) process.exit(44);
  const fields = Object.fromEntries(args.filter((arg, index) => args[index - 1] === '-f').map(arg => {
    const split = arg.indexOf('=');
    return [arg.slice(0, split), arg.slice(split + 1)];
  }));
  data.architectureStatus.rows.unshift({ id: 22, ...fields });
  data.architectureStatus.writes++;
  fs.writeFileSync(file, JSON.stringify(data));
  if (data.architectureStatus.lostAcknowledgement !== false) process.exit(1);
  answer(data.architectureStatus.rows[0]);
} else if (data.review && args[0] === 'api' && endpoint.endsWith('/files')) {
  answer([[{ filename: 'src/thing.js' }]]);
} else if (data.review && args[0] === 'api' && endpoint.endsWith('/comments')) {
  answer([data.review.comments]);
} else if (data.review && args[0] === 'api' && endpoint.endsWith('/reviews')) {
  answer(args.includes('--slurp') ? [data.review.reviews] : data.review.reviews);
} else if (data.review && args[0] === 'api' && endpoint.endsWith('/requested_reviewers')) {
  if (args.includes('POST')) {
    data.review.calls.push('copilot');
    if (data.review.loss === 'refused') {
      fs.writeFileSync(file, JSON.stringify(data));
      process.stderr.write('gh: Request refused (HTTP 422)');
      process.exit(1);
    }
    data.review.requested = [{ login: 'copilot-pull-request-reviewer[bot]' }];
    fs.writeFileSync(file, JSON.stringify(data));
  }
  answer({ users: data.review.requested || [] });
} else if (data.review && args[0] === 'api' && args[1] === 'graphql') {
  answer({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
} else if (data.review && args[0] === 'pr' && args[1] === 'view') {
  const pr = data.pulls.find(row => row.number === Number(args[2]));
  answer({ number: pr.number, state: pr.state.toUpperCase(), isDraft: pr.draft, baseRefOid: pr.base.sha,
    reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', baseRefName: pr.base.ref,
    headRefName: pr.head.ref, headRefOid: pr.head.sha, files: [{ path: 'src/thing.js' }] });
} else if (data.review?.checksGreen && args[0] === 'pr' && args[1] === 'checks') {
  answer([{ name: 'CI', bucket: 'pass' }]);
} else if (data.review && args[0] === 'pr' && args[1] === 'comment') {
  const body = args[args.indexOf('--body') + 1];
  const loss = data.review.loss;
  data.review.calls.push(body);
  if (loss === 'refused') {
    fs.writeFileSync(file, JSON.stringify(data));
    process.stderr.write('gh: Comment refused (HTTP 422)');
    process.exit(1);
  }
  delete data.review.loss;
  if (loss !== 'absent') data.review.comments.push({ id: 21, body });
  fs.writeFileSync(file, JSON.stringify(data));
  if (loss) {
    process.kill(Number(fs.readFileSync(${JSON.stringify(dyingHost)}, 'utf8')), 'SIGKILL');
    process.exit(61);
  }
} else if (args[0] === 'api' && endpoint.includes('/pulls')) {
  const query = new URLSearchParams(endpoint.split('?')[1]);
  const head = query.get('head')?.split(':').at(-1);
  answer([data.pulls.filter(row => (!head || row.head.ref === head)
    && (query.get('state') !== 'open' || row.state === 'open'))]);
} else if (args[0] === 'api' && endpoint.includes('/git/ref/heads/')) {
  const name = decodeURIComponent(endpoint.split('/heads/')[1]);
  const parent = data.pulls.find(row => row.base.ref === name);
  answer({ ref: 'refs/heads/' + name, object: { type: 'commit', sha: parent.base.sha } });
} else if (args[0] === 'api' && endpoint.includes('/compare/')) {
  const landing = endpoint.split('/').at(-1).split('...')[0];
  answer({ status: 'identical', merge_base_commit: { sha: landing } });
} else if (data.workflow && args[0] === 'api' && endpoint.endsWith('/actions/runs/' + data.workflow.id)) {
  answer(data.workflow);
} else if (data.workflow && args[0] === 'pr' && args[1] === 'checks') {
  answer([{ name: 'CI', bucket: 'fail', link: 'https://github.com/fixture/disposable/actions/runs/' + data.workflow.id }]);
} else if (data.workflow && args[0] === 'run' && args[1] === 'rerun') {
  data.reruns.push(args[2]);
  fs.writeFileSync(file, JSON.stringify(data));
  setInterval(() => {}, 1000);
} else if (data.handoff && args[0] === 'pr' && args[1] === 'merge') {
  const pr = data.pulls.find(row => row.number === Number(args[2]));
  if (pr.merged || args[args.indexOf('--match-head-commit') + 1] !== pr.head.sha) process.exit(45);
  Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: data.handoff.landing });
  pr.base.sha = data.handoff.landing;
  data.handoff.merges.push(pr.number);
  fs.writeFileSync(file, JSON.stringify(data));
} else if (args[0] === 'pr' && args[1] === 'edit') {
  const pr = data.pulls.find(row => row.number === Number(args[2]));
  pr.base.ref = args[args.indexOf('--base') + 1];
  pr.base.sha = data.pulls.find(row => row.merged && row.base.ref === pr.base.ref).base.sha;
  data.edits.push(pr.number);
  fs.writeFileSync(file + '.new', JSON.stringify(data));
  fs.renameSync(file + '.new', file);
  if (process.env.T5509_INTERRUPT) {
    const delay = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 500 && !fs.existsSync(${JSON.stringify(dyingHost)}); i++) Atomics.wait(delay, 0, 0, 10);
    process.kill(Number(fs.readFileSync(${JSON.stringify(dyingHost)}, 'utf8')), 'SIGKILL');
  }
} else process.exit(44);
`, { mode: 0o700 });
  return {
    dyingHost, file, preload,
    snapshot: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
      NODE_OPTIONS: '--require=' + preload, SHIPYARD_GRAPH_DIR: f.graph },
  };
}

for (const unsubmitted of [false, true]) {
  test(`controlled restart resolves an exact legacy architecture status (${unsubmitted ? 'unsubmitted' : 'lost acknowledgement'})`,
    { timeout: 30000 }, async t => {
      const f = fixture(t);
      const ticket = 'T-55-02';
      const { branch, epic: base } = f.rows[ticket];
      const repo = 'fixture/disposable';
      const number = 42;
      const head = 'a'.repeat(40);
      const baseOid = 'b'.repeat(40);
      const description = 'arch-review=conform, drift-check=fresh';
      const baseline = { id: 21, context: 'merge-gate', state: 'pending', description: 'baseline' };
      f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
      f.git('config', 'protocol.allow', 'never');
      fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
      const pr = { number, state: 'open', draft: false, title: ticket + ': Architecture', body: 'Ticket: ' + ticket,
        html_url: `https://github.com/${repo}/pull/${number}`,
        head: { ref: branch, sha: head, repo: { full_name: repo } },
        base: { ref: base, sha: baseOid, repo: { full_name: repo } } };
      const statuses = { [ticket]: { status: 'pr-open', matched_by: 'head', branch, pr: number,
        pr_binding: { ticket, repo, branch, number }, head_sha: head, pr_base: base, pr_base_sha: baseOid, epic: base, repo } };
      const remote = startRetargetFixture(f, [pr]);
      const change = callback => {
        const data = remote.snapshot();
        callback(data);
        fs.writeFileSync(remote.file, JSON.stringify(data));
      };
      change(data => { data.architectureStatus = { head, rows: [baseline], writes: 0 }; });
      const controllerPath = path.resolve(__dirname, scripts, 'run-controller.cjs');
      const id = 'trailer-' + digest([repo, number, head, base, baseOid, description]);
      const targetUrl = `https://github.com/${repo}/pull/${number}/commits/${head}?`
        + new URLSearchParams({ shipyard_status: id + '-' + 'c'.repeat(32), base: baseOid });
      const source = `
        const { bindEpic, bindRemotePrTarget, createRunController, digest, runEffectCommand } = require(${JSON.stringify(controllerPath)});
        const { graphDir, ticket, repo, number, branch, base, head, baseOid, description, id, targetUrl, unsubmitted } = JSON.parse(process.argv[1]);
        const scope = bindEpic({ graphDir, phase: 55 });
        const controller = createRunController();
        const target = bindRemotePrTarget({ repo, number, branch, ticket, relatedBranches: [base] });
        const { claim } = controller.reserveEffect(scope, { intentId: id, target, action: 'architecture-status',
          head, base: baseOid, details: { description, pr: number, repo, submitter_pid: process.pid,
            baseline: 21, status_protocol: 1, target_url: targetUrl } });
        if (unsubmitted) {
          const { spawn } = require('node:child_process');
          const worker = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
          controller.registerLegacyStatusRunner(scope, id, digest(claim), worker.pid);
          worker.once('exit', () => { process.exitCode = 1; });
        } else {
          const grant = { graphDir, phase: 55, id, action: 'architecture-status' };
          runEffectCommand('gh', ['api', 'repos/' + repo + '/statuses/' + head, '-f', 'state=success',
            '-f', 'context=merge-gate', '-f', 'description=' + description, '-f', 'target_url=' + targetUrl],
            { cwd: process.cwd(), env: process.env, grant, authorize(group) {
              controller.registerLegacyStatusRunner(scope, id, digest(claim), group);
              grant.runner = group;
            } }).then(() => process.exit(2), error => {
              console.error(error.message);
              process.exitCode = error.quiescent ? 1 : 3;
            });
        }
      `;
      const first = spawnSync(process.execPath, ['-e', source, JSON.stringify({ graphDir: f.graph, ticket, repo,
        number, branch, base, head, baseOid, description, id, targetUrl, unsubmitted })],
      { cwd: f.root, env: remote.env, encoding: 'utf8', timeout: 15000 });
      assert.equal(first.status, 1, first.stderr);
      const controller = createRunController();
      const scope = bindEpic({ graphDir: f.graph, phase: 55 });
      const retained = () => controller.readEffect(scope, id);
      const before = retained();
      assert.equal(before.local, null);
      assert.equal(before.claim.status, 'linked');
      assert.equal(before.claim.runner.submitted, unsubmitted ? undefined : true);
      assert.equal(remote.snapshot().architectureStatus.writes, unsubmitted ? 0 : 1);
      const appliedRows = remote.snapshot().architectureStatus.rows;
      let statusReads = 0;
      const restart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, fixtureIO: { step(script, args) {
        if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
        if (script === 'state-sync.cjs') return publishFixture(f, statuses);
        if (script === 'git') {
          assert.deepEqual(args, ['ls-remote', '--exit-code', '--refs', 'origin', 'refs/heads/' + base]);
          return true;
        }
        assert.equal(script, 'gh');
        assert.equal(args[0], 'api');
        assert.ok(!args.includes('POST') && !args.includes('-f'));
        if (args.some(arg => arg.includes('/pulls?'))) return [[remote.snapshot().pulls[0]]];
        if (args[1]?.includes('/statuses?')) {
          assert.deepEqual(args, ['api', `repos/${repo}/commits/${head}/statuses?per_page=100`, '--paginate', '--slurp']);
          statusReads++;
          return [remote.snapshot().architectureStatus.rows];
        }
        assert.deepEqual(args, ['api', `repos/${repo}/pulls/${number}`]);
        return remote.snapshot().pulls[0];
      } } });
      publishFixture(f, statuses);
      const proof = approval(restart.status().identity, Date.now());
      const drained = restart.request(unsubmitted ? 'bind-legacy' : 'activate', proof);
      const evidence = () => inventory(f, drained, proof);
      assert.throws(() => controller.registerLegacyStatusRunner(scope, id, digest(before.claim), process.pid),
        /no longer admitted/);
      if (!unsubmitted) {
        change(data => { data.architectureStatus.rows = [baseline]; });
        assert.match((await restart.reconcile(evidence())).restart.holds[0].message, /does not confirm the reserved/);
        change(data => { data.architectureStatus.rows = [{ ...appliedRows[0], id: 23 }, ...appliedRows]; });
        assert.match((await restart.reconcile(evidence())).restart.holds[0].message, /does not confirm the reserved/);
      }
      change(data => {
        data.architectureStatus.rows = appliedRows;
        data.pulls[0].base.sha = 'e'.repeat(40);
      });
      assert.match((await restart.reconcile(evidence())).restart.holds[0].message, /differs from the intended repository, head or base/);
      assert.deepEqual(retained(), before);
      change(data => { data.pulls[0].base.sha = baseOid; });
      const publishing = await restart.reconcile(evidence());
      assert.equal(publishing.restart.stage, 'publishing', JSON.stringify(publishing.restart.holds));
      assert.equal(restart.complete(evidence()).mode, unsubmitted ? 'legacy' : 'active');
      assert.ok(statusReads > 0);
      assert.equal(remote.snapshot().architectureStatus.writes, unsubmitted ? 0 : 1);
      const { claim, local } = retained();
      const { settlement, ...settled } = claim;
      assert.equal(local, null);
      assert.deepEqual(settled, { ...before.claim, status: 'settled' });
      assert.equal(settlement.disposition, unsubmitted ? 'not_applied' : 'applied');
      assert.equal(settlement.evidence.restart, drained.restart.id);
      assert.equal(settlement.evidence.status_id, unsubmitted ? null : 22);
      assert.equal(settlement.evidence.target_url, targetUrl);
      if (unsubmitted) {
        change(data => { data.architectureStatus.lostAcknowledgement = false; });
        const trailerPath = path.resolve(__dirname, scripts, 'gate-trailer.cjs');
        const retrySource = String.raw`
          const fs = require('node:fs');
          const path = require('node:path');
          const Module = require('node:module');
          const { execFileSync } = require('node:child_process');
          const input = JSON.parse(process.argv[1]);
          const trial = new Module(input.trailerPath);
          trial.filename = input.trailerPath;
          trial.paths = Module._nodeModulePaths(path.dirname(input.trailerPath));
          trial._compile(fs.readFileSync(input.trailerPath, 'utf8') +
            '\nObject.assign(module.exports, { legacyGateAuthority, postLegacyGate });', input.trailerPath);
          const { legacyGateAuthority, postLegacyGate } = trial.exports;
          const { graphDir, repo, number, head, description } = input;
          const authority = legacyGateAuthority({ cwd: process.cwd(), graphDir, repo, pr: number, description });
          const observe = () => JSON.parse(execFileSync('gh',
            ['api', 'repos/' + repo + '/commits/' + head + '/statuses'], { encoding: 'utf8' }))[0];
          const args = ['api', 'repos/' + repo + '/statuses/' + head, '-f', 'state=success',
            '-f', 'context=merge-gate', '-f', 'description=' + description];
          postLegacyGate({ authority, before: observe(), observe, description,
            cwd: process.cwd(), args, verifyReview() {} }).catch(error => {
            console.error(error.message);
            process.exitCode = 1;
          });
        `;
        const retry = () => spawnSync(process.execPath, ['-e', retrySource, JSON.stringify({
          trailerPath, graphDir: f.graph, repo, number, head, description,
        })], { cwd: f.root, env: remote.env, encoding: 'utf8', timeout: 15000 });
        const retried = retry();
        assert.equal(retried.status, 0, retried.stderr);
        assert.equal(remote.snapshot().architectureStatus.writes, 1);
        assert.deepEqual(retained(), { claim, local });
        const statusClaims = Object.values(createRepositoryEffectStore().read().intents)
          .filter(effect => effect.operation.action === 'architecture-status');
        const successor = statusClaims.find(effect => effect.operation.details.retry_of === id);
        assert.equal(statusClaims.length, 2);
        assert.equal(successor.settlement.disposition, 'applied');
        assert.equal(successor.settlement.evidence.status_id, 22);
        assert.equal(retry().status, 0);
        assert.equal(remote.snapshot().architectureStatus.writes, 1);
      }

    });
}

for (const tracked of [true, false]) {
  test(`restart retires a reviewer request after owner loss without a reviewer call (${tracked ? 'tracked' : 'ignored'})`,
    { timeout: 30000 }, async t => {
      const f = fixture(t, tracked);
      const ticket = 'T-55-02';
      const { branch, epic } = f.rows[ticket];
      const repo = 'fixture/disposable';
      const number = 42;
      const head = 'a'.repeat(40);
      const base = 'b'.repeat(40);
      f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
      f.git('config', 'protocol.allow', 'never');
      fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
      const pr = { number, state: 'open', draft: false, title: ticket + ': Review', body: 'Ticket: ' + ticket,
        html_url: `https://github.com/${repo}/pull/${number}`,
        head: { ref: branch, sha: head, repo: { full_name: repo } },
        base: { ref: epic, sha: base, repo: { full_name: repo } } };
      const statuses = { [ticket]: { status: 'pr-open', matched_by: 'head', branch, pr: number,
        pr_binding: { ticket, repo, branch, number }, head_sha: head, pr_base: epic, pr_base_sha: base, epic, repo,
        checks: { total: 1, failing: 1, pending: 0 } } };
      const remote = startRetargetFixture(f, [pr]);
      const change = update => {
        const data = remote.snapshot();
        update(data);
        fs.writeFileSync(remote.file, JSON.stringify(data));
      };
      change(data => { data.review = { loss: 'accepted', calls: [], comments: [], reviews: [{ id: 20, state: 'APPROVED',
        commit_id: 'c'.repeat(40), submitted_at: '2026-09-07T09:00:00Z', user: { login: 'coderabbitai[bot]', type: 'Bot' } }] }; });
      const controllerPath = path.resolve(__dirname, scripts, 'run-controller.cjs');
      const old = spawn(process.execPath, ['-e', `
        const { bindEpic, bindRemotePrTarget, createRunController } = require(${JSON.stringify(controllerPath)});
        const { createRepositoryEffectStore } = require(${JSON.stringify(path.resolve(__dirname, scripts, 'run-store.cjs'))});
        const { graphDir, id, repo, number, ticket, branch, epic, head, base } = JSON.parse(process.argv[1]);
        const ctl = createRunController();
        const { binding } = ctl.beginEpic(bindEpic({ graphDir, phase: 55 }));
        const target = bindRemotePrTarget({ repo, number, ticket, branch, canonicalBranch: branch });
        ctl.reserveEffect(binding, { intentId: id, target, action: 'review-rerequest', head, base: epic,
          details: { ticket, base_oid: base } });
        createRepositoryEffectStore().transact(shared => {
          const key = Object.keys(shared.intents).find(key => shared.intents[key].intent_id === id);
          Object.assign(shared.intents[key], { status: 'linked', submitter_pid: process.pid, submission_epoch: binding.epoch });
        });
        console.log(JSON.stringify(binding));
        setInterval(() => {}, 1000);
      `, JSON.stringify({ graphDir: f.graph, id: reviewRequestIntent(repo, number, head), repo, number, ticket, branch, epic, head, base })],
      { cwd: f.root, env: remote.env, stdio: ['ignore', 'pipe', 'inherit'] });
      const oldExit = once(old, 'exit');
      t.after(() => { if (old.exitCode === null && old.signalCode === null) old.kill('SIGKILL'); });
      const [binding] = await once(old.stdout, 'data');
      fs.writeFileSync(remote.dyingHost, String(old.pid));
      publishFixture(f, statuses);
      old.kill('SIGKILL');
      assert.equal((await oldExit)[1], 'SIGKILL');

      const scope = bindEpic({ graphDir: f.graph, phase: 55 });
      const controller = createRunController();
      const id = reviewRequestIntent(repo, number, head);
      const retained = () => controller.readEffect(scope, id);
      const before = retained();
      assert.equal(before.claim.status, 'linked');
      const requested = remote.snapshot().review.calls.length;
      const calls = [];
      const io = { step(script, args) {
        if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
        if (script === 'state-sync.cjs') return publishFixture(f, statuses);
        if (script === 'git') return true;
        assert.equal(script, 'gh');
        calls.push(args);
        assert.ok(!args.includes('POST'));
        return JSON.parse(execFileSync('gh', args, { cwd: f.root, env: remote.env, encoding: 'utf8' }));
      } };
      const restart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, fixtureIO: io });
      const proof = approval(restart.status().identity, Date.now());
      const drained = restart.request('resume', proof);
      const evidence = () => inventory(f, drained, proof);
      const publishing = await restart.reconcile(evidence());
      assert.equal(publishing.restart.stage, 'publishing', JSON.stringify(publishing.restart.holds));
      restart.complete(evidence());
      const after = retained();
      assert.equal(after.claim.status, 'settled');
      assert.equal(after.claim.settlement.disposition, 'not_applied');
      assert.equal(after.claim.settlement.evidence.retired, true);
      assert.equal(after.claim.settlement.evidence.observed, false);
      assert.equal(calls.some(args => args.some(arg => /requested_reviewers|\/comments|\/reviews/.test(String(arg)))), false);
      assert.equal(remote.snapshot().review.calls.length, requested);
    });
}

for (const stage of ['prepared', 'reserved', 'shared-linked', 'shared-settled']) {
  test(`restart retires a reviewer reservation interrupted at ${stage} without a reviewer call`, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const ticket = 'T-55-02';
    const { branch, epic } = f.rows[ticket];
    const repo = 'fixture/disposable';
    const number = 42;
    const head = 'a'.repeat(40);
    const base = 'b'.repeat(40);
    const id = reviewRequestIntent(repo, number, head);
    const statuses = { [ticket]: { status: 'pr-open', matched_by: 'head', branch, pr: number,
      pr_binding: { ticket, repo, branch, number }, head_sha: head, pr_base: epic, pr_base_sha: base, epic, repo,
      checks: { total: 1, failing: 0, pending: 0 } } };
    f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
    f.git('config', 'protocol.allow', 'never');
    fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
    const remote = startRetargetFixture(f, [{ number, state: 'open', draft: false, title: ticket + ': Review',
      body: 'Ticket: ' + ticket, html_url: `https://github.com/${repo}/pull/${number}`,
      head: { ref: branch, sha: head, repo: { full_name: repo } },
      base: { ref: epic, sha: base, repo: { full_name: repo } } }]);
    fs.writeFileSync(remote.file, JSON.stringify({ ...remote.snapshot(),
      review: { calls: [], comments: [], checksGreen: true, reviews: [{
        id: 20, state: 'APPROVED', commit_id: head, submitted_at: '2026-09-07T09:00:00Z',
        user: { login: 'coderabbitai[bot]', type: 'Bot' },
      }] } }));
    publishFixture(f, statuses);
    const controllerPath = path.resolve(__dirname, scripts, 'run-controller.cjs');
    const predecessor = spawn(process.execPath, ['-e', `
      const { bindEpic, bindRemotePrTarget, createRunController } = require(${JSON.stringify(controllerPath)});
      const { createRepositoryEffectStore } = require(${JSON.stringify(path.resolve(__dirname, scripts, 'run-store.cjs'))});
      const { graphDir, stage, id, repo, number, ticket, branch, epic, head, base } = JSON.parse(process.argv[1]);
      const ctl = createRunController();
      const { binding } = ctl.beginEpic(bindEpic({ graphDir, phase: 55 }));
      const target = bindRemotePrTarget({ repo, number, ticket, branch, canonicalBranch: branch });
      ctl.reserveEffect(binding, { intentId: id, target, action: 'review-rerequest', head, base: epic,
        details: { ticket, base_oid: base } });
      if (stage === 'prepared' || stage.startsWith('shared-')) createRepositoryEffectStore().transact(shared => {
        const key = Object.keys(shared.intents).find(key => shared.intents[key].intent_id === id);
        const claim = shared.intents[key];
        if (stage === 'prepared') delete shared.intents[key];
        else if (stage === 'shared-linked') {
          Object.assign(claim, { status: 'linked', submitter_pid: process.pid, submission_epoch: binding.epoch });
        } else {
          Object.assign(claim, { status: 'settled', settlement: { disposition: 'not_applied',
            evidence: { reference: 'review-rerequest-readback', repo, pr: number, head, base: epic, base_oid: base,
              reviewers: [], steps: {}, complete: false } } });
        }
      });
      console.log(JSON.stringify(binding));
      setInterval(() => {}, 1000);
    `, JSON.stringify({ graphDir: f.graph, stage, id, repo, number, ticket, branch, epic, head, base })],
    { cwd: f.root, env: remote.env, stdio: ['ignore', 'pipe', 'inherit'] });
    const exiting = once(predecessor, 'exit');
    t.after(() => { if (predecessor.exitCode === null && predecessor.signalCode === null) predecessor.kill('SIGKILL'); });
    const [bound] = await Promise.race([
      once(predecessor.stdout, 'data'),
      exiting.then(([code]) => assert.fail('review fixture owner exited with ' + code)),
    ]);
    const scope = bindEpic({ graphDir: f.graph, phase: 55 });
    const ctl = createRunController();
    const before = ctl.readEffect(scope, id);
    assert.equal(before.local.status, 'prepared');
    const sharedStatus = { prepared: undefined, reserved: 'reserved', 'shared-linked': 'linked', 'shared-settled': 'settled' };
    assert.equal(before.claim?.status, sharedStatus[stage]);
    const reviewerCalls = [];
    predecessor.kill('SIGKILL');
    await exiting;
    const restart = createRestart({ graphDir: f.graph, phase: 55, fixtureIO: { step(script, args) {
      if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      if (script === 'state-sync.cjs') return publishFixture(f, statuses);
      if (script === 'git') return true;
      assert.equal(script, 'gh');
      reviewerCalls.push(...args.filter(arg => /requested_reviewers|\/comments|\/reviews/.test(String(arg))));
      assert.ok(!args.includes('POST'));
      return JSON.parse(execFileSync('gh', args, { cwd: f.root, env: remote.env, encoding: 'utf8' }));
    } } });
    const proof = approval(restart.status().identity, Date.now());
    const drained = restart.request('resume', proof);
    const evidence = () => inventory(f, drained, proof);
    const result = await restart.reconcile(evidence());
    assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
    restart.complete(evidence());
    const after = ctl.readEffect(scope, id);
    assert.deepEqual(reviewerCalls, []);
    assert.deepEqual(remote.snapshot().review.calls, []);
    if (stage === 'prepared') assert.deepEqual(after, before);
    else {
      assert.equal(after.claim.settlement.disposition, 'not_applied');
      if (stage === 'shared-settled') assert.equal(after.claim.settlement.evidence.complete, false);
      else assert.deepEqual([after.claim.settlement.evidence.retired, after.claim.settlement.evidence.observed], [true, false]);
    }
  });
}

test('a stalled Sentinel rerun returns with its reservation and requires live evidence before settlement', { timeout: 20000 }, t => {
  const f = fixture(t);
  const ticket = 'T-55-02';
  const { branch, epic } = f.rows[ticket];
  const repo = 'fixture/disposable';
  f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
  f.git('config', 'protocol.allow', 'never');
  fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const remoteRepo = { id: 8, full_name: repo };
  const pr = { number: 42, state: 'open', title: ticket + ': Rerun', body: 'Ticket: ' + ticket,
    head: { ref: branch, sha: head, repo: remoteRepo }, base: { ref: epic, sha: base, repo: remoteRepo } };
  const ctl = createRunController();
  const scope = bindEpic({ graphDir: f.graph, phase: 55 });
  const { binding } = ctl.beginEpic(scope);
  publishFixture(f, { [ticket]: { status: 'pr-open', matched_by: 'head', branch, pr: pr.number,
    pr_binding: { ticket, repo, branch, number: pr.number }, head_sha: head, pr_base: epic, pr_base_sha: base,
    checks: { total: 1, failing: 1, pending: 0 } } });
  const remote = startRetargetFixture(f, [pr], { id: 17, head_sha: head, head_branch: branch,
    repository: remoteRepo, head_repository: remoteRepo, run_attempt: 1, status: 'completed', conclusion: 'failure' });
  const args = [path.resolve(__dirname, scripts, 'sentinel.cjs'), 'act', ticket, '--graph', f.graph, '--action', 'rerun'];
  const invoke = () => spawnSync(process.execPath, args, { cwd: f.root, encoding: 'utf8', timeout: 7000, killSignal: 'SIGKILL',
    env: { ...remote.env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding), SHIPYARD_GH_TIMEOUT_MS: '1500' } });
  const read = () => Object.values(createRepositoryEffectStore().read().intents)
    .find(claim => claim.operation.action === 'sentinel-rerun');
  const stopped = invoke();
  const claim = read();
  const group = ctl.readEpic(scope).checkpoint.recovery.sentinel_actions?.[claim?.intent_id]?.group;
  t.after(() => {
    if (group && effectProcessPresent(-group)) process.kill(-group, 'SIGKILL');
  });
  assert.equal(stopped.error, undefined);
  assert.equal(stopped.status, 3, stopped.stderr);
  assert.match(stopped.stderr, /deadline reached/);
  assert.equal(claim?.status, 'linked');
  assert.equal(createRepositoryEffectStore().read().reruns[claim.operation.details.rerun_key].status, 'claimed');
  assert.deepEqual(remote.snapshot().reruns, ['17']);
  const retry = invoke();
  assert.equal(retry.status, 3, retry.stderr);
  assert.match(retry.stderr, /requires live reconciliation/);
  assert.deepEqual(remote.snapshot().reruns, ['17']);
  const observed = remote.snapshot();
  observed.workflow.run_attempt = 2;
  fs.writeFileSync(remote.file, JSON.stringify(observed));
  const settled = invoke();
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(read().status, 'settled');
  assert.deepEqual(remote.snapshot().reruns, ['17']);
});

for (const [landed, linked, failure] of [
  [false, false], [true, false], [false, true], [true, true], [false, true, 'unmarked'],
  [false, true, 'before registration'], [true, true, 'before registration'],
  [false, true, 'registered'], [true, true, 'registered'],
]) {
  test(`restart carries an interrupted merge handoff (${landed ? 'before child retarget' : 'before parent submission'}, ${failure || (linked ? 'linked' : 'untouched')})`,
    { timeout: 30000 }, async t => {
      const f = fixture(t);
      const repo = 'fixture/disposable';
      const [parent, child] = ['T-55-01', 'T-55-02'];
      const { branch, epic } = f.rows[parent];
      const childBranch = f.rows[child].branch;
      const head = 'c'.repeat(40);
      const childHead = 'd'.repeat(40);
      const landing = 'e'.repeat(40);
      const base = landed ? landing : 'a'.repeat(40);
      const number = 40;
      Object.assign(f.rows[parent], { files: [], pr_base: epic, depends_on: [] });
      Object.assign(f.rows[child], { files: [], pr_base: branch, primary_parent: parent, depends_on: [parent] });
      f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
      f.git('config', 'protocol.allow', 'never');
      fs.writeFileSync(path.join(f.graph, 'tickets.json'), JSON.stringify({ tickets: f.rows }));
      fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
      const ref = (ref, sha) => ({ ref, sha, repo: { full_name: repo } });
      const parentPr = { number, state: landed ? 'closed' : 'open', merged: landed, head: ref(branch, head),
        base: ref(epic, base), ...(landed ? { merge_commit_sha: landing } : {}),
        title: parent + ': Parent', body: 'Ticket: ' + parent };
      const childPr = { number: number + 1, state: 'open', head: ref(childBranch, childHead), base: ref(branch, head),
        title: child + ': Child', body: 'Ticket: ' + child };
      const statuses = {};
      for (const [ticket, pr] of [[parent, parentPr], [child, childPr]]) {
        statuses[ticket] = { status: pr.merged ? 'merged' : 'pr-open', matched_by: 'head', branch: pr.head.ref,
          head_sha: pr.head.sha, epic, pr: pr.number, base: pr.base.ref, pr_base: pr.base.ref, pr_base_sha: pr.base.sha,
          pr_binding: { ticket, repo, branch: pr.head.ref, number: pr.number },
          ...(pr.merged ? { merged_into: epic, merge_sha: landing } : {}) };
      }
      const remote = startRetargetFixture(f, [parentPr, childPr]);
      if (linked) {
        fs.writeFileSync(remote.file, JSON.stringify({ ...remote.snapshot(), handoff: { landing, merges: [] },
          review: { calls: [], comments: [], checksGreen: true, reviews: [{
            id: 20, state: 'APPROVED', commit_id: head, submitted_at: '2026-09-07T09:00:00Z',
            user: { login: 'human-reviewer', type: 'User' },
          }] } }));
        fs.appendFileSync(remote.preload, `
          if (process.env.SHIPYARD_TEST_FAIL_PR_START && process.argv[1]?.endsWith('/sentinel.cjs')) {
            const child = require('node:child_process');
            const spawn = child.spawn;
            child.spawn = function(file, args, options) {
              if (options?.detached && options.stdio?.includes('ipc') && args[1]?.includes("process.once('message'")) {
                if (process.env.SHIPYARD_TEST_FAIL_PR_START === 'before registration') {
                  throw Object.assign(new Error('fixture supervisor launch refused'), { code: 'EAGAIN' });
                }
                if (process.env.SHIPYARD_TEST_FAIL_PR_START === 'kill') process.kill(process.pid, 'SIGKILL');
              }
              return spawn(file, args, options);
            };
          }
        `);
      }
      publishFixture(f, statuses);
      const subject = { ticket: parent, number, branch, headOid: head };
      const handoff = { intentId: 'merge-' + digest([repo, epic, subject, epic]), parent: subject, repository: repo,
        status: 'pending', epic, target: epic, children: {},
        ...(landed ? { landingOid: landing, targetOid: landing, targetRef: 'refs/remotes/origin/' + epic } : {}) };
      const modulePath = path.resolve(__dirname, scripts, 'run-controller.cjs');
      const predecessor = spawn(process.execPath, ['-e', `
        const { bindEpic, bindRemotePrTarget, createRunController } = require(${JSON.stringify(modulePath)});
        const { graphDir, handoff, linked } = JSON.parse(process.argv[1]);
        const controller = createRunController();
        const { binding } = controller.beginEpic(bindEpic({ graphDir, phase: 55 }));
        if (!linked) controller.updateEpic(binding, cp => {
          cp.handoff[handoff.parent.ticket] = { ...handoff, epoch: binding.epoch };
        });
        if (!linked && !handoff.landingOid) {
          const { number, branch, ticket, headOid } = handoff.parent;
          const target = bindRemotePrTarget({ repo: handoff.repository, number, branch, ticket, canonicalBranch: branch });
          controller.reserveEffect(binding, { intentId: handoff.intentId, target, action: 'merge', head: headOid,
            base: handoff.target, details: { ticket, epic: handoff.epic } });
        }
        console.log(JSON.stringify(binding));
        setInterval(() => {}, 1000);
      `, JSON.stringify({ graphDir: f.graph, handoff, linked })], { cwd: f.root, env: remote.env, stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = once(predecessor, 'exit');
      t.after(() => { if (predecessor.exitCode === null && predecessor.signalCode === null) predecessor.kill('SIGKILL'); });
      const [oldBinding] = await Promise.race([once(predecessor.stdout, 'data'), exited]);
      if (linked) {
        publishFixture(f, statuses);
        const cut = spawnSync(process.execPath, [path.resolve(__dirname, scripts, 'sentinel.cjs'), 'merge', parent,
          '--graph', f.graph, '--json'], { cwd: f.root, env: { ...remote.env, SHIPYARD_EPIC_BINDING: JSON.stringify(JSON.parse(oldBinding)),
          SHIPYARD_TEST_FAIL_PR_START: failure === 'unmarked' || !failure ? 'kill' : failure },
          encoding: 'utf8', timeout: 12000 });
        if (failure === 'unmarked' || !failure) assert.equal(cut.signal, 'SIGKILL', cut.stdout + cut.stderr);
        else {
          assert.equal(cut.status, 0, cut.stderr);
          assert.equal(JSON.parse(cut.stdout).results[0].merged, false);
        }
        const checkpoint = createRunController().readEpic(bindEpic({ graphDir: f.graph, phase: 55 })).checkpoint;
        const claim = Object.values(createRepositoryEffectStore().read().intents)
          .find(intent => intent.status === 'linked' && intent.operation.action === (landed ? 'retarget' : 'merge'));
        assert.equal(claim?.guarded_pr_start, true);
        const runner = checkpoint.recovery.sentinel_actions?.[claim.intent_id];
        if (failure === 'registered') assert.ok(runner?.group > 1);
        else assert.equal(runner, undefined);
        if (failure === 'registered' || failure === 'before registration') {
          const retained = checkpoint.handoff[parent];
          const subject = landed ? retained.children[child] : retained;
          assert.equal(subject.status, failure === 'registered' ? 'uncertain' : 'pending');
          if (!landed) assert.equal(subject.submission, failure === 'registered' ? 'ambiguous' : undefined);
        }
        if (failure === 'unmarked') createRepositoryEffectStore().transact(state => {
          const prior = Object.values(state.intents).find(intent => intent.intent_id === claim.intent_id);
          delete prior.guarded_pr_start;
        });
        assert.deepEqual(remote.snapshot().handoff.merges, []);
        assert.deepEqual(remote.snapshot().edits, []);
      }
      predecessor.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      publishFixture(f, statuses);
      const restart = createRestart({ graphDir: f.graph, phase: 55, fixtureIO: { step(script, args) {
        if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
        if (script === 'state-sync.cjs') return publishFixture(f, statuses);
        if (script === 'git') return true;
        assert.equal(script, 'gh');
        assert.equal(args[0], 'api');
        return JSON.parse(execFileSync('gh', args, { cwd: f.root, env: remote.env, encoding: 'utf8' }));
      } } });
      const proof = approval(restart.status().identity, Date.now());
      const drained = restart.request('resume', proof);
      const evidence = () => inventory(f, drained, proof);
      const result = await restart.reconcile(evidence());
      if (failure === 'unmarked' || failure === 'registered') {
        assert.equal(result.restart.stage, 'reconciling');
        assert.equal(result.restart.holds[0].code, 'RESTART_HANDOFF');
        assert.deepEqual(remote.snapshot().handoff.merges, []);
        assert.deepEqual(remote.snapshot().edits, []);
        return;
      }
      assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
      const owner = restart.complete(evidence());
      assert.deepEqual(remote.snapshot().edits, []);
      assert.notEqual(owner.checkpoint.handoff[parent].status, 'verified');
      if (!landed && !linked) {
        const controller = createRunController();
        const retained = controller.readEffect(bindEpic({ graphDir: f.graph, phase: 55 }), handoff.intentId);
        assert.equal(retained.local.status, 'prepared');
        assert.equal(retained.claim.status, 'reserved');
        const observed = remote.snapshot();
        Object.assign(observed.pulls[0], { state: 'closed', merged: true, merge_commit_sha: landing, base: ref(epic, landing) });
        fs.writeFileSync(remote.file, JSON.stringify(observed));
        Object.assign(statuses[parent], { status: 'merged', merged_into: epic, merge_sha: landing });
        publishFixture(f, statuses);
      }
      const recovered = JSON.parse(execFileSync(process.execPath,
        [path.resolve(__dirname, scripts, 'sentinel.cjs'), 'merge', parent, '--graph', f.graph, '--json'],
        { cwd: f.root, env: { ...remote.env, SHIPYARD_EPIC_BINDING: JSON.stringify(owner.binding) },
          encoding: 'utf8', timeout: 12000 })).results[0];
      assert.equal(recovered.merged, true, recovered.blockers.join(' '));
      assert.equal(recovered.handoff.children[child].observedBase, epic);
      assert.deepEqual(remote.snapshot().edits, [childPr.number]);
      if (linked) assert.deepEqual(remote.snapshot().handoff.merges, landed ? [] : [parentPr.number]);
    });
}

for (const tracked of [true, false]) {
  test(`a lost retarget acknowledgement is reconciled in each mode (${tracked ? 'tracked' : 'ignored'})`, async t => {
    const f = fixture(t, tracked);
    const repo = 'fixture/disposable';
    const pairs = [['T-55-01', 'T-55-02'], ['T-56-01', 'T-56-02']];
    f.rows['T-56-02'] = { phase: 56, branch: 'ticket/b2', epic: 'epic/b' };
    f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
    f.git('config', 'protocol.allow', 'never');
    const state = {};
    const pulls = [];
    for (const [index, [parent, child]] of pairs.entries()) {
      const { branch, epic } = f.rows[parent];
      Object.assign(f.rows[parent], { files: [], pr_base: epic, depends_on: [] });
      Object.assign(f.rows[child], { files: [], pr_base: branch, primary_parent: parent, depends_on: [parent] });
      const head = String(3 + index).repeat(40);
      const landing = String(5 + index).repeat(40);
      const childHead = String(7 + index).repeat(40);
      const number = 10 + index * 10;
      const ref = (ref, sha) => ({ ref, sha, repo: { full_name: repo } });
      const row = (id, pr, sha, base, extra) => ({ ready: true, branch: f.rows[id].branch, epic,
        matched_by: 'head', pr, head_sha: sha, pr_base: base, base,
        pr_binding: { ticket: id, repo, branch: f.rows[id].branch, number: pr }, ...extra });
      state[parent] = row(parent, number, head, epic, { status: 'merged', merged_into: epic, merge_sha: landing });
      state[child] = row(child, number + 1, childHead, branch, { status: 'pr-open' });
      pulls.push({ number, state: 'closed', merged: true, head: ref(branch, head), base: ref(epic, landing),
        merge_commit_sha: landing, title: parent + ': Parent', body: 'Ticket: ' + parent });
      pulls.push({ number: number + 1, state: 'open', head: ref(f.rows[child].branch, childHead), base: ref(branch, head),
        title: child + ': Child', body: 'Ticket: ' + child });
    }
    fs.writeFileSync(path.join(f.graph, 'tickets.json'), JSON.stringify({ tickets: f.rows }));
    fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
    const ctl = createRunController();
    const a = ctl.beginEpic(bindEpic({ graphDir: f.graph, phase: 55 }));
    transitionGitGuard(f.root, prompt => ({ ...prompt, intakeClosed: true, inventoryComplete: true, processes: [] }));
    const b = bindLegacyFixture(f, ctl, state);
    const remote = startRetargetFixture(f, pulls);
    const command = path.resolve(__dirname, scripts, 'sentinel.cjs');
    const readEpic = owner => createGraphRunStore(f.graph).read().epics[epicKey(owner.binding)];
    for (const [[parent, child], owner, neighbor] of [[pairs[0], a, b], [pairs[1], b, a]]) {
      const args = [command, 'merge', parent, '--graph', f.graph, '--epic-binding', JSON.stringify(owner.binding), '--json'];
      const env = { ...remote.env, SHIPYARD_EPIC_BINDING: JSON.stringify(owner.binding) };
      const before = remote.snapshot();
      const untouched = structuredClone(readEpic(neighbor));
      const aborted = spawn(process.execPath, args, { cwd: f.root, env: { ...env, T5509_INTERRUPT: 'yes' },
        stdio: ['ignore', 'pipe', 'pipe'] });
      let diagnostics = '';
      aborted.stderr.on('data', chunk => { diagnostics += chunk; });
      aborted.stdout.on('data', chunk => { diagnostics += chunk; });
      fs.writeFileSync(remote.dyingHost, String(aborted.pid));
      assert.equal((await once(aborted, 'exit'))[1], 'SIGKILL', diagnostics);
      const paused = readEpic(owner).checkpoint;
      assert.equal(paused.handoff[parent].children[child].status, 'pending');
      assert.equal(remote.snapshot().pulls.find(row => row.number === state[child].pr).base.ref, f.rows[parent].epic);
      const { effectProcessPresent } = require(scripts + 'run-controller.cjs');
      const group = paused.recovery.sentinel_actions?.[paused.handoff[parent].children[child].intentId]?.group;
      const deadline = Date.now() + 5000;
      while (group && effectProcessPresent(-group) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      const recovered = JSON.parse(execFileSync(process.execPath, args, { cwd: f.root, env, encoding: 'utf8' })).results[0];
      assert.equal(recovered.merged, true, recovered.blockers.join(' '));
      assert.equal(recovered.handoff.children[child].observedBase, f.rows[parent].epic);
      assert.deepEqual(remote.snapshot().edits, [...before.edits, state[child].pr]);
      assert.deepEqual(remote.snapshot().pulls.filter(row => row.number !== state[child].pr),
        before.pulls.filter(row => row.number !== state[child].pr));
      assert.deepEqual(readEpic(neighbor), untouched);
    }
  });
}

for (const tracked of [true, false]) {
  test(`Step 4 and its fallback admit only the current open PR in both modes (${tracked ? 'tracked' : 'ignored'})`, async t => {
    const f = fixture(t, tracked);
    t.mock.method(os, 'homedir', () => f.area);
    const checkout = key => path.resolve(__dirname, scripts, key + '.cjs');
    const dispatch = require(checkout('deliver-dispatch'));
    const admission = require(checkout('epic-admission'));
    const boundary = require(checkout('dispatch-boundary'));
    const repo = 'fixture/disposable';
    const tickets = ['T-55-01', 'T-56-01'];
    const worktrees = path.join(f.area, 'tickets');
    const statuses = {};
    fs.mkdirSync(path.join(f.root, '.planning', 'architecture'));
    fs.writeFileSync(path.join(f.root, '.planning', 'architecture', 'ADR-014-native.md'),
      '# ADR-014\n\nUse the selected runtime and effort.\n');
    for (const [id, row] of Object.entries(f.rows)) {
      Object.assign(row, { title: id, pr_base: row.epic, depends_on: row.depends_on || [],
        plan: `.planning/${id}.md`, files: ['ticket-source.txt'], risk: 'low', human_checkpoint: false });
      fs.writeFileSync(path.join(f.root, row.plan), '# ' + id
        + '\n\n## Context\nFollows ADR-014.\n\n## Acceptance criteria\n\n- Bind the exact PR.\n'
        + '\n## Verification commands\n\n- `node --version`\n');
    }
    fs.writeFileSync(path.join(f.graph, 'tickets.json'), JSON.stringify({ tickets: f.rows }));
    fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({
      git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
      pipeline: { integration_mode: 'epic-stacked', max_concurrent_agents: 2 },
    }));
    if (tracked) {
      f.git('add', '.planning');
      f.git('commit', '-qm', 'Fixture plans');
    }
    f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
    f.git('config', 'protocol.allow', 'never');
    const head = f.git('rev-parse', 'HEAD');
    f.git('update-ref', 'refs/remotes/origin/main', head);
    for (const [index, ticket] of tickets.entries()) {
      const { branch, epic } = f.rows[ticket];
      f.git('branch', epic);
      f.git('update-ref', `refs/remotes/origin/${epic}`, head);
      f.git('worktree', 'add', '-qb', branch, path.join(worktrees, ticket));
      const pr = index + 31;
      statuses[ticket] = { status: 'pr-open', matched_by: 'head', branch, pr, head_sha: head, draft: false,
        base: epic, pr_base: epic, pr_base_sha: head, merge_state: 'CLEAN',
        checks: { total: 1, failing: 1, pending: 0 }, pr_binding: { ticket, repo, branch, number: pr } };
    }
    f.admission = { oid: head };
    const ctl = createRunController({ leaseTtlMs: 120_000 });
    const active = ctl.beginEpic(bindEpic({ graphDir: f.graph, phase: 55 }));
    transitionGitGuard(f.root, prompt => ({ ...prompt, intakeClosed: true, inventoryComplete: true, processes: [] }));
    const legacy = bindLegacyFixture(f, ctl, statuses);
    const live = (_repo, number) => {
      const row = Object.values(statuses).find(item => item.pr === number);
      if (!row) throw new Error('unexpected fixture PR');
      return { number, state: 'OPEN', headRefName: row.branch, headRefOid: row.head_sha,
        baseRefName: row.base, baseRefOid: row.pr_base_sha, isCrossRepository: false };
    };
    const [activeRuntime, legacyRuntime] = tracked ? ['codex', 'claude'] : ['claude', 'codex'];
    const members = [[tickets[0], active, activeRuntime, legacy], [tickets[1], legacy, legacyRuntime, active]];
    const view = owner => createGraphRunStore(f.graph).read().epics[epicKey(owner.binding)];
    for (const [ticket, owner, runtime, neighbor] of members) {
      const provider = runtime === 'codex' ? 'openai' : 'anthropic';
      const env = { ...process.env, SHIPYARD_GRAPH_DIR: f.graph, SHIPYARD_RUNTIME: runtime,
        SHIPYARD_EPIC_BINDING: JSON.stringify(owner.binding), SHIPYARD_WORKTREE_ROOT: worktrees,
        SHIPYARD_CAPACITY_STORE: path.join(f.area, 'capacity'), SHIPYARD_CAPACITY_PROVIDER: provider,
        SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture' };
      delete env.SHIPYARD_EPIC_ATTEMPT;
      delete env.SHIPYARD_EPIC_DUTY;
      if (runtime === 'claude') {
        env.CODEX_SANDBOX = '';
        env.CODEX_SANDBOX_NETWORK_DISABLED = '';
      }
      const options = { cwd: f.root, env, observePr: live, stateDir: path.join(f.area, 'dispatch'),
        preflightStderr: { write() {} },
        preflightRound({ guard }) {
          assert.deepEqual(admission.verifyGuard({ graphDir: f.graph, guard }, options).members.map(row => row.ticket), [ticket]);
        },
      };
      const untouched = structuredClone(view(neighbor));
      const worktree = path.join(worktrees, ticket);
      const nativeRequest = { ticket, runtime, role: 'ci-fix', worktree, graphDir: f.graph };
      assert.throws(() => boundary.consumeEpicAdmission(nativeRequest, options), { code: 'NATIVE_ADMISSION_REQUIRED' });
      let output = '';
      await dispatch.main(['guard-admit', ticket, '--graph-dir', f.graph, '--action', 'ci-fix'],
        { write(value) { output += value; } }, options);
      const fallback = JSON.parse(output);
      const request = { ...nativeRequest, duty: fallback.duty };
      assert.throws(() => boundary.consumeEpicAdmission(request, { ...options,
        env: { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(neighbor.binding) } }), { code: 'SESSION_FENCED' });
      assert.equal(boundary.consumeEpicAdmission(request, options).checked.pr, statuses[ticket].pr);
      assert.throws(() => boundary.consumeEpicAdmission(request, { ...options,
        observePr: (...args) => ({ ...live(...args), baseRefOid: 'f'.repeat(40) }) }), { code: 'GUARD_CHANGED' });
      admission.reconcileAttempt({ graphDir: f.graph, duty: fallback.duty }, { ...options, observeReceipt: () => ({
        attempt: fallback.duty, disposition: 'not_applied', quiescent: true, receipt_digest: digest(fallback),
      }) });
      let invoked;
      const launch = id => dispatch.launch(['--ticket', id, '--role', 'pr-sentinel', '--runtime', runtime,
        '--graph-dir', f.graph], { ...options, spawn(_node, [script, ...args], child) {
        invoked = { script, args, env: child.env };
        return { pid: process.pid, on() {}, unref() {} };
      } });
      const foreign = tickets.find(id => id !== ticket);
      await assert.rejects(launch(foreign), { code: 'EPIC_MEMBERSHIP_MISMATCH' });
      assert.equal(invoked, undefined);
      const { attempt } = await launch(ticket);
      assert.equal(invoked.env.SHIPYARD_EPIC_ATTEMPT, attempt);
      assert.equal(invoked.env.SHIPYARD_EPIC_BINDING, undefined);
      assert.equal(invoked.script, checkout(runtime === 'codex' ? 'codex-delivery-host' : 'claude-role-host'));
      const native = boundary.consumeEpicAdmission({ graphDir: f.graph, ticket: runtime === 'codex' ? ticket : undefined,
        phase: owner.binding.phase, role: 'pr-sentinel', runtime, worktree: f.root }, { ...options, env: invoked.env });
      assert.deepEqual(native.checked.members.map(row => [row.ticket, row.pr]), [[ticket, statuses[ticket].pr]]);
      const storageRoot = path.join(f.area, 'host-' + runtime);
      const recorder = boundary.createDurableRecorder(path.join(storageRoot, 'receipts'));
      const offline = { ...options, env: invoked.env, graphDir: f.graph, storageRoot,
        recorder, probe: { status: 'available' } };
      const requested = { requested_duties: [] };
      let nativeEffects = 0;
      if (runtime === 'codex') {
        const policy = require(checkout('model-policy'));
        const argsFile = invoked.args[invoked.args.indexOf('--args-file') + 1];
        const request = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
        const selection = policy.resolveDispatch({ runtime, role: request.role, signals: request.signals });
        const agentDir = path.join(storageRoot, 'agents');
        fs.mkdirSync(agentDir, { recursive: true });
        const agent = [
          `# shipyard-policy-id = "${policy.POLICY.id}"`,
          `# shipyard-policy-version = "${selection.policy_version}"`,
          `# shipyard-policy-hash = "${selection.policy_hash}"`,
          '# shipyard-policy-runtime = "codex"',
          '# shipyard-policy-role = "pr-sentinel"',
          `# shipyard-policy-rung = "${selection.rung}"`,
          `name = "${selection.agent_file.replace(/\.toml$/, '')}"`,
          `model = "${selection.model}"`,
          `model_reasoning_effort = "${selection.effort}"`,
          'sandbox_mode = "read-only"',
          "developer_instructions = '''\nOffline guard\n'''\n",
        ].join('\n');
        fs.writeFileSync(path.join(agentDir, selection.agent_file), agent);
        fs.writeFileSync(path.join(agentDir, '.shipyard-manifest.json'), JSON.stringify({
          policy_id: policy.POLICY.id, policy_version: selection.policy_version, policy_hash: selection.policy_hash,
          agent_files: [selection.agent_file],
          agent_digests: { [selection.agent_file]: createHash('sha256').update(agent).digest('hex') },
        }));
        const host = { scope: request.scope, recorder, capabilities: {
          supportedModels: ['gpt-6.1-sol', 'gpt-6-luna'], supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        }, launchStatic(applied, context) {
          nativeEffects++;
          context.onCompleted({ launch_id: 'codex-offline', last_agent_message: JSON.stringify(requested) });
          return { launch_id: 'codex-offline', applied_model: applied.model, observed_model: applied.model,
            applied_effort: applied.reasoning_effort, observed_effort: applied.reasoning_effort,
            agent_file_digest: applied.agent_file_digest };
        } };
        await require(invoked.script).runCli(invoked.args, { write() {} }, { ...offline, host, agentDir });
      } else {
        assert.equal(f.git('status', '--porcelain'), '');
        const result = await require(invoked.script).runClaudeRoleCli(invoked.args, { write() {} }, { ...offline,
          preflightEnv: invoked.env, getPullRequest: ({ pr }) => ({ ...live(repo, pr), isDraft: false }),
          defaultBranch: 'main',
          preflightRound() { throw new Error('an installed guard must use its verified round'); },
          listPullRequests() { throw new Error('a bound guard must not enumerate the whole board'); },
          createRuntimeHost(runtimeOptions) {
            let evidence;
            return { ...runtimeOptions, scope: { worktree: f.root }, recorder, capabilities: {
              supportedModels: Object.values(require(checkout('claude-dispatch-adapter')).CLAUDE_MODEL_ALIASES),
              supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], observedModel: true, observedEffort: true,
            }, agent(_prompt, applied) {
              nativeEffects++;
              evidence = require('./claude-test-evidence.cjs').transcriptEvidence({ launch_id: 'claude-offline',
                applied_model: applied.model, observed_model: applied.model, applied_effort: applied.effort,
                observed_effort: applied.effort });
              return { output: requested };
            }, applicationEvidence: () => evidence };
          },
        });
        assert.deepEqual(result.round.tickets, [ticket]);
      }
      assert.equal(nativeEffects, 1);
      assert.equal(recorder.getVerifiedRecord(native.dispatchId).epic.attempt, attempt);
      assert.equal(view(owner).checkpoint.recovery.admission.attempts[attempt].status, 'settled');
      assert.deepEqual(view(neighbor), untouched);
      assert.equal(view(owner).mode, owner.mode);
    }
    await rehearseCodexRepairGate(f, active, legacy, worktrees, statuses, live);
    await rehearseAggregate(f, repo, members);
  });
}

for (const tracked of [true, false]) {
  test(`cutover resumes after the publication window and rollback uses newer facts (${tracked ? 'tracked' : 'ignored'})`, async t => {
    const f = fixture(t, tracked);
    const repo = 'fixture/disposable';
    f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
    f.git('config', 'protocol.allow', 'never');
    f.git('branch', 'epic/a');
    f.git('branch', 'epic/b');
    fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
    const aggregate = aggregateFixture(f, repo, ['epic/a', 'epic/b'], { interruptReadyReadback: true });
    const reconciled = [];
    let interruptRollback = false;
    const statuses = {};
    const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const exited = once(old, 'exit');
    t.after(() => { if (old.exitCode === null && old.signalCode === null) process.kill(-old.pid, 'SIGKILL'); });
    let interrupt = false;
    const io = { async step(script, args, options) {
      if (script === 'base-merge.cjs') {
        assert.deepEqual(args, ['--publish-capabilities']);
        return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      }
      if (script === 'git') {
        assert.deepEqual(args.slice(0, -1), ['ls-remote', '--exit-code', '--refs', 'origin']);
        assert.ok(['refs/heads/epic/a', 'refs/heads/epic/b'].includes(args.at(-1)));
        return true;
      }
      if (script === 'deliver-dispatch.cjs') {
        assert.deepEqual(args.slice(0, 2), ['aggregate-pr', 'reconcile']);
        assert.equal(options.cwd, f.root);
        const result = await aggregate.run(args.slice(1), options);
        reconciled.push({ binding: JSON.parse(options.env.SHIPYARD_EPIC_BINDING), result });
        if (interruptRollback) {
          interruptRollback = false;
          throw new Error('injected interruption after aggregate reconciliation');
        }
        return result;
      }
      assert.equal(script, 'state-sync.cjs');
      assert.deepEqual(args, ['--graph', f.graph]);
      if (interrupt && Object.values(createGraphRunStore(f.graph).read().epics).some(epic =>
        epic.restart?.direction === 'activate' && epic.restart.stage === 'publishing')) {
        interrupt = false;
        throw new Error('injected interruption before rebuilt publication');
      }
      return publishFixture(f, statuses);
    } };
    const ownerId = 'installed-epic-worker';
    const enrollment = { id: 'phase-55', digest: 'c'.repeat(64), integration_oid: aggregate.heads.main };
    const start = createRestart({ graphDir: f.graph, phase: 55, ownerPid: old.pid, ownerId, enrollment, fixtureIO: io });
    const proof = approval(start.status().identity, Date.now());
    assert.throws(() => start.request('activate', proof), { code: 'ROLLOUT_DISABLED' });
    proof.approval.enrollment = enrollment;
    publishFixture(f, statuses, ['T-55-01', 'T-55-02', 'T-56-01']);
    const escalations = { tickets: { 'T-55-03': { reason: 'needs a human decision' } } };
    fs.writeFileSync(path.join(f.graph, 'escalations.json'), JSON.stringify(escalations));
    const drained = start.request('activate', proof);
    const { parkFingerprint } = require(scripts + 'escalation-record.cjs');
    const owned = { identity: proof.approval.identity,
      fingerprint: parkFingerprint(publication.readPublished({ graphDir: f.graph }).state['T-55-01']),
      reference: 'owned fixture park' };
    let evidence = inventory(f, drained, proof, { parks: { 'T-55-01': owned } });
    const unmockedRestart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: old.pid });
    const liveRemoteHold = await unmockedRestart.reconcile(evidence);
    assert.equal(liveRemoteHold.restart.stage, 'draining');
    assert.equal(liveRemoteHold.restart.holds[0].code, 'ROLLOUT_DISABLED');
    const ambiguity = await start.reconcile(evidence);
    assert.equal(ambiguity.restart.holds[0].code, 'RESTART_PARKS');
    assert.deepEqual(ambiguity.restart.holds[0].subjects, ['T-55-02']);
    const parks = { 'T-55-01': owned,
      'T-55-02': { identity: proof.approval.identity, fingerprint: parkFingerprint(publishFixture(f, statuses).state['T-55-02']), reference: 'reviewed fixture park' } };
    evidence = inventory(f, drained, proof, { parks });
    interrupt = true;
    const interrupted = await start.reconcile(evidence);
    assert.equal(interrupted.restart.stage, 'publishing');
    assert.match(interrupted.restart.holds[0].message, /injected interruption/);
    assert.throws(() => coordinatorView({ graphDir: f.graph, phase: 55 }), { code: 'EFFECT_HELD' });
    const republished = await start.reconcile(evidence);
    assert.equal(republished.restart.stage, 'publishing');
    assert.deepEqual(republished.restart.holds, []);
    const active = start.complete(evidence);
    assert.equal(active.mode, 'active');
    assert.equal(active.owner.owner_id, ownerId);
    assert.equal(active.owner.pid, old.pid);
    assert.deepEqual(active.restart.approval.approval.enrollment, enrollment);
    const parentObserver = createRunController({ ownerId });
    assert.throws(() => parentObserver.attachRestartOwner(f.graph, active.binding,
      { transition: active.restart.id, enrollment }), { code: 'EPIC_OWNER_REQUIRED' });
    assert.equal(active.owner.epoch, republished.owner.epoch);
    assert.equal(active.checkpoint.parks['T-55-01'].reference, 'owned fixture park');
    assert.equal(active.checkpoint.parks['T-55-03'].kind, 'escalation');
    assert.equal(active.restart.prior_checkpoint.parks['T-55-01'], undefined);

    const neighborEnrollment = { ...enrollment, id: 'phase-56' };
    const neighbor = createRestart({ graphDir: f.graph, phase: 56, ownerPid: process.pid, ownerId,
      enrollment: neighborEnrollment, fixtureIO: io });
    const neighborProof = approval(neighbor.status().identity, Date.now());
    neighborProof.approval.enrollment = neighborEnrollment;
    const neighborDrain = neighbor.request('bind-legacy', neighborProof);
    const neighborEvidence = inventory(f, neighborDrain, neighborProof);
    const neighborPrepared = await neighbor.reconcile(neighborEvidence);
    assert.deepEqual(neighborPrepared.restart.holds, []);
    const legacy = neighbor.complete(neighborEvidence);
    assert.equal(legacy.mode, 'legacy');
    const attached = parentObserver.attachRestartOwner(f.graph, legacy.binding,
      { transition: legacy.restart.id, enrollment: neighborEnrollment });
    assert.deepEqual(attached, legacy.binding);
    assert.throws(() => parentObserver.attachRestartOwner(f.graph, legacy.binding,
      { transition: legacy.restart.id, enrollment }), { code: 'EPIC_OWNER_REQUIRED' });
    const legacyView = coordinatorView({ graphDir: f.graph, phase: 56, reference: legacy.binding });
    assert.deepEqual(legacyView.authorizedIds, ['T-56-01']);
    assert.throws(() => authenticateEpicBinding(f.graph, legacy.binding), { code: 'EPIC_OWNER_REQUIRED' });
    const bObserver = authenticateEpicObserver(f.graph, legacy.binding);
    const aObserver = authenticateEpicObserver(f.graph, active.binding);
    assert.deepEqual(Object.keys(readEpicView({ graphDir: f.graph, epicBinding: bObserver }).state), ['T-56-01']);
    assert.ok(!readEpicView({ graphDir: f.graph, epicBinding: aObserver }).state['T-56-01']);
    assert.throws(() => coordinatorView({ graphDir: f.graph, phase: 56, reference: active.binding }),
      { code: 'EPIC_OWNER_REQUIRED' });

    const preload = path.join(f.area, 'fixture-authority.cjs');
    fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.area)} });`);
    const stop = session => {
      const env = { ...process.env, SHIPYARD_GRAPH_DIR: f.graph, SHIPYARD_STOP_GATE: 'on', NODE_OPTIONS: '--require=' + preload };
      return execFileSync(process.execPath, [path.resolve(__dirname, scripts, 'stop-gate.cjs')], {
        cwd: f.root, env, input: JSON.stringify({ session_id: session, cwd: f.root, stop_hook_active: false }), encoding: 'utf8',
      });
    };
    const previousGraph = process.env.SHIPYARD_GRAPH_DIR;
    process.env.SHIPYARD_GRAPH_DIR = f.graph;
    try {
      arm(f.root, 'active-session', { graphDir: f.graph, epicBinding: active.binding });
      arm(f.root, 'legacy-session', { graphDir: f.graph, epicBinding: legacy.binding });
    } finally {
      if (previousGraph === undefined) delete process.env.SHIPYARD_GRAPH_DIR;
      else process.env.SHIPYARD_GRAPH_DIR = previousGraph;
    }
    assert.doesNotMatch(stop('active-session'), /T-56-01|scope is pending/);
    const bStop = stop('legacy-session');
    assert.match(bStop, /T-56-01/);
    assert.doesNotMatch(bStop, /T-55-/);
    const ctl = createRunController();
    const bOwner = ctl.attachEpic(f.graph, legacy.binding, { publication: true });
    const ownAggregate = bindEffectTarget({ worktree: f.root, branch: 'epic/b' });
    const foreignAggregate = bindEffectTarget({ worktree: f.root, branch: 'epic/a' });
    assert.equal(ctl.assertTargetOwner(bOwner, ownAggregate).mode, 'active');
    assert.throws(() => ctl.assertTargetOwner(bOwner, foreignAggregate), { code: 'EPIC_MEMBERSHIP_MISMATCH' });
    const untouched = createGraphRunStore(f.graph).read().epics[epicKey(legacy.binding)];

    await assert.rejects(aggregate.invoke(active.binding, ['create', 'epic/a', 'main']), /lost the remote acknowledgement/);
    const draft = await aggregate.invoke(active.binding, ['reconcile']);
    const ready = ['ready', 'epic/a', '--pr', String(draft.pr), '--head', aggregate.heads['epic/a']];
    await assert.rejects(aggregate.invoke(active.binding, ready), {
      code: 'EFFECT_HELD',
      message: /fixture ready readback unavailable/,
    });
    const readyIntent = 'aggregate-ready-' + digest(['github:' + repo, 'refs/heads/epic/a', 'refs/heads/main',
      draft.pr, aggregate.heads['epic/a'], aggregate.heads.main]);
    const pending = Object.values(createGraphRunStore(f.graph).read().epics[epicKey(active.binding)].checkpoint.intents)
      .find(effect => effect.operation.action === 'aggregate-ready');
    assert.equal(pending.intent_id, readyIntent);
    assert.equal(pending.status, 'linked');
    aggregate.restoreReadyReadback();

    const { completeNativeRestart, completedNativeRollback } = require(scripts + 'epic-coordinator.cjs');
    const runtime = require(scripts + 'epic-runtime.cjs');
    const identity = { pid: process.pid, group: process.pid, started: 'fixture rollback worker process' };
    const rollbackOwner = 'epic-coordinator-v1-' + process.pid + '-' + runtime.digest(identity.started);
    const info = { common: f.common, scope: { graph_dir: f.graph, phase: 55 },
      members: ['T-55-01', 'T-55-02', 'T-55-03'] };
    const withdrawingOwner = ctl.attachEpic(f.graph, active.binding);
    ctl.updateEpic(withdrawingOwner, checkpoint => {
      checkpoint.recovery.coordinator = { enrollment_id: enrollment.id, scope: info.scope, intake: false,
        grant_digest: enrollment.digest, integration_oid: enrollment.integration_oid };
      checkpoint.recovery.rollback_authority = { native_restart: true, reason: 'approval_withdrawn',
        grant_digest: enrollment.digest, integration_oid: enrollment.integration_oid };
    }, { closeNativeIntake: true });
    process.kill(-old.pid, 'SIGTERM');
    await exited;
    const back = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, ownerId: rollbackOwner,
      enrollment, fixtureIO: io });
    const rollbackProof = { ...approval(back.status().identity, Date.now()), direction: 'rollback' };
    rollbackProof.approval.enrollment = enrollment;
    const closed = back.request('rollback', rollbackProof);
    assert.throws(() => ctl.attachEpic(f.graph, active.binding, { publication: true }), { code: 'EFFECT_HELD' });
    const rollbackEvidence = inventory(f, closed, rollbackProof);
    statuses['T-56-01'] = 'merged';
    interruptRollback = true;
    const heldRollback = await back.reconcile(rollbackEvidence);
    assert.equal(heldRollback.restart.stage, 'reconciling');
    assert.match(heldRollback.restart.holds[0].message, /after aggregate reconciliation/);
    assert.throws(() => coordinatorView({ graphDir: f.graph, phase: 55 }), { code: 'EFFECT_HELD' });
    const controller = runtime.controllerFor(info, { ownerId: rollbackOwner });
    const rolledBack = await completeNativeRestart({
      native: { restart: back, enrollment, readEvidence: () => inventory(f, back.status(), rollbackProof) },
      controller, info, ownerId: rollbackOwner, identify: () => identity, direction: 'rollback',
      deadline: Date.now() + 10_000, upperBound: rollbackProof.deadline_at, grace: rollbackProof.grace_ms,
      pollMs: 1, reauthorize() {},
    });
    assert.equal(rolledBack.restart.id, closed.restart.id);
    assert.equal(rolledBack.restart.stage, 'complete');
    assert.deepEqual(completedNativeRollback(back.status(), info, enrollment.id), { kind: 'withdrawn', reason: 'approval_withdrawn' });
    assert.equal(completedNativeRollback(back.status(), info, 'unrelated-enrollment'), null);
    assert.equal(controller.read().owner.lease_id, rolledBack.binding.lease_id);
    assert.equal(rolledBack.mode, 'legacy');
    assert.equal(rolledBack.owner.epoch, active.owner.epoch + 1);
    assert.equal(reconciled.length, 2);
    for (const { binding, result } of reconciled) {
      assert.equal(binding.epoch, rolledBack.owner.epoch);
      assert.equal(result.pr, draft.pr);
      assert.equal(result.draft, false);
    }
    await assert.rejects(aggregate.invoke(active.binding, ready), { code: 'SESSION_FENCED' });
    assert.equal((await aggregate.invoke(rolledBack.binding, ready)).pr, draft.pr);
    assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr], ['ready', 'epic/a', draft.pr]]);
    assert.equal(publication.readPublished({ graphDir: f.graph }).state['T-56-01'].status, 'merged');
    assert.equal(gitGuardStatus(f.root).mode, 'active');
    assert.throws(() => ctl.attachEpic(f.graph, active.binding, { publication: true }), { code: 'SESSION_FENCED' });
    assert.equal(readEpicView({ graphDir: f.graph, epicBinding: aObserver }).ok, false);
    assert.equal(readEpicView({ graphDir: f.graph, epicBinding: bObserver }).front.fixpoint, true);
    assert.deepEqual(createGraphRunStore(f.graph).read().epics[epicKey(legacy.binding)], untouched);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.graph, 'escalations.json'), 'utf8')), escalations);
  });
}

for (const [tracked, moved] of [[true, null], [false, 'base'], [true, 'head'], [false, 'preflight'], [true, 'untouched'], [false, 'legacy'], [false, 'legacy-ordinary'], [true, 'legacy-running'], [false, 'ordinary'], [true, 'split'], [false, 'split-restart'], [false, 'moved-link-split']]) {
  test(`restart hands verified unapplied aggregate readiness to its successor (${tracked ? 'tracked' : 'ignored'}, ${moved || 'stable'})`, async t => {
    const f = fixture(t, tracked);
    const repo = 'fixture/disposable';
    f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
    f.git('config', 'protocol.allow', 'never');
    f.git('branch', 'epic/a');
    fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
    const legacy = moved === 'legacy' || moved === 'legacy-ordinary';
    const legacyRunning = moved === 'legacy-running';
    const ordinary = moved === 'ordinary' || moved === 'legacy-ordinary' || legacyRunning;
    const untouched = moved === 'untouched' || legacy;
    let rejectReady = true;
    let reviewCount = 0;
    const aggregate = aggregateFixture(f, repo, ['epic/a'], {
      interruptReadyReadback: ordinary,
      beforeReady() {
        if (rejectReady) throw new Error('fixture stopped before GitHub applied readiness');
      },
      beforeReview() {
        if (untouched && ++reviewCount === 2) throw new Error('fixture stopped after reserving readiness');
      },
    });
    const predecessor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const exited = once(predecessor, 'exit');
    t.after(() => { if (predecessor.exitCode === null && predecessor.signalCode === null) process.kill(-predecessor.pid, 'SIGKILL'); });
    const terminal = Object.fromEntries(Object.keys(f.rows).map(ticket => [ticket, 'merged']));
    const fixtureIO = { async step(script, args, options) {
      if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      if (script === 'git') return true;
      if (script === 'deliver-dispatch.cjs') return aggregate.run(args.slice(1), options);
      assert.equal(script, 'state-sync.cjs');
      return publishFixture(f, terminal);
    } };
    publishFixture(f, terminal);
    const start = createRestart({ graphDir: f.graph, phase: 55, ownerPid: predecessor.pid, fixtureIO });
    const proof = approval(start.status().identity, Date.now());
    const first = start.request('activate', proof);
    const rebuilt = await start.reconcile(inventory(f, first, proof));
    assert.deepEqual(rebuilt.restart.holds, []);
    const active = start.complete(inventory(f, rebuilt, proof));
    await assert.rejects(aggregate.invoke(active.binding, ['create', 'epic/a', 'main']), /lost the remote acknowledgement/);
    const draft = await aggregate.invoke(active.binding, ['reconcile']);
    const ready = ['ready', 'epic/a', '--pr', String(draft.pr), '--head', aggregate.heads['epic/a']];
    await assert.rejects(aggregate.invoke(active.binding, ready),
      untouched ? /after reserving readiness/ : /before GitHub applied/);
    assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr]]);
    const intent = Object.values(createRepositoryEffectStore().read().intents)
      .find(claim => claim.operation.action === 'aggregate-ready');
    assert.equal(intent.progress?.ready, untouched ? undefined : 'running');
    async function crashRunner(binding) {
      const controllerModule = path.resolve(__dirname, scripts, 'run-controller.cjs');
      const runner = spawn(process.execPath, ['-e', `
        require('node:os').userInfo = () => ({ homedir: process.argv[1] });
        const controller = require(process.argv[2]).createRunController();
        const owner = controller.attachEpic(process.argv[3], JSON.parse(process.argv[4]), { publication: true });
        const action = 'aggregate-ready';
        const id = process.argv[5];
        const { runner } = controller.acquireEffectRunner(owner, id, action);
        controller.withEffectRunner(owner, id, action, runner, claim => { claim.runner.group = process.pid; });
        console.log('runner persisted');
        setInterval(() => {}, 1000);
      `, f.area, controllerModule, f.graph, JSON.stringify(binding), intent.intent_id],
      { cwd: f.root, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
      const runnerExited = once(runner, 'exit');
      t.after(() => { if (runner.exitCode === null && runner.signalCode === null) process.kill(-runner.pid, 'SIGKILL'); });
      assert.equal((await Promise.race([
        once(runner.stdout, 'data').then(([chunk]) => String(chunk).trim()),
        runnerExited.then(() => 'runner exited'),
      ])), 'runner persisted');
      process.kill(-runner.pid, 'SIGKILL');
      await runnerExited;
      assert.equal(Object.values(createRepositoryEffectStore().read().intents)
        .find(claim => claim.intent_id === intent.intent_id).runner.pid, runner.pid);
    }
    if (tracked) await crashRunner(active.binding);
    process.kill(-predecessor.pid, 'SIGKILL');
    await exited;
    const successor = moved && moved !== 'split-restart' ? null : spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      { detached: true, stdio: 'ignore' });
    const successorExited = successor && once(successor, 'exit');
    t.after(() => {
      if (successor && successor.exitCode === null && successor.signalCode === null) process.kill(-successor.pid, 'SIGKILL');
    });
    const restart = createRestart({ graphDir: f.graph, phase: 55, ownerPid: successor?.pid ?? process.pid, fixtureIO });
    const resumedProof = approval(restart.status().identity, Date.now());
    const pending = restart.request('resume', resumedProof);
    aggregate.withholdReadyReadback(draft.pr);
    const held = await restart.reconcile(inventory(f, pending, resumedProof));
    assert.equal(held.restart.stage, 'reconciling');
    assert.match(held.restart.holds[0].message, /fixture ready readback unavailable/);
    assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr]]);
    aggregate.restoreReadyReadback();
    const reconciled = await restart.reconcile(inventory(f, pending, resumedProof));
    assert.deepEqual(reconciled.restart.holds, []);
    let completed = restart.complete(inventory(f, reconciled, resumedProof));
    assert.equal(completed.owner.epoch, active.owner.epoch + 1);
    assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr]]);
    await assert.rejects(aggregate.invoke(active.binding, ready), { code: 'SESSION_FENCED' });
    if (legacy || legacyRunning) {
      const claim = Object.values(createRepositoryEffectStore().read().intents)
        .find(item => item.intent_id === intent.intent_id);
      createGraphRunStore(f.graph).transact(graph => {
        const history = graph.epics[epicKey(completed.binding)].restart.reconciled.continuations;
        history[intent.intent_id] = legacyRunning ? { ...history[intent.intent_id], receipt: digest(claim) }
          : { stage: 'untouched', receipt: digest(claim) };
      });
    }
    const currentFront = () => readEpicView({ graphDir: f.graph,
      epicBinding: authenticateEpicObserver(f.graph, completed.binding) });
    const recovery = currentFront();
    assert.equal(recovery.ok, true, recovery.reason);
    assert.equal(recovery.front.actionable_count, 0);
    assert.equal(recovery.front.fixpoint, false);
    assert.deepEqual(recovery.front.aggregate_ready, [{ intent_id: recovery.outstandingEffects[0],
      repo, epic: 'epic/a', phase: 55, pr: draft.pr, head: aggregate.heads['epic/a'], base_oid: aggregate.heads.main }]);
    const [target] = recovery.front.aggregate_ready;
    if (tracked) {
      await crashRunner(completed.binding);
      assert.deepEqual(currentFront().front.aggregate_ready, [target]);
    }
    const resumeReady = ['ready', target.epic, '--pr', String(target.pr),
      '--head', target.head, '--base-oid', target.base_oid, '--continuation', target.intent_id];
    if (successor && !moved) {
      await assert.rejects(aggregate.invoke(completed.binding, resumeReady), /before GitHub applied/);
      assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr]]);
      assert.equal(Object.values(createRepositoryEffectStore().read().intents)
        .find(claim => claim.intent_id === intent.intent_id).progress.readiness_attempt_epoch, completed.owner.epoch);
      process.kill(-successor.pid, 'SIGKILL');
      await successorExited;
      const again = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, fixtureIO });
      const proof = approval(again.status().identity, Date.now());
      const prepared = again.request('resume', proof);
      const verified = await again.reconcile(inventory(f, prepared, proof));
      assert.deepEqual(verified.restart.holds, []);
      completed = again.complete(inventory(f, verified, proof));
      assert.equal(completed.owner.epoch, active.owner.epoch + 2);
      assert.deepEqual(currentFront().front.aggregate_ready, [target]);
    }
    rejectReady = false;
    if (moved === 'split' || moved === 'split-restart') {
      const graph = createGraphRunStore(f.graph);
      const key = epicKey(completed.binding);
      const effectKey = intentKey(completed.binding, target.intent_id);
      const linked = graph.read().epics[key].checkpoint.intents[effectKey];
      assert.equal((await aggregate.invoke(completed.binding, ready)).state, 'ready');
      graph.transact(state => { state.epics[key].checkpoint.intents[effectKey] = linked; });
      assert.equal(currentFront().front.fixpoint, false);
      assert.deepEqual(currentFront().front.aggregate_ready, [target]);
      if (successor) {
        process.kill(-successor.pid, 'SIGKILL');
        await successorExited;
        const again = createRestart({ graphDir: f.graph, phase: 55, ownerPid: process.pid, fixtureIO });
        const proof = approval(again.status().identity, Date.now());
        const pending = again.request('resume', proof);
        const reconciled = await again.reconcile(inventory(f, pending, proof));
        assert.deepEqual(reconciled.restart.holds, []);
        completed = again.complete(inventory(f, reconciled, proof));
      } else {
        assert.equal((await aggregate.invoke(completed.binding, resumeReady)).state, 'ready');
      }
      assert.equal(graph.read().epics[key].checkpoint.intents[effectKey].status, 'settled');
      assert.equal(currentFront().front.fixpoint, true);
      assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr], ['ready', 'epic/a', draft.pr]]);
      return;
    }
    if (ordinary) {
      await assert.rejects(aggregate.invoke(completed.binding, ready), { code: 'EFFECT_HELD' });
      if (legacy || legacyRunning) createRepositoryEffectStore().transact(state => {
        delete state.intents[intentKey(completed.binding, target.intent_id)].progress.readiness_attempt_epoch;
      });
      assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr], ['ready', 'epic/a', draft.pr]]);
      aggregate.restoreReadyReadback();
      aggregate.moveRevision(draft.pr, 'base', 'e'.repeat(40), false);
      await assert.rejects(aggregate.invoke(completed.binding, resumeReady), { code: 'EFFECT_HELD' });
      assert.equal(currentFront().front.fixpoint, false);
      assert.deepEqual(currentFront().front.aggregate_ready, [target]);
      assert.equal(Object.values(createRepositoryEffectStore().read().intents)
        .find(claim => claim.intent_id === intent.intent_id).progress.readiness_attempt_epoch,
        legacy || legacyRunning ? undefined : completed.owner.epoch);
      assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr], ['ready', 'epic/a', draft.pr]]);
      return;
    }
    if (moved === 'moved-link-split') {
      const shared = createRepositoryEffectStore().read().intents[intentKey(completed.binding, target.intent_id)];
      assert.equal(shared.status, 'linked');
      createGraphRunStore(f.graph).transact(state => {
        state.epics[epicKey(completed.binding)].checkpoint.intents[intentKey(completed.binding, target.intent_id)].status = 'prepared';
      });
      aggregate.moveRevision(draft.pr, 'base', 'e'.repeat(40), true);
      const recovered = await aggregate.invoke(completed.binding, resumeReady);
      assert.equal(recovered.state, 'superseded');
      assert.equal(recovered.draft, true);
      assert.equal(currentFront().front.fixpoint, true);
      assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr]]);
      return;
    }
    if (moved === 'preflight') aggregate.moveDuringPreflight(draft.pr, 'base', 'e'.repeat(40), false);
    else if (moved && !untouched) aggregate.moveRevision(draft.pr, moved, 'e'.repeat(40), moved === 'head');
    const result = await aggregate.invoke(completed.binding, resumeReady);
    const superseded = moved && !untouched;
    assert.equal(result.state, superseded ? 'superseded' : 'ready');
    assert.equal(result.draft, moved === 'head');
    assert.equal(currentFront().front.fixpoint, true);
    assert.equal(currentFront().front.aggregate_ready, undefined);
    if (!superseded) assert.equal((await aggregate.invoke(completed.binding, ready)).state, 'ready');
    assert.deepEqual(aggregate.mutations, [['create', 'epic/a', draft.pr], ...(superseded ? [] : [['ready', 'epic/a', draft.pr]])]);
  });
}

for (const tracked of [true, false]) {
  test(`cold start initializes only the caller's aggregate ref (${tracked ? 'tracked' : 'ignored'})`, t => {
    const f = fixture(t, tracked);
    const remote = path.join(f.area, 'origin.git');
    f.git('push', '-q', remote, 'main');
    f.git('remote', 'set-url', 'origin', 'git@github.com:fixture/disposable.git');
    f.git('config', 'protocol.allow', 'never');
    f.git('config', 'protocol.ssh.allow', 'always');
    fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
    const head = f.git('rev-parse', 'HEAD');
    const ctl = createRunController({ leaseTtlMs: 120_000 });
    const active = ctl.beginEpic(bindEpic({ graphDir: f.graph, phase: 55 }));
    transitionGitGuard(f.root, prompt => ({ ...prompt, intakeClosed: true, inventoryComplete: true, processes: [] }));
    const legacy = bindLegacyFixture(f, ctl, {});
    const store = createGraphRunStore(f.graph);
    const trace = path.join(f.area, 'transport.log');
    const ssh = path.join(f.area, 'fixture-ssh');
    const preload = path.join(f.area, 'fixture-authority.cjs');
    fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.area)} });`);
    fs.writeFileSync(ssh, `#!${process.execPath}
const command = /^(git-upload-pack|git-receive-pack) 'fixture\\/disposable\\.git'$/.exec(process.argv.at(-1));
if (!command) process.exit(65);
require('node:fs').appendFileSync(${JSON.stringify(trace)}, command[1] + '\\n');
const child = require('node:child_process').spawnSync(command[1], [${JSON.stringify(remote)}], { stdio: 'inherit' });
process.exit(child.status ?? 1);
`, { mode: 0o700 });
    const env = { ...process.env, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh', NODE_OPTIONS: '--require=' + preload };
    delete env.SHIPYARD_EPIC_BINDING;
    const options = { cwd: f.root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 };
    const invoke = (binding, branch) => execFileSync(process.execPath, [path.resolve(__dirname, scripts, 'epic-restart.cjs'),
      'git-effect', '--graph', f.graph, '--phase', String(binding.phase), '--binding', JSON.stringify(binding),
      '--action', 'ensure', '--branch', branch, '--worktree', f.root], options);

    for (const [owner, branch, neighbor, foreign] of [[active, 'epic/a', legacy, 'epic/b'], [legacy, 'epic/b', active, 'epic/a']]) {
      const before = store.read().epics[epicKey(neighbor.binding)];
      assert.throws(() => execFileSync('bash', [path.resolve(__dirname, scripts, 'epic-branch.sh'), 'ensure', branch, 'main'], options),
        error => error.status === 75 && error.stderr.includes('requires an authenticated reservation'));
      assert.throws(() => invoke(owner.binding, foreign), error => error.status === 75 && error.stderr.includes('TARGET_UNVERIFIED'));
      const result = JSON.parse(invoke(owner.binding, branch));
      assert.equal(result.action, 'ensure');
      assert.equal(f.git('rev-parse', 'refs/heads/' + branch), head);
      assert.equal(f.git('--git-dir=' + remote, 'rev-parse', 'refs/heads/' + branch), head);
      assert.equal(JSON.parse(invoke(owner.binding, branch)).intent, result.intent);
      assert.deepEqual(store.read().epics[epicKey(neighbor.binding)], before);
    }
    assert.equal(fs.readFileSync(trace, 'utf8').split('\n').filter(line => line === 'git-receive-pack').length, 2);
    assert.equal(store.read().epics[epicKey(legacy.binding)].mode, 'legacy');
  });
}

for (const [interrupted, scenario] of [[false, 'on success'], [true, 'after partial removal'],
  ['owner-loss', 'after coordinator loss'], ['settlement-split', 'after split settlement'],
  ['linked-refusal', 'after a refusal before Git'], ['linked-owner-loss', 'after a crash before Git'],
  ['linked-split', 'after a split link before Git']]) test(
  `upgraded legacy cleanup preserves the active worktree ${scenario}`, async t => {
  const f = fixture(t);
  const repo = 'fixture/disposable';
  f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
  f.git('config', 'protocol.allow', 'never');
  const wtRoot = path.join(f.area, '.wt-project');
  const a = 'T-55-01';
  const b = 'T-56-01';
  const wtA = path.join(wtRoot, a);
  const wtB = path.join(wtRoot, b);
  f.git('worktree', 'add', '-qb', 'ticket/a', wtA);
  f.git('worktree', 'add', '-qb', 'ticket/b', wtB);
  const head = f.git('rev-parse', 'HEAD');
  const ctl = createRunController();
  const active = ctl.beginEpic(bindEpic({ graphDir: f.graph, phase: 55 }));
  const scope = bindEpic({ graphDir: f.graph, phase: 56 });
  const proof = rolloutProof(approval(ctl.readEpic(scope).identity, Date.now()), ctl.readEpic(scope).identity, 'bind-legacy', Date.now());
  const requested = ctl.requestRestart(scope, 'bind-legacy', proof);
  const guard = transitionGitGuard(f.root, challenge => ({
    ...challenge, intakeClosed: true, inventoryComplete: true, processes: [],
  }));
  assert.equal(guard.mode, 'active');
  const id = requested.restart.id;
  const splitSettlement = interrupted === 'settlement-split';
  const splitLink = interrupted === 'linked-split';
  const diedBeforeGit = interrupted === 'linked-owner-loss' || splitLink;
  const predecessor = interrupted === 'owner-loss' || splitSettlement || diedBeforeGit
    ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }) : null;
  const exited = predecessor && once(predecessor, 'exit');
  if (predecessor) t.after(() => {
    if (predecessor.exitCode === null && predecessor.signalCode === null) predecessor.kill('SIGKILL');
  });
  const owner = ctl.takeRestart(scope, id, { quiescence: { transition: id, generation: guard.generation },
    ownerPid: predecessor?.pid ?? process.pid });
  const initialInventory = ctl.restartInventory(scope, id);
  ctl.prepareRestartPublication(scope, id, owner, { parks: {}, continuations: {}, observation: {}, inventory: initialInventory });
  const statuses = {
    [a]: { status: 'merged', reapable: true, pr: 1, head_sha: head, pr_binding: { number: 1, branch: 'ticket/a', repo } },
    [b]: { status: 'merged', reapable: true, pr: 2, head_sha: head, pr_binding: { number: 2, branch: 'ticket/b', repo } },
  };
  publishFixture(f, statuses);
  ctl.recordRestartPublication(scope, id, createGraphRunStore(f.graph).readPublicationHead());
  const { binding } = ctl.finishRestart(scope, id, () => {});

  const bin = path.join(f.area, 'bin');
  const preload = path.join(f.area, 'fixture-authority.cjs');
  const trace = path.join(f.area, 'gh-trace.jsonl');
  fs.mkdirSync(bin);
  const storeFile = path.join(f.area, '.local', 'state', 'shipyard', 'delivery-effects', 'effects.json');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.area)} });
if (['kill', 'refuse'].includes(process.env.FIXTURE_CLEANUP_LINK_CUT)) {
  const file = ${JSON.stringify(require.resolve(scripts + 'run-controller.cjs'))};
  const original = require(file);
  require.cache[file].exports = { ...original, createRunController(...args) {
    const controller = original.createRunController(...args);
    return { ...controller, linkEffect(...parameters) {
      const grant = controller.linkEffect(...parameters);
      if (grant.granted && grant.claim.operation.action === 'cleanup') {
        if (process.env.FIXTURE_CLEANUP_LINK_CUT === 'kill') process.kill(process.pid, 'SIGKILL');
        throw new Error('test refused cleanup before Git');
      }
      return grant;
    } };
  } };
}
const splitStatus = process.env.FIXTURE_CLEANUP_SPLIT === '1' ? 'settled'
  : process.env.FIXTURE_CLEANUP_LINK_CUT === 'split' ? 'linked' : null;
if (splitStatus) {
  const fs = require('node:fs');
  const file = ${JSON.stringify(storeFile)};
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (to === file && Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).intents).some(entry =>
      entry.operation.action === 'cleanup' && entry.status === splitStatus)) process.kill(process.pid, 'SIGKILL');
  };
}`);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n');
const endpoint = args.find(arg => arg.startsWith('repos/'));
if (endpoint === 'repos/${repo}/pulls/2') {
  console.log(JSON.stringify({ number: 2, state: 'closed', merged: true,
    base: { repo: { full_name: '${repo}' } }, head: { ref: 'ticket/b', sha: '${head}', repo: { full_name: '${repo}' } } }));
} else if (endpoint === 'repos/${repo}/pulls?state=open&per_page=100') {
  console.log('[[]]');
} else process.exit(1);
`, { mode: 0o700 });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const deletion = args.includes('update-ref') && args.includes('-d') && args.includes('refs/heads/ticket/b');
if (process.env.FIXTURE_CLEANUP_DELETE_REFUSAL === '1' && deletion) process.exit(77);
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
if (process.env.FIXTURE_CLEANUP_DELETE_REFUSAL === '2' && deletion && result.status === 0)
  process.kill(process.ppid, 'SIGKILL');
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const invoke = (ticket, refuseDelete = false, { split = false, linkCut = '', reference = binding } = {}) =>
    execFileSync(process.execPath, [path.resolve(__dirname, scripts, 'epic-restart.cjs'),
    'git-effect', '--graph', f.graph, '--phase', '56', '--binding', JSON.stringify(reference), '--action',
    'cleanup', '--ticket', ticket, '--worktree', f.root], { cwd: f.root, encoding: 'utf8',
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
      SHIPYARD_GRAPH_DIR: f.graph, SHIPYARD_WORKTREE_ROOT: wtRoot, FIXTURE_CLEANUP_DELETE_REFUSAL: refuseDelete ? '1' : '0',
      FIXTURE_CLEANUP_SPLIT: split ? '1' : '0', FIXTURE_CLEANUP_LINK_CUT: linkCut },
      stdio: ['ignore', 'pipe', 'pipe'] });
  const before = createGraphRunStore(f.graph).read().epics[epicKey(active.binding)];
  assert.throws(() => invoke(a), error => error.status === 75 && error.stderr.includes('TARGET_UNVERIFIED'));
  assert.equal(fs.existsSync(trace), false);
  let interruptedIntent;
  if (splitSettlement) {
    assert.throws(() => invoke(b, false, { split: true }), error => error.signal === 'SIGKILL');
    assert.equal(fs.existsSync(wtB), false);
    assert.equal(f.git('branch', '--list', 'ticket/b'), '');
    const graph = createGraphRunStore(f.graph);
    const record = graph.read().epics[epicKey(binding)];
    const effects = createRepositoryEffectStore();
    const [settled] = Object.values(effects.read().intents).filter(entry => entry.operation.action === 'cleanup');
    const key = intentKey(binding, settled.intent_id);
    const linked = record.checkpoint.intents[key];
    assert.equal(linked.status, 'linked');
    assert.equal(settled.status, 'settled');
    assert.equal(settled.epoch, binding.epoch);
    assert.equal(record.coordinator_writer.coordinator_pid, predecessor.pid);
    const traceBeforeRestart = fs.readFileSync(trace, 'utf8');
    for (const dir of [path.join(path.dirname(storeFile), 'repository-effects.lock'), path.join(f.graph, 'runs', '.locks', 'runs.lock')]) {
      const file = path.join(dir, 'owner.json');
      const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(owner.pid, record.coordinator_writer.pid);
      fs.writeFileSync(file, JSON.stringify({ ...owner, at: '2000-01-01T00:00:00.000Z' }));
    }
    predecessor.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    graph.transact(state => {
      const expired = state.epics[epicKey(binding)].owner;
      expired.expires_at = Date.now() - 1;
      expired.acquired_at = expired.heartbeat_at = expired.expires_at - 1;
    });
    const restart = createRestart({ graphDir: f.graph, phase: 56, ownerPid: process.pid, fixtureIO: { step(script) {
      if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      if (script === 'git') return true;
      assert.equal(script, 'state-sync.cjs');
      return publishFixture(f, statuses);
    } } });
    const resume = approval(restart.status().identity, Date.now());
    const drained = restart.request('bind-legacy', resume);
    const evidence = () => {
      const input = inventory(f, drained, resume);
      input.repositories[0].worktrees = [f.root, wtA];
      return input;
    };
    const checkpoint = state => state.epics[epicKey(binding)].checkpoint.intents;
    assert.ok(settled.epoch > 0);
    effects.transact(state => { state.intents[key].epoch--; });
    graph.transact(state => { checkpoint(state)[key].epoch--; });
    const foreign = await restart.reconcile(evidence());
    assert.equal(foreign.restart.holds[0]?.code, 'EFFECT_HELD');
    assert.equal(graph.read().epics[epicKey(binding)].checkpoint.intents[key].status, 'linked');
    effects.transact(state => { state.intents[key] = settled; });
    graph.transact(state => {
      const { operation, resources } = checkpoint(state)[key];
      operation.head = 'f'.repeat(40);
      checkpoint(state)[key].fingerprint = digest({ operation, resources });
    });
    const moved = await restart.reconcile(evidence());
    assert.equal(moved.restart.holds[0]?.code, 'EFFECT_HELD');
    graph.transact(state => { checkpoint(state)[key] = linked; });
    const reconciled = await restart.reconcile(evidence());
    assert.equal(reconciled.restart.stage, 'publishing', JSON.stringify(reconciled.restart.holds));
    const completed = restart.complete(evidence());
    assert.equal(completed.mode, 'legacy');
    assert.equal(completed.owner.epoch, binding.epoch + 1);
    const front = require(scripts + 'epic-restart.cjs').coordinatorView({ graphDir: f.graph, phase: 56, reference: completed.binding });
    assert.deepEqual(front.outstanding, []);
    assert.equal(front.front.fixpoint, true);
    assert.deepEqual(graph.read().epics[epicKey(binding)].checkpoint.intents[key], settled);
    assert.deepEqual(graph.read().epics[epicKey(active.binding)], before);
    assert.equal(f.git('rev-parse', 'ticket/a'), head);
    assert.equal(fs.existsSync(wtA), true);
    assert.equal(fs.readFileSync(trace, 'utf8'), traceBeforeRestart);
    return;
  }
  if (diedBeforeGit || interrupted === 'linked-refusal') {
    const linkCut = splitLink ? 'split' : diedBeforeGit ? 'kill' : 'refuse';
    assert.throws(() => invoke(b, false, { linkCut }), error => diedBeforeGit
      ? error.signal === 'SIGKILL' : error.status === 75 && error.stderr.includes('test refused cleanup before Git'));
    const graph = createGraphRunStore(f.graph);
    const store = createRepositoryEffectStore();
    const [linked] = Object.values(store.read().intents).filter(entry => entry.operation.action === 'cleanup');
    const key = intentKey(binding, linked.intent_id);
    const local = () => graph.read().epics[epicKey(binding)].checkpoint.intents[key];
    const originalLocal = { ...linked, status: splitLink ? 'prepared' : 'linked' };
    assert.equal(linked.status, 'linked');
    assert.deepEqual(local(), originalLocal);
    assert.equal(f.git('rev-parse', 'ticket/b'), head);
    assert.equal(fs.existsSync(wtB), true);
    assert.equal(gitGuardStatus(f.root).lock, null);
    assert.equal(fs.existsSync(trace), false);

    if (diedBeforeGit) {
      if (splitLink) {
        const writer = graph.read().epics[epicKey(binding)].coordinator_writer;
        for (const dir of [path.join(path.dirname(storeFile), 'repository-effects.lock'), path.join(f.graph, 'runs', '.locks', 'runs.lock')]) {
          const file = path.join(dir, 'owner.json');
          const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
          assert.equal(owner.pid, writer.pid);
          fs.writeFileSync(file, JSON.stringify({ ...owner, at: '2000-01-01T00:00:00.000Z' }));
        }
      }
      predecessor.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      graph.transact(state => {
        const expired = state.epics[epicKey(binding)].owner;
        expired.expires_at = Date.now() - 1;
        expired.acquired_at = expired.heartbeat_at = expired.expires_at - 1;
      });
      const restart = createRestart({ graphDir: f.graph, phase: 56, ownerPid: process.pid, fixtureIO: { step(script) {
        if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
        if (script === 'git') return true;
        assert.equal(script, 'state-sync.cjs');
        return publishFixture(f, statuses);
      } } });
      const resume = approval(restart.status().identity, Date.now());
      const drained = restart.request('bind-legacy', resume);
      const evidence = () => {
        const input = inventory(f, drained, resume);
        input.repositories[0].worktrees = [f.root, wtA, wtB];
        return input;
      };
      const change = path.join(wtB, 'uncommitted');
      fs.writeFileSync(change, 'preserve this work');
      const dirty = await restart.reconcile(evidence());
      assert.equal(dirty.restart.holds[0]?.code, 'RESTART_EFFECT');
      assert.equal(fs.readFileSync(change, 'utf8'), 'preserve this work');
      assert.deepEqual(local(), originalLocal);
      fs.unlinkSync(change);
      const movedHead = f.git('commit-tree', f.git('rev-parse', 'HEAD^{tree}'), '-p', head, '-m', 'moved branch before cleanup');
      f.git('update-ref', 'refs/heads/ticket/b', movedHead, head);
      const moved = await restart.reconcile(evidence());
      assert.equal(moved.restart.holds[0]?.code, 'RESTART_EFFECT');
      assert.equal(f.git('rev-parse', 'ticket/b'), movedHead);
      assert.deepEqual(local(), originalLocal);
      f.git('update-ref', 'refs/heads/ticket/b', head, movedHead);
      if (splitLink) {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          rename(from, to);
          if (to === storeFile && JSON.parse(fs.readFileSync(to, 'utf8')).intents[key]?.status === 'settled') {
            throw new Error('test interrupted the graph settlement write');
          }
        };
        try {
          const stillSplit = await restart.reconcile(evidence());
          assert.match(stillSplit.restart.holds[0]?.message, /test interrupted the graph settlement write/);
        } finally { fs.renameSync = rename; }
        assert.deepEqual(local(), originalLocal);
        assert.equal(store.read().intents[key].settlement.disposition, 'not_applied');
      }
      const rebuilt = await restart.reconcile(evidence());
      assert.equal(rebuilt.restart.stage, 'publishing', JSON.stringify(rebuilt.restart.holds));
      const completed = restart.complete(evidence());
      assert.equal(completed.mode, 'legacy');
      assert.equal(local().settlement.disposition, 'not_applied');
      assert.deepEqual(store.read().intents[key], local());
      assert.equal(f.git('rev-parse', 'ticket/b'), head);
      assert.equal(fs.existsSync(wtB), true);
      assert.equal(fs.existsSync(trace), false);
      const front = require(scripts + 'epic-restart.cjs').coordinatorView({ graphDir: f.graph, phase: 56, reference: completed.binding });
      assert.deepEqual(front.outstanding, []);
      assert.notEqual(JSON.parse(invoke(b, false, { reference: completed.binding })).intent, linked.intent_id);
    } else {
      publishFixture(f, statuses);
      assert.equal(JSON.parse(invoke(b)).intent, linked.intent_id);
      assert.equal(local().settlement.disposition, 'applied');
      assert.deepEqual(store.read().intents[key], local());
    }
    assert.equal(fs.existsSync(wtB), false);
    assert.equal(f.git('branch', '--list', 'ticket/b'), '');
    assert.equal(f.git('rev-parse', 'ticket/a'), head);
    assert.equal(fs.existsSync(wtA), true);
    assert.deepEqual(graph.read().epics[epicKey(active.binding)], before);
    return;
  }
  if (interrupted) {
    assert.throws(() => invoke(b, true), error => error.status === 75 && error.stderr.includes('requires reconciliation'));
    assert.equal(fs.existsSync(wtB), false);
    assert.equal(f.git('rev-parse', 'ticket/b'), head);
    const store = createRepositoryEffectStore();
    const [retained] = Object.values(store.read().intents).filter(entry => entry.operation.action === 'cleanup');
    assert.equal(retained?.status, 'linked');
    interruptedIntent = retained.intent_id;
    const key = intentKey(binding, interruptedIntent);
    const graph = createGraphRunStore(f.graph);
    assert.deepEqual(retained, graph.read().epics[epicKey(binding)].checkpoint.intents[key]);
    if (predecessor) {
      predecessor.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      const restart = createRestart({ graphDir: f.graph, phase: 56, ownerPid: process.pid, fixtureIO: { step(script, args) {
        if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
        if (script === 'state-sync.cjs') return publishFixture(f, statuses);
        if (script === 'git') return true;
        assert.equal(script, 'gh');
        return JSON.parse(execFileSync('gh', args, { cwd: f.root, encoding: 'utf8',
          env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } }));
      } } });
      graph.transact(state => {
        const expired = state.epics[epicKey(binding)].owner;
        expired.expires_at = Date.now() - 1;
        expired.acquired_at = expired.heartbeat_at = expired.expires_at - 1;
      });
      const resume = approval(restart.status().identity, Date.now());
      const drained = restart.request('bind-legacy', resume);
      assert.equal(drained.restart.prior_owner.pid, predecessor.pid);
      const evidence = () => {
        const input = inventory(f, drained, resume);
        input.repositories[0].worktrees = [f.root, wtA];
        return input;
      };
      const previousEnv = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS,
        FIXTURE_CLEANUP_DELETE_REFUSAL: process.env.FIXTURE_CLEANUP_DELETE_REFUSAL };
      try {
        process.env.PATH = bin + path.delimiter + previousEnv.PATH;
        process.env.NODE_OPTIONS = '--require=' + preload;
        const moved = f.git('commit-tree', f.git('rev-parse', 'HEAD^{tree}'), '-p', head, '-m', 'moved branch at takeover');
        f.git('update-ref', 'refs/heads/ticket/b', moved, head);
        const changed = await restart.reconcile(evidence());
        assert.equal(changed.restart.holds[0]?.code, 'RESTART_EFFECT', JSON.stringify(changed.restart.holds));
        assert.equal(f.git('rev-parse', 'ticket/b'), moved);
        assert.deepEqual(store.read().intents[key], retained);
        f.git('update-ref', 'refs/heads/ticket/b', head, moved);
        process.env.FIXTURE_CLEANUP_DELETE_REFUSAL = '2';
        const stopped = await restart.reconcile(evidence());
        assert.equal(stopped.restart.stage, 'reconciling');
        assert.equal(stopped.restart.holds[0]?.code, 'RESTART_EFFECT', JSON.stringify(stopped.restart.holds));
        assert.equal(stopped.owner.epoch, binding.epoch + 1);
        assert.equal(f.git('branch', '--list', 'ticket/b'), '');
        assert.deepEqual(store.read().intents[key], retained);
        delete process.env.FIXTURE_CLEANUP_DELETE_REFUSAL;
        const reconciled = await restart.reconcile(evidence());
        assert.equal(reconciled.restart.stage, 'publishing', JSON.stringify(reconciled.restart.holds));
        const settled = store.read().intents[key];
        assert.equal(settled.epoch, binding.epoch);
        assert.equal(settled.status, 'settled');
        assert.deepEqual(settled.settlement.evidence, { action: 'cleanup', branch: 'ticket/b', before: head,
          worktree: wtB, worktree_absent: true, branch_absent: true, restart: drained.restart.id });
        assert.deepEqual(graph.read().epics[epicKey(binding)].checkpoint.intents[key], settled);
        assert.equal(restart.complete(evidence()).mode, 'legacy');
      } finally {
        for (const [name, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      assert.equal(f.git('rev-parse', 'ticket/a'), head);
      assert.equal(fs.existsSync(wtA), true);
      assert.deepEqual(graph.read().epics[epicKey(active.binding)], before);
      assert.equal(f.git('branch', '--list', 'ticket/b'), '');
      return;
    }

    store.transact(shared => { delete shared.intents[key]; });
    assert.throws(() => invoke(b), error => error.status === 75 && error.stderr.includes('exact linked reservation'));
    assert.equal(f.git('rev-parse', 'ticket/b'), head);
    store.transact(shared => { shared.intents[key] = retained; });

    const moved = f.git('commit-tree', f.git('rev-parse', 'HEAD^{tree}'), '-p', head, '-m', 'moved branch');
    f.git('update-ref', 'refs/heads/ticket/b', moved, head);
    assert.throws(() => invoke(b), error => error.status === 75 && error.stderr.includes('reserved cleanup head'));
    assert.equal(f.git('rev-parse', 'ticket/b'), moved);
    f.git('update-ref', 'refs/heads/ticket/b', head, moved);

    const generation = publishFixture(f, statuses).metadata.generation;
    assert.equal(generation, 2);
    assert.equal(JSON.parse(invoke(b)).intent, interruptedIntent);
    const settled = store.read().intents[key];
    assert.equal(settled.status, 'settled');
    assert.equal(settled.settlement.evidence.branch_absent, true);
    assert.deepEqual(settled, graph.read().epics[epicKey(binding)].checkpoint.intents[key]);
  } else assert.equal(JSON.parse(invoke(b)).action, 'cleanup');
  assert.equal(fs.existsSync(wtB), false);
  assert.equal(f.git('branch', '--list', 'ticket/b'), '');
  assert.equal(f.git('-C', wtA, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git('rev-parse', 'ticket/a'), head);
  assert.deepEqual(createGraphRunStore(f.graph).read().epics[epicKey(active.binding)], before);
  assert.equal(ctl.readEpic(scope).mode, 'legacy');
  const remoteReads = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(remoteReads.length >= 2);
  assert.ok(remoteReads.every(args => args[0] === 'api' && !args.includes('repos/' + repo + '/pulls/1')));
});

test('coordinator Jira decoding keeps null, assigned, missing and malformed observations distinct', () => {
  assert.deepEqual(decodeTrackerIssue({ fields: { status: { name: 'To Do' }, assignee: null } }), { status: 'To Do', assignee: 'none' });
  assert.deepEqual(decodeTrackerIssue({ status: { name: 'To Do' }, assignee: { accountId: 'owner' } }), { status: 'To Do', assignee: 'owner' });
  assert.ok(decodeTrackerIssue({ status: { statusCategory: { key: 'new' } }, assignee: null }).unknown);
  assert.ok(decodeTrackerIssue({ fields: { status: { name: 'To Do' } } }).unknown);
  assert.ok(decodeTrackerIssue({ fields: { status: { name: 'To Do' }, assignee: {} } }).unknown);
});

test('coordinator runs three fresh Jira stages and a setup revocation never reaches the native host', async t => {
  const f = fixture(t);
  for (const [ticket, row] of Object.entries(f.rows)) {
    Object.assign(row, { depends_on: row.depends_on || [], pr_base: row.epic,
      jira: `DEMO-${row.phase === 55 ? ticket.slice(-2) : '5601'}`,
      files: ['ticket-source.txt'], plan: `.planning/${ticket}.md` });
    fs.writeFileSync(path.join(f.root, row.plan), `# ${ticket}\n`);
  }
  fs.writeFileSync(path.join(f.graph, 'tickets.json'), JSON.stringify({ tickets: f.rows }));
  fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false }, pipeline: { jira_todo_statuses: 'To Do' },
  }));
  f.git('branch', 'epic/a');
  f.git('push', '-q', 'origin', 'epic/a');
  f.git('remote', 'set-url', 'origin', 'git@github.com:fixture-t5509/demo.git');
  const preload = path.join(f.area, 'fixture-authority.cjs');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.area)} });\n`);
  const ssh = path.join(f.area, 'offline-ssh');
  fs.writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$T5509_TEST_ORIGIN"\n', { mode: 0o700 });
  const now = Date.now();
  const ctl = createRunController({ now: () => now });
  const scope = bindEpic({ graphDir: f.graph, phase: 55 });
  rolloutProof(approval(ctl.readEpic(scope).identity, now), ctl.readEpic(scope).identity, 'activate', now);
  const epic = ctl.beginEpic(scope);
  assert.equal(transitionGitGuard(f.root, challenge => ({ ...challenge, intakeClosed: true, inventoryComplete: true, processes: [] })).mode, 'active');
  f.admission = { now, oid: f.git('rev-parse', 'HEAD') };
  const env = { ...process.env, NODE_OPTIONS: '--require=' + preload, SHIPYARD_EPIC_BINDING: JSON.stringify(epic.binding),
    GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh', T5509_TEST_ORIGIN: path.join(f.area, 'origin.git'),
    SHIPYARD_WORKTREE_ROOT: path.join(f.area, 'worktrees'), SHIPYARD_CAPACITY_STORE: path.join(f.area, 'capacity'),
    SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test' };
  const dispatch = require(scripts + 'deliver-dispatch.cjs');
  const options = { cwd: f.root, env, now: () => now, ensureDependencies() {} };
  const statuses = {};
  const reads = [];
  async function host(command, ...args) {
    let output = '';
    await dispatch.main([command, ...args, '--graph-dir', f.graph], { write: chunk => { output += chunk; } }, options);
    return JSON.parse(output);
  }
  function readJira(challenge, assignee = null) {
    reads.push([challenge.jira_key, challenge.stage]);
    return decodeTrackerIssue({ fields: { status: { name: 'To Do' }, assignee } });
  }
  const record = (ticket, challenge, reply) => host('record-tracker', ticket, '--claim', challenge.claim,
    '--challenge', challenge.challenge, '--status', reply.status, '--assignee', reply.assignee);
  const first = 'T-55-01';
  publishFixture(f, statuses);
  const claim = await host('tracker-challenge', first, '--stage', 'claim');
  const issue = readJira(claim);
  for (const change of ['B2', 'B3', 'B4']) {
    fs.writeFileSync(path.join(f.root, f.rows['T-56-01'].plan), change);
    publishFixture(f, statuses);
  }
  assert.equal((await record(first, claim, issue)).eligible, true);
  await assert.rejects(record(first, claim, issue), { code: 'TRACKER_STALE' });
  const prepared = await host('prepare', first, '--claim', claim.claim, '--runtime', 'codex');
  const setup = await host('tracker-challenge', first, '--stage', 'setup', '--claim', prepared.claim);
  assert.equal((await record(first, setup, readJira(setup))).eligible, true);
  assert.equal((await host('confirm-setup', first, '--claim', prepared.claim)).status, 'prepared');
  const native = await host('tracker-challenge', first, '--stage', 'native', '--claim', prepared.claim);
  assert.equal((await record(first, native, readJira(native))).eligible, true);
  const { inspectNative } = require(scripts + 'epic-admission.cjs');
  assert.equal(inspectNative({ graphDir: f.graph, ticket: first, claim: prepared.claim,
    worktree: prepared.worktree, runtime: 'codex' }, options).status, 'prepared');
  assert.deepEqual(reads, [['DEMO-01', 'claim'], ['DEMO-01', 'setup'], ['DEMO-01', 'native']]);

  const second = 'T-55-02';
  const fresh = await host('tracker-challenge', second, '--stage', 'claim');
  assert.equal((await record(second, fresh, readJira(fresh))).eligible, true);
  const worktree = await host('prepare', second, '--claim', fresh.claim, '--runtime', 'codex');
  const freshSetup = await host('tracker-challenge', second, '--stage', 'setup', '--claim', fresh.claim);
  assert.equal((await record(second, freshSetup, readJira(freshSetup, { accountId: 'new-owner' }))).eligible, false);
  await assert.rejects(host('confirm-setup', second, '--claim', fresh.claim), { code: 'TRACKER_REQUIRED' });
  let nativeEffects = 0;
  await assert.rejects(dispatch.launch(['--ticket', second, '--role', 'executor', '--runtime', 'codex',
    '--claim', fresh.claim, '--graph-dir', f.graph], { ...options, cwd: worktree.worktree,
    spawn() { nativeEffects++; } }), { code: 'TRACKER_REQUIRED' });
  assert.equal(nativeEffects, 0);
});

async function strandedRepair(t) {
  const f = fixture(t);
  const ticket = 'T-55-02';
  const repo = 'fixture/disposable';
  const { branch, epic } = f.rows[ticket];
  const origin = path.join(f.area, 'origin.git');
  const worktree = path.join(f.area, 'repair');
  const store = path.join(f.area, 'capacity');
  const git = (directory, ...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  const commit = (directory, content) => {
    fs.writeFileSync(path.join(directory, 'owned.txt'), content);
    git(directory, 'add', 'owned.txt');
    git(directory, 'commit', '-qm', content.trim());
    return git(directory, 'rev-parse', 'HEAD');
  };
  const base = f.git('rev-parse', 'HEAD');
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  const head = commit(worktree, 'ticket\n');
  f.git('checkout', '-qb', epic, base);
  const tip = commit(f.root, 'epic\n');
  f.git('checkout', '-q', 'main');
  f.git('push', '-q', 'origin', branch, epic);

  const wrapper = path.join(f.area, 'git-bin');
  const down = path.join(f.area, 'origin-down');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(wrapper);
  fs.writeFileSync(path.join(wrapper, 'git'), `#!/bin/sh
for arg; do
  shift
  if [ "$listing" = 1 ] && [ "$arg" = origin ]; then arg='${origin}'; fi
  if [ "$arg" = ls-remote ]; then listing=1; [ -e '${down}' ] && exit 1; fi
  set -- "$@" "$arg"
done
exec '${realGit}' "$@"
`, { mode: 0o755 });
  const search = process.env.PATH;
  process.env.PATH = wrapper + path.delimiter + search;
  t.after(() => { process.env.PATH = search; });
  f.git('remote', 'set-url', 'origin', 'git@github.com:' + repo + '.git');
  f.git('config', 'protocol.allow', 'never');
  f.git('config', 'protocol.file.allow', 'always');

  const remoteRepo = { full_name: repo };
  const pr = { number: 32, state: 'open', draft: false, title: ticket + ': Repair', body: 'Ticket: ' + ticket,
    html_url: `https://github.com/${repo}/pull/32`,
    head: { ref: branch, sha: head, repo: remoteRepo }, base: { ref: epic, sha: tip, repo: remoteRepo } };
  const remote = startRetargetFixture(f, [pr]);
  const statuses = { [ticket]: { status: 'pr-open', matched_by: 'head', branch, pr: pr.number, draft: false,
    head_sha: head, base: epic, base_oid: tip, pr_base: epic, pr_base_sha: tip, merge_state: 'CLEAN',
    checks: { total: 1, failing: 1, pending: 0 }, pr_binding: { ticket, repo, branch, number: pr.number } } };
  f.admission = { oid: tip };
  const controllerPath = path.resolve(__dirname, scripts, 'run-controller.cjs');
  const predecessor = spawn(process.execPath, ['-e', `
    const { bindEpic, createRunController } = require(${JSON.stringify(controllerPath)});
    const { binding } = createRunController().beginEpic(bindEpic({ graphDir: process.argv[1], phase: 55 }));
    console.log(JSON.stringify(binding));
    setInterval(() => {}, 1000);
  `, f.graph], { cwd: f.root, env: remote.env, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(predecessor, 'exit');
  t.after(() => { if (predecessor.exitCode === null && predecessor.signalCode === null) predecessor.kill('SIGKILL'); });
  const [bound] = await Promise.race([once(predecessor.stdout, 'data'), exited]);
  const binding = JSON.parse(bound);
  publishFixture(f, statuses);

  const node = (code, input, owner = binding) => spawnSync(process.execPath, ['-e', code, JSON.stringify(input)],
    { cwd: f.root, encoding: 'utf8', timeout: 30000, env: { ...remote.env, SHIPYARD_EPIC_BINDING: JSON.stringify(owner),
      SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture', SHIPYARD_CAPACITY_STORE: store } });
  const live = { number: pr.number, state: 'OPEN', headRefName: branch, headRefOid: head, baseRefName: epic,
    baseRefOid: tip, isCrossRepository: false };
  const admissionPath = require.resolve(scripts + 'epic-admission.cjs');
  const attempt = (call, input, owner) => node(`
    const [input, live] = JSON.parse(process.argv[1]);
    const admission = require(${JSON.stringify(admissionPath)});
    process.stdout.write(JSON.stringify(admission.${call}(input, { observePr: () => live })));
  `, [{ graphDir: f.graph, ticket, ...input }, live], owner);
  const admit = (call, input, owner) => {
    const done = attempt(call, input, owner);
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout);
  };
  const cascadeClaim = () => {
    const id = 'base-repair-' + digest([ticket, head, tip]);
    const done = node(`
      const [worktree, id, head, tip, details, related] = JSON.parse(process.argv[1]);
      const { bindEffectTarget, createRunController } = require(${JSON.stringify(controllerPath)});
      const { repositoryAndRoot } = require(${JSON.stringify(admissionPath)});
      const controller = createRunController();
      const owner = controller.attachEpic(details.graph, process.env.SHIPYARD_EPIC_BINDING, { publication: true });
      const { common } = repositoryAndRoot(worktree);
      delete details.graph;
      controller.reserveEffect(owner, { intentId: id, action: 'base-repair', head, base: tip,
        target: bindEffectTarget({ worktree, ticket: details.ticket, branch: details.branch,
          canonicalBranch: details.branch, pr: details.pr, managedWorktree: worktree, relatedBranches: [related] }),
        details: { ...details, common, worktree } });
      controller.linkEffect(owner, id);
    `, [worktree, id, head, tip, { graph: f.graph, ticket, repo, branch, pr: pr.number, base: epic, parent: 'T-55-03' }, epic]);
    assert.equal(done.status, 0, done.stderr);
    return id;
  };
  const claimOf = id => Object.values(createRepositoryEffectStore().read().intents).find(claim => claim.intent_id === id);
  const update = change => {
    const controller = createRunController();
    controller.updateEpic(controller.attachEpic(f.graph, JSON.stringify(binding), { publication: true }), change);
  };
  const recordRunner = (duty, pid, extra = {}) => update(checkpoint => {
    checkpoint.recovery.sentinel_actions = { [duty]: { pid, epoch: binding.epoch, ...extra } };
  });
  const reconcileAct = duty => {
    const { owner } = createRunController().readEpic(bindEpic({ graphDir: f.graph, phase: 55 }));
    const current = JSON.stringify({ ...binding, epoch: owner.epoch, lease_id: owner.lease_id });
    return spawnSync(process.execPath, [path.resolve(__dirname, scripts, 'sentinel.cjs'), 'act', ticket,
      '--action', 'reconcile', '--duty', duty, '--graph', f.graph, '--epic-binding', current, '--json'],
    { cwd: f.root, encoding: 'utf8', timeout: 30000, env: { ...remote.env, SHIPYARD_EPIC_BINDING: current } });
  };
  const startMerge = () => {
    const merged = spawnSync('git', ['-C', worktree, 'merge', '--no-edit', tip], { encoding: 'utf8' });
    assert.notEqual(merged.status, 0, merged.stdout);
    fs.writeFileSync(path.join(worktree, 'owned.txt'), 'resolved edit\n');
  };
  const workspace = () => ({
    head: git(worktree, 'rev-parse', 'HEAD'),
    merging: fs.existsSync(git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD')),
    owned: fs.readFileSync(path.join(worktree, 'owned.txt'), 'utf8'),
    unpublished: f.git('for-each-ref', '--format=%(refname)', 'refs/shipyard/unpublished'),
  });
  async function restartAfterLoss(extra = {}) {
    predecessor.kill('SIGKILL');
    await exited;
    const restart = createRestart({ graphDir: f.graph, phase: 55, fixtureIO: { step(script, args) {
      if (script === 'base-merge.cjs') return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      if (script === 'state-sync.cjs') return publishFixture(f, statuses);
      if (script === 'git') return true;
      assert.equal(script, 'gh');
      return JSON.parse(execFileSync('gh', args, { cwd: f.root, env: remote.env, encoding: 'utf8' }));
    } } });
    const proof = approval(restart.status().identity, Date.now());
    const drained = restart.request('resume', proof);
    const evidence = () => {
      const observed = inventory(f, drained, proof, extra);
      observed.repositories[0].worktrees = [f.root, worktree];
      return observed;
    };
    return { restart, evidence, result: await restart.reconcile(evidence()) };
  }
  return { ...f, ticket, branch, epic, origin, down, worktree, store, head, tip, statuses, binding, attempt, admit,
    cascadeClaim, claimOf, update, recordRunner, reconcileAct, startMerge, workspace, restartAfterLoss };
}

const exitedProcess = () => spawnSync(process.execPath, ['-e', '']).pid;
const disposition = (f, id) => [f.claimOf(id).status, f.claimOf(id).settlement?.disposition ?? null];

test('nothing-published: admission of another action releases an abandoned duty with nothing to keep',
  { timeout: 60000 }, async t => {
    const f = await strandedRepair(t);
    const first = f.admit('guardAdmit', { action: 'ci-fix' });
    f.recordRunner(first.duty, exitedProcess());
    const before = f.workspace();
    const second = f.admit('guardAdmit', { action: 'review-fix' });
    assert.notEqual(second.duty, first.duty);
    assert.deepEqual(disposition(f, first.duty), ['settled', 'not_applied']);
    assert.deepEqual(f.workspace(), before);
  });

test('nothing-published: admission keeps a duty that is unrecorded, running, returned, edited or merging',
  { timeout: 60000 }, async t => {
    const f = await strandedRepair(t);
    const { duty } = f.admit('guardAdmit', { action: 'ci-fix' });
    const refused = () => {
      const before = f.workspace();
      const done = f.attempt('guardAdmit', { action: 'review-fix' });
      assert.notEqual(done.status, 0, done.stdout);
      assert.match(done.stderr, /the repository target is already reserved/);
      assert.deepEqual(disposition(f, duty), ['linked', null]);
      assert.deepEqual(f.workspace(), before);
    };
    refused();
    f.recordRunner(duty, process.pid);
    refused();
    f.recordRunner(duty, exitedProcess(), { returned: true });
    refused();
    f.recordRunner(duty, exitedProcess());
    fs.writeFileSync(path.join(f.worktree, 'owned.txt'), 'uncommitted edit\n');
    refused();
    fs.writeFileSync(path.join(f.worktree, 'owned.txt'), 'ticket\n');
    f.startMerge();
    f.recordRunner(duty, exitedProcess());
    refused();
    assert.equal(f.workspace().merging, true);
  });

test('nothing-published: a refused admission settles no older duty', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  f.statuses[f.ticket].checks = { total: 1, failing: 0, pending: 0 };
  publishFixture(f, f.statuses);
  const { duty } = f.admit('guardAdmit', { action: 'review-fix' });
  f.recordRunner(duty, exitedProcess());
  const done = f.attempt('guardAdmit', { action: 'retarget' });
  assert.notEqual(done.status, 0, done.stdout);
  assert.match(done.stderr, /retarget requires a recorded merge handoff/);
  assert.deepEqual(disposition(f, duty), ['linked', null]);
});

test('nothing-published: restart settles a duty that a lost coordinator never dispatched', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  const { duty } = f.admit('guardAdmit', { action: 'ci-fix' });
  const { restart, evidence, result } = await f.restartAfterLoss();
  assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
  assert.deepEqual(disposition(f, duty), ['settled', 'not_applied']);
  const completed = restart.complete(evidence());
  assert.equal(completed.mode, 'active');
  publishFixture(f, f.statuses);
  const next = f.admit('guardAdmit', { action: 'ci-fix' }, completed.binding);
  assert.notEqual(next.duty, duty);
  const reserved = id => f.claimOf(id).resources.filter(item => ['pr', 'worktree'].includes(item.kind));
  assert.deepEqual(reserved(next.duty), reserved(duty));
});

for (const merging of [false, true]) {
  test(`nothing-published: restart settles a cascade repair with no recorded result${merging ? ' and a merge in progress' : ''}`,
    { timeout: 60000 }, async t => {
      const f = await strandedRepair(t);
      const id = f.cascadeClaim();
      if (merging) f.startMerge();
      const { restart, evidence, result } = await f.restartAfterLoss();
      assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
      assert.deepEqual(disposition(f, id), ['settled', 'not_applied']);
      const kept = merging ? 'refs/shipyard/unpublished/' + id : '';
      assert.deepEqual(f.workspace(), { head: f.head, merging: false, owned: 'ticket\n', unpublished: kept });
      assert.equal(f.claimOf(id).settlement.evidence.unpublished, kept || null);
      if (merging) assert.equal(f.git('show', kept + ':owned.txt'), 'resolved edit');
      assert.equal(restart.complete(evidence()).mode, 'active');
    });
}

test('nothing-published: an operator receipt settles a cascade repair and nothing is moved aside', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  const id = f.cascadeClaim();
  f.startMerge();
  const before = f.workspace();
  const controller = createRunController();
  const owner = controller.attachEpic(f.graph, JSON.stringify(f.binding), { publication: true });
  const receipt = { digest: digest(controller.readEffect(owner, id)), reference: 'operator inspection',
    disposition: 'not_applied' };
  const { result } = await f.restartAfterLoss({ effects: { [id]: receipt } });
  assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
  assert.equal(f.claimOf(id).settlement.evidence.reference, 'operator inspection');
  assert.deepEqual(f.workspace(), before);
});

test('nothing-published: restart holds on an operator receipt that does not match the claim', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  const id = f.cascadeClaim();
  f.startMerge();
  const before = f.workspace();
  const receipt = { digest: digest('stale'), reference: 'operator inspection', disposition: 'not_applied' };
  const { result } = await f.restartAfterLoss({ effects: { [id]: receipt } });
  assert.equal(result.restart.holds[0]?.message, 'the supplied receipt does not match the claim',
    JSON.stringify(result.restart.holds));
  assert.deepEqual(disposition(f, id), ['linked', null]);
  assert.deepEqual(f.workspace(), before);
});

for (const [subject, disturb, reason] of [
  ['a moved origin head', f => f.git('push', '-qf', f.origin, `${f.tip}:refs/heads/${f.branch}`),
    /: the repair may have been published$/],
  ['a started push', (f, duty) => f.update(checkpoint => { checkpoint.recovery.base_repairs = { [duty]: { push_started: true } }; }),
    /: the repair may have been published$/],
  ['an unreadable origin', f => fs.writeFileSync(f.down, ''), /: the repair evidence cannot be read: /],
]) {
  test(`nothing-published: restart settles nothing with ${subject}`, { timeout: 60000 }, async t => {
    const f = await strandedRepair(t);
    const { duty } = f.admit('guardAdmit', { action: 'ci-fix' });
    disturb(f, duty);
    const before = f.workspace();
    const { result } = await f.restartAfterLoss();
    assert.equal(result.restart.holds[0]?.code, 'RESTART_EFFECT', JSON.stringify(result.restart.holds));
    assert.match(result.restart.holds[0].message, /^the existing claim has no proven disposition: /);
    assert.match(result.restart.holds[0].message, reason);
    assert.deepEqual(disposition(f, duty), ['linked', null]);
    assert.deepEqual(f.workspace(), before);
  });
}

test('nothing-published: restart holds while the recorded Sentinel process is alive', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  const { duty } = f.admit('guardAdmit', { action: 'ci-fix' });
  f.recordRunner(duty, process.pid);
  const { result } = await f.restartAfterLoss();
  assert.equal(result.restart.holds[0]?.code, 'RESTART_QUIESCENCE', JSON.stringify(result.restart.holds));
  assert.deepEqual(disposition(f, duty), ['linked', null]);
});

test('nothing-published: a Sentinel reconcile writes no runner record while a restart is pending', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  const { duty } = f.admit('guardAdmit', { action: 'ci-fix' });
  f.update(checkpoint => { checkpoint.recovery.base_repairs = { [duty]: { push_started: true } }; });
  const { result } = await f.restartAfterLoss();
  assert.equal(result.restart.stage, 'reconciling', JSON.stringify(result.restart.holds));
  const done = f.reconcileAct(duty);
  assert.doesNotMatch(done.stderr, /closed checkpoint intake/);
  assert.match(done.stderr, /base-merge/, done.stdout);
});

test('nothing-published: restart settles a duty before its never-dispatched guard', { timeout: 60000 }, async t => {
  const f = await strandedRepair(t);
  const { guard } = f.admit('guardAttempt', { runtime: 'codex' });
  const { duty } = f.admit('guardAdmit', { action: 'ci-fix', guard });
  const { result } = await f.restartAfterLoss({ capacity: { openai: { account: 'fixture', store: f.store } } });
  assert.equal(result.restart.stage, 'publishing', JSON.stringify(result.restart.holds));
  assert.deepEqual(disposition(f, duty), ['settled', 'not_applied']);
  assert.deepEqual(disposition(f, guard), ['settled', 'not_applied']);
});
