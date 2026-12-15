'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runIteration } = require('../../plugins/delivery-pipeline/scripts/epic-runner.cjs');
const { createRunScope } = require('../../plugins/delivery-pipeline/scripts/run-scope.cjs');
const { createRunController } = require('../../plugins/delivery-pipeline/scripts/run-controller.cjs');

const NOW = 1000;
const POLL = 20;
const DEADLINE = 1200;
const TICKET = 'T-57-01';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const LANDING = 'c'.repeat(40);

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function json(file, data) {
  fs.writeFileSync(file, JSON.stringify(data));
}

async function persistedDispatch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-epic-runner-')));
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'ticket');
  const graphDir = path.join(repo, '.planning', 'graph');
  const stateDir = path.join(root, 'dispatch');
  const outer = 'dd-' + randomUUID();
  const native = 'dispatch-fixture-executor';
  const runId = 'deliver-fixture-executor';
  const dir = path.join(stateDir, outer);
  const storeDir = path.join(graphDir, 'runs');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  fs.mkdirSync(graphDir, { recursive: true });
  git(repo, 'init', '--quiet');
  git(repo, '-c', 'user.name=Shipyard Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null',
    'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'fixture');
  git(repo, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  const repositoryId = 'git-common:' + createHash('sha256').update(path.join(repo, '.git')).digest('hex');
  json(path.join(graphDir, 'tickets.json'), { tickets: { [TICKET]: { phase: '57-chat-independent-epic-delivery' } } });
  json(path.join(graphDir, 'delivery-state.json'), { tickets: {} });

  const controller = createRunController({ storeDir, ownerId: 'fixture-owner', now: () => NOW });
  function begin(overrides = {}) {
    return controller.begin(createRunScope({
      run_id: runId, repository_id: repositoryId, graph_dir: graphDir, phase: 57, ticket: TICKET,
      worktree, runtime: 'codex', owner_id: 'fixture-owner',
      dispatch: { dispatch_id: native, role: 'executor' }, ...overrides,
    })).status;
  }
  assert.equal(begin().state, 'running');
  fs.mkdirSync(dir, { recursive: true });
  const result = path.join(dir, 'result.jsonl');
  const recordFile = path.join(dir, 'record.json');
  const request = { role: 'executor', scope: { run_id: runId, ticket: TICKET, phase: 57, worktree,
    runtime: 'codex', provider: 'openai' } };
  json(path.join(dir, 'args.json'), request);
  fs.writeFileSync(result, '');
  child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: worktree, stdio: 'ignore' });
  await once(child, 'spawn');
  const record = { dispatch_id: outer, ticket: TICKET, role: 'executor', runtime: 'codex', pid: child.pid,
    graph_dir: graphDir, result, log: path.join(dir, 'host.log'), boundary_store: null, started_at: new Date().toISOString() };
  json(recordFile, record);

  const input = {
    kind: 'dispatch', scope: { repository_id: repositoryId, graph_dir: graphDir, phase: 57 },
    clock: () => NOW, deadline: NOW + 5000, poll_ms: POLL,
    dispatch: { ticket: TICKET, runtime: 'codex', role: 'executor', worktree, run_store: storeDir,
      state_dir: stateDir, run_id: runId, dispatch_id: outer, native_dispatch_id: native },
  };
  return {
    input, child, begin, request, dir, record, recordFile, result,
    async exit() {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    },
    bytes() {
      const runFile = path.join(storeDir, 'runs.json');
      return Object.fromEntries([path.join(graphDir, 'tickets.json'), path.join(graphDir, 'delivery-state.json'), runFile,
        ...fs.readdirSync(dir).sort().map((name) => path.join(dir, name)),
      ].map((file) => [file, fs.readFileSync(file, 'utf8')]));
    },
  };
}

test('baseline observes a recorded running dispatch in a linked worktree without writing state', async (t) => {
  const fixture = await persistedDispatch(t);
  const before = fixture.bytes();
  const result = await runIteration(fixture.input);
  assert.equal(result.kind, 'waiting');
  assert.equal(result.reason, 'dispatch_running');
  assert.equal(result.ticket, TICKET);
  assert.equal(result.observation.run_id, fixture.input.dispatch.run_id);
  assert.equal(result.observation.dispatch_id, fixture.input.dispatch.dispatch_id);
  assert.equal(result.observation.native_dispatch_id, fixture.input.dispatch.native_dispatch_id);
  assert.equal(result.observation.run_epoch, 0);
  assert.equal(result.next_observation_at, NOW + POLL);
  assert.deepEqual(fixture.bytes(), before);
  t.diagnostic(JSON.stringify({ graph: result.scope.graph_dir, state: result.kind, ...result.observation }));
});

test('baseline holds an unverified exited result even with receipt-shaped JSON', async (t) => {
  const fixture = await persistedDispatch(t);
  await fixture.exit();
  json(fixture.result, { status: 'committed', artifact: { commit: HEAD },
    receipt: { dispatch_id: fixture.input.dispatch.native_dispatch_id }, boundary_store: fixture.dir,
    run_id: fixture.input.dispatch.run_id });
  const before = fixture.bytes();
  let requests = 0;
  const result = await runIteration(fixture.input, { capabilities: {
    scoped_publication: { request() { requests += 1; } },
  } });
  assert.equal(result.kind, 'capability_unavailable');
  assert.equal(result.capability, 'scoped_publication');
  assert.equal(result.evidence_needed, 'authenticated_receipt');
  assert.equal(result.observation.status, 'exited-ok');
  assert.equal(requests, 0);
  assert.deepEqual(fixture.bytes(), before);
  t.diagnostic(JSON.stringify({ graph: result.scope.graph_dir, state: result.kind,
    missing: result.evidence_needed, requests, ...result.observation }));
});

test('baseline rejects a foreign persisted run and a foreign outer request', async (t) => {
  const fixture = await persistedDispatch(t);
  fixture.begin({ run_id: 'foreign-run', repository_id: 'foreign-repository' });
  let before = fixture.bytes();
  const foreign = { ...fixture.input, dispatch: { ...fixture.input.dispatch, run_id: 'foreign-run' } };
  assert.equal((await runIteration(foreign)).reason, 'run_scope_mismatch');
  assert.deepEqual(fixture.bytes(), before);
  json(path.join(fixture.dir, 'args.json'), { ...fixture.request, scope: { ...fixture.request.scope, phase: 56 } });
  before = fixture.bytes();
  assert.equal((await runIteration(fixture.input)).reason, 'dispatch_scope_mismatch');
  assert.deepEqual(fixture.bytes(), before);
});

test('baseline holds a lost dispatch and refuses path selectors', async (t) => {
  const fixture = await persistedDispatch(t);
  fs.unlinkSync(fixture.recordFile);
  const before = fixture.bytes();
  const lost = await runIteration(fixture.input);
  assert.equal(lost.kind, 'effect_uncertain');
  assert.equal(lost.reason, 'dispatch_missing');
  for (const [field, value] of [['dispatch_id', '../record.json'], ['run_id', 'deliver/another'],
    ['native_dispatch_id', '..'], ['dispatch_id', 'dd-something']]) {
    const input = { ...fixture.input, dispatch: { ...fixture.input.dispatch, [field]: value } };
    assert.equal((await runIteration(input)).reason, 'invalid_dispatch_selector');
  }
  assert.deepEqual(fixture.bytes(), before);
});

const SCOPE = Object.freeze({ repository_id: 'fixture-repository', graph_dir: '/fixture/graph', phase: 57 });
const EPOCH = 4;
const OUTER = 'dd-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RETRY_OUTER = 'dd-bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb';
const LOCATORS = {
  publish: ['scoped_publication', ['owner', 'current_target', 'authenticated_receipt', 'artifact', 'publication_fence'], 'publication_readback'],
  observe_ci: ['scoped_ci_observation', ['publication', 'current_target', 'ci_window', 'ci_observation']],
  repair: ['open_pr_repair', ['owner', 'current_target', 'ci_observation', 'current_review', 'repair_trigger', 'repair_fence'], 'authenticated_receipt'],
  finalize: ['open_pr_finalization', ['owner', 'current_target', 'guard_duty', 'finalization_fence'], 'authenticated_receipt'],
  merge: ['ticket_merge', ['owner', 'current_target', 'ci_observation', 'current_review', 'merge_policy', 'branch_protection', 'merge_fence'], 'landing_reachability'],
  retarget: ['child_retarget', ['owner', 'current_target', 'parent_landing', 'child_base', 'retarget_fence'], 'child_base_readback'],
  launch_successor: ['successor_admission', ['owner', 'current_target', 'prerequisites', 'capacity', 'admission_fence'], 'authenticated_receipt'],
  aggregate_create: ['aggregate_create', ['owner', 'current_target', 'aggregate_absence', 'creation_fence'], 'draft_readback'],
  aggregate_handoff: ['aggregate_handoff', ['owner', 'current_target', 'integration_review', 'architecture_review', 'handoff_fence'], 'handoff_readback'],
  aggregate_merge_handoff: ['aggregate_merge_handoff', ['owner', 'current_target', 'ci_observation', 'code_review',
    'integration_review', 'architecture_review', 'handoff_fence']],
  integration_landing: ['integration_landing', ['integration_landing', 'target_reachability', 'integration_policy']],
};

function action(kind, overrides = {}) {
  const aggregate = kind.startsWith('aggregate_') || kind === 'integration_landing';
  const local = ['publish', 'repair', 'launch_successor'].includes(kind);
  const linked = kind === 'publish';
  return {
    kind, scope: SCOPE, epoch: EPOCH, ticket: aggregate ? null : TICKET, runtime: local || kind === 'finalize' ? 'codex' : null,
    pr: ['publish', 'launch_successor', 'aggregate_create'].includes(kind) ? null : 57,
    head: HEAD, base: BASE, base_ref: aggregate ? 'main' : 'epic/57',
    target: kind === 'retarget' ? LANDING : null, target_ref: kind === 'retarget' ? 'epic/57/retarget' : null,
    issue: kind === 'launch_successor' ? 'SHIP-57' : null,
    attempt: ['observe_ci', 'integration_landing', 'aggregate_merge_handoff'].includes(kind) ? null : {
      intent_id: 'fixture-intent-' + kind, attempt_id: 'fixture-attempt-1', dispatch_id: local ? OUTER : null,
      run_id: linked ? 'fixture-run' : null, native_dispatch_id: linked ? 'fixture-native-dispatch' : null,
      receipt_id: linked ? 'fixture-receipt' : null, process_group: linked ? 'fixture-process-group' : null,
    }, ...overrides,
  };
}

function evidence(...keys) {
  return Object.fromEntries(keys.map(key => [key, 'fixture:' + key]));
}

function work(action) {
  return { kind: 'action', action };
}

function checked({ action, now }, fields) {
  return { action, checked_at: now, valid_until: now + POLL, ...fields };
}

function ready(context, fields = {}) {
  return checked(context, {
    kind: 'ready', evidence: evidence(...LOCATORS[context.action.kind][1], 'tracker_read'),
    facts: { ci: context.action.kind === 'repair' ? 'red' : 'green', review: 'approved', destination: 'stack',
      integration: 'landed', landing_oid: LANDING },
    ...fields,
  });
}

function harness({ snapshot = {}, capabilities = {}, reconcile } = {}) {
  const requests = [];
  const verifications = [];
  const observations = [];
  let now = NOW;
  const input = {
    kind: 'epic', scope: SCOPE, epoch: EPOCH, deadline: DEADLINE, poll_ms: POLL, clock: () => now,
  };
  const makePort = () => ({
    verify(context) {
      verifications.push(context.action);
      return ready(context);
    },
    request(context) {
      requests.push(context);
      return checked(context, { kind: 'reserved', evidence: evidence('durable_reservation') });
    },
  });
  const ports = {
    observe(context) {
      observations.push(context.now);
      return { scope: SCOPE, epoch: EPOCH, checked_at: now, valid_until: now + POLL,
        evidence: 'fixture:committed-front', unresolved: [], admitted: [], eligible: [], waits: [],
        acknowledged_wakes: [], tracker: { kind: 'disabled' }, settled: null,
        integration: { kind: 'pending' }, ...snapshot };
    },
    capabilities: Object.fromEntries(Object.values(LOCATORS).map(([capability]) => [capability, makePort()])),
    reconcile,
  };
  for (const [capability, override] of Object.entries(capabilities)) {
    ports.capabilities[capability] = override === null ? null : { ...ports.capabilities[capability], ...override };
  }
  return { input, ports, iterate: (steering = {}) => runIteration({ ...input, ...steering }, ports),
    requests, verifications, observations, setNow: value => { now = value; } };
}

test('absent scoped capabilities hold by action with zero requests', async () => {
  for (const [kind, [capability]] of Object.entries(LOCATORS)) {
    const subject = action(kind);
    const snapshot = kind === 'integration_landing'
      ? { integration: { kind: 'check_landing', action: subject }, settled: 'fixture:settled' }
      : kind === 'aggregate_merge_handoff' ? { integration: { kind: 'verify_handoff', action: subject }, settled: 'fixture:settled' }
      : { admitted: [work(subject)], settled: 'fixture:settled' };
    const h = harness({ snapshot, capabilities: { [capability]: null } });
    const result = await h.iterate();
    assert.equal(result.kind, 'capability_unavailable', kind);
    assert.equal(result.capability, capability);
    assert.deepEqual(result.action, subject);
    assert.equal(h.requests.length, 0);
  }
  const offered = action('publish');
  const h = harness({ snapshot: { admitted: [work(offered)] }, capabilities: {
    scoped_publication: { verify: context => {
      const proof = ready(context);
      delete proof.evidence.publication_fence;
      return proof;
    } },
  } });
  assert.equal((await h.iterate()).evidence_needed, 'publication_fence');
  assert.equal(h.requests.length, 0);
});

test('one admitted action precedes eligible work and front order selects one successor', async () => {
  const publish = action('publish');
  const first = action('launch_successor', { ticket: 'T-57-09' });
  const second = action('launch_successor', { ticket: 'T-57-02' });
  const snapshot = { admitted: [work(publish)], eligible: [work(first), work(second)] };
  const h = harness({ snapshot });
  const result = await h.iterate();
  assert.equal(result.kind, 'effect_requested');
  assert.deepEqual(result.action, publish);
  assert.deepEqual(h.requests.map(row => row.action), [publish]);
  assert.deepEqual(h.verifications, [publish]);
  snapshot.admitted = [];
  assert.deepEqual((await h.iterate()).action, first);
  assert.deepEqual(h.requests.map(row => row.action), [publish, first]);
});

test('publication requires a current exact subject, authenticated receipt, artifact and fence', async () => {
  const publish = action('publish');
  const snapshot = { admitted: [work(publish)] };
  const accepted = harness({ snapshot });
  assert.equal((await accepted.iterate()).kind, 'effect_requested');
  assert.equal(accepted.requests.length, 1);
  assert.deepEqual(accepted.requests[0].action.attempt, publish.attempt);
  assert.equal(accepted.requests[0].proof.evidence.artifact, 'fixture:artifact');

  const invalid = [
    p => { p.kind = 'forged'; },
    p => { p.valid_until = NOW; },
    p => { p.checked_at = NOW - 1; },
    p => { p.action.epoch -= 1; },
    p => { p.action.scope = { ...SCOPE, phase: 56 }; },
    p => { p.action.ticket = 'T-57-02'; },
    p => { p.action.head = LANDING; },
    p => { p.action.base = LANDING; },
    p => { p.action.base_ref = 'main'; },
    p => { p.action.runtime = 'claude'; },
    p => { p.action.attempt.receipt_id = 'foreign-receipt'; },
    p => { delete p.evidence.authenticated_receipt; },
    p => { delete p.evidence.artifact; },
  ];
  for (const corrupt of invalid) {
    const h = harness({ snapshot, capabilities: { scoped_publication: { verify(context) {
      const proof = ready(context);
      corrupt(proof);
      return proof;
    } } } });
    assert.equal((await h.iterate()).kind, 'capability_unavailable');
    assert.equal(h.requests.length, 0);
  }
});

test('scoped CI verifies a current transition and refuses unknown or wrong PR evidence', async () => {
  const ci = action('observe_ci');
  const snapshot = { admitted: [work(ci)] };
  const h = harness({ snapshot });
  const green = await h.iterate();
  assert.equal(green.kind, 'verified');
  assert.deepEqual(green.progress, { kind: 'ci', status: 'green' });
  assert.deepEqual(green.action, ci);
  for (const verify of [
    context => ready(context, { facts: { ci: 'unknown' } }),
    context => ready({ ...context, action: { ...ci, pr: 58 } }),
    context => ready(context, { evidence: evidence('publication', 'current_target') }),
    () => { throw new Error('fixture CI unavailable'); },
  ]) {
    const denied = harness({ snapshot, capabilities: { scoped_ci_observation: { verify } } });
    assert.equal((await denied.iterate()).kind, 'capability_unavailable');
    assert.equal(denied.requests.length, 0);
  }
  assert.equal(h.requests.length, 0);
});

test('repair requires a current open PR proof with readable review and a live trigger', async () => {
  const repair = action('repair');
  const snapshot = { admitted: [work(repair)] };
  const h = harness({ snapshot });
  assert.equal((await h.iterate()).kind, 'effect_requested');
  assert.deepEqual(h.requests.map(row => row.action), [repair]);

  for (const facts of [
    { ci: 'red', review: 'unreadable' }, { ci: 'pending', review: 'approved' }, { ci: 'green', review: 'approved' },
  ]) {
    const denied = harness({ snapshot, capabilities: { open_pr_repair: { verify: c => ready(c, { facts }) } } });
    assert.equal((await denied.iterate()).kind, 'capability_unavailable');
    assert.equal(denied.requests.length, 0);
  }
});

test('finalization uses its own guard proof for green CI or mechanical base repair', async () => {
  const finalize = action('finalize');
  const snapshot = { admitted: [work(finalize)] };
  for (const [ci, duty, allowed] of [
    ['green', 'finalize', true], ['pending', 'base-merge', true], [null, 'base-merge', true],
    ['red', 'base-merge', false], ['pending', 'finalize', false], ['green', 'merge', false],
  ]) {
    const h = harness({ snapshot, capabilities: { open_pr_finalization: {
      verify: c => ready(c, { facts: { ci, duty } }),
    } } });
    const result = await h.iterate();
    assert.equal(result.kind, allowed ? 'effect_requested' : 'capability_unavailable');
    assert.deepEqual(h.requests.map(row => row.action), allowed ? [finalize] : []);
  }
});

test('merge requires current CI, review, branch policy and stack authorization', async () => {
  const merge = action('merge');
  const snapshot = { admitted: [work(merge)] };
  const h = harness({ snapshot });
  assert.equal((await h.iterate()).kind, 'effect_requested');
  assert.deepEqual(h.requests.map(row => row.action), [merge]);
  for (const facts of [
    { ci: 'red', review: 'approved', destination: 'stack' },
    { ci: 'green', review: 'pending', destination: 'stack' },
    { ci: 'green', review: 'approved', destination: 'integration' },
  ]) {
    const denied = harness({ snapshot, capabilities: { ticket_merge: { verify: c => ready(c, { facts }) } } });
    assert.equal((await denied.iterate()).kind, 'capability_unavailable');
    assert.equal(denied.requests.length, 0);
  }

  const checkpoint = harness({ snapshot, capabilities: { ticket_merge: {
    verify: c => checked(c, { kind: 'human_action', reason: 'fixture human merge required', evidence: evidence('observation') }),
  } } });
  assert.equal((await checkpoint.iterate()).kind, 'human_action');
  assert.equal(checkpoint.requests.length, 0);

  snapshot.admitted = [{ kind: 'human_action', action: { ...merge, attempt: null }, reason: 'fixture committed human gate' }];
  assert.equal((await h.iterate()).kind, 'human_action');
  assert.equal(h.requests.length, 1);
});

test('child retarget binds the exact child PR and the new base ref and OID', async () => {
  const retarget = action('retarget', { ticket: 'T-57-02', pr: 58 });
  const snapshot = { admitted: [work(retarget)] };
  const h = harness({ snapshot });
  assert.equal((await h.iterate()).kind, 'effect_requested');
  assert.deepEqual(h.requests.map(row => row.action), [retarget]);
  for (const moved of [{ target: BASE }, { target_ref: 'other/epic' }, { pr: 57 }]) {
    const denied = harness({ snapshot, capabilities: { child_retarget: {
      verify: c => ready({ ...c, action: { ...retarget, ...moved } }),
    } } });
    assert.equal((await denied.iterate()).kind, 'capability_unavailable');
    assert.equal(denied.requests.length, 0);
  }
});

test('successor admission refuses missing proof and requires a fresh exact unassigned tracker read when enabled', async () => {
  const launch = action('launch_successor');
  const snapshot = { eligible: [work(launch)],
    tracker: { kind: 'required', statuses: ['To Do'], max_age_ms: 10 } };
  const jira = { issue: launch.issue, status: 'To Do', checked_at: NOW, assignee: null, noninteractive: true };
  const h = harness({ snapshot, capabilities: { successor_admission: {
    verify: c => ready(c, { facts: { tracker: jira } }),
  } } });
  assert.equal((await h.iterate()).kind, 'effect_requested');
  assert.deepEqual(h.requests.map(row => row.action), [launch]);
  for (const tracker of [
    undefined, { ...jira, assignee: undefined }, { ...jira, assignee: 'fixture-assignee' },
    { ...jira, issue: 'SHIP-56' }, { ...jira, status: 'In Progress' }, { ...jira, checked_at: NOW - 11 },
    { ...jira, checked_at: NOW + 1 }, { ...jira, noninteractive: false },
  ]) {
    const denied = harness({ snapshot, capabilities: { successor_admission: {
      verify: c => ready(c, { facts: { tracker } }),
    } } });
    const result = await denied.iterate();
    assert.equal(result.capability, 'tracker_eligibility');
    assert.equal(result.evidence_needed, 'fresh_unassigned_issue');
    assert.equal(denied.requests.length, 0);
  }
  const noCapacity = harness({ snapshot, capabilities: { successor_admission: {
    verify: c => ready(c, { evidence: evidence('owner', 'current_target', 'prerequisites', 'admission_fence') }),
  } } });
  assert.equal((await noCapacity.iterate()).evidence_needed, 'capacity');
  assert.equal(noCapacity.requests.length, 0);
});

test('aggregate handoff requires settled obligations and current integration and architecture evidence', async () => {
  const aggregate = action('aggregate_handoff');
  const snapshot = { admitted: [work(aggregate)], settled: 'fixture:settled' };
  const h = harness({ snapshot });
  assert.equal((await h.iterate()).kind, 'effect_requested');
  assert.deepEqual(h.requests.map(row => row.action), [aggregate]);
  snapshot.settled = null;
  assert.equal((await h.iterate()).reason, 'admitted_obligations_unsettled');
  assert.equal(h.requests.length, 1);
  snapshot.settled = 'fixture:settled';
  const denied = harness({ snapshot, capabilities: { aggregate_handoff: {
    verify(c) {
      const proof = ready(c);
      delete proof.evidence.architecture_review;
      return proof;
    },
  } } });
  assert.equal((await denied.iterate()).evidence_needed, 'architecture_review');
  assert.equal(denied.requests.length, 0);
});

test('an already-ready aggregate requires every exact handoff proof and never requests a merge', async () => {
  const readyPr = action('aggregate_merge_handoff');
  const snapshot = { settled: 'fixture:settled', integration: { kind: 'verify_handoff', action: readyPr } };
  const h = harness({ snapshot });
  const port = h.ports.capabilities.aggregate_merge_handoff;
  for (const key of LOCATORS.aggregate_merge_handoff[1]) {
    port.verify = context => {
      const result = ready(context);
      delete result.evidence[key];
      return result;
    };
    assert.equal((await h.iterate()).evidence_needed, key);
  }
  for (const field of ['head', 'base']) {
    port.verify = context => ready(context, { action: { ...readyPr, [field]: LANDING } });
    assert.equal((await h.iterate()).reason, 'capability_evidence_unverified');
  }
  port.verify = ready;
  const handoff = await h.iterate();
  assert.equal(handoff.kind, 'human_action');
  assert.equal(handoff.reason, 'merge_aggregate_via_existing_policy');
  assert.deepEqual(handoff.action, readyPr);
  assert.equal(h.requests.length, 0);
});

test('aggregate creation reconciles the original head and base before any successor or duplicate', async () => {
  const create = action('aggregate_create');
  const successor = action('launch_successor');
  const snapshot = { settled: 'fixture:settled', eligible: [work(create), work(successor)] };
  const h = harness({ snapshot });
  const request = h.ports.capabilities.aggregate_create.request;
  h.ports.capabilities.aggregate_create.request = context => {
    request(context);
    throw new Error('fixture remote acknowledgement lost');
  };
  assert.equal((await h.iterate()).reason, 'request_disposition_unknown');
  assert.equal(h.requests.length, 1);
  const result = { pr: 57, head: HEAD, base: BASE, base_ref: 'main', draft: true };
  snapshot.unresolved = [recovery(create, 'remote_requested', { retry: { used: 1, limit: 2, due_at: NOW,
    action: { ...create, attempt: { ...create.attempt, attempt_id: 'fixture-duplicate' } } } })];
  h.ports.reconcile = context => disposition(context, { kind: 'not_applied' });
  assert.equal((await h.iterate()).reason, 'retry_subject_unverified');
  for (const wrong of [{ head: LANDING }, { base: LANDING }, { base_ref: 'epic/58' }]) {
    h.ports.reconcile = context => disposition(context, { kind: 'applied', result: { ...result, ...wrong } });
    assert.equal((await h.iterate()).kind, 'effect_uncertain');
  }
  h.ports.reconcile = context => disposition(context, { kind: 'applied', result });
  const reconciled = await h.iterate();
  assert.equal(reconciled.kind, 'verified');
  assert.deepEqual(reconciled.progress.result, result);
  assert.equal(h.requests.length, 1);
});

test('quiet front waits or reports human action until independently verified exact integration landing', async (t) => {
  const landing = action('integration_landing');
  const snapshot = { integration: { kind: 'check_landing', action: landing } };
  const h = harness({ snapshot });
  assert.equal((await h.iterate()).reason, 'admitted_obligations_unsettled');
  assert.equal(h.verifications.length, 0);
  snapshot.settled = 'fixture:settled-membership';
  snapshot.waits = [{ id: 'fixture-ci-wait', action: action('observe_ci'), due_at: NOW + 10 }];
  assert.equal((await h.iterate()).reason, 'scoped_wait_pending');
  snapshot.waits = [];
  snapshot.integration = { kind: 'human_action', reason: 'fixture integration merge approval', action: landing };
  assert.equal((await h.iterate()).kind, 'human_action');
  assert.equal(h.verifications.length, 0);
  snapshot.integration = { kind: 'check_landing', action: landing };

  const complete = await h.iterate();
  assert.equal(complete.kind, 'complete');
  assert.equal(complete.landing_oid, LANDING);
  assert.equal(complete.evidence.settled_obligations, 'fixture:settled-membership');
  assert.deepEqual(complete.action, landing);
  assert.equal(h.requests.length, 0);
  t.diagnostic(JSON.stringify({ fixture: 'integration', state: complete.kind,
    action: complete.action, landing_oid: complete.landing_oid, requests: h.requests.length }));
  for (const verify of [
    c => ready(c, { facts: {} }),
    c => ready(c, { evidence: evidence('integration_landing') }),
    c => ready({ ...c, action: { ...landing, base: LANDING } }),
  ]) {
    const denied = harness({ snapshot, capabilities: { integration_landing: { verify } } });
    assert.notEqual((await denied.iterate()).kind, 'complete');
    assert.equal(denied.requests.length, 0);
  }

  snapshot.integration = { kind: 'not_required', action: { ...landing, pr: null } };
  assert.notEqual((await h.iterate()).kind, 'complete');
  h.ports.capabilities.integration_landing.verify = c => ready(c, { facts: { integration: 'not_required' },
    evidence: evidence('integration_policy') });
  const direct = await h.iterate();
  assert.equal(direct.kind, 'complete');
  assert.equal(direct.landing_oid, null);
});

function recovery(original, stage, overrides = {}) {
  const successor = action('launch_successor');
  const retry = { used: 1, limit: 3, due_at: NOW, action: { ...successor,
    attempt: { ...successor.attempt, attempt_id: 'fixture-attempt-2', dispatch_id: RETRY_OUTER } } };
  return { action: original, stage, retry, ...overrides };
}

function disposition(context, fields = {}) {
  const { action: original, stage } = context.outstanding;
  return checked(context, {
    original, stage, kind: 'not_applied', lineage: original.attempt,
    prior_owner_quiescent: true, local_effects_quiescent: true,
    evidence: evidence('owner_quiescence', 'local_quiescence', 'disposition', LOCATORS[original.kind][2]),
    ...fields,
  });
}

test('dropped wakes still re-observe by due deadline and launch only when admitted', async () => {
  const launch = action('launch_successor');
  const wait = { id: 'fixture-wait', action: launch, due_at: NOW + 10 };
  const snapshot = { waits: [wait] };
  const h = harness({ snapshot });
  const first = await h.iterate();
  assert.equal(first.kind, 'waiting');
  assert.equal(first.next_observation_at, wait.due_at);
  assert.equal(first.acknowledge_wake, undefined);
  assert.equal(h.requests.length, 0);
  h.setNow(wait.due_at);
  snapshot.eligible = [work(launch)];
  const due = await h.iterate();
  assert.equal(due.kind, 'effect_requested');
  assert.equal(due.acknowledge_wake, undefined);
  assert.deepEqual(h.observations, [NOW, wait.due_at]);
  assert.deepEqual(h.requests.map(row => row.action), [launch]);
});

test('replayed and foreign wakes have no authority and valid wakes acknowledge only a reservation', async () => {
  const launch = action('launch_successor');
  const wake = { id: 'fixture-wake', wait_id: 'fixture-wait', action: launch };
  const foreign = { ...wake, id: 'fixture-foreign',
    action: { ...launch, scope: { ...SCOPE, graph_dir: '/fixture/other-graph' } } };
  const snapshot = { waits: [{ id: wake.wait_id, action: launch, due_at: NOW + 10 }] };
  const h = harness({ snapshot });
  const hint = await h.iterate({ wakes: [foreign, wake, wake] });
  assert.equal(hint.kind, 'waiting');
  assert.equal(hint.acknowledge_wake, undefined);
  assert.equal(h.requests.length, 0);

  snapshot.eligible = [work(launch)];
  const reservation = await h.iterate({ wakes: [foreign, wake, wake] });
  assert.equal(reservation.kind, 'effect_requested');
  assert.equal(reservation.acknowledge_wake, wake.id);
  assert.equal(h.requests.length, 1);

  snapshot.eligible = [];
  snapshot.acknowledged_wakes = [wake.id];
  snapshot.unresolved = [recovery(launch, 'reserved')];
  for (const wakes of [[wake], [foreign], [wake, wake, foreign]]) {
    const replay = await h.iterate({ wakes });
    assert.equal(replay.capability, 'effect_reconciliation');
    assert.equal(replay.acknowledge_wake, undefined);
    assert.equal(h.requests.length, 1);
  }
  snapshot.unresolved = [];
  const next = action('launch_successor', { ticket: 'T-57-02' });
  snapshot.eligible = [work(next)];
  const fresh = await h.iterate({ wakes: [wake, foreign] });
  assert.equal(fresh.kind, 'effect_requested');
  assert.deepEqual(fresh.action, next);
  assert.equal(fresh.acknowledge_wake, undefined);
});

test('only independently verified no-action CI observations can acknowledge a wake without a reservation', async () => {
  const ci = action('observe_ci');
  const wake = { id: 'fixture-ci-wake', wait_id: 'fixture-ci-wait', action: ci };
  const snapshot = { admitted: [work(ci)], waits: [{ id: wake.wait_id, action: ci, due_at: NOW + 5 }] };
  const h = harness({ snapshot });
  assert.equal((await h.iterate({ wakes: [wake] })).acknowledge_wake, undefined);
  h.ports.capabilities.scoped_ci_observation.verify = c => ready(c, { facts: { ci: 'pending' } });
  const pending = await h.iterate({ wakes: [wake] });
  assert.equal(pending.kind, 'waiting');
  assert.equal(pending.acknowledge_wake, wake.id);
  assert.equal(pending.evidence.ci_observation, 'fixture:ci_observation');
  assert.equal(h.requests.length, 0);
});

test('an unverified reservation never acknowledges a wake or verifies an effect', async () => {
  const launch = action('launch_successor');
  const wake = { id: 'fixture-launch-wake', wait_id: 'fixture-launch-wait', action: launch };
  const snapshot = { eligible: [work(launch)], waits: [{ id: wake.wait_id, action: launch, due_at: NOW + 5 }] };
  const h = harness({ snapshot, capabilities: { successor_admission: {
    request: c => checked(c, { kind: 'reserved', evidence: evidence('process_spawned') }),
  } } });
  const unknown = await h.iterate({ wakes: [wake] });
  assert.equal(unknown.kind, 'effect_uncertain');
  assert.equal(unknown.acknowledge_wake, undefined);
  assert.deepEqual(unknown.action, launch);
});

test('before-spawn reservation requires positive non-application and waits for a due bounded retry', async () => {
  const original = action('launch_successor', { epoch: EPOCH - 1 });
  const pending = recovery(original, 'reserved');
  pending.retry.due_at = NOW + 10;
  const snapshot = { unresolved: [pending], eligible: [work(action('launch_successor', { ticket: 'T-57-02' }))] };
  const h = harness({ snapshot, reconcile: c => disposition(c, { kind: 'unknown' }) });
  const unknown = await h.iterate();
  assert.equal(unknown.kind, 'effect_uncertain');
  assert.deepEqual(unknown.action, original);
  assert.equal(h.requests.length, 0);
  assert.equal(h.verifications.length, 0);

  h.ports.reconcile = disposition;
  const deferred = await h.iterate();
  assert.equal(deferred.reason, 'retry_not_due');
  assert.equal(deferred.retry_at, pending.retry.due_at);
  assert.equal(deferred.next_observation_at, pending.retry.due_at);
  assert.equal(h.requests.length, 0);
  h.setNow(pending.retry.due_at);
  const retried = await h.iterate();
  assert.equal(retried.kind, 'effect_requested');
  assert.equal(retried.retry_at, pending.retry.due_at);
  assert.deepEqual(h.requests.map(row => row.action), [pending.retry.action]);
  assert.deepEqual(h.requests[0].recovery.original, original);
  assert.equal(h.requests[0].recovery.kind, 'not_applied');
});

test('pre-dispatch recovery accepts only release of the original claim with no native lineage', async () => {
  const original = action('launch_successor', { epoch: EPOCH - 1, head: null, base: null, base_ref: null });
  original.attempt.dispatch_id = null;
  const claim_sha256 = 'a'.repeat(64);
  const outstanding = recovery(original, 'pre_dispatch', { claim_sha256 });
  const snapshot = { unresolved: [outstanding], eligible: [work(action('launch_successor'))] };
  const confirmed = {
    claim_sha256, evidence: evidence('owner_quiescence', 'local_quiescence', 'disposition', 'claim_released'),
  };
  const h = harness({ snapshot });
  for (const mismatch of [
    { claim_sha256: 'b'.repeat(64) },
    { evidence: evidence('owner_quiescence', 'local_quiescence', 'disposition') },
    { kind: 'applied' },
    { prior_owner_quiescent: false },
    { lineage: { ...original.attempt, dispatch_id: OUTER } },
  ]) {
    h.ports.reconcile = context => disposition(context, { ...confirmed, ...mismatch });
    assert.equal((await h.iterate()).kind, 'effect_uncertain');
  }
  h.ports.reconcile = context => disposition(context, confirmed);
  const result = await h.iterate();
  assert.equal(result.kind, 'verified');
  assert.deepEqual(result.progress, { kind: 'released', lineage: original.attempt });
  assert.equal(h.requests.length, 0);
  assert.equal(h.verifications.length, 0);
});

test('a terminal outer dispatch can release the original claim with positive no-launch settlement', async () => {
  const original = action('launch_successor', { epoch: EPOCH - 1 });
  original.attempt.process_group = 'outer-group';
  const outstanding = recovery(original, 'outer_no_spawn', { claim_sha256: 'a'.repeat(64) });
  const h = harness({ snapshot: { unresolved: [outstanding], eligible: [work(action('launch_successor'))] } });
  const released = { claim_sha256: outstanding.claim_sha256,
    evidence: evidence('owner_quiescence', 'local_quiescence', 'disposition', 'claim_released') };
  for (const mismatch of [{ kind: 'applied' }, { local_effects_quiescent: false },
    { lineage: { ...original.attempt, native_dispatch_id: 'uncertain-native' } }]) {
    h.ports.reconcile = context => disposition(context, { ...released, ...mismatch });
    assert.equal((await h.iterate()).kind, 'effect_uncertain');
  }
  h.ports.reconcile = context => disposition(context, released);
  const result = await h.iterate();
  assert.equal(result.kind, 'verified');
  assert.deepEqual(result.progress, { kind: 'released', lineage: original.attempt });
  assert.equal(h.requests.length, 0);
});

test('post-spawn death holds missing process and receipt lineage then reuses authenticated linkage', async (t) => {
  const launch = action('launch_successor', { epoch: EPOCH - 1 });
  const linked = { ...launch.attempt, process_group: 'fixture-process-group', run_id: 'fixture-run',
    native_dispatch_id: 'fixture-native-dispatch', receipt_id: 'fixture-native-receipt' };
  const pending = recovery(launch, 'spawned');
  const h = harness({ snapshot: { unresolved: [pending] }, reconcile:
    c => disposition(c, { kind: 'applied', result: {}, lineage: { ...linked, process_group: null } }) });
  assert.equal((await h.iterate()).kind, 'effect_uncertain');
  h.ports.reconcile = c => disposition(c, { kind: 'applied', result: {}, lineage: { ...linked, receipt_id: null } });
  assert.equal((await h.iterate()).kind, 'effect_uncertain');
  h.ports.reconcile = c => disposition(c, { kind: 'applied', result: {},
    lineage: { ...linked, dispatch_id: RETRY_OUTER } });
  assert.equal((await h.iterate()).kind, 'effect_uncertain');
  h.ports.reconcile = c => disposition(c, { kind: 'applied', result: {}, lineage: linked });
  const reused = await h.iterate();
  assert.equal(reused.kind, 'verified');
  assert.deepEqual(reused.action, launch);
  assert.deepEqual(reused.progress, { kind: 'reused', result: {}, lineage: linked });
  assert.equal(h.requests.length, 0);
  t.diagnostic(JSON.stringify({ fixture: 'post-spawn recovery', state: reused.kind,
    action: reused.action, lineage: reused.progress.lineage, requests: h.requests.length }));

  const withReceipt = { ...launch, attempt: linked };
  pending.stage = 'linked';
  pending.action = withReceipt;
  h.ports.reconcile = c => disposition(c, { kind: 'applied', result: {},
    lineage: { ...linked, receipt_id: 'fixture-another-receipt' } });
  assert.equal((await h.iterate()).kind, 'effect_uncertain');
  h.ports.reconcile = disposition;
  assert.equal((await h.iterate()).kind, 'effect_uncertain');
  assert.equal(h.requests.length, 0);
});

test('post-spawn positive absence and process-group quiescence permit one retry', async () => {
  const launch = action('launch_successor', { epoch: EPOCH - 1 });
  const pending = recovery(launch, 'spawned');
  const h = harness({ snapshot: { unresolved: [pending] }, reconcile: disposition });
  assert.equal((await h.iterate()).kind, 'effect_uncertain');
  assert.equal(h.requests.length, 0);
  h.ports.reconcile = c => disposition(c, { lineage: { ...launch.attempt, process_group: 'fixture-dead-group' } });
  assert.equal((await h.iterate()).kind, 'effect_requested');
  assert.deepEqual(h.requests.map(row => row.action), [pending.retry.action]);
});

test('lost publication and merge acknowledgements reuse the exact verified remote target once', async (t) => {
  for (const [kind, applied] of [
    ['publish', { pr: 57, head: HEAD, base: BASE, base_ref: 'epic/57' }], ['merge', { landing_oid: LANDING }],
  ]) {
    const selected = action(kind);
    const successor = action('launch_successor', { ticket: 'T-57-02' });
    const capability = LOCATORS[kind][0];
    const snapshot = { admitted: [work(selected)], eligible: [work(successor)] };
    let remoteRequests = 0;
    const h = harness({ snapshot, capabilities: { [capability]: { request() {
      remoteRequests += 1;
      throw new Error('fixture remote acknowledgement lost');
    } } } });
    const unknown = await h.iterate();
    assert.equal(unknown.kind, 'effect_uncertain');
    assert.equal(unknown.reason, 'request_disposition_unknown');
    assert.deepEqual(unknown.action, selected);

    snapshot.unresolved = [recovery(selected, 'remote_requested')];
    h.ports.reconcile = c => disposition(c, { kind: 'unknown' });
    assert.equal((await h.iterate()).kind, 'effect_uncertain');
    if (kind === 'publish') {
      h.ports.reconcile = c => disposition(c, { kind: 'applied', result: { ...applied, base: LANDING } });
      assert.equal((await h.iterate()).kind, 'effect_uncertain');
      h.ports.reconcile = c => disposition(c, { kind: 'applied', result: { ...applied, base_ref: 'epic/58' } });
      assert.equal((await h.iterate()).kind, 'effect_uncertain');
    }
    h.ports.reconcile = c => disposition(c, { kind: 'applied', result: {} });
    assert.equal((await h.iterate()).kind, 'effect_uncertain');
    h.ports.reconcile = c => disposition(c, { kind: 'applied', result: applied,
      original: { ...selected, head: LANDING } });
    assert.equal((await h.iterate()).kind, 'effect_uncertain');
    assert.equal(remoteRequests, 1);
    assert.equal(h.requests.length, 0);

    h.ports.reconcile = c => disposition(c, { kind: 'applied', result: applied });
    const reused = await h.iterate();
    assert.equal(reused.kind, 'verified');
    assert.deepEqual(reused.progress, { kind: 'reused', result: applied, lineage: selected.attempt });
    assert.equal(h.requests.length, 0);
    snapshot.unresolved = [];
    snapshot.admitted = [];
    assert.equal((await h.iterate()).kind, 'effect_requested');
    assert.deepEqual(h.requests.map(row => row.action), [successor]);
    assert.equal(remoteRequests, 1);
    t.diagnostic(JSON.stringify({ fixture: kind, interrupted: unknown.kind, reconciled: reused.kind,
      action: reused.action, applied, remoteRequests, successorRequests: h.requests.length }));
  }
});

test('positive absence cannot turn an original publication receipt into a new attempt', async () => {
  const original = action('publish', { epoch: EPOCH - 1 });
  const retry = { used: 1, limit: 2, due_at: NOW, action: { ...original, epoch: EPOCH,
    attempt: { ...original.attempt, attempt_id: 'fixture-publish-retry', receipt_id: 'fixture-foreign-receipt' } } };
  const snapshot = { unresolved: [recovery(original, 'remote_requested', { retry })] };
  const h = harness({ snapshot, reconcile: disposition });
  assert.equal((await h.iterate()).reason, 'retry_subject_unverified');
  assert.equal(h.requests.length, 0);
  retry.action.attempt.receipt_id = original.attempt.receipt_id;
  assert.equal((await h.iterate()).reason, 'retry_subject_unverified');
  assert.equal(h.requests.length, 0);
});

test('live predecessor holds its canonical attempt and capacity even with positive disposition', async () => {
  const launch = action('launch_successor', { epoch: EPOCH - 1 });
  const pending = recovery(launch, 'spawned');
  const h = harness({ snapshot: { unresolved: [pending], eligible: [work(action('launch_successor'))] },
    reconcile: c => disposition(c, { prior_owner_quiescent: false, local_effects_quiescent: false,
      lineage: { ...launch.attempt, process_group: 'fixture-live-group' } }) });
  const result = await h.iterate();
  assert.equal(result.kind, 'effect_uncertain');
  assert.equal(result.reason, 'predecessor_not_quiescent');
  assert.deepEqual(result.action, launch);
  assert.equal(h.requests.length, 0);
  assert.equal(h.verifications.length, 0);
});

test('retry exhaustion stops after positive absence and refuses a different retry obligation', async () => {
  const launch = action('launch_successor');
  const pending = recovery(launch, 'reserved');
  pending.retry.limit = pending.retry.used;
  const h = harness({ snapshot: { unresolved: [pending] }, reconcile: disposition });
  const exhausted = await h.iterate();
  assert.equal(exhausted.kind, 'retry_exhausted');
  assert.equal(exhausted.retry_at, NOW);
  assert.deepEqual(exhausted.action, launch);
  pending.retry.limit += 1;
  pending.retry.action = { ...pending.retry.action, ticket: 'T-57-09' };
  assert.equal((await h.iterate()).reason, 'retry_subject_unverified');
  assert.equal(h.requests.length, 0);
});

test('CI flaps neither reuse a stale green check nor request repair during a pending check', async () => {
  const ci = action('observe_ci');
  const repair = action('repair');
  const merge = action('merge');
  const snapshot = { admitted: [work(ci)] };
  const h = harness({ snapshot });
  let state = 'red';
  const verify = c => ready(c, { facts: { ci: state, review: 'approved', destination: 'stack' } });
  for (const capability of ['scoped_ci_observation', 'open_pr_repair', 'ticket_merge']) {
    h.ports.capabilities[capability].verify = verify;
  }
  assert.equal((await h.iterate()).progress.status, 'red');
  state = 'pending';
  snapshot.admitted = [work(repair)];
  assert.equal((await h.iterate()).evidence_needed, 'current_repair_trigger');
  snapshot.admitted = [work(ci)];
  assert.equal((await h.iterate()).reason, 'ci_pending');
  state = 'cancelled';
  assert.equal((await h.iterate()).reason, 'ci_cancelled');
  state = 'green';
  assert.equal((await h.iterate()).progress.status, 'green');
  snapshot.admitted = [work(merge)];
  state = 'red';
  assert.equal((await h.iterate()).evidence_needed, 'green_ci');
  assert.equal(h.requests.length, 0);
});

test('deadline bounds a pending observation and uncertain request without authorizing another effect', async () => {
  const publish = action('publish');
  const snapshot = { admitted: [work(publish)], eligible: [work(action('launch_successor'))] };
  const h = harness({ snapshot });
  h.ports.observe = ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  assert.equal((await h.iterate({ deadline: NOW + 100 })).kind, 'capability_unavailable');
  assert.equal(h.requests.length, 0);

  const pending = harness({ snapshot, capabilities: { scoped_publication: {
    request: context => new Promise(resolve => context.signal.addEventListener('abort', () => resolve(null), { once: true })),
  } } });
  const result = await pending.iterate({ deadline: NOW + 100 });
  assert.equal(result.kind, 'effect_uncertain');
  assert.equal(result.reason, 'request_disposition_unknown');
  assert.deepEqual(result.action, publish);
  assert.equal(pending.requests.length, 0);
});
