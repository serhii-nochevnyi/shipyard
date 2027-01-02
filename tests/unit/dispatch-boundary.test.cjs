'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { suite, test: runTest, done, assert } = require('./assert-harness.cjs');
const earlierOutcomes = [];
const test = (name, body) => {
  if (!process.argv.includes('--epic-native-only') || name.startsWith('epic ')) runTest(name, () => {
    const result = body();
    if (result && typeof result.then === 'function') earlierOutcomes.push(result);
    return result;
  });
};
const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
const boundaryModule = require('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
const { createPlanningWriterLease } = require('../../plugins/delivery-pipeline/scripts/planning-writer-lease.cjs');

function receiptFor(resolution, extra = {}) {
  return {
    receipt_type: 'adr-014.application',
    runtime: resolution.runtime,
    role: resolution.role,
    dispatch_id: resolution.dispatch_id,
    launch_id: `launch-${resolution.dispatch_id}`,
    ...(resolution.agent_file ? { agent_file: resolution.agent_file } : {}),
    requested_model: resolution.requested_model,
    requested_effort: resolution.requested_effort,
    applied_model: resolution.model,
    applied_effort: resolution.effort,
    observed_model: resolution.model,
    observed_effort: resolution.effort,
    policy_hash: resolution.policy_hash,
    compliance: 'verified',
    compliance_proof: {
      status: 'verified',
      boundary: 'adr-014.dispatch-boundary',
      policy_hash: resolution.policy_hash,
      dispatch_id: resolution.dispatch_id,
      launch_id: `launch-${resolution.dispatch_id}`,
    },
    ...(resolution.agent_file ? { agent_file_digest: resolution.agent_file_digest } : {}),
    ...extra,
  };
}

function fakeAdapter({ receipt = receiptFor, extra = {}, onLaunch, validateGeneratedAgent, ...options } = {}) {
  const launch = (resolution, context, handoff) => {
    if (onLaunch) onLaunch(resolution, context, handoff);
    return receipt(resolution, extra);
  };
  return {
    ...options,
    ...(validateGeneratedAgent ? { validateGeneratedAgent } : {
      validateGeneratedAgent: (resolution) => {
        const agentFileContent = `adapter-owned:${resolution.agent_file}`;
        return {
          valid: true,
          exists: true,
          content_verified: true,
          policy_hash: resolution.policy_hash,
          agent_file: resolution.agent_file,
          agent_file_digest: require('crypto').createHash('sha256').update(agentFileContent).digest('hex'),
          agent_file_content: agentFileContent,
        };
      },
    }),
    launch,
    launchStatic: launch,
  };
}

function writeStaticAgent(agentsDir, resolution, sandbox) {
  const name = resolution.agent_file.replace(/\.toml$/, '');
  const text = [
    `# shipyard-policy-id = "${policy.POLICY.id}"`,
    `# shipyard-policy-version = "${resolution.policy_version}"`,
    `# shipyard-policy-hash = "${resolution.policy_hash}"`,
    '# shipyard-policy-runtime = "codex"',
    `# shipyard-policy-role = "${resolution.role}"`,
    `# shipyard-policy-rung = "${resolution.rung}"`,
    `name = "${name}"`,
    `model = "${resolution.model}"`,
    `model_reasoning_effort = "${resolution.effort}"`,
    ...(sandbox ? [`sandbox_mode = "${sandbox}"`] : []),
    "developer_instructions = '''\nagent\n'''",
    '',
  ].join('\n');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, resolution.agent_file), text);
  fs.writeFileSync(path.join(agentsDir, '.shipyard-manifest.json'), JSON.stringify({
    policy_id: policy.POLICY.id,
    policy_version: resolution.policy_version,
    policy_hash: resolution.policy_hash,
    agent_files: [resolution.agent_file],
    agent_digests: {
      [resolution.agent_file]: crypto.createHash('sha256').update(text).digest('hex'),
    },
  }) + '\n');
}

suite('mandatory resolve → validate → launch → receipt boundary');

test('dynamic Codex execution receives explicit model and reasoning effort and returns an immutable trace', () => {
  const calls = [];
  const recorded = [];
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({ onLaunch: (resolution, context) => calls.push({ resolution, context }) }),
    },
    recorder: (trace) => {
      recorded.push(trace);
      return true;
    },
  });
  const result = boundary.dispatch({ runtime: 'codex', role: 'executor' }, { ticket: 'T-36-01' });
  assert.equal(calls.length, 1);
  assert.deepStrictEqual(calls[0].resolution.launch_arguments, {
    model: 'gpt-6.1-sol',
    reasoning_effort: 'low',
  });
  assert.deepStrictEqual(calls[0].context, { ticket: 'T-36-01' });
  assert.equal(result.requested_model, 'gpt-6.1-sol');
  assert.equal(result.resolution.task_level, 'complex');
  assert.equal(result.applied_model, 'gpt-6.1-sol');
  assert.equal(result.observed_effort, 'low');
  assert.deepStrictEqual(result.trace.map((step) => step.stage), ['resolve', 'validate', 'launch', 'record', 'receipt']);
  assert.equal(result.trace.at(-1).status, 'passed');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].ticket, 'T-36-01');
  assert.equal(recorded[0].receipt.compliance, 'verified');
  assert.equal(recorded[0].launch_id, result.receipt.launch_id);
  assert.deepStrictEqual(recorded[0].launch_arguments, calls[0].resolution.launch_arguments);
  assert.deepStrictEqual(recorded[0].signals, calls[0].resolution.signals);
  assert.deepStrictEqual(recorded[0].receipt, result.receipt);
  assert.equal(recorded[0].receipt.compliance_proof.boundary, 'adr-014.dispatch-boundary');
  assert.equal(result.receipt.compliance, 'verified');
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.resolution));
  assert.ok(Object.isFrozen(result.receipt));
  assert.ok(Object.isFrozen(result.trace));
});

test('typed judgment waits for host validation before any durable recorder mutation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-judgment-gate-'));
  try {
    for (const gsdRole of ['gsd-planner', 'gsd-plan-checker']) {
      const store = path.join(root, gsdRole);
      const recorder = boundaryModule.createDurableRecorder(store);
      const adapter = fakeAdapter({ receipt: (resolution) => receiptFor(resolution, {
        gsd_role: gsdRole, gsd_launch_mechanism: 'typed-gsd-callback',
      }) });
      const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: adapter }, recorder,
        requireGsdRole: true });
      const input = { runtime: 'codex', role: 'decomposition', gsd_role: gsdRole,
        dispatch_id: `gate-${gsdRole}` };
      await assert.rejects(Promise.resolve().then(() => boundary.dispatch(input, { ticket: 'T-45-16' })),
        { code: 'WRITER_FENCED' });
      assert.equal(fs.readdirSync(store).filter((name) => name.startsWith('record-')).length, 0);
      const refused = boundaryModule.createDispatchBoundary({ adapters: { codex: adapter },
        recorder: boundaryModule.createDurableRecorder(path.join(root, `${gsdRole}-async`)),
        requireGsdRole: true });
      const asyncStore = path.join(root, `${gsdRole}-async`);
      await assert.rejects(Promise.resolve().then(() => refused.dispatch({ ...input,
        dispatch_id: `async-${gsdRole}` }, { ticket: 'T-45-16',
        preRecordValidation: async () => { throw Object.assign(new Error('taken over'), { code: 'WRITER_FENCED' }); },
      })), { code: 'WRITER_FENCED' });
      assert.equal(fs.readdirSync(asyncStore).filter((name) => name.startsWith('record-')).length, 0);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('typed judgment checks ownership again after record and aborts only its provisional record', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-second-writer-gate-'));
  try {
    const worktree = path.join(root, 'worktree');
    const phaseDir = path.join(worktree, 'phase');
    fs.mkdirSync(phaseDir, { recursive: true });
    const lease = createPlanningWriterLease({ worktree, phaseDir, stateRoot: path.join(root, 'writer') });
    for (const mode of ['control', 'takeover', 'foreign']) {
      const handle = lease.acquire({ owner: `owner-${mode}`, base_revision: 'base' });
      const snapshot = lease.snapshotTree();
      const store = path.join(root, `receipts-${mode}`);
      const recorder = boundaryModule.createDurableRecorder(store);
      const gsdRole = 'gsd-planner';
      const boundary = boundaryModule.createDispatchBoundary({
        adapters: { codex: fakeAdapter({ receipt: (resolution) => receiptFor(resolution, {
          gsd_role: gsdRole, gsd_launch_mechanism: 'typed-gsd-callback',
        }) }) }, recorder, requireGsdRole: true,
      });
      let checks = 0;
      const validate = () => {
        checks++;
        if (checks === 2 && mode === 'takeover') {
          lease.release(handle);
          lease.acquire({ owner: 'new-owner', base_revision: 'base' });
        }
        if (checks === 2 && mode === 'foreign') fs.writeFileSync(path.join(phaseDir, 'stray.md'), 'foreign');
        lease.assertFence({ ...handle, base_revision: 'base' });
        const foreign = lease.changedSince(snapshot).changed;
        if (foreign.length) throw Object.assign(new Error(foreign.join(', ')), { code: 'FOREIGN_EDIT' });
      };
      const dispatchId = `second-gate-${mode}`;
      const call = () => boundary.dispatch({ runtime: 'codex', role: 'decomposition', gsd_role: gsdRole,
        dispatch_id: dispatchId }, { ticket: 'T-45-16', preRecordValidation: validate });
      if (mode === 'control') {
        const record = await call();
        assert.equal(record.receipt.dispatch_id, dispatchId);
        assert.ok(recorder.getVerifiedRecord(dispatchId));
        lease.release(handle);
      } else {
        await assert.rejects(Promise.resolve().then(call), { code: mode === 'takeover' ? 'WRITER_FENCED' : 'FOREIGN_EDIT' });
        assert.equal(recorder.getVerifiedRecord(dispatchId), null);
        assert.equal(fs.readdirSync(store).filter((name) => name.startsWith('record-')).length, 0);
        if (mode === 'foreign') { fs.rmSync(path.join(phaseDir, 'stray.md')); lease.release(handle); }
        else {
          const current = JSON.parse(fs.readFileSync(path.join(root, 'writer', lease.key, 'lease.json')));
          lease.release({ token: current.token, epoch: current.epoch });
        }
      }
      assert.equal(checks, 2, 'both validation calls are required');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('provisional rollback restores the prior authenticated latest receipt', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-rollback-history-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(store);
    const worktree = path.join(store, 'worktree');
    fs.mkdirSync(worktree);
    const lease = createPlanningWriterLease({ worktree, phaseDir: worktree,
      stateRoot: path.join(store, 'writer') });
    const handle = lease.acquire({ owner: 'history-control', base_revision: 'base' });
    const snapshot = lease.snapshotTree();
    const validateWriter = () => {
      lease.assertFence({ ...handle, base_revision: 'base' });
      const changed = lease.changedSince(snapshot).changed;
      if (changed.length) throw Object.assign(new Error(changed.join(', ')), { code: 'FOREIGN_EDIT' });
    };
    const gsdRole = 'gsd-planner';
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter({ receipt: (resolution) => receiptFor(resolution, {
        gsd_role: gsdRole, gsd_launch_mechanism: 'typed-gsd-callback',
      }) }) }, recorder, requireGsdRole: true,
    });
    const dispatch = (id, validate) => boundary.dispatch({ runtime: 'codex', role: 'decomposition',
      gsd_role: gsdRole, dispatch_id: id }, { ticket: 'T-45-16', preRecordValidation: validate });
    const previous = await dispatch('history-control', validateWriter);
    let checks = 0;
    await assert.rejects(Promise.resolve().then(() => dispatch('history-refused', () => {
      validateWriter();
      if (++checks === 2) throw Object.assign(new Error('writer takeover'), { code: 'WRITER_FENCED' });
    })), { code: 'WRITER_FENCED' });
    assert.equal(checks, 2);
    assert.equal(recorder.getVerifiedRecord('history-refused'), null);
    assert.deepEqual(recorder.getVerifiedRecord('history-control').receipt, previous.receipt);
    assert.equal(recorder.getLatestReceipt('codex', 'decomposition').dispatch_id, 'history-control');
    assert.equal(fs.readdirSync(store).filter((name) => name.startsWith('record-')).length, 1);
    lease.release(handle);
  } finally { fs.rmSync(store, { recursive: true, force: true }); }
});

test('prior claim health failure after an affirmative record aborts only the new record', () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-prior-claim-abort-'));
  const recorder = boundaryModule.createDurableRecorder(store);
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() }, recorder,
  });
  const ticket = 'T-45-16';
  const prior = boundary.dispatch({ runtime: 'codex', role: 'ci-fix',
    signals: { signatureState: 'first' }, dispatch_id: 'claim-history' }, { ticket });
  const other = boundary.dispatch({ runtime: 'codex', role: 'executor',
    dispatch_id: 'claim-unrelated' }, { ticket });
  const originalInterval = global.setInterval;
  const originalRename = fs.renameSync;
  const originalRead = fs.readFileSync;
  let claimHeartbeat;
  let corruptClaimRead = false;
  let injected = false;
  try {
    global.setInterval = (callback, delay, ...args) => {
      claimHeartbeat = callback;
      return originalInterval(callback, delay, ...args);
    };
    fs.readFileSync = (file, ...args) => {
      if (corruptClaimRead && path.basename(String(file)).startsWith('claim-')) return '';
      return originalRead(file, ...args);
    };
    fs.renameSync = (source, destination) => {
      const result = originalRename(source, destination);
      if (!injected && path.basename(String(destination)).startsWith('latest-')
          && fs.existsSync(path.join(store, `record-${crypto.createHash('sha256').update('claim-refused').digest('hex')}.json`))) {
        injected = true;
        corruptClaimRead = true;
        try { claimHeartbeat(); } finally { corruptClaimRead = false; }
      }
      return result;
    };
    assert.throws(() => boundary.dispatch({ runtime: 'codex', role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: prior.receipt },
      previous_dispatch_id: prior.dispatch_id, dispatch_id: 'claim-refused' }, { ticket }),
    { code: 'RECORD_FAILED' });
    assert.equal(injected, true);
    assert.equal(recorder.getVerifiedRecord('claim-refused'), null);
    assert.deepEqual(recorder.getVerifiedRecord(prior.dispatch_id).receipt, prior.receipt);
    assert.deepEqual(recorder.getVerifiedRecord(other.dispatch_id).receipt, other.receipt);
    assert.equal(recorder.getLatestReceipt('codex', 'ci-fix').dispatch_id, prior.dispatch_id);
    assert.equal(fs.readdirSync(store).filter((name) => name.startsWith('record-')).length, 2);
  } finally {
    global.setInterval = originalInterval;
    fs.renameSync = originalRename;
    fs.readFileSync = originalRead;
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('capacity admission fences an in-flight launch and releases after its receipt', async () => {
  let nextLease = 0;
  const leases = new Set();
  const capacity = {
    heartbeat_interval_ms: 5,
    acquire() {
      if (leases.size >= 1) return { admitted: false, reason: 'capacity-full', max: 1, in_flight: 1, free: 0 };
      const lease_id = `capacity-${++nextLease}`;
      leases.add(lease_id);
      return { admitted: true, lease_id, coverage: 'shared', max: 1, in_flight: 1, free: 0 };
    },
    heartbeat(lease_id) { return { renewed: leases.has(lease_id) }; },
    release(lease_id) { leases.delete(lease_id); return { released: true, lease_id }; },
  };
  let finishLaunch;
  let launches = 0;
  const adapter = fakeAdapter({
    onLaunch: () => { launches++; },
    receipt: (resolution) => new Promise((resolve) => {
      finishLaunch = () => resolve(receiptFor(resolution));
    }),
  });
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: adapter }, recorder: () => true, capacity,
  });
  const inFlight = boundary.dispatch({ runtime: 'codex', role: 'executor' }, { ticket: 'T-cap-a', agent_id: 'agent-a' });
  assert.equal(launches, 1);
  assert.equal(leases.size, 1);
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }, { ticket: 'T-cap-b', agent_id: 'agent-b' }),
    (error) => error.code === 'CAPACITY_FULL',
  );
  finishLaunch();
  const result = await inFlight;
  assert.deepStrictEqual(result.capacity, { coverage: 'shared', degraded: false, max: 1, in_flight: 1, free: 0 });
  assert.equal(leases.size, 0);
  const third = boundary.dispatch({ runtime: 'codex', role: 'executor' }, { ticket: 'T-cap-c', agent_id: 'agent-c' });
  assert.equal(leases.size, 1);
  finishLaunch();
  assert.equal((await third).capacity_lease.lease_id, 'capacity-2');
  assert.equal(leases.size, 0);
});

test('model-axis capability evidence falls back within the same runtime policy', () => {
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      claude: fakeAdapter({
        capabilitySnapshot: (resolution) => ({
          schema_version: 'shipyard.model-capability.v1',
          runtime: 'claude',
          launch_id: `host-${resolution.dispatch_id}`,
          supported_models: ['claude-opus-5-6'],
          supported_efforts: ['medium', 'high'],
        }),
      }),
    },
    recorder: () => true,
  });
  const critical = boundary.dispatch({
    runtime: 'claude', role: 'arch-review', signals: { critical: true }, dispatch_id: 'arch-critical',
  }, { ticket: 'T-capability' });
  const ceiling = boundary.dispatch({
    runtime: 'claude',
    role: 'arch-review',
    signals: { inputTokens: policy.WINDOW_THRESHOLD_TOKENS + 1 },
    dispatch_id: 'arch-ceiling',
  }, { ticket: 'T-capability' });
  assert.equal(ceiling.resolution.rung, 'critical');
  assert.equal(ceiling.resolution.capability.state, 'unsupported');
  assert.equal(ceiling.resolution.capability.requested.rung, 'ceiling');
  assert.equal(ceiling.resolution.capability.fallback.rung, 'critical');
});

test('reconciliation requires authenticated current receipt evidence across boundary instances', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-reconcile-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(path.join(dir, 'receipts'));
    const writer = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
    const result = writer.dispatch({ runtime: 'codex', role: 'executor' }, { ticket: 'T-36-08' });
    const reader = boundaryModule.createDispatchBoundary({ recorder });
    const facts = reader.reconcile(result.dispatch_id, { ticket: 'T-36-08' });
    assert.equal(facts.applied_model, result.receipt.applied_model);
    assert.equal(facts.ticket, 'T-36-08');
    assert.equal(facts.task_level, result.resolution.task_level);
    assert.deepStrictEqual(facts.application_receipt, result.receipt);
    assert.deepStrictEqual(facts.launch_arguments, result.resolution.launch_arguments);
    assert.throws(() => reader.reconcile('absent', { ticket: 'T-36-08' }), /compliant applied receipt/);
    // A recorder claim is the lease used by dispatch-record reconciliation.
    // A repair cannot consume the receipt while the record writer still owns
    // that lease between its trusted read and durable record write.
    const recordClaim = recorder.claim(result.dispatch_id, 'dispatch-record-mark');
    assert.equal(recordClaim.claimed, true);
    const competingRepair = recorder.claim(result.dispatch_id, 'repair-dispatch');
    assert.equal(competingRepair.claimed, false);
    assert.deepStrictEqual(recorder.release(result.dispatch_id, 'dispatch-record-mark', recordClaim), { released: true });
    const file = path.join(dir, 'receipts', `record-${crypto.createHash('sha256').update(result.dispatch_id).digest('hex')}.json`);
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const mutate of [
      (record) => { delete record.receipt; },
      (record) => { record.receipt.applied_model = 'invented'; },
      (record) => { record.receipt.policy_hash = 'stale'; },
    ]) {
      const envelope = JSON.parse(JSON.stringify(original));
      mutate(envelope.payload);
      fs.writeFileSync(file, JSON.stringify(envelope));
      assert.throws(() => reader.reconcile(result.dispatch_id, { ticket: 'T-36-08' }), /compliant applied receipt/);
    }
    fs.writeFileSync(file, JSON.stringify(original.payload));
    assert.throws(() => reader.reconcile(result.dispatch_id, { ticket: 'T-36-08' }), /compliant applied receipt/);
    fs.writeFileSync(file, JSON.stringify(original));
    const claim = recorder.claim(result.dispatch_id, 'repair-dispatch');
    assert.equal(claim.claimed, true);
    assert.deepStrictEqual(recorder.consume(result.dispatch_id, 'repair-dispatch', claim), { consumed: true });
    assert.ok(recorder.getReceipt(result.dispatch_id), 'consumed receipt remains durable history');
    assert.throws(() => reader.reconcile(result.dispatch_id, { ticket: 'T-36-08' }), /already consumed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reconciliation refuses without an explicitly configured recorder', () => {
  const reader = boundaryModule.createDispatchBoundary();
  assert.throws(
    () => reader.reconcile('dispatch-without-recorder'),
    (error) => error.code === 'RECORD_UNAVAILABLE'
      && /explicitly configured durable dispatch recorder/.test(error.message),
  );
});

test('the boundary lets a planning subject carry a space in its repository and nothing else', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-subject-space-'));
  try {
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: { claude: fakeAdapter() },
      recorder: boundaryModule.createDurableRecorder(storeDir),
    });
    const refused = (ticket) => assert.throws(
      () => boundary.dispatch({ runtime: 'claude', role: 'decomposition' }, { ticket }),
      (error) => error.code === 'INVALID_INPUT');
    const subject = `phase=50;input=ADR-030;repository=${path.join(os.tmpdir(), 'my checkout', '.git')}`;
    const result = boundary.dispatch({ runtime: 'claude', role: 'decomposition', dispatch_id: 'subject-space' },
      { ticket: subject });
    assert.equal(result.receipt.dispatch_id, 'subject-space');
    refused('T-50-01 extra');
    assert.throws(() => boundary.dispatch({ runtime: 'claude', role: 'decomposition' }, { ticket: 'T-50-01 extra' }),
      (error) => /control characters/.test(error.message) && !/whitespace-free/.test(error.message)
        && ['planning-input', 'decomposition-seal', 'integrator', 'architecture-review']
          .every((family) => error.message.includes(family)));
    refused(subject.replace('/my checkout', '/my\tcheckout'));
    refused(subject.replace('/my checkout', '/my\x7fcheckout'));
    refused(`${subject} trailing;x=1`);
    refused(subject.replace('phase=50', 'phase=50 '));
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('a sentinel round subject is authenticated through launch, receipt and reconciliation', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-round-subject-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: { claude: fakeAdapter() },
      recorder,
    });
    const subject = `round:${'a'.repeat(64)}`;
    const result = boundary.dispatch({
      runtime: 'claude', role: 'pr-sentinel', dispatch_id: 'sentinel-round-dispatch',
    }, { ticket: subject, subject_kind: 'round' });
    const stored = recorder.getVerifiedRecord(result.dispatch_id);
    assert.equal(stored.ticket, subject);
    assert.equal(stored.subject_kind, 'round');
    const facts = boundary.reconcile(result.dispatch_id, { ticket: subject, subject_kind: 'round' });
    assert.equal(facts.subject_kind, 'round');
    assert.equal(facts.role, 'pr-sentinel');
    assert.equal(facts.launch_id, result.receipt.launch_id);
    assert.throws(
      () => boundary.reconcile(result.dispatch_id, { ticket: subject }),
      (error) => error.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => boundary.dispatch({ runtime: 'claude', role: 'pr-sentinel' }, { ticket: subject }),
      (error) => error.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => boundary.dispatch({ runtime: 'claude', role: 'arch-review' }, { ticket: subject, subject_kind: 'round' }),
      (error) => error.code === 'INVALID_INPUT',
    );
    const ticketBound = boundary.dispatch({
      runtime: 'claude', role: 'pr-sentinel', dispatch_id: 'sentinel-ticket-dispatch',
    }, { ticket: 'T-38-08' });
    assert.throws(
      () => boundary.reconcile(ticketBound.dispatch_id, { ticket: subject, subject_kind: 'round' }),
      (error) => error.code === 'NONCOMPLIANT_RECEIPT',
    );
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('architecture phase receipts replay only their exact authenticated subject kind', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-phase-subject-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(directory);
    const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: fakeAdapter() }, recorder });
    const subject = 'phase=47-policy;repository=/tmp/phase.git;tickets=' + 'a'.repeat(64)
      + ';pr=91;head=' + 'b'.repeat(40) + ';base=' + 'c'.repeat(40);
    const context = { ticket: subject, subject_kind: 'phase' };
    const result = boundary.dispatch({ runtime: 'codex', role: 'arch-review', dispatch_id: 'phase-verdict' }, context);
    assert.equal(recorder.getVerifiedRecord(result.dispatch_id).subject_kind, 'phase');
    assert.equal(boundary.reconcile(result.dispatch_id, context).subject_kind, 'phase');
    assert.throws(() => boundary.reconcile(result.dispatch_id, { ticket: subject }), { code: 'INVALID_INPUT' });
    assert.throws(() => boundary.reconcile(result.dispatch_id, { ...context, ticket: subject.replace(';pr=91', ';pr=92') }), { code: 'NONCOMPLIANT_RECEIPT' });
    for (const role of ['executor', 'integrator', 'pr-sentinel']) assert.throws(() =>
      boundary.dispatch({ runtime: 'codex', role }, context), { code: 'INVALID_INPUT' });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

for (const repository of ['/plain/.git', '/work/my repo/.git', '/work/дім/.git']) {
  test(`code-review phase dispatch records its exact subject for ${repository}`, () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-code-review-'));
    try {
      const recorder = boundaryModule.createDurableRecorder(directory);
      const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: fakeAdapter() }, recorder });
      const ticket = `phase=52-policy;repository=${repository};tickets=${'a'.repeat(64)}`
        + `;pr=91;head=${'b'.repeat(40)};base=${'c'.repeat(40)}`;
      const context = { ticket, subject_kind: 'phase' };
      const result = boundary.dispatch({ runtime: 'codex', role: 'code-review', dispatch_id: 'code-review-phase' }, context);
      const stored = recorder.getVerifiedRecord(result.dispatch_id);
      assert.equal(stored.subject_kind, 'phase');
      assert.equal(stored.ticket, ticket);
      assert.equal(stored.receipt.compliance, 'verified');
      assert.equal(boundary.reconcile(result.dispatch_id, context).subject_kind, 'phase');
      assert.throws(() => boundary.reconcile(result.dispatch_id, { ticket }), { code: 'INVALID_INPUT' });
      for (const role of policy.ROLES.filter((value) => !['arch-review', 'code-review'].includes(value))) {
        assert.throws(() => boundary.dispatch({ runtime: 'codex', role }, context), { code: 'INVALID_INPUT' });
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
}

for (const runtime of policy.SUPPORTED_RUNTIMES) {
  for (const role of [' code-review', 'code-review ', 'code-review\t']) {
    for (const subject_kind of ['ticket', undefined]) {
      test(`${runtime} refuses padded role ${JSON.stringify(role)} with ${subject_kind || 'default'} ticket kind before launch`, () => {
        const recorded = [];
        let launches = 0;
        const boundary = boundaryModule.createDispatchBoundary({
          adapters: { [runtime]: fakeAdapter({ onLaunch: () => { launches++; } }) },
          recorder: (trace) => { recorded.push(trace); return true; },
        });
        const context = { ticket: 'T-52-04', ...(subject_kind === undefined ? {} : { subject_kind }) };
        assert.throws(() => boundary.dispatch({ runtime, role, dispatch_id: 'padded-code-review-ticket' }, context),
          (error) => error.code === 'INVALID_INPUT' && /code-review.*subject_kind.*phase/.test(error.message));
        assert.equal(launches, 0);
        assert.equal(recorded.length, 0);
      });
    }

    test(`${runtime} records canonical code-review for padded role ${JSON.stringify(role)} with a phase subject`, () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-padded-code-review-'));
      try {
        const launched = [];
        const recorder = boundaryModule.createDurableRecorder(directory);
        const boundary = boundaryModule.createDispatchBoundary({
          adapters: { [runtime]: fakeAdapter({ onLaunch: (resolution) => launched.push(resolution) }) },
          recorder,
        });
        const ticket = `phase=52-policy;repository=/plain/.git;tickets=${'a'.repeat(64)}`
          + `;pr=91;head=${'b'.repeat(40)};base=${'c'.repeat(40)}`;
        const context = { ticket, subject_kind: 'phase' };
        const result = boundary.dispatch({ runtime, role, dispatch_id: 'padded-code-review-phase' }, context);
        assert.equal(launched.length, 1);
        assert.equal(launched[0].role, 'code-review');
        assert.equal(result.resolution.role, 'code-review');
        const stored = recorder.getVerifiedRecord(result.dispatch_id);
        assert.equal(stored.runtime, runtime);
        assert.equal(stored.role, 'code-review');
        assert.equal(stored.resolution.role, 'code-review');
        assert.equal(stored.receipt.role, 'code-review');
        assert.equal(stored.receipt.compliance, 'verified');
        assert.equal(stored.ticket, ticket);
        assert.equal(stored.subject_kind, 'phase');
        assert.equal(boundary.reconcile(result.dispatch_id, context).role, 'code-review');
      } finally { fs.rmSync(directory, { recursive: true, force: true }); }
    });
  }
}

test('code-review boundary refuses ticket subjects and malformed phase repositories before launch', () => {
  const recorded = [];
  let launches = 0;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter({ onLaunch: () => { launches++; } }) },
    recorder: (trace) => { recorded.push(trace); return true; },
  });
  for (const context of [{ ticket: 'T-52-04', subject_kind: 'ticket' }, { ticket: 'T-52-04' }, {}]) {
    assert.throws(() => boundary.dispatch({ runtime: 'codex', role: 'code-review' }, context),
      (error) => error.code === 'INVALID_INPUT' && /code-review.*subject_kind.*phase/.test(error.message));
  }
  for (const repository of ['/a;b/.git', '/a\tb/.git', '/a\nb/.git', '/a\u0001b/.git', '/a\x7fb/.git', '']) {
    const ticket = `phase=52-policy;repository=${repository};tickets=${'a'.repeat(64)}`
      + `;pr=91;head=${'b'.repeat(40)};base=${'c'.repeat(40)}`;
    for (const subject_kind of ['phase', 'ticket']) {
      assert.throws(() => boundary.dispatch({ runtime: 'codex', role: 'code-review' }, { ticket, subject_kind }),
        { code: 'INVALID_INPUT' });
    }
  }
  assert.equal(launches, 0);
  assert.equal(recorded.length, 0);
});

test('receipts and repair predecessors remain bound to their launch ticket', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ticket-binding-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter() },
      recorder,
    });
    const base = boundary.dispatch({
      runtime: 'codex', role: 'ci-fix', signals: { signatureState: 'first' },
    }, { ticket: 'T-36-A' });
    assert.throws(
      () => boundary.reconcile(base.dispatch_id, { ticket: 'T-36-B' }),
      (error) => error.code === 'NONCOMPLIANT_RECEIPT' && /ticket/.test(error.message),
    );
    assert.throws(
      () => boundary.dispatch({
        runtime: 'codex', role: 'ci-fix',
        signals: { signatureState: 'repeat', priorApplied: base.receipt },
        previous_dispatch_id: base.dispatch_id,
      }, { ticket: 'T-36-B' }),
      (error) => error.code === 'NONCOMPLIANT_RECEIPT' && /ticket/.test(error.message),
    );
    const sameTicketRepair = boundary.dispatch({
      runtime: 'codex', role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
    }, { ticket: 'T-36-A' });
    assert.equal(sameTicketRepair.ticket, 'T-36-A');
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('an unticketed repair cannot consume an unticketed predecessor', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-missing-ticket-'));
  try {
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter() },
      recorder: boundaryModule.createDurableRecorder(storeDir),
    });
    const base = boundary.dispatch({
      runtime: 'codex', role: 'ci-fix', signals: { signatureState: 'first' },
    });
    const repair = {
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
    };
    assert.throws(
      () => boundary.dispatch(repair),
      (error) => error.code === 'INVALID_INPUT' && /ticket.*launch context/.test(error.message),
    );
    assert.throws(
      () => boundary.dispatch(repair, { ticket: 'T-36-MISSING' }),
      (error) => error.code === 'NONCOMPLIANT_RECEIPT' && /not bound to a ticket/.test(error.message),
    );
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('executor critical dispatch uses the Sol/high escalation rung', () => {
  let launched;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({ onLaunch: (resolution) => { launched = resolution; } }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({
    runtime: 'codex',
    role: 'executor',
    signals: { critical: true },
  });
  assert.deepStrictEqual(launched.launch_arguments, {
    model: 'gpt-6.1-sol',
    reasoning_effort: 'high',
  });
  assert.equal(result.applied_model, 'gpt-6.1-sol');
  assert.equal(result.applied_effort, 'high');
});

test('static Codex roles pass the resolver-selected generated file to the adapter', () => {
  let launched;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({ onLaunch: (resolution) => { launched = resolution; } }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({
    runtime: 'codex',
    role: 'research',
    signals: { complexity: 'very-complex' },
  });
  assert.equal(launched.agent_file, 'shipyard-inv-research-critical.toml');
  assert.equal(result.receipt.agent_file, launched.agent_file);
  assert.equal(launched.launch_arguments, undefined);
});

test('Claude launches use the independent native grid with an explicit effort', () => {
  let launched;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      claude: fakeAdapter({ onLaunch: (resolution) => { launched = resolution; } }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({
    runtime: 'claude',
    role: 'integrator',
    signals: { contested: true },
  });
  assert.deepStrictEqual(launched.launch_arguments, { model: 'claude-opus-5-6', effort: 'high' });
  assert.equal(result.applied_model, 'claude-opus-5-6');
  assert.equal(result.receipt.policy_hash, policy.POLICY_HASH);
});

test('Claude applies the amended research, decomposition, and executor ladder at the boundary', () => {
  const cases = [
    ['research', {}, 'claude-sonnet-5-6', 'xhigh'],
    ['research', { type: 'alternatives' }, 'claude-sonnet-5-6', 'xhigh'],
    ['research', { complexity: 'very-complex' }, 'claude-opus-5-6', 'high'],
    ['decomposition', {}, 'claude-sonnet-5-6', 'xhigh'],
    ['decomposition', { critical: true }, 'claude-opus-5-6', 'high'],
    ['decomposition', { checkpoint: true }, 'claude-opus-5-6', 'high'],
    ['executor', {}, 'claude-sonnet-5-6', 'medium'],
    ['executor', { critical: true }, 'claude-sonnet-5-6', 'xhigh'],
    ['executor', { checkpoint: true }, 'claude-sonnet-5-6', 'xhigh'],
  ];
  for (const [role, signals, model, effort] of cases) {
    let launched;
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: {
        claude: fakeAdapter({ onLaunch: (resolution) => { launched = resolution; } }),
      },
      recorder: () => true,
    });
    const result = boundary.dispatch({ runtime: 'claude', role, signals });
    assert.deepStrictEqual(launched.launch_arguments, { model, effort }, `${role}/${JSON.stringify(signals)}`);
    assert.equal(result.applied_model, model, `${role} model`);
    assert.equal(result.applied_effort, effort, `${role} effort`);
  }
});

test('Claude repair receipts authorize only the Claude-native predecessor rung', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-claude-chain-'));
  const ticket = 'T-36-CLAUDE';
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { claude: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  const base = boundary.dispatch({
    runtime: 'claude',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
  }, { ticket });
  assert.equal(base.applied_model, 'claude-sonnet-5-6');
  assert.equal(base.applied_effort, 'high');
  const repeat = boundary.dispatch({
    runtime: 'claude',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
  }, { ticket });
  assert.equal(repeat.applied_model, 'claude-sonnet-5-6');
  assert.equal(repeat.applied_effort, 'xhigh');
  const exhausted = boundary.dispatch({
    runtime: 'claude',
    role: 'ci-fix',
    signals: { signatureState: 'repeat_exhausted', priorApplied: repeat.receipt },
    previous_dispatch_id: repeat.dispatch_id,
  }, { ticket });
  assert.equal(exhausted.applied_model, 'claude-opus-5-6');
  assert.equal(exhausted.applied_effort, 'high');
});

test('unsupported Claude Opus repair refuses fallback without manufacturing a base predecessor', () => {
  for (const role of ['ci-fix', 'review-fix']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-capability-'));
    try {
      const recorder = boundaryModule.createDurableRecorder(dir);
      let launches = 0;
      const boundary = boundaryModule.createDispatchBoundary({
        recorder,
        adapters: { claude: fakeAdapter({
          onLaunch: () => { launches++; },
          capabilitySnapshot: (resolution) => ({
            schema_version: 'shipyard.model-capability.v1', runtime: 'claude',
            launch_id: `host-${resolution.dispatch_id}`,
            completed_attempt: true, completed_attempt_id: resolution.signals.priorApplied.launch_id,
            supported_models: ['claude-sonnet-5-6'], supported_efforts: ['high', 'xhigh'],
            supported_selections: [{ model: 'claude-sonnet-5-6', effort: 'xhigh' }],
          }),
        }) },
      });
      const ticket = 'T-repair-capability';
      const base = boundary.dispatch({ runtime: 'claude', role }, { ticket });
      const repeat = boundary.dispatch({ runtime: 'claude', role,
        signals: { signatureState: 'repeat', priorApplied: base.receipt },
        previous_dispatch_id: base.dispatch_id }, { ticket });
      assert.equal(repeat.applied_effort, 'xhigh');
      const dispatch_id = `unsupported-${role}`;
      assert.throws(() => boundary.dispatch({ runtime: 'claude', role, dispatch_id,
        signals: { signatureState: 'repeat_exhausted', priorApplied: repeat.receipt },
        previous_dispatch_id: repeat.dispatch_id }, { ticket }),
      (error) => error.code === 'UNSUPPORTED_REPAIR_FALLBACK');
      assert.equal(launches, 2);
      assert.equal(recorder.getVerifiedRecord(dispatch_id), null);
      assert.equal(recorder.getLatestReceipt('claude', role).dispatch_id, repeat.dispatch_id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('validation hooks can reject an unsupported selection before launch', () => {
  let launched = false;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        supports: () => ({ valid: false, reason: 'model unavailable on this host' }),
        onLaunch: () => { launched = true; },
      }),
    },
    recorder: () => true,
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'UNSUPPORTED_SELECTION' && /unavailable/.test(error.message),
  );
  assert.equal(launched, false);
});

test('missing adapters fail closed before any launch', () => {
  let launched = false;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: { launch: () => { launched = true; } } },
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'claude', role: 'executor' }),
    (error) => error.code === 'MISSING_ADAPTER' && /inherited session|CLI default/.test(error.message),
  );
  assert.equal(launched, false);
});

test('missing receipt fails closed and does not record a phantom dispatch', () => {
  let records = 0;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: { launch: () => undefined } },
    recorder: () => { records++; },
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'MISSING_RECEIPT' && /application receipt/.test(error.message),
  );
  assert.equal(records, 0);
});

test('durable recording requires affirmative acknowledgement before repair provenance exists', () => {
  let launchedReceipt;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        receipt: (resolution) => {
          launchedReceipt = receiptFor(resolution);
          return launchedReceipt;
        },
      }),
    },
    recorder: () => undefined,
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'ci-fix', signals: { signatureState: 'first' } }),
    (error) => error.code === 'RECORD_FAILED' && /affirmative/.test(error.message),
  );
  assert.throws(
    () => boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: launchedReceipt },
      previous_dispatch_id: launchedReceipt.dispatch_id,
    }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
});

test('a caller cannot replay a reserved dispatch id', () => {
  let launches = 0;
  let records = 0;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({ onLaunch: () => { launches++; } }),
    },
    recorder: () => {
      records++;
      return true;
    },
  });
  const input = { runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-replay' };
  const first = boundary.dispatch(input);
  assert.equal(first.dispatch_id, 'dispatch-replay');
  assert.throws(
    () => boundary.dispatch(input),
    (error) => error.code === 'DUPLICATE_DISPATCH_ID' && /replay/.test(error.message),
  );
  assert.equal(launches, 1);
  assert.equal(records, 1);
});

test('repair escalations require the boundary receipt chain and consume each predecessor once', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-chain-'));
  const ticket = 'T-36-CHAIN';
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  assert.throws(
    () => boundary.dispatch({
      runtime: 'codex',
      role: ' ci-fix ',
      signals: { signatureState: 'repeat' },
    }),
    (error) => error.code === 'MISSING_RECEIPT',
  );
  const base = boundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
  }, { ticket });
  const repeat = boundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
  }, { ticket });
  assert.equal(base.applied_model, 'gpt-6.1-sol');
  assert.equal(repeat.applied_model, 'gpt-6.1-sol');
  assert.equal(repeat.applied_effort, 'high');
  assert.throws(
    () => boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
    }, { ticket }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
  const exhausted = boundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat_exhausted', priorApplied: repeat.receipt },
    previous_dispatch_id: repeat.dispatch_id,
  }, { ticket });
  assert.equal(exhausted.applied_model, 'gpt-6.1-sol');
  assert.equal(exhausted.applied_effort, 'xhigh');
});

test('same-boundary function recorders can authorize their own in-memory repair chain', () => {
  const recorder = () => true;
  const ticket = 'T-36-FUNCTION';
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder,
  });
  const base = boundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'function-recorder-base',
  }, { ticket });
  const repeat = boundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
    dispatch_id: 'function-recorder-repeat',
  }, { ticket });
  assert.equal(repeat.applied_model, 'gpt-6.1-sol');
  assert.equal(repeat.applied_effort, 'high');
  assert.equal(repeat.resolution.prior_applied.dispatch_id, base.dispatch_id);
});

test('production dispatch refuses to launch without durable recording', () => {
  let launched = false;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter({ onLaunch: () => { launched = true; } }) },
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'RECORD_UNAVAILABLE',
  );
  assert.equal(launched, false);
});

test('custom policies and raw launch paths are unavailable', () => {
  assert.throws(
    () => boundaryModule.createDispatchBoundary({ policy: { ...policy } }),
    (error) => error.code === 'NONCANONICAL_POLICY',
  );
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: () => true,
  });
  const resolution = boundary.resolve({ runtime: 'codex', role: 'executor' });
  assert.equal(boundary.launch, undefined);
  assert.equal(boundaryModule.launchDispatch, undefined);
  assert.ok(resolution);
});

test('the boundary keeps using the canonical policy if an exported method is replaced', () => {
  const originalResolve = policy.resolveDispatch;
  const originalValidate = policy.validateResolution;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: () => true,
  });
  let replacementCalled = false;
  try {
    policy.resolveDispatch = () => {
      replacementCalled = true;
      return { runtime: 'codex', role: 'executor', model: 'caller-model' };
    };
    policy.validateResolution = () => true;
  } catch (error) {
    // The canonical export is frozen; this is the expected protection.
  }
  const result = boundary.dispatch({ runtime: 'codex', role: 'executor' });
  assert.equal(replacementCalled, false);
  assert.equal(result.applied_model, 'gpt-6.1-sol');
  assert.equal(policy.resolveDispatch, originalResolve);
  assert.equal(policy.validateResolution, originalValidate);
});

test('static Codex dispatch requires generated-agent evidence and a digest', () => {
  const missing = boundaryModule.createDispatchBoundary({
    adapters: { codex: { launch: () => receiptFor(policy.resolveDispatch({ runtime: 'codex', role: 'research' })) } },
    recorder: () => true,
  });
  assert.throws(
    () => missing.dispatch({ runtime: 'codex', role: 'research' }),
    (error) => error.code === 'STALE_GENERATED_AGENT',
  );
  const stale = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        validateGeneratedAgent: (resolution) => ({
          valid: true,
          exists: true,
          content_verified: false,
          policy_hash: resolution.policy_hash,
          agent_file: resolution.agent_file,
          agent_file_digest: 'b'.repeat(64),
        }),
      }),
    },
    recorder: () => true,
  });
  assert.throws(
    () => stale.dispatch({ runtime: 'codex', role: 'research' }),
    (error) => error.code === 'STALE_GENERATED_AGENT',
  );
});

test('Codex agents without ADR policy comments delegate policy binding to the adapter contract', () => {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-legacy-agent-'));
  const base = policy.resolveDispatch({ runtime: 'codex', role: 'research', dispatch_id: 'legacy-agent-file' });
  const text = [
    `name = "${base.agent_file.replace(/\.toml$/, '')}"`,
    `model = "${base.model}"`,
    `model_reasoning_effort = "${base.effort}"`,
    "developer_instructions = '''\nlegacy installer artifact\n'''",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(agentsDir, base.agent_file), text);
  const digest = crypto.createHash('sha256').update(text).digest('hex');
  const writeManifest = (extra) => fs.writeFileSync(path.join(agentsDir, '.shipyard-manifest.json'), JSON.stringify({
    agent_files: [base.agent_file],
    registrations: [`agents.${base.agent_file.replace(/\.toml$/, '')}`],
    ...extra,
  }) + '\n');
  writeManifest({ agent_digests: { [base.agent_file]: digest } });
  let validatorCalled = false;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        agentsDir,
        validateGeneratedAgent: (resolution) => {
          validatorCalled = true;
          return {
            valid: true,
            exists: true,
            content_verified: true,
            policy_hash: resolution.policy_hash,
            agent_file: resolution.agent_file,
            agent_file_digest: digest,
            agent_file_content: text,
          };
        },
      }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({
    runtime: 'codex',
    role: 'research',
    dispatch_id: base.dispatch_id,
  });
  assert.equal(validatorCalled, true);
  assert.equal(result.receipt.agent_file_digest, digest);
  writeManifest({});
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: 'no-digests' }),
    (error) => error.code === 'STALE_GENERATED_AGENT' && /no trusted digest/.test(error.message),
  );
});

test('an adapter telemetry record hook cannot become repair authority', () => {
  let launched = false;
  let recorded = false;
  const adapter = fakeAdapter({
    onLaunch: () => { launched = true; },
    record: () => { recorded = true; return { recorded: true }; },
  });
  const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: adapter } });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'RECORD_UNAVAILABLE',
  );
  assert.equal(launched, false);
  assert.equal(recorded, false);
});

test('requested values copied without adapter-applied evidence are not a receipt', () => {
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: {
        launch: (resolution) => ({
          receipt_type: 'adr-014.application',
          runtime: resolution.runtime,
          role: resolution.role,
          dispatch_id: resolution.dispatch_id,
          launch_id: 'copy-only',
          requested_model: resolution.model,
          requested_effort: resolution.effort,
          observed_model: resolution.model,
          observed_effort: resolution.effort,
          policy_hash: resolution.policy_hash,
          compliance: 'verified',
          compliance_proof: {
            status: 'verified',
            boundary: 'adr-014.dispatch-boundary',
            policy_hash: resolution.policy_hash,
            dispatch_id: resolution.dispatch_id,
            launch_id: 'copy-only',
          },
        }),
      },
    },
    recorder: () => true,
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'MISSING_RECEIPT' && /applied_model/.test(error.message),
  );
});

test('receipt contradictions, stale policy, and wrong agent file are rejected', () => {
  const cases = [
    [{ launch_arguments: { model: 'invented' } }, 'NONCOMPLIANT_RECEIPT'],
    [{ logical_rung: 'invented' }, 'NONCOMPLIANT_RECEIPT'],
    [{ signals: { critical: true } }, 'NONCOMPLIANT_RECEIPT'],
    [
      { applied_model: 'gpt-6-astra' },
      'NONCOMPLIANT_RECEIPT',
    ],
    [
      { policy_hash: 'stale-policy' },
      'STALE_POLICY',
    ],
    [
      { agent_file: 'shipyard-other.toml' },
      'NONCOMPLIANT_RECEIPT',
    ],
    [
      { observed_effort: 'medium' },
      'NONCOMPLIANT_RECEIPT',
    ],
  ];
  for (const [extra, code] of cases) {
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: {
        codex: fakeAdapter({
          extra,
        }),
      },
      recorder: () => true,
    });
    assert.throws(
      () => boundary.dispatch({ runtime: 'codex', role: 'research' }),
      (error) => error.code === code,
      JSON.stringify(extra),
    );
  }
});

test('a runtime that cannot expose observations may say so, but applied values remain mandatory', () => {
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        observationUnavailable: true,
        receipt: (resolution) => ({
          receipt_type: 'adr-014.application',
          runtime: resolution.runtime,
          role: resolution.role,
          dispatch_id: resolution.dispatch_id,
          launch_id: 'unobserved',
          requested_model: resolution.model,
          requested_effort: resolution.effort,
          applied_model: resolution.model,
          applied_effort: resolution.effort,
          policy_hash: resolution.policy_hash,
          compliance: 'verified',
          compliance_proof: {
            status: 'verified',
            boundary: 'adr-014.dispatch-boundary',
            policy_hash: resolution.policy_hash,
            dispatch_id: resolution.dispatch_id,
            launch_id: 'unobserved',
          },
        }),
      }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({ runtime: 'codex', role: 'executor' });
  assert.equal(result.observed_model, 'unknown');
  assert.equal(result.observed_effort, 'unknown');
});

test('observation capability is enforced independently for model and effort', () => {
  const partiallyUnavailable = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        capabilities: { observedModel: false, observedEffort: true },
        extra: { observed_model: 'unknown', observed_effort: 'unknown' },
      }),
    },
    recorder: () => true,
  });
  assert.throws(
    () => partiallyUnavailable.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'NONCOMPLIANT_RECEIPT' && /observed_effort/.test(error.message),
  );

  const valid = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        capabilities: { observedModel: false, observedEffort: true },
        extra: { observed_model: 'unknown' },
      }),
    },
    recorder: () => true,
  });
  const result = valid.dispatch({ runtime: 'codex', role: 'executor' });
  assert.equal(result.observed_model, 'unknown');
  assert.equal(result.observed_effort, 'low');
});

test('an async launch cannot change observation capability after dispatch begins', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const adapter = {
    observationUnavailable: false,
    launch(resolution) {
      return pending.then(() => {
        this.observationUnavailable = true;
        return receiptFor(resolution, { observed_model: 'unknown', observed_effort: 'unknown' });
      });
    },
  };
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: adapter },
    recorder: () => true,
  });
  const result = boundary.dispatch({ runtime: 'codex', role: 'executor' });
  adapter.observationUnavailable = true;
  release();
  await assert.rejects(
    result,
    (error) => error.code === 'NONCOMPLIANT_RECEIPT' && /observed_model/.test(error.message),
  );
});

test('a receipt cannot self-authorize unavailable observations', () => {
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        receipt: (resolution) => ({
          receipt_type: 'adr-014.application',
          runtime: resolution.runtime,
          role: resolution.role,
          dispatch_id: resolution.dispatch_id,
          launch_id: 'caller-claimed-unobserved',
          requested_model: resolution.model,
          requested_effort: resolution.effort,
          applied_model: resolution.model,
          applied_effort: resolution.effort,
          policy_hash: resolution.policy_hash,
          compliance: 'verified',
          compliance_proof: {
            status: 'verified',
            boundary: 'adr-014.dispatch-boundary',
            policy_hash: resolution.policy_hash,
            dispatch_id: resolution.dispatch_id,
            launch_id: 'caller-claimed-unobserved',
          },
          observation_unavailable: true,
        }),
      }),
    },
    recorder: () => true,
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor' }),
    (error) => error.code === 'MISSING_RECEIPT',
  );
});

test('inline, inherited, stale, and malformed resolutions cannot bypass validation', () => {
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor', override: { inline: true } }),
    (error) => error.code === 'UNSUPPORTED_SELECTION',
  );
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'executor', override: { inherit: true } }),
    (error) => error.code === 'UNSUPPORTED_SELECTION',
  );
  const stale = { ...policy.resolveDispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'stale' }), policy_hash: 'stale' };
  assert.throws(
    () => boundary.validate(stale),
    (error) => error.code === 'STALE_POLICY',
  );
  const critical = policy.resolveDispatch({
    runtime: 'codex', role: 'arch-review', signals: { critical: true }, dispatch_id: 'forged-critical',
  });
  const forged = {
    ...critical,
    signals: {},
    signals_fired: [],
    signal_reasons: [],
    selected_signals: [],
    route: 'role=arch-review rung=base model=sol signals=base',
  };
  assert.throws(
    () => boundary.validate(forged),
    (error) => error.code === 'INVALID_RESOLUTION',
  );
});

test('receipt parsing cannot mint boundary trust, while validation remains available', () => {
  const resolution = policy.resolveDispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-primitive' });
  const receipt = receiptFor(resolution);
  assert.equal(boundaryModule.verifyApplicationReceipt, undefined);
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
  });
  const evidence = boundary.receipt(resolution, receipt);
  assert.equal(evidence.applied_model, resolution.model);
  assert.equal(evidence.compliance, undefined);
  assert.equal(evidence.compliance_proof, undefined);
  assert.ok(Object.isFrozen(evidence));
  assert.throws(
    () => boundary.receipt(resolution, { ...receipt, observed_model: 'other' }),
    (error) => error.code === 'NONCOMPLIANT_RECEIPT',
  );
  assert.throws(
    () => boundary.receipt(
      resolution,
      { ...receipt, observed_model: 'unknown', observed_effort: 'unknown' },
    ),
    (error) => error.code === 'NONCOMPLIANT_RECEIPT',
  );
  assert.equal(boundary.validate(resolution), true);
});

test('runtime-specific observed model matching cannot relax Codex identity checks', () => {
  const resolution = policy.resolveDispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'provider-model-match' });
  const adapter = fakeAdapter({
    runtime: 'codex',
    matchesObservation: () => true,
  });
  const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: adapter } });
  assert.throws(
    () => boundary.receipt(resolution, receiptFor(resolution, { observed_model: 'gpt-6-sol' })),
    (error) => error.code === 'NONCOMPLIANT_RECEIPT',
  );
});

test('the boundary validates the actual generated Codex file before launch', () => {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-agents-'));
  let validatorCalled = false;
  const base = policy.resolveDispatch({ runtime: 'codex', role: 'research', dispatch_id: 'actual-agent-file' });
  writeStaticAgent(agentsDir, base);
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        agentsDir,
        validateGeneratedAgent: () => {
          validatorCalled = true;
          throw new Error('the injected validator must not replace file inspection');
        },
      }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: 'actual-agent-file' });
  assert.equal(result.receipt.agent_file, 'shipyard-inv-research.toml');
  assert.match(result.receipt.agent_file_digest, /^[a-f0-9]{64}$/);
  assert.equal(validatorCalled, false);
  fs.appendFileSync(path.join(agentsDir, base.agent_file), '# tampered after generation\n');
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: 'tampered-agent-file' }),
    (error) => error.code === 'STALE_GENERATED_AGENT' && /manifest digest/.test(error.message),
  );
});

test('static Codex evidence is rechecked after validation hooks and before launch', () => {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-agent-race-'));
  const base = policy.resolveDispatch({ runtime: 'codex', role: 'research', dispatch_id: 'agent-race' });
  writeStaticAgent(agentsDir, base);
  let launched = false;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        agentsDir,
        validate: () => fs.appendFileSync(path.join(agentsDir, base.agent_file), '# changed during validation\n'),
        onLaunch: () => { launched = true; },
      }),
    },
    recorder: () => true,
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: 'agent-race' }),
    (error) => error.code === 'STALE_GENERATED_AGENT' && /after validation/.test(error.message),
  );
  assert.equal(launched, false);
});

test('adapter-owned static evidence is revalidated before launch without an agents root', () => {
  const base = policy.resolveDispatch({ runtime: 'codex', role: 'research', dispatch_id: 'adapter-agent-race' });
  let validationCalls = 0;
  let launched = false;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        validateGeneratedAgent: (resolution) => {
          validationCalls += 1;
          const agentFileContent = validationCalls === 1 ? 'adapter-agent-first' : 'adapter-agent-second';
          return {
            valid: true,
            exists: true,
            content_verified: true,
            policy_hash: resolution.policy_hash,
            agent_file: resolution.agent_file,
            agent_file_digest: crypto.createHash('sha256').update(agentFileContent).digest('hex'),
            agent_file_content: agentFileContent,
          };
        },
        onLaunch: () => { launched = true; },
      }),
    },
    recorder: () => true,
  });
  assert.throws(
    () => boundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: 'adapter-agent-race' }),
    (error) => error.code === 'STALE_GENERATED_AGENT' && /after validation/.test(error.message),
  );
  assert.equal(validationCalls, 2);
  assert.equal(launched, false);
});

test('static Codex launch receives an immutable verified artifact handoff', () => {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-agent-handoff-'));
  const base = policy.resolveDispatch({ runtime: 'codex', role: 'research', dispatch_id: 'agent-handoff' });
  writeStaticAgent(agentsDir, base);
  const originalContent = fs.readFileSync(path.join(agentsDir, base.agent_file), 'utf8');
  let handoff;
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        agentsDir,
        onLaunch: (resolution, context, receivedHandoff) => {
          handoff = receivedHandoff;
          // A generator may replace the path after the boundary has opened its
          // verified snapshot. The adapter must use the handoff, not reopen it.
          fs.appendFileSync(path.join(agentsDir, resolution.agent_file), '# replaced after handoff\n');
        },
      }),
    },
    recorder: () => true,
  });
  const result = boundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: base.dispatch_id });
  assert.equal(handoff.agent_file, base.agent_file);
  assert.equal(handoff.agent_file_content, originalContent);
  assert.equal(handoff.agent_file_digest, crypto.createHash('sha256').update(originalContent).digest('hex'));
  assert.ok(Object.isFrozen(handoff));
  assert.equal(result.receipt.agent_file_digest, handoff.agent_file_digest);
  assert.notEqual(fs.readFileSync(path.join(agentsDir, base.agent_file), 'utf8'), originalContent);
});

test('durable repair authorization re-reads the authenticated record after local caching', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-durable-cache-'));
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder,
  });
  const base = boundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'durable-cache-base',
  });
  const recordPath = path.join(
    storeDir,
    `record-${crypto.createHash('sha256').update(base.dispatch_id).digest('hex')}.json`,
  );
  fs.unlinkSync(recordPath);
  assert.throws(
    () => boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
      dispatch_id: 'durable-cache-repeat',
    }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
});

test('separate boundary instances share durable reservation and finalized receipt state', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-store-'));
  const recorderA = boundaryModule.createDurableRecorder(storeDir);
  const recorderB = boundaryModule.createDurableRecorder(storeDir);
  let launches = 0;
  const makeBoundary = (recorder) => boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter({ onLaunch: () => { launches++; } }) },
    recorder,
  });
  const first = makeBoundary(recorderA).dispatch({
    runtime: 'codex', role: 'executor', dispatch_id: 'cross-boundary-id',
  });
  const stored = recorderB.getReceipt('cross-boundary-id');
  assert.equal(stored.receipt.compliance, 'verified');
  assert.deepStrictEqual(stored.receipt, first.receipt);
  assert.deepStrictEqual(stored.trace, first.trace);
  assert.deepStrictEqual(stored, first);
  const modulePath = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'dispatch-boundary.cjs');
  const restarted = spawnSync(process.execPath, [
    '-e',
    'const b=require(process.argv[1]);process.stdout.write(JSON.stringify(b.createDurableRecorder(process.argv[2]).getReceipt(process.argv[3])));',
    modulePath,
    storeDir,
    first.dispatch_id,
  ], { encoding: 'utf8' });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.deepStrictEqual(JSON.parse(restarted.stdout), first);
  assert.throws(
    () => makeBoundary(recorderB).dispatch({
      runtime: 'codex', role: 'executor', dispatch_id: 'cross-boundary-id',
    }),
    (error) => error.code === 'DUPLICATE_DISPATCH_ID',
  );
  assert.equal(launches, 1);
});

test('durable receipt repair survives a fresh boundary instance and consumes once', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-repair-'));
  const ticket = 'T-36-DURABLE';
  const firstBoundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  const base = firstBoundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'durable-repair-base',
  }, { ticket });
  const makeFreshBoundary = () => boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  const repeat = makeFreshBoundary().dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
    dispatch_id: 'durable-repair-repeat',
  }, { ticket });
  assert.equal(repeat.applied_model, 'gpt-6.1-sol');
  assert.equal(repeat.applied_effort, 'high');
  assert.equal(repeat.resolution.prior_applied.dispatch_id, base.dispatch_id);
  assert.throws(
    () => makeFreshBoundary().dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
      dispatch_id: 'durable-repair-repeat-again',
    }, { ticket }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
});

test('an unsigned legacy repair commit cannot recover a successor or block replay', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-repair-crash-'));
  const ticket = 'T-36-CRASH';
  const base = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  }).dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'crash-commit-base',
  }, { ticket });
  const successorId = 'crash-commit-successor';
  const recordInput = {
    dispatch_id: successorId,
    predecessor_dispatch_id: base.dispatch_id,
    predecessor_consumer_id: successorId,
    receipt: {
      dispatch_id: successorId,
      runtime: 'codex',
      role: 'ci-fix',
      compliance: 'verified',
    },
  };
  const commitPath = path.join(storeDir, `repair-commit-${crypto.createHash('sha256').update(base.dispatch_id).digest('hex')}.json`);
  // This is the durable state left by a process dying after the commit marker
  // reaches disk but before it writes the successor record.
  fs.writeFileSync(commitPath, JSON.stringify({
    predecessor_dispatch_id: base.dispatch_id,
    successor_dispatch_id: successorId,
    consumer_id: successorId,
    record_input: recordInput,
  }) + '\n');

  const recoveredRecorder = boundaryModule.createDurableRecorder(storeDir);
  const claim = recoveredRecorder.claim(base.dispatch_id, 'replay-contender');
  assert.equal(claim.claimed, true);
  assert.equal(recoveredRecorder.getReceipt(successorId), null);
  assert.deepStrictEqual(recoveredRecorder.release(base.dispatch_id, 'replay-contender', claim), { released: true });

  const repaired = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  }).dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
    dispatch_id: 'legacy-repair-replacement',
  }, { ticket });
  assert.equal(repaired.dispatch_id, 'legacy-repair-replacement');
});

test('an authenticated repair commit makes its predecessor non-replayable before physical consumption', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-recorded-crash-'));
  const ticket = 'T-36-RECORDED';
  const base = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  }).dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'recorded-crash-base',
  }, { ticket });
  const successorId = 'recorded-crash-successor';
  const modulePath = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'dispatch-boundary.cjs');
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    const b = require(process.argv[1]);
    const recorder = b.createDurableRecorder(process.argv[2]);
    const prior = JSON.parse(process.argv[3]);
    const originalLink = fs.linkSync;
    fs.linkSync = (source, destination) => {
      originalLink(source, destination);
      if (String(destination).includes('repair-commit-')) process.exit(73);
    };
    const receiptFor = ${receiptFor.toString()};
    const boundary = b.createDispatchBoundary({
      recorder,
      adapters: { codex: {
        validateGeneratedAgent: (resolution) => ({
          valid: true,
          exists: true,
          content_verified: true,
          policy_hash: resolution.policy_hash,
          agent_file: resolution.agent_file,
          agent_file_digest: require('crypto').createHash('sha256').update('recorded-crash-agent').digest('hex'),
          agent_file_content: 'recorded-crash-agent',
        }),
        launchStatic: (resolution) => receiptFor(resolution),
      } },
    });
    boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: prior },
      previous_dispatch_id: process.argv[4],
      dispatch_id: ${JSON.stringify(successorId)},
    }, { ticket: ${JSON.stringify(ticket)} });
  `, modulePath, storeDir, JSON.stringify(base.receipt), base.dispatch_id], { encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);

  const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const restarted = boundaryModule.createDurableRecorder(storeDir);
  assert.deepStrictEqual(restarted.claim(base.dispatch_id, 'recorded-replay-contender'), { claimed: false });
  assert.equal(fs.existsSync(path.join(storeDir, `consumed-${digest(base.dispatch_id)}.json`)), false);
  assert.equal(restarted.getReceipt(successorId).dispatch_id, successorId);
  assert.throws(
    () => boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter() },
      recorder: boundaryModule.createDurableRecorder(storeDir),
    }).dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
      dispatch_id: 'recorded-crash-replay',
    }, { ticket }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
});

test('a stored record whose identities disagree cannot authorize a repair', () => {
  const base = policy.resolveDispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'identity-base',
  });
  const prior = receiptFor(base);
  const recorder = {
    reserve: () => ({ reserved: true }),
    getReceipt: () => ({
      dispatch_id: 'different-record',
      receipt: prior,
      resolution: base,
    }),
    claim: () => ({ claimed: true }),
    release: () => ({ released: true }),
    consume: () => ({ consumed: true }),
    record: () => ({ recorded: true }),
  };
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder,
  });
  assert.throws(
    () => boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: prior },
      previous_dispatch_id: base.dispatch_id,
      dispatch_id: 'identity-repeat',
    }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
});

test('a self-consistent forged Claude predecessor from a custom recorder cannot authorize repair', () => {
  const forgedResolution = policy.resolveDispatch({
    runtime: 'claude',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'forged-claude-base',
  });
  const forgedReceipt = receiptFor(forgedResolution);
  const forgedRecord = {
    dispatch_id: forgedResolution.dispatch_id,
    resolution: forgedResolution,
    receipt: forgedReceipt,
    trace: [
      { stage: 'resolve', status: 'passed' },
      { stage: 'validate', status: 'passed' },
      { stage: 'launch', status: 'passed', launch_id: forgedReceipt.launch_id },
      { stage: 'record', status: 'passed' },
      { stage: 'receipt', status: 'passed', launch_id: forgedReceipt.launch_id },
    ],
  };
  let launched = false;
  const recorder = {
    reserve: () => ({ reserved: true }),
    record: () => ({ recorded: true }),
    getReceipt: () => forgedRecord,
    claim: () => ({ claimed: true }),
    renewClaim: () => ({ renewed: true }),
    release: () => ({ released: true }),
    consume: () => ({ consumed: true }),
  };
  const boundary = boundaryModule.createDispatchBoundary({
    adapters: { claude: fakeAdapter({ onLaunch: () => { launched = true; } }) },
    recorder,
  });
  assert.throws(
    () => boundary.dispatch({
      runtime: 'claude',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: forgedReceipt },
      previous_dispatch_id: forgedResolution.dispatch_id,
      dispatch_id: 'forged-claude-repeat',
    }),
    (error) => error.code === 'UNVERIFIED_RECEIPT',
  );
  assert.equal(launched, false);
});

test('independent repair chains do not share a global latest receipt lane', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-parallel-repair-'));
  const ticketA = 'T-36-PARALLEL-A';
  const ticketB = 'T-36-PARALLEL-B';
  const makeBoundary = () => boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  const baseA = makeBoundary().dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'parallel-base-a',
  }, { ticket: ticketA });
  const baseB = makeBoundary().dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'parallel-base-b',
  }, { ticket: ticketB });
  const repeatA = makeBoundary().dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: baseA.receipt },
    previous_dispatch_id: baseA.dispatch_id,
    dispatch_id: 'parallel-repeat-a',
  }, { ticket: ticketA });
  const repeatB = makeBoundary().dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: baseB.receipt },
    previous_dispatch_id: baseB.dispatch_id,
    dispatch_id: 'parallel-repeat-b',
  }, { ticket: ticketB });
  assert.equal(repeatA.resolution.prior_applied.dispatch_id, baseA.dispatch_id);
  assert.equal(repeatB.resolution.prior_applied.dispatch_id, baseB.dispatch_id);
});

test('top-level dispatch continues a repair chain with the same durable recorder', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-convenience-'));
  const ticket = 'T-36-CONVENIENCE';
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const options = {
    adapters: { codex: fakeAdapter() },
    recorder,
    context: { ticket },
  };
  const base = boundaryModule.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'convenience-base',
  }, options);
  const repeat = boundaryModule.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
    dispatch_id: 'convenience-repeat',
  }, options);
  assert.equal(repeat.applied_model, 'gpt-6.1-sol');
  assert.equal(repeat.applied_effort, 'high');
  assert.equal(repeat.resolution.prior_applied.dispatch_id, base.dispatch_id);
});

test('a failed repair launch releases its predecessor claim for a later attempt', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-retry-'));
  const ticket = 'T-36-RETRY';
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const baseBoundary = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder,
  });
  const base = baseBoundary.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'retry-base',
  }, { ticket });
  const failing = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({ onLaunch: () => { throw new Error('launch failed'); } }),
    },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  assert.throws(
    () => failing.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: base.receipt },
      previous_dispatch_id: base.dispatch_id,
      dispatch_id: 'retry-failed',
    }, { ticket }),
    /launch failed/,
  );
  const retry = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  }).dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
    dispatch_id: 'retry-success',
  }, { ticket });
  assert.equal(retry.applied_model, 'gpt-6.1-sol');
  assert.equal(retry.applied_effort, 'high');
});

test('durable recorder writes require boundary authority', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-authority-'));
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  recorder.reserve('caller-reserved');
  assert.deepStrictEqual(
    recorder.record({
      dispatch_id: 'caller-reserved',
      receipt: { dispatch_id: 'caller-reserved', compliance: 'verified' },
    }),
    { recorded: false },
  );
  assert.equal(recorder.getReceipt('caller-reserved'), null);
});

test('stale durable claims recover, while consumed predecessors cannot be reclaimed', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-claims-'));
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const active = recorder.claim('claim-id', 'active-owner');
  assert.equal(active.claimed, true);
  assert.equal(active.generation, 1);
  assert.equal(typeof active.claim_token, 'string');
  assert.deepStrictEqual(recorder.claim('claim-id', 'other-owner'), { claimed: false });

  const claimName = fs.readdirSync(storeDir).find((name) => name.startsWith('claim-') && name.endsWith('.json'));
  const claimPath = path.join(storeDir, claimName);
  const claim = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
  claim.claimed_at = new Date(Date.now() - (2 * 60 * 60 * 1000)).toISOString();
  claim.lease_expires_at = new Date(Date.now() - (60 * 60 * 1000)).toISOString();
  delete claim.owner_pid;
  fs.writeFileSync(claimPath, JSON.stringify(claim) + '\n');

  const recovered = recorder.claim('claim-id', 'recovered-owner');
  assert.equal(recovered.claimed, true);
  assert.equal(recovered.generation, active.generation + 1);
  assert.notEqual(recovered.claim_token, active.claim_token);
  assert.deepStrictEqual(recorder.consume('claim-id', 'recovered-owner', recovered), { consumed: true });
  assert.deepStrictEqual(recorder.claim('claim-id', 'late-owner'), { claimed: false });
});

test('an active owner renews its lease, but expiry permits takeover despite a live PID', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-live-claim-'));
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const active = recorder.claim('live-claim-id', 'live-owner');
  assert.equal(active.claimed, true);
  assert.deepStrictEqual(recorder.renewClaim('live-claim-id', 'live-owner', active), { renewed: true });
  const claimName = fs.readdirSync(storeDir).find((name) => name.startsWith('claim-') && name.endsWith('.json'));
  const claimPath = path.join(storeDir, claimName);
  const claim = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
  claim.claimed_at = new Date(Date.now() - (2 * 60 * 60 * 1000)).toISOString();
  claim.lease_expires_at = new Date(Date.now() - (60 * 60 * 1000)).toISOString();
  fs.writeFileSync(claimPath, JSON.stringify(claim) + '\n');
  const takeover = recorder.claim('live-claim-id', 'other-owner');
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.generation, active.generation + 1);
  assert.notEqual(takeover.claim_token, active.claim_token);
  assert.deepStrictEqual(recorder.renewClaim('live-claim-id', 'live-owner', active), { renewed: false });
  assert.deepStrictEqual(recorder.release('live-claim-id', 'live-owner', active), { released: false });
  assert.deepStrictEqual(recorder.consume('live-claim-id', 'live-owner', active), { consumed: false });
  assert.deepStrictEqual(recorder.renewClaim('live-claim-id', 'other-owner', takeover), { renewed: true });
});

test('a projection fence survives lock expiry while its process is still committing', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-live-projection-'));
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const claim = recorder.claim('live-projection-id', 'dispatch-record');
  assert.equal(claim.claimed, true);
  const claimName = fs.readdirSync(storeDir).find((name) => name.startsWith('claim-') && name.endsWith('.json'));
  const lockName = fs.readdirSync(storeDir).find((name) => name.startsWith('claim-recovery-') && name.endsWith('.json'));
  assert.ok(claimName);
  assert.equal(lockName, undefined, 'the projection lock is created only while the fence callback runs');

  const result = recorder.withClaim('live-projection-id', 'dispatch-record', claim, () => {
    const claimPath = path.join(storeDir, claimName);
    const currentClaim = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
    currentClaim.lease_expires_at = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(claimPath, JSON.stringify(currentClaim) + '\n');

    const activeLockName = fs.readdirSync(storeDir)
      .find((name) => name.startsWith('claim-recovery-') && name.endsWith('.json'));
    assert.ok(activeLockName);
    const lockPath = path.join(storeDir, activeLockName);
    const activeLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(activeLock.fenced_until_release, true);
    activeLock.lease_expires_at = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(lockPath, JSON.stringify(activeLock) + '\n');

    const contender = boundaryModule.createDurableRecorder(storeDir);
    assert.deepStrictEqual(contender.claim('live-projection-id', 'repair'), { claimed: false });
  });

  assert.equal(result.committed, true);
  assert.deepStrictEqual(recorder.release('live-projection-id', 'dispatch-record', claim), { released: true });
});

test('a superseded claim owner cannot commit after an expired-lease takeover', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-fenced-claim-'));
  const ticket = 'T-36-FENCED';
  const base = boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  }).dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'first' },
    dispatch_id: 'fenced-base',
  }, { ticket });
  let finishLaunch;
  const pendingLaunch = new Promise((resolve) => { finishLaunch = resolve; });
  const oldOwner = boundaryModule.createDispatchBoundary({
    adapters: {
      codex: fakeAdapter({
        receipt: (resolution) => pendingLaunch.then(() => receiptFor(resolution)),
      }),
    },
    recorder: boundaryModule.createDurableRecorder(storeDir),
  });
  const pendingDispatch = oldOwner.dispatch({
    runtime: 'codex',
    role: 'ci-fix',
    signals: { signatureState: 'repeat', priorApplied: base.receipt },
    previous_dispatch_id: base.dispatch_id,
    dispatch_id: 'fenced-old-successor',
  }, { ticket });

  const claimName = fs.readdirSync(storeDir).find((name) => name.startsWith('claim-') && name.endsWith('.json'));
  const claimPath = path.join(storeDir, claimName);
  const stale = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
  stale.lease_expires_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(claimPath, JSON.stringify(stale) + '\n');
  const takeoverRecorder = boundaryModule.createDurableRecorder(storeDir);
  const takeover = takeoverRecorder.claim(base.dispatch_id, 'fenced-new-successor');
  assert.equal(takeover.claimed, true);
  assert.equal(takeover.generation, stale.generation + 1);

  finishLaunch();
  await assert.rejects(
    pendingDispatch,
    (error) => error.code === 'RECORD_FAILED',
  );
  assert.equal(takeoverRecorder.getReceipt('fenced-old-successor'), null);
  assert.deepStrictEqual(
    takeoverRecorder.consume(base.dispatch_id, 'fenced-new-successor', takeover),
    { consumed: true },
  );
});

test('failed temporary writes and fsync never publish a reservation', () => {
  for (const operation of ['writeFileSync', 'fsyncSync', 'linkSync']) {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-create-failure-'));
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const original = fs[operation];
    fs[operation] = (...args) => {
      if (operation === 'writeFileSync') original(args[0], '{');
      throw new Error(`injected ${operation} failure`);
    };
    try {
      assert.throws(() => recorder.reserve('retry-id'), /injected/);
      assert.deepStrictEqual(fs.readdirSync(storeDir), []);
    } finally {
      fs[operation] = original;
    }
    assert.deepStrictEqual(recorder.reserve('retry-id'), { reserved: true });
    const final = fs.readdirSync(storeDir);
    assert.equal(final.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(storeDir, final[0]), 'utf8')).dispatch_id, 'retry-id');
  }
});

test('a process crash during a temporary write leaves the final reservation available', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-temp-crash-'));
  const modulePath = require.resolve('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    const b = require(process.argv[1]);
    const recorder = b.createDurableRecorder(process.argv[2]);
    const write = fs.writeFileSync;
    fs.writeFileSync = (fd) => { write(fd, '{'); process.exit(73); };
    recorder.reserve('crash-id');
  `, modulePath, storeDir], { encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);
  const orphan = fs.readdirSync(storeDir);
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0].endsWith('.tmp'), true);
  assert.deepStrictEqual(boundaryModule.createDurableRecorder(storeDir).reserve('crash-id'), { reserved: true });
  const final = fs.readdirSync(storeDir).filter((name) => name.endsWith('.json'));
  assert.equal(final.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(storeDir, final[0]), 'utf8')).dispatch_id, 'crash-id');
});

test('directory fsync failure preserves a complete exclusive reservation', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-directory-failure-'));
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const original = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('injected directory fsync failure');
    return original(fd);
  };
  try {
    assert.throws(() => recorder.reserve('directory-id'), /injected directory/);
  } finally {
    fs.fsyncSync = original;
  }
  const files = fs.readdirSync(storeDir);
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(storeDir, files[0]), 'utf8')).dispatch_id, 'directory-id');
  assert.deepStrictEqual(recorder.reserve('directory-id'), { reserved: false });
});

test('durable observation capabilities survive process restart independently', () => {
  for (const unavailable of [{ model: true, effort: true }, { model: true, effort: false }, { model: false, effort: true }]) {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-observation-restart-'));
    const ticket = 'T-36-OBSERVATION';
    const base = boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter({
        capabilities: { observedModel: !unavailable.model, observedEffort: !unavailable.effort },
        extra: {
          ...(unavailable.model ? { observed_model: 'unknown' } : {}),
          ...(unavailable.effort ? { observed_effort: 'unknown' } : {}),
        },
      }) },
      recorder: boundaryModule.createDurableRecorder(storeDir),
    }).dispatch({ runtime: 'codex', role: 'ci-fix', signals: { signatureState: 'first' }, dispatch_id: 'base' }, { ticket });
    assert.deepStrictEqual(base.observation_unavailable, unavailable);
    const child = spawnSync(process.execPath, ['-e', `
      const b = require(process.argv[1]);
      const recorder = b.createDurableRecorder(process.argv[2]);
      const base = recorder.getReceipt('base');
      const receiptFor = ${receiptFor.toString()};
      const fakeAdapter = ${fakeAdapter.toString()};
      const boundary = b.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
      const result = boundary.dispatch({ runtime: 'codex', role: 'ci-fix',
        signals: { signatureState: 'repeat', priorApplied: base.receipt },
        previous_dispatch_id: 'base', dispatch_id: 'repeat' }, { ticket: ${JSON.stringify('T-36-OBSERVATION')} });
      process.stdout.write(JSON.stringify(result.resolution));
    `, require.resolve('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs'), storeDir], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).prior_applied.dispatch_id, 'base');

    // Model and effort permissions must come from the stored boundary record.
    // Removing either required permission (or legacy absence of both) fails
    // closed even when the caller presents the otherwise matching receipt.
    const recordPath = path.join(storeDir, `record-${crypto.createHash('sha256').update('base').digest('hex')}.json`);
    for (const field of [...Object.keys(unavailable).filter((key) => unavailable[key]), 'legacy']) {
      const stored = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      stored.payload.observation_unavailable = { ...unavailable, [field]: false };
      if (field === 'legacy') delete stored.payload.observation_unavailable;
      fs.writeFileSync(recordPath, JSON.stringify(stored));
      const freshRecorder = boundaryModule.createDurableRecorder(storeDir);
      assert.throws(() => boundaryModule.createDispatchBoundary({ recorder: freshRecorder }).resolve({
        runtime: 'codex', role: 'ci-fix', signals: { signatureState: 'repeat', priorApplied: base.receipt },
        previous_dispatch_id: 'base', dispatch_id: `missing-${field}`,
      }, freshRecorder, ticket), (error) => error.code === 'UNVERIFIED_RECEIPT');
    }
  }
});

test('caller capability claims cannot relax stored observation requirements', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-observation-forged-'));
  const ticket = 'T-36-FORGED-OBSERVATION';
  const recorder = boundaryModule.createDurableRecorder(storeDir);
  const base = boundaryModule.createDispatchBoundary({ adapters: { codex: fakeAdapter() }, recorder })
    .dispatch({ runtime: 'codex', role: 'ci-fix', signals: { signatureState: 'first' }, dispatch_id: 'base' }, { ticket });
  const forged = { ...base.receipt, observed_model: 'unknown', observed_effort: 'unknown',
    observation_unavailable: { model: true, effort: true } };
  const freshRecorder = boundaryModule.createDurableRecorder(storeDir);
  const fresh = boundaryModule.createDispatchBoundary({ recorder: freshRecorder });
  assert.throws(() => fresh.resolve({ runtime: 'codex', role: 'ci-fix',
    observation_unavailable: { model: true, effort: true },
    signals: { signatureState: 'repeat', priorApplied: forged },
    previous_dispatch_id: base.dispatch_id, dispatch_id: 'forged' }, freshRecorder, ticket),
  (error) => error.code === 'UNVERIFIED_RECEIPT');
});

test('the boundary launches every native base and escalation tuple for both runtimes', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-runtime-matrix-'));
  try {
    const base = {
      codex: {
        research: ['gpt-6.1-sol', 'high'],
        decomposition: ['gpt-6.1-sol', 'high'],
        executor: ['gpt-6.1-sol', 'low'],
        'pr-sentinel': ['gpt-6-luna', 'medium'],
        integrator: ['gpt-6.1-sol', 'high'],
        'drift-check': ['gpt-6.1-sol', 'low'],
        'arch-review': ['gpt-6.1-sol', 'high'],
        'code-review': ['gpt-6.1-sol', 'high'],
        'ci-fix': ['gpt-6.1-sol', 'low'],
        'review-fix': ['gpt-6.1-sol', 'low'],
      },
      claude: {
        research: ['claude-sonnet-5-6', 'xhigh'],
        decomposition: ['claude-sonnet-5-6', 'xhigh'],
        executor: ['claude-sonnet-5-6', 'medium'],
        'pr-sentinel': ['claude-sonnet-5-6', 'low'],
        integrator: ['claude-sonnet-5-6', 'xhigh'],
        'drift-check': ['claude-sonnet-5-6', 'medium'],
        'arch-review': ['claude-sonnet-5-6', 'xhigh'],
        'code-review': ['claude-sonnet-5-6', 'xhigh'],
        'ci-fix': ['claude-sonnet-5-6', 'high'],
        'review-fix': ['claude-sonnet-5-6', 'high'],
      },
    };
    const escalations = [
      ['codex', 'research', { complexity: 'very-complex' }, 'very-complex', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'decomposition', { critical: true }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'decomposition', { checkpoint: true }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'executor', { critical: true }, 'critical', 'gpt-6.1-sol', 'high'],
      ['codex', 'integrator', { contested: true }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'integrator', { inputTokens: policy.WINDOW_THRESHOLD_TOKENS + 1 }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'arch-review', { inputTokens: policy.WINDOW_THRESHOLD_TOKENS + 1 }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'code-review', { critical: true }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['codex', 'code-review', { checkpoint: true }, 'critical', 'gpt-6.1-sol', 'xhigh'],
      ['claude', 'research', { type: 'alternatives' }, 'base', 'claude-sonnet-5-6', 'xhigh'],
      ['claude', 'research', { complexity: 'very-complex' }, 'very-complex', 'claude-opus-5-6', 'high'],
      ['claude', 'decomposition', { checkpoint: true }, 'critical', 'claude-opus-5-6', 'high'],
      ['claude', 'executor', { critical: true }, 'critical', 'claude-sonnet-5-6', 'xhigh'],
      ['claude', 'integrator', { contested: true }, 'critical', 'claude-opus-5-6', 'high'],
      ['claude', 'arch-review', { inputTokens: policy.WINDOW_THRESHOLD_TOKENS + 1 }, 'ceiling', 'fable', 'medium'],
      ['claude', 'code-review', { critical: true }, 'critical', 'claude-opus-5-6', 'high'],
      ['claude', 'code-review', { checkpoint: true }, 'critical', 'claude-opus-5-6', 'high'],
    ];
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const launched = [];
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: {
        codex: fakeAdapter({ onLaunch: (resolution) => launched.push(resolution) }),
        claude: fakeAdapter({ onLaunch: (resolution) => launched.push(resolution) }),
      },
      recorder,
    });
    const bases = new Map();
    const dispatchAndAssert = (runtime, role, signals, expected, dispatchId, extra = {}) => {
      const context = role === 'code-review'
        ? { ticket: `phase=36-matrix;repository=/tmp/phase.git;tickets=${'a'.repeat(64)}`
            + `;pr=91;head=${'b'.repeat(40)};base=${'c'.repeat(40)}`, subject_kind: 'phase' }
        : { ticket: `T-36-MATRIX-${runtime}-${role}` };
      const result = boundary.dispatch(
        { runtime, role, signals, dispatch_id: dispatchId, ...extra },
        context,
      );
      assert.deepStrictEqual(
        [result.resolution.logical_rung, result.applied_model, result.applied_effort],
        expected,
        `${runtime}/${role}/${JSON.stringify(signals)}`,
      );
      assert.equal(result.receipt.requested_model, result.resolution.requested_model);
      assert.equal(result.receipt.requested_effort, result.resolution.requested_effort);
      assert.equal(result.receipt.applied_model, result.resolution.model);
      assert.equal(result.receipt.applied_effort, result.resolution.effort);
      assert.equal(result.receipt.observed_model, result.receipt.applied_model);
      assert.equal(result.receipt.observed_effort, result.receipt.applied_effort);
      const stored = recorder.getVerifiedRecord(dispatchId);
      assert.ok(stored, `${dispatchId} must be durably recorded`);
      assert.equal(stored.ticket, context.ticket);
      assert.equal(stored.subject_kind || 'ticket', context.subject_kind || 'ticket');
      assert.deepStrictEqual(stored.resolution.signals, result.resolution.signals);
      assert.deepStrictEqual(stored.receipt, result.receipt);
      for (const source of Object.keys(signals)) {
        assert.ok(result.resolution.signal_reasons.some((reason) => reason.source === `signals.${source}`), `${dispatchId} retains ${source}`);
      }
      return result;
    };

    for (const runtime of policy.SUPPORTED_RUNTIMES) {
      for (const role of policy.ROLES) {
        const [model, effort] = base[runtime][role];
        bases.set(`${runtime}:${role}`, dispatchAndAssert(
          runtime,
          role,
          {},
          ['base', model, effort],
          `matrix-${runtime}-${role}-base`,
        ));
      }
    }
    for (const [runtime, role, signals, rung, model, effort] of escalations) {
      dispatchAndAssert(
        runtime,
        role,
        signals,
        [rung, model, effort],
        `matrix-${runtime}-${role}-${rung}-${Object.keys(signals).join('-')}`,
      );
    }

    for (const runtime of policy.SUPPORTED_RUNTIMES) {
      for (const role of ['ci-fix', 'review-fix']) {
        const baseResult = bases.get(`${runtime}:${role}`);
        const repeat = dispatchAndAssert(
          runtime,
          role,
          { signatureState: 'repeat', priorApplied: baseResult.receipt },
          ['repeat', runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-6', runtime === 'codex' ? 'high' : 'xhigh'],
          `matrix-${runtime}-${role}-repeat`,
          { previous_dispatch_id: baseResult.dispatch_id },
        );
        dispatchAndAssert(
          runtime,
          role,
          { signatureState: 'repeat_exhausted', priorApplied: repeat.receipt },
          ['repeat_exhausted', runtime === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-5-6', runtime === 'codex' ? 'xhigh' : 'high'],
          `matrix-${runtime}-${role}-repeat-exhausted`,
          { previous_dispatch_id: repeat.dispatch_id },
        );
      }
    }

    for (const [runtime, role, signals, rung] of [
      ['codex', 'integrator', {
        risk: 'high', critical: true, checkpoint: true, contested: true,
        inputTokens: policy.WINDOW_THRESHOLD_TOKENS + 1,
      }, 'critical'],
      ['claude', 'arch-review', {
        risk: 'high', critical: true, checkpoint: true, contested: true,
        inputTokens: policy.WINDOW_THRESHOLD_TOKENS + 1,
      }, 'ceiling'],
    ]) {
      const id = `matrix-${runtime}-${role}-combined`;
      const result = dispatchAndAssert(runtime, role, signals, [
        rung,
        runtime === 'codex' ? 'gpt-6.1-sol' : 'fable',
        runtime === 'codex' ? 'xhigh' : 'medium',
      ], id);
      assert.equal(new Set(result.resolution.signals_fired).size, Object.keys(signals).length);
      assert.equal(result.resolution.signal_reasons.length, Object.keys(signals).length);
      assert.equal(result.resolution.signal_reasons.find((reason) => reason.signal === 'risk').applies, false);
    }
    assert.ok(launched.length >= policy.SUPPORTED_RUNTIMES.length * policy.ROLES.length, 'every matrix case reached its explicit adapter');
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('invalid runtime, overrides, host selections, and generated files fail before reservation or launch', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-negative-matrix-'));
  try {
    let launches = 0;
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const adapters = {
      codex: fakeAdapter({ onLaunch: () => { launches += 1; } }),
      claude: fakeAdapter({ onLaunch: () => { launches += 1; } }),
      undefined: fakeAdapter({ onLaunch: () => { launches += 1; } }),
      both: fakeAdapter({ onLaunch: () => { launches += 1; } }),
    };
    const boundary = boundaryModule.createDispatchBoundary({ adapters, recorder });
    const expectCode = (input, code, label) => {
      const dispatchId = input.dispatch_id;
      assert.throws(() => boundary.dispatch(input), (error) => error.code === code, label);
      assert.equal(recorder.getVerifiedRecord(dispatchId), null, `${label} has no phantom record`);
    };

    for (const [index, runtime] of [undefined, 'both'].entries()) {
      expectCode({ runtime, role: 'executor', dispatch_id: `negative-runtime-${index}` }, 'UNKNOWN_RUNTIME', `ambiguous runtime ${runtime}`);
    }
    for (const [index, input] of [
      { runtime: 'codex', role: 'executor', model: 'gpt-6-astra' },
      { runtime: 'claude', role: 'executor', effort: 'unsupported-effort' },
      { runtime: 'codex', role: 'executor', selection: { inline: true } },
      { runtime: 'claude', role: 'executor', selection: { inherit: true } },
      { runtime: 'codex', role: 'executor', config: { models: { executor: 'unsupported-model' } } },
    ].entries()) {
      const code = input.selection ? 'UNSUPPORTED_SELECTION' : 'CONFLICTING_OVERRIDE';
      expectCode({ ...input, dispatch_id: `negative-selection-${index}` }, code, `selection refusal ${index}`);
    }
    assert.equal(launches, 0, 'policy and implicit-selection refusals never launch');

    for (const [index, [runtime, options, code]] of [
      ['codex', { supportedModels: ['not-a-codex-model'] }, 'UNSUPPORTED_SELECTION'],
      ['codex', { supportedModels: ['gpt-6-luna'], supportedEfforts: ['not-an-effort'] }, 'UNSUPPORTED_SELECTION'],
      ['claude', { supportedModels: ['not-a-claude-alias'] }, 'UNSUPPORTED_SELECTION'],
      ['claude', { supportedModels: ['sonnet'], supportedEfforts: ['not-an-effort'] }, 'UNSUPPORTED_SELECTION'],
    ].entries()) {
      const hostBoundary = boundaryModule.createDispatchBoundary({
        adapters: { [runtime]: fakeAdapter({ ...options, onLaunch: () => { launches += 1; } }) },
        recorder,
      });
      const dispatchId = `negative-host-${index}`;
      assert.throws(
        () => hostBoundary.dispatch({ runtime, role: 'executor', dispatch_id: dispatchId }),
        (error) => error.code === code,
        `${runtime} unsupported host selection`,
      );
      assert.equal(recorder.getVerifiedRecord(dispatchId), null, `${runtime} unsupported host selection has no record`);
    }

    const emptyAgents = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-missing-agents-'));
    try {
      const staticBoundary = boundaryModule.createDispatchBoundary({
        adapters: { codex: fakeAdapter({ agentsDir: emptyAgents, onLaunch: () => { launches += 1; } }) },
        recorder,
      });
      const dispatchId = 'negative-missing-generated-agent';
      assert.throws(
        () => staticBoundary.dispatch({ runtime: 'codex', role: 'research', dispatch_id: dispatchId }),
        (error) => error.code === 'STALE_GENERATED_AGENT',
      );
      assert.equal(recorder.getVerifiedRecord(dispatchId), null, 'missing generated file has no phantom record');
    } finally {
      fs.rmSync(emptyAgents, { recursive: true, force: true });
    }
    assert.equal(launches, 0, 'unsupported selections and missing files fail before launch');
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('both runtimes reject copied requested values, missing receipts, and stale receipt policy hashes', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-receipt-negative-matrix-'));
  try {
    let copiedLaunches = 0;
    const copiedRecorder = boundaryModule.createDurableRecorder(path.join(storeDir, 'copied'));
    const copiedBoundary = boundaryModule.createDispatchBoundary({
      adapters: {
        codex: {
          launch: (resolution) => {
            copiedLaunches += 1;
            const receipt = receiptFor(resolution);
            delete receipt.applied_model;
            delete receipt.applied_effort;
            return receipt;
          },
        },
        claude: {
          launch: (resolution) => {
            copiedLaunches += 1;
            const receipt = receiptFor(resolution);
            delete receipt.applied_model;
            delete receipt.applied_effort;
            return receipt;
          },
        },
      },
      recorder: copiedRecorder,
    });
    for (const runtime of policy.SUPPORTED_RUNTIMES) {
      const dispatchId = `negative-copied-${runtime}`;
      assert.throws(
        () => copiedBoundary.dispatch({ runtime, role: 'executor', dispatch_id: dispatchId }),
        (error) => error.code === 'MISSING_RECEIPT' && /applied_model/.test(error.message),
        `${runtime} copied requested values are not applied evidence`,
      );
      assert.equal(copiedRecorder.getVerifiedRecord(dispatchId), null, `${runtime} copied values create no record`);
    }
    assert.equal(copiedLaunches, 2);

    let missingLaunches = 0;
    const missingRecorder = boundaryModule.createDurableRecorder(path.join(storeDir, 'missing'));
    const missingBoundary = boundaryModule.createDispatchBoundary({
      adapters: {
        codex: { launch: () => { missingLaunches += 1; return undefined; } },
        claude: { launch: () => { missingLaunches += 1; return undefined; } },
      },
      recorder: missingRecorder,
    });
    for (const runtime of policy.SUPPORTED_RUNTIMES) {
      const dispatchId = `negative-missing-receipt-${runtime}`;
      assert.throws(
        () => missingBoundary.dispatch({ runtime, role: 'executor', dispatch_id: dispatchId }),
        (error) => error.code === 'MISSING_RECEIPT',
        `${runtime} missing application receipt`,
      );
      assert.equal(missingRecorder.getVerifiedRecord(dispatchId), null, `${runtime} missing receipt creates no record`);
    }
    assert.equal(missingLaunches, 2, 'missing receipts are refused after the unsubstantiated host call');

    let staleLaunches = 0;
    const staleRecorder = boundaryModule.createDurableRecorder(path.join(storeDir, 'stale'));
    const staleBoundary = boundaryModule.createDispatchBoundary({
      adapters: {
        codex: fakeAdapter({ extra: { policy_hash: 'stale-policy' }, onLaunch: () => { staleLaunches += 1; } }),
        claude: fakeAdapter({ extra: { policy_hash: 'stale-policy' }, onLaunch: () => { staleLaunches += 1; } }),
      },
      recorder: staleRecorder,
    });
    for (const runtime of policy.SUPPORTED_RUNTIMES) {
      const dispatchId = `negative-stale-policy-${runtime}`;
      assert.throws(
        () => staleBoundary.dispatch({ runtime, role: 'executor', dispatch_id: dispatchId }),
        (error) => error.code === 'STALE_POLICY',
        `${runtime} stale receipt policy hash`,
      );
      assert.equal(staleRecorder.getVerifiedRecord(dispatchId), null, `${runtime} stale receipt creates no record`);
    }
    assert.equal(staleLaunches, 2);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('repair promotion requires the immediately preceding boundary receipt on the same runtime and rung', () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-prior-receipt-matrix-'));
  try {
    let launches = 0;
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const boundary = boundaryModule.createDispatchBoundary({
      adapters: {
        codex: fakeAdapter({ onLaunch: () => { launches += 1; } }),
        claude: fakeAdapter({ onLaunch: () => { launches += 1; } }),
      },
      recorder,
    });
    const codexTicket = 'T-36-PRIOR-CODEX';
    const claudeTicket = 'T-36-PRIOR-CLAUDE';
    const codexBase = boundary.dispatch(
      { runtime: 'codex', role: 'ci-fix', dispatch_id: 'prior-codex-base' },
      { ticket: codexTicket },
    );
    const claudeBase = boundary.dispatch(
      { runtime: 'claude', role: 'ci-fix', dispatch_id: 'prior-claude-base' },
      { ticket: claudeTicket },
    );
    const launchCountAfterBases = launches;
    for (const [index, input] of [
      {
        runtime: 'codex',
        role: 'ci-fix',
        signals: { signatureState: 'repeat' },
        dispatch_id: 'prior-missing-receipt',
      },
      {
        runtime: 'codex',
        role: 'ci-fix',
        signals: { signatureState: 'repeat', priorApplied: codexBase.receipt },
        previous_dispatch_id: 'prior-not-found',
        dispatch_id: 'prior-missing-record',
      },
      {
        runtime: 'codex',
        role: 'ci-fix',
        signals: { signatureState: 'repeat', priorApplied: { ...codexBase.receipt, applied_model: 'gpt-6-astra' } },
        previous_dispatch_id: codexBase.dispatch_id,
        dispatch_id: 'prior-copied-receipt',
      },
      {
        runtime: 'codex',
        role: 'ci-fix',
        signals: { signatureState: 'repeat_exhausted', priorApplied: codexBase.receipt },
        previous_dispatch_id: codexBase.dispatch_id,
        dispatch_id: 'prior-exhausted-from-base',
      },
      {
        runtime: 'codex',
        role: 'ci-fix',
        signals: { signatureState: 'repeat', priorApplied: claudeBase.receipt },
        previous_dispatch_id: claudeBase.dispatch_id,
        dispatch_id: 'prior-wrong-runtime',
      },
      {
        runtime: 'claude',
        role: 'ci-fix',
        signals: { signatureState: 'repeat' },
        dispatch_id: 'prior-claude-missing-receipt',
      },
      {
        runtime: 'claude',
        role: 'ci-fix',
        signals: { signatureState: 'repeat', priorApplied: { ...claudeBase.receipt, applied_effort: 'medium' } },
        previous_dispatch_id: claudeBase.dispatch_id,
        dispatch_id: 'prior-claude-copied-receipt',
      },
      {
        runtime: 'claude',
        role: 'ci-fix',
        signals: { signatureState: 'repeat_exhausted', priorApplied: claudeBase.receipt },
        previous_dispatch_id: claudeBase.dispatch_id,
        dispatch_id: 'prior-claude-exhausted-from-base',
      },
    ].entries()) {
      const expected = [0, 5].includes(index) ? 'MISSING_RECEIPT'
        : [3, 4, 7].includes(index) ? 'NONCOMPLIANT_RECEIPT' : 'UNVERIFIED_RECEIPT';
      assert.throws(
        () => boundary.dispatch(input, { ticket: input.runtime === 'codex' ? codexTicket : claudeTicket }),
        (error) => error.code === expected,
        `repair prerequisite ${index}`,
      );
      assert.equal(recorder.getVerifiedRecord(input.dispatch_id), null, `repair refusal ${index} has no phantom record`);
    }
    assert.equal(launches, launchCountAfterBases, 'all invalid repair prerequisites fail before a successor launch');

    const repeat = boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: codexBase.receipt },
      previous_dispatch_id: codexBase.dispatch_id,
      dispatch_id: 'prior-valid-repeat',
    }, { ticket: codexTicket });
    const exhausted = boundary.dispatch({
      runtime: 'codex',
      role: 'ci-fix',
      signals: { signatureState: 'repeat_exhausted', priorApplied: repeat.receipt },
      previous_dispatch_id: repeat.dispatch_id,
      dispatch_id: 'prior-valid-exhausted',
    }, { ticket: codexTicket });
    assert.deepStrictEqual([repeat.applied_model, repeat.applied_effort], ['gpt-6.1-sol', 'high']);
    assert.deepStrictEqual([exhausted.applied_model, exhausted.applied_effort], ['gpt-6.1-sol', 'xhigh']);

    const claudeRepeat = boundary.dispatch({
      runtime: 'claude',
      role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: claudeBase.receipt },
      previous_dispatch_id: claudeBase.dispatch_id,
      dispatch_id: 'prior-claude-valid-repeat',
    }, { ticket: claudeTicket });
    const claudeExhausted = boundary.dispatch({
      runtime: 'claude',
      role: 'ci-fix',
      signals: { signatureState: 'repeat_exhausted', priorApplied: claudeRepeat.receipt },
      previous_dispatch_id: claudeRepeat.dispatch_id,
      dispatch_id: 'prior-claude-valid-exhausted',
    }, { ticket: claudeTicket });
    assert.deepStrictEqual([claudeRepeat.applied_model, claudeRepeat.applied_effort], ['claude-sonnet-5-6', 'xhigh']);
    assert.deepStrictEqual([claudeExhausted.applied_model, claudeExhausted.applied_effort], ['claude-opus-5-6', 'high']);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('repair sandbox file scope carries the recorded scope extension', () => {
  const { addScopeExtension } = require('../../plugins/delivery-pipeline/scripts/graph-dir.cjs');
  const make = (row) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-repair-scope-'));
    fs.writeFileSync(path.join(dir, 'tickets.json'), JSON.stringify({ tickets: { 'T-01-01': row } }));
    return dir;
  };
  const code = (dir, ticket = 'T-01-01') => {
    try { boundaryModule.repairScopeFiles(dir, ticket); } catch (error) { return error.code; }
    return null;
  };
  const dir = make({ files: ['src/a.js'] });
  try {
    assert.deepStrictEqual(boundaryModule.repairScopeFiles(dir, 'T-01-01'), ['src/a.js']);
    addScopeExtension(dir, 'T-01-01', ['src/b.js']);
    assert.deepStrictEqual(boundaryModule.repairScopeFiles(dir, 'T-01-01'), ['src/a.js', 'src/b.js']);
    assert.strictEqual(code(dir, 'T-09-09'), 'RUNTIME_CAPABILITY_MISSING');
    fs.writeFileSync(path.join(dir, 'scope-extensions.json'), '{');
    assert.strictEqual(code(dir), 'RUNTIME_CAPABILITY_MISSING');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  for (const row of [{}, { files: ['/abs.js'] }, { files: ['../x.js'] }]) {
    const bad = make(row);
    try { assert.strictEqual(code(bad), 'RUNTIME_CAPABILITY_MISSING'); }
    finally { fs.rmSync(bad, { recursive: true, force: true }); }
  }
});

test('ciPreflightEvidence accepts a shared_cause outcome and nothing invented', () => {
  const head = 'a'.repeat(40);
  const entry = { kind: 'duty', action: 'ci-fix', attempt: 'duty-1', epoch: 1, fingerprint: 'f',
    member: { head_oid: head, pr: 7, slug: 'acme/repo', base: 'main', base_oid: 'b'.repeat(40) } };
  const outcome = { outcome: 'shared_cause', head, pr: 7, repo: 'acme/repo' };
  assert.match(boundaryModule.ciPreflightEvidence(entry, { status: 'shared_cause', ci_outcome: outcome }), /^[a-f0-9]{64}$/);
  assert.equal(boundaryModule.ciPreflightEvidence(entry, { status: 'invented', ci_outcome: { ...outcome, outcome: 'invented' } }), null);
  assert.equal(boundaryModule.ciPreflightEvidence(entry, { status: 'shared_cause', ci_outcome: outcome, extra: 1 }), null);
});

// @invariant: kept last — assert-harness runs later sync tests before this async body settles.
test('file-backed reservation is atomic across concurrent Node processes', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-race-'));
  const modulePath = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'dispatch-boundary.cjs');
  // @invariant: publish the authority key before children spawn so only reserve() races.
  boundaryModule.createDurableRecorder(storeDir);
  const script = [
    'const b = require(process.argv[1]);',
    'const r = b.createDurableRecorder(process.argv[2]);',
    'process.send("ready");',
    'process.once("message", () => { process.stdout.write(JSON.stringify(r.reserve(process.argv[3]))); process.disconnect(); });',
  ].join('\n');
  const children = Array.from({ length: 8 }, () => {
    const child = spawn(process.execPath, ['-e', script, modulePath, storeDir, 'atomic-id'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const ready = new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('child exited before ready')));
    });
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) return reject(new Error(stderr || `child exited ${code}`));
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
    });
    return { child, ready, result };
  });
  await Promise.all(children.map(({ ready }) => ready));
  children.forEach(({ child }) => child.send('reserve'));
  const results = await Promise.all(children.map(({ result }) => result));
  assert.equal(results.filter((result) => result.reserved).length, 1);
  assert.equal(results.filter((result) => !result.reserved).length, 7);
  const files = fs.readdirSync(storeDir);
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(storeDir, files[0]), 'utf8')).dispatch_id, 'atomic-id');
});

// @contract: test-only fs monkeypatch (never a production seam) proves the race test above still detects the defect.
test('a non-atomic reservation replacement lets more than one process win the same reservation', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-race-removed-guard-'));
  const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-boundary-race-barrier-'));
  const modulePath = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'dispatch-boundary.cjs');
  boundaryModule.createDurableRecorder(storeDir);
  const childCount = 4;
  const script = [
    'const fs = require("fs");',
    'const path = require("path");',
    'const barrierDir = process.argv[4];',
    'const myId = process.argv[5];',
    'const originalLinkSync = fs.linkSync.bind(fs);',
    'fs.linkSync = function (src, dest) {',
    '  if (!/reservation-/.test(dest)) return originalLinkSync(src, dest);',
    '  const existed = fs.existsSync(dest);',
    '  fs.writeFileSync(path.join(barrierDir, "checked-" + myId), "");',
    '  const deadline = Date.now() + 60000;',
    '  const flag = new Int32Array(new SharedArrayBuffer(4));',
    '  while (fs.readdirSync(barrierDir).filter((name) => name.startsWith("checked-")).length < Number(process.argv[6])) {',
    '    if (Date.now() > deadline) throw new Error("guard-removal barrier timeout");',
    '    Atomics.wait(flag, 0, 0, 5);',
    '  }',
    '  if (existed) { const err = new Error("EEXIST"); err.code = "EEXIST"; throw err; }',
    '  fs.copyFileSync(src, dest);',
    '};',
    'const b = require(process.argv[1]);',
    'const r = b.createDurableRecorder(process.argv[2]);',
    'process.stdout.write(JSON.stringify(r.reserve(process.argv[3])));',
  ].join('\n');
  let nextIndex = 0;
  const children = Array.from({ length: childCount }, () => {
    const index = nextIndex++;
    const child = spawn(process.execPath, ['-e', script, modulePath, storeDir, 'removed-guard-id', barrierDir, String(index), String(childCount)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) return reject(new Error(stderr || `child exited ${code}`));
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
    });
  });
  const results = await Promise.all(children);
  assert.ok(
    results.filter((result) => result.reserved).length > 1,
    `the non-atomic replacement must let more than one process win the same reservation (${JSON.stringify(results)})`,
  );
  fs.rmSync(barrierDir, { recursive: true, force: true });
  fs.rmSync(storeDir, { recursive: true, force: true });
});

test('an older provisional abort cannot roll back a newer cross-process latest receipt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-latest-rollback-race-'));
  const storeDir = path.join(root, 'receipts');
  const barrierDir = path.join(root, 'barrier');
  fs.mkdirSync(barrierDir);
  const sourceModulePath = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'dispatch-boundary.cjs');
  const modulePath = process.env.SHIPYARD_DISPATCH_BOUNDARY_MODULE || sourceModulePath;
  const waitForMessage = (child, type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error(`timed out waiting for child message ${type}`));
    }, 15000);
    const onMessage = (message) => {
      if (!message || message.type !== type) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(message);
    };
    child.on('message', onMessage);
  });
  const watchChild = (child) => {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    return new Promise((resolve, reject) => child.once('close', (code) => {
      if (code !== 0) return reject(new Error(stderr || `child exited ${code}`));
      resolve();
    }));
  };
  try {
    const recorder = boundaryModule.createDurableRecorder(storeDir);
    const makeTypedBoundary = (targetRecorder, onLaunch) => boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter({
        receipt: (resolution) => receiptFor(resolution, {
          gsd_role: 'gsd-planner',
          gsd_launch_mechanism: 'typed-gsd-callback',
        }),
        ...(onLaunch ? { onLaunch } : {}),
      }) },
      recorder: targetRecorder,
      requireGsdRole: true,
    });
    const dispatch = (targetRecorder, id, onLaunch, preRecordValidation = () => {}) => (
      makeTypedBoundary(targetRecorder, onLaunch).dispatch({
        runtime: 'codex', role: 'decomposition', gsd_role: 'gsd-planner', dispatch_id: id,
      }, { ticket: 'T-45-18', preRecordValidation })
    );
    dispatch(recorder, 'race-previous');

    const abortScript = [
      'const fs = require("fs");',
      'const path = require("path");',
      'const modulePath = process.argv[1];',
      'const storeDir = process.argv[2];',
      'const barrierDir = process.argv[3];',
      'const releasePath = path.join(barrierDir, "release-abort");',
      'const originalReadFileSync = fs.readFileSync.bind(fs);',
      'let pauseNextLatestRead = false;',
      'let paused = false;',
      'fs.readFileSync = function (file, ...args) {',
      '  const value = originalReadFileSync(file, ...args);',
      '  if (pauseNextLatestRead && !paused && path.basename(String(file)).startsWith("latest-")) {',
      '    paused = true;',
      '    process.send({ type: "old-latest-read" });',
      '    const wait = new Int32Array(new SharedArrayBuffer(4));',
      '    const deadline = Date.now() + 12000;',
      '    while (!fs.existsSync(releasePath)) {',
      '      if (Date.now() > deadline) throw new Error("abort barrier timed out");',
      '      Atomics.wait(wait, 0, 0, 5);',
      '    }',
      '  }',
      '  return value;',
      '};',
      'const b = require(modulePath);',
      'const crypto = require("crypto");',
      'const receipt = (r) => ({ receipt_type: "adr-014.application", runtime: r.runtime, role: r.role,',
      '  dispatch_id: r.dispatch_id, launch_id: `launch-${r.dispatch_id}`, requested_model: r.requested_model,',
      '  requested_effort: r.requested_effort, applied_model: r.model, applied_effort: r.effort,',
      '  observed_model: r.model, observed_effort: r.effort, policy_hash: r.policy_hash, compliance: "verified",',
      '  compliance_proof: { status: "verified", boundary: "adr-014.dispatch-boundary",',
      '    policy_hash: r.policy_hash, dispatch_id: r.dispatch_id, launch_id: `launch-${r.dispatch_id}` },',
      '  gsd_role: r.gsd_role, gsd_launch_mechanism: "typed-gsd-callback" });',
      'const recorder = b.createDurableRecorder(storeDir);',
      'const launch = (resolution) => receipt(resolution);',
      'const adapter = { launch, launchStatic: launch, validateGeneratedAgent: (r) => ({ valid: true,',
      '  exists: true, content_verified: true, policy_hash: r.policy_hash, agent_file: r.agent_file,',
      '  agent_file_digest: crypto.createHash("sha256").update(`adapter-owned:${r.agent_file}`).digest("hex"),',
      '  agent_file_content: `adapter-owned:${r.agent_file}` }) };',
      'const boundary = b.createDispatchBoundary({ adapters: { codex: adapter }, recorder, requireGsdRole: true });',
      'let validations = 0;',
      'try {',
      '  boundary.dispatch({ runtime: "codex", role: "decomposition", gsd_role: "gsd-planner", dispatch_id: "race-old" },',
      '    { ticket: "T-45-18", preRecordValidation: () => {',
      '      validations++;',
      '      if (validations === 2) {',
      '        pauseNextLatestRead = true;',
      '        throw Object.assign(new Error("injected post-record refusal"), { code: "WRITER_FENCED" });',
      '      }',
      '    } });',
      '  throw new Error("expected provisional dispatch refusal");',
      '} catch (error) {',
      '  if (error.code !== "WRITER_FENCED") throw error;',
      '}',
      'if (!paused) throw new Error("abort never read the authenticated latest pointer");',
      'process.send({ type: "old-aborted", code: "WRITER_FENCED", record: recorder.getVerifiedRecord("race-old") });',
      'process.disconnect();',
    ].join('\n');
    const abortChild = spawn(process.execPath, ['-e', abortScript, modulePath, storeDir, barrierDir], {
      cwd: path.join(__dirname, '..', '..'),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const abortExit = watchChild(abortChild);
    const abortPaused = waitForMessage(abortChild, 'old-latest-read');
    await abortPaused;

    const writerScript = [
      'const fs = require("fs");',
      'const path = require("path");',
      'const crypto = require("crypto");',
      'const originalLinkSync = fs.linkSync.bind(fs);',
      'let reportedLockAttempt = false;',
      'fs.linkSync = function (source, destination) {',
      '  if (!reportedLockAttempt && String(destination).endsWith("receipt-mutation.lock.json")) {',
      '    reportedLockAttempt = true;',
      '    process.send({ type: "receipt-lock-attempt" });',
      '  }',
      '  return originalLinkSync(source, destination);',
      '};',
      'const b = require(process.argv[1]);',
      'const recorder = b.createDurableRecorder(process.argv[2]);',
      'const receipt = (r) => ({ receipt_type: "adr-014.application", runtime: r.runtime, role: r.role,',
      '  dispatch_id: r.dispatch_id, launch_id: `launch-${r.dispatch_id}`, requested_model: r.requested_model,',
      '  requested_effort: r.requested_effort, applied_model: r.model, applied_effort: r.effort,',
      '  observed_model: r.model, observed_effort: r.effort, policy_hash: r.policy_hash, compliance: "verified",',
      '  compliance_proof: { status: "verified", boundary: "adr-014.dispatch-boundary",',
      '    policy_hash: r.policy_hash, dispatch_id: r.dispatch_id, launch_id: `launch-${r.dispatch_id}` },',
      '  gsd_role: r.gsd_role, gsd_launch_mechanism: "typed-gsd-callback" });',
      'const launch = (resolution) => { process.send({ type: "new-launch" }); return receipt(resolution); };',
      'const adapter = { launch, launchStatic: launch, validateGeneratedAgent: (r) => ({ valid: true,',
      '  exists: true, content_verified: true, policy_hash: r.policy_hash, agent_file: r.agent_file,',
      '  agent_file_digest: crypto.createHash("sha256").update(`adapter-owned:${r.agent_file}`).digest("hex"),',
      '  agent_file_content: `adapter-owned:${r.agent_file}` }) };',
      'const boundary = b.createDispatchBoundary({ adapters: { codex: adapter }, recorder, requireGsdRole: true });',
      'try {',
      '  boundary.dispatch({ runtime: "codex", role: "decomposition", gsd_role: "gsd-planner", dispatch_id: "race-new" },',
      '    { ticket: "T-45-18", preRecordValidation: () => {} });',
      '  process.send({ type: "new-completed", dispatch_id: "race-new" });',
      '} catch (error) { process.send({ type: "new-failed", code: error.code, message: error.message }); process.exitCode = 1; }',
      'process.disconnect();',
    ].join('\n');
    const writerChild = spawn(process.execPath, ['-e', writerScript, modulePath, storeDir], {
      cwd: path.join(__dirname, '..', '..'),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const writerExit = watchChild(writerChild);
    const lockAttempt = waitForMessage(writerChild, 'receipt-lock-attempt')
      .then(() => 'lock-attempt', () => null);
    const writerComplete = waitForMessage(writerChild, 'new-completed')
      .then(() => 'completed', () => null);
    await waitForMessage(writerChild, 'new-launch');
    const progress = await Promise.race([lockAttempt, writerComplete]);
    assert.ok(progress, 'new receipt must either contend on the store fence or complete in the unfenced baseline');

    fs.writeFileSync(path.join(barrierDir, 'release-abort'), 'go');
    const aborted = await waitForMessage(abortChild, 'old-aborted');
    assert.equal(aborted.code, 'WRITER_FENCED');
    await Promise.all([abortExit, writerExit]);

    assert.equal(recorder.getVerifiedRecord('race-old'), null, 'refused provisional receipt is removed');
    assert.equal(recorder.getVerifiedRecord('race-new').dispatch_id, 'race-new');
    assert.equal(recorder.getLatestReceipt('codex', 'decomposition').dispatch_id, 'race-new',
      'newer authenticated latest pointer survives the older abort');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('receipt mutations share a strict store fence across record, finalize, abort, and recovery', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-receipt-mutation-fence-'));
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
  const mutationLock = (store) => path.join(store, 'receipt-mutation.lock.json');
  const lockRecord = (token, ownerPid) => ({
    dispatch_id: 'receipt-store',
    purpose: 'receipt-mutation',
    fenced_until_release: true,
    lock_token: token,
    owner_pid: ownerPid,
    acquired_at: '2000-01-01T00:00:00.000Z',
    lease_expires_at: '2000-01-01T00:00:00.000Z',
  });
  const withFastClock = (callback) => {
    const originalNow = Date.now;
    let now = 1000;
    Date.now = () => {
      const current = now;
      now += 5000;
      return current;
    };
    try { return callback(); } finally { Date.now = originalNow; }
  };
  const simpleBoundary = (recorder) => boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter() }, recorder,
  });
  try {
    const blockedStore = path.join(root, 'blocked-record');
    const blockedRecorder = boundaryModule.createDurableRecorder(blockedStore);
    const unknownLock = lockRecord('unknown-owner', 'pid-unavailable');
    fs.writeFileSync(mutationLock(blockedStore), JSON.stringify(unknownLock));
    const unknownLockBytes = fs.readFileSync(mutationLock(blockedStore), 'utf8');
    withFastClock(() => assert.throws(() => simpleBoundary(blockedRecorder).dispatch({
      runtime: 'codex', role: 'executor', dispatch_id: 'blocked-record',
    }, { ticket: 'T-45-18' }), { code: 'RECORD_FAILED' }));
    assert.equal(blockedRecorder.getVerifiedRecord('blocked-record'), null);
    assert.equal(fs.readFileSync(mutationLock(blockedStore), 'utf8'), unknownLockBytes,
      'an expired timestamp and unknown owner do not authorize takeover');

    const independentStore = path.join(root, 'independent');
    const independentRecorder = boundaryModule.createDurableRecorder(independentStore);
    const independent = simpleBoundary(independentRecorder).dispatch({
      runtime: 'codex', role: 'executor', dispatch_id: 'independent-store-progress',
    }, { ticket: 'T-45-18' });
    assert.equal(independent.receipt.dispatch_id, 'independent-store-progress');

    const finalizeStore = path.join(root, 'blocked-finalize');
    const finalizeRecorder = boundaryModule.createDurableRecorder(finalizeStore);
    const originalLinkSync = fs.linkSync;
    let mutationLockLinks = 0;
    let injectedFinalizeOwner = false;
    try {
      fs.linkSync = (source, destination) => {
        if (String(destination) === mutationLock(finalizeStore)) {
          mutationLockLinks++;
          if (mutationLockLinks === 2) {
            injectedFinalizeOwner = true;
            fs.writeFileSync(destination, JSON.stringify(lockRecord('finalize-owner', process.pid)));
          }
        }
        return originalLinkSync.call(fs, source, destination);
      };
      withFastClock(() => assert.throws(() => simpleBoundary(finalizeRecorder).dispatch({
        runtime: 'codex', role: 'executor', dispatch_id: 'finalize-blocked',
      }, { ticket: 'T-45-18' }), { code: 'RECORD_FAILED' }));
    } finally { fs.linkSync = originalLinkSync; }
    assert.equal(injectedFinalizeOwner, true, 'the dispatch reached the separate finalize mutation');
    assert.equal(finalizeRecorder.getVerifiedRecord('finalize-blocked').dispatch_id, 'finalize-blocked',
      'the affirmative record remains discoverable after finalize contention');
    assert.equal(JSON.parse(fs.readFileSync(mutationLock(finalizeStore), 'utf8')).lock_token, 'finalize-owner',
      'finalize does not pass or remove another live token');

    const abortStore = path.join(root, 'blocked-abort');
    const abortRecorder = boundaryModule.createDurableRecorder(abortStore);
    const typedBoundary = boundaryModule.createDispatchBoundary({
      adapters: { codex: fakeAdapter({ receipt: (resolution) => receiptFor(resolution, {
        gsd_role: 'gsd-planner', gsd_launch_mechanism: 'typed-gsd-callback',
      }) }) },
      recorder: abortRecorder,
      requireGsdRole: true,
    });
    let validations = 0;
    withFastClock(() => assert.throws(() => typedBoundary.dispatch({
      runtime: 'codex', role: 'decomposition', gsd_role: 'gsd-planner', dispatch_id: 'abort-blocked',
    }, { ticket: 'T-45-18', preRecordValidation: () => {
      validations++;
      if (validations === 2) {
        fs.writeFileSync(mutationLock(abortStore), JSON.stringify(lockRecord('abort-owner', process.pid)));
        throw Object.assign(new Error('injected refusal after durable record'), { code: 'WRITER_FENCED' });
      }
    } }), { code: 'RECORD_FAILED' }));
    assert.equal(validations, 2);
    assert.equal(abortRecorder.getVerifiedRecord('abort-blocked').dispatch_id, 'abort-blocked',
      'abort refuses to remove a record without owning the mutation fence');
    assert.equal(JSON.parse(fs.readFileSync(mutationLock(abortStore), 'utf8')).lock_token, 'abort-owner');

    const recoveryStore = path.join(root, 'blocked-recovery');
    const recoveryRecorder = boundaryModule.createDurableRecorder(recoveryStore);
    const repairBoundary = simpleBoundary(recoveryRecorder);
    const predecessor = repairBoundary.dispatch({ runtime: 'codex', role: 'ci-fix',
      signals: { signatureState: 'first' }, dispatch_id: 'recovery-predecessor' }, { ticket: 'T-45-18' });
    repairBoundary.dispatch({ runtime: 'codex', role: 'ci-fix',
      signals: { signatureState: 'repeat', priorApplied: predecessor.receipt },
      previous_dispatch_id: predecessor.dispatch_id, dispatch_id: 'recovery-successor' }, { ticket: 'T-45-18' });
    fs.unlinkSync(path.join(recoveryStore, `record-${digest('recovery-successor')}.json`));
    fs.unlinkSync(path.join(recoveryStore, `consumed-${digest('recovery-predecessor')}.json`));
    fs.writeFileSync(mutationLock(recoveryStore), JSON.stringify(lockRecord('recovery-owner', process.pid)));
    withFastClock(() => assert.throws(() => recoveryRecorder.isConsumed('recovery-predecessor'), { code: 'RECORD_FAILED' }));
    assert.equal(recoveryRecorder.getVerifiedRecord('recovery-successor'), null,
      'read-side repair recovery cannot write through an active store fence');
    assert.equal(JSON.parse(fs.readFileSync(mutationLock(recoveryStore), 'utf8')).lock_token, 'recovery-owner');
    fs.unlinkSync(mutationLock(recoveryStore));
    assert.equal(recoveryRecorder.isConsumed('recovery-predecessor'), true);
    assert.equal(recoveryRecorder.getVerifiedRecord('recovery-successor').dispatch_id, 'recovery-successor');

    const deadStore = path.join(root, 'dead-owner');
    const deadRecorder = boundaryModule.createDurableRecorder(deadStore);
    const deadPid = 2147483647;
    assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' });
    fs.writeFileSync(mutationLock(deadStore), JSON.stringify({
      ...lockRecord('dead-owner', deadPid),
      lease_expires_at: '2999-01-01T00:00:00.000Z',
    }));
    const recoveredOwner = simpleBoundary(deadRecorder).dispatch({
      runtime: 'codex', role: 'executor', dispatch_id: 'dead-owner-recovered',
    }, { ticket: 'T-45-18' });
    assert.equal(recoveredOwner.receipt.dispatch_id, 'dead-owner-recovered');
    assert.equal(fs.existsSync(mutationLock(deadStore)), false,
      'a positively dead PID can be recovered even before its timestamp expires');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('receipt mutation finally preserves a replacement token after a write failure', () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-receipt-mutation-release-'));
  const recorder = boundaryModule.createDurableRecorder(store);
  const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: fakeAdapter() }, recorder });
  const lockPath = path.join(store, 'receipt-mutation.lock.json');
  const originalRenameSync = fs.renameSync;
  let injected = false;
  try {
    const previous = boundary.dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'write-before-failure' },
      { ticket: 'T-45-18' });
    fs.renameSync = (source, destination) => {
      if (!injected && path.basename(String(destination)).startsWith('latest-')) {
        injected = true;
        fs.writeFileSync(lockPath, JSON.stringify({ lock_token: 'replacement-owner', owner_pid: process.pid }));
        const error = new Error('injected latest write failure');
        error.code = 'EIO';
        throw error;
      }
      return originalRenameSync.call(fs, source, destination);
    };
    assert.throws(() => boundary.dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'write-failed' },
      { ticket: 'T-45-18' }), { code: 'RECORD_FAILED' });
    assert.equal(injected, true);
    assert.equal(recorder.getLatestReceipt('codex', 'executor').dispatch_id, previous.dispatch_id,
      'failed latest replacement leaves the prior authenticated pointer readable');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).lock_token, 'replacement-owner',
      'finally releases only the token acquired by this call');
  } finally {
    fs.renameSync = originalRenameSync;
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('getReservation reports a durable reservation read-only and whether it was recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-reservation-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(path.join(dir, 'receipts'));
    assert.equal(recorder.getReservation('dispatch-absent'), null);
    assert.equal(recorder.getReservation(''), null);
    const before = fs.readdirSync(path.join(dir, 'receipts')).sort();
    assert.equal(recorder.getReservation('dispatch-absent'), null);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'receipts')).sort(), before);
    assert.deepStrictEqual(recorder.reserve('dispatch-held'), { reserved: true });
    const held = recorder.getReservation('dispatch-held');
    assert.equal(held.dispatch_id, 'dispatch-held');
    assert.equal(typeof held.reserved_at, 'string');
    assert.equal(held.recorded, false);
    const writer = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
    const result = writer.dispatch({ runtime: 'codex', role: 'executor' }, { ticket: 'T-45-09' });
    assert.equal(recorder.getReservation(result.dispatch_id).recorded, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recoverReserved records only an existing, unrecorded durable reservation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-recover-'));
  try {
    let recorder = boundaryModule.createDurableRecorder(path.join(dir, 'receipts'));
    const recovering = () => boundaryModule.createDispatchBoundary({
      recorder, adapters: { codex: fakeAdapter() }, recoverReserved: true,
    });
    assert.throws(() => recovering().dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-none' },
      { ticket: 'T-45-09' }), (error) => error.code === 'RECOVERY_NO_RESERVATION');
    assert.equal(recorder.getReservation('dispatch-none'), null);
    recorder.reserve('dispatch-orphan');
    recorder = boundaryModule.createDurableRecorder(path.join(dir, 'receipts'));
    assert.equal(recorder.getReservation('dispatch-orphan').recorded, false);
    const recovered = recovering().dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-orphan' },
      { ticket: 'T-45-09' });
    assert.equal(recovered.receipt.dispatch_id, 'dispatch-orphan');
    assert.equal(recovered.receipt.compliance, 'verified');
    assert.equal(recorder.getVerifiedRecord('dispatch-orphan').receipt.dispatch_id, 'dispatch-orphan');
    assert.throws(() => recovering().dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-orphan' },
      { ticket: 'T-45-09' }), (error) => error.code === 'RECOVERY_ALREADY_RECORDED');
    const live = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
    assert.throws(() => live.dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-orphan' },
      { ticket: 'T-45-09' }), (error) => error.code === 'DUPLICATE_DISPATCH_ID');
    const digest = crypto.createHash('sha256').update('dispatch-orphan').digest('hex');
    const historyFile = path.join(dir, 'receipts', `rollback-history-${digest}.json`);
    const historyBytes = fs.readFileSync(historyFile, 'utf8');
    fs.unlinkSync(path.join(dir, 'receipts', `record-${digest}.json`));
    const recoveredAgain = recovering().dispatch({ runtime: 'codex', role: 'executor', dispatch_id: 'dispatch-orphan' },
      { ticket: 'T-45-09' });
    assert.deepStrictEqual(recoveredAgain.receipt, recovered.receipt);
    assert.equal(fs.readFileSync(historyFile, 'utf8'), historyBytes);
    assert.equal(recorder.getLatestReceipt('codex', 'executor').dispatch_id, 'dispatch-orphan');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed numeric-string receipt owner remains fenced and double abort restores finalized history', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-rollback-history-'));
  const recorder = boundaryModule.createDurableRecorder(root);
  const create = () => boundaryModule.createDispatchBoundary({
    adapters: { codex: fakeAdapter({ receipt: (r) => receiptFor(r, {
      gsd_role: 'gsd-planner', gsd_launch_mechanism: 'typed-gsd-callback',
    }) }) }, recorder: boundaryModule.createDurableRecorder(root), requireGsdRole: true,
  });
  const dispatch = (id, validate = () => {}) => create().dispatch({
    runtime: 'codex', role: 'decomposition', gsd_role: 'gsd-planner', dispatch_id: id,
  }, { ticket: 'T-45-18', preRecordValidation: validate });
  try {
    const lock = path.join(root, 'receipt-mutation.lock.json');
    const malformed = JSON.stringify({ purpose: 'receipt-mutation', fenced_until_release: true,
      lock_token: 'malformed-owner', owner_pid: '2147483647',
      acquired_at: '2000-01-01T00:00:00.000Z', lease_expires_at: '2000-01-01T00:00:01.000Z' });
    fs.writeFileSync(lock, malformed);
    assert.throws(() => dispatch('malformed-owner'), (error) => error.code === 'RECORD_FAILED');
    assert.equal(fs.readFileSync(lock, 'utf8'), malformed);
    fs.unlinkSync(lock);
    await dispatch('finalized-previous');
    const pending = (id) => {
      let reject, calls = 0;
      const validation = new Promise((resolve, no) => { reject = no; });
      const settled = Promise.resolve(dispatch(id, () => ++calls === 2 ? validation : undefined))
        .then(() => { throw new Error('provisional dispatch unexpectedly completed'); }, (error) => error);
      return { reject, settled };
    };
    const a = pending('provisional-a'), b = pending('provisional-b');
    a.reject(Object.assign(new Error('A fenced'), { code: 'WRITER_FENCED' }));
    assert.equal((await a.settled).code, 'WRITER_FENCED');
    b.reject(Object.assign(new Error('B fenced'), { code: 'WRITER_FENCED' }));
    assert.equal((await b.settled).code, 'WRITER_FENCED');
    assert.equal(recorder.getVerifiedRecord('provisional-a'), null);
    assert.equal(recorder.getVerifiedRecord('provisional-b'), null);
    assert.equal(recorder.getLatestReceipt('codex', 'decomposition').dispatch_id, 'finalized-previous');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollback ancestry survives overlapping provisional dispatches in separate processes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-process-ancestry-'));
  const recorder = boundaryModule.createDurableRecorder(root);
  const adapter = () => fakeAdapter({ receipt: (r) => receiptFor(r, {
    gsd_role: 'gsd-planner', gsd_launch_mechanism: 'typed-gsd-callback',
  }) });
  const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: adapter() }, recorder, requireGsdRole: true });
  const input = (id) => ({ runtime: 'codex', role: 'decomposition', gsd_role: 'gsd-planner', dispatch_id: id });
  let child;
  try {
    await boundary.dispatch(input('process-previous'), { ticket: 'T-45-18', preRecordValidation: () => {} });
    let rejectA, calls = 0;
    const pendingA = new Promise((resolve, reject) => { rejectA = reject; });
    const a = Promise.resolve(boundary.dispatch(input('process-a'), {
      ticket: 'T-45-18', preRecordValidation: () => ++calls === 2 ? pendingA : undefined,
    })).then(() => { throw new Error('A unexpectedly completed'); }, (error) => error);
    const code = `
      const boundaryModule = require(${JSON.stringify(require.resolve('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs'))});
      const receiptFor = ${receiptFor.toString()};
      const fakeAdapter = ${fakeAdapter.toString()};
      const recorder = boundaryModule.createDurableRecorder(process.argv[1]);
      const boundary = boundaryModule.createDispatchBoundary({ adapters: { codex: fakeAdapter({
        receipt: (r) => receiptFor(r, { gsd_role: 'gsd-planner', gsd_launch_mechanism: 'typed-gsd-callback' }),
      }) }, recorder, requireGsdRole: true });
      let calls = 0, reject;
      const pending = new Promise((resolve, no) => { reject = no; });
      process.stdin.once('data', () => reject(Object.assign(new Error('B fenced'), { code: 'WRITER_FENCED' })));
      Promise.resolve(boundary.dispatch({ runtime: 'codex', role: 'decomposition', gsd_role: 'gsd-planner', dispatch_id: 'process-b' }, {
        ticket: 'T-45-18', preRecordValidation: () => { if (++calls === 2) { process.stdout.write('ready\\n'); return pending; } },
      })).then(() => { process.exitCode = 1; }, error => { if (error.code !== 'WRITER_FENCED') process.exitCode = 1; }).finally(() => process.stdin.destroy());
    `;
    child = spawn(process.execPath, ['-e', code, root], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exit ${code}`)));
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child did not record provisional receipt')), 10000);
      child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(stderr || 'child exited before ready')); });
    });
    rejectA(Object.assign(new Error('A fenced'), { code: 'WRITER_FENCED' }));
    assert.equal((await a).code, 'WRITER_FENCED');
    child.stdin.end('abort');
    await exited;
    assert.equal(recorder.getVerifiedRecord('process-a'), null);
    assert.equal(recorder.getVerifiedRecord('process-b'), null);
    assert.equal(recorder.getLatestReceipt('codex', 'decomposition').dispatch_id, 'process-previous');
  } finally {
    if (child && child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('epic claim rejects upgraded legacy ingress before a native effect', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-epic-ingress-')));
  const home = os.userInfo;
  os.userInfo = () => ({ homedir: tmp });
  try {
    const root = path.join(tmp, 'project');
    const graphDir = path.join(root, '.planning', 'graph');
    fs.mkdirSync(graphDir, { recursive: true });
    const git = (...args) => require('child_process').execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    git('init', '-q', '-b', 'ticket/protected');
    git('commit', '-q', '--allow-empty', '-m', 'seed');
    const ticket = 'T-55-11';
    fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({ tickets: {
      [ticket]: { phase: 55, branch: 'ticket/protected', pr_base: 'main' },
    } }));
    const { bindEpic, createRunController } = require('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
    createRunController().beginEpic(bindEpic({ graphDir, phase: 55 }));
    let effects = 0;
    const boundary = boundaryModule.createDispatchBoundary({
      cwd: root,
      adapters: { codex: fakeAdapter({ onLaunch: () => { effects++; } }) },
      recorder: boundaryModule.createDurableRecorder(path.join(tmp, 'receipts')),
    });
    assert.throws(() => boundary.dispatch({ runtime: 'codex', role: 'executor' },
      { ticket, worktreePath: root }), { code: 'NATIVE_ADMISSION_REQUIRED' });
    assert.equal(effects, 0);
  } finally {
    os.userInfo = home;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function publishNativeFixture(graphDir, tickets, state, epoch, admissionEligibility, autoMerge = false, generation = 1) {
  const script = name => require('../../plugins/delivery-pipeline/scripts/' + name + '.cjs');
  const { candidateDigests, policyFingerprint } = script('epic-admission');
  const { createGraphRunStore } = script('run-store');
  const { candidateRevisions, publicationHead, digest, SCHEMA_VERSION } = script('wait-events');
  const { config } = script('pipeline-config').loadConfig(path.resolve(graphDir, '../..'));
  const ids = Object.keys(tickets);
  const active = new Set([{ identity: { phase: 55 }, membership: ids, owner: { epoch } }]);
  if (epoch !== null) tickets = script('phase-dependencies').projectPhaseDependencies(tickets, active).tickets;
  for (const id of ids) {
    const row = tickets[id];
    Object.assign(state[id], { dependency_epoch: epoch, dependency_mode: epoch === null ? 'legacy' : 'independent',
      dependency_digest: script('run-store').digest([row.branch, row.epic, row.repo ?? null, row.depends_on, row.primary_parent]) });
  }
  const schedule = { admission_policy: policyFingerprint(config), maxConcurrentAgents: config.max_concurrent_agents,
    autoMerge: autoMerge || config.auto_merge === 'epic' && config.integration_mode === 'epic-stacked' };
  if (admissionEligibility) schedule.admission_eligibility = admissionEligibility;
  const observation = { scheduling: schedule, tickets: Object.fromEntries(ids.map(id => [id, {
    status: state[id].status, pr: state[id].pr || null, head: state[id].head_sha || null,
  }])) };
  observation.admission = candidateRevisions(null, candidateDigests({ graphDir, tickets, state, observation, ids }));
  const board = JSON.stringify(state);
  const front = JSON.stringify({ actionable: {}, waiting: {} });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(graphDir, 'delivery-state.json'), board);
  fs.writeFileSync(path.join(graphDir, 'delivery-front.json'), front);
  fs.writeFileSync(path.join(graphDir, 'delivery-state-meta.json'), JSON.stringify({
    schema_version: SCHEMA_VERSION, generation, observed_at: at, generated_at: at,
    observation_generation: generation, observation_projection: observation,
    binding: { schema_version: SCHEMA_VERSION, state_digest: digest(board), front_digest: digest(front),
      observation_digest: digest(observation), observation_generation: generation },
  }));
  createGraphRunStore(graphDir).transact(facts => { facts.publication_head = publicationHead(graphDir); });
}

async function prepareNativeFixture(tmp, runtime, landing, {
  guardOnly = false, link = true, guardDuty = 'fix', multipleGuards = false, visibleGuardArchives = false, slots = 1,
  parentHead = 'ticket/renamed-parent', files = ['owned.txt'],
} = {}) {
  const script = name => require('../../plugins/delivery-pipeline/scripts/' + name + '.cjs');
  const root = path.join(tmp, 'project');
  const graphDir = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graphDir, { recursive: true });
  const prRepo = 'acme/native-fixture';
  const ticket = 'T-55-11';
  const parent = 'T-55-01';
  const carrier = 'T-55-02';
  const epicBranch = 'epic/55';
  const parentBranch = 'ticket/parent';
  const renamedParent = parentHead;
  const carrierBranch = 'ticket/carrier';
  const base = landing ? carrierBranch : renamedParent;
  const branch = 'ticket/successor';
  const worktrees = path.join(tmp, 'worktrees');
  const remote = path.join(tmp, 'origin.git');
  const offlineSsh = path.join(tmp, 'offline-ssh');
  fs.writeFileSync(offlineSsh, '#!/bin/sh\nexec git upload-pack "$T5511_ORIGIN"\n', { mode: 0o700 });
  const preload = path.join(tmp, 'authority-home.cjs');
  fs.writeFileSync(preload, "require('node:os').userInfo = () => ({ homedir: " + JSON.stringify(tmp) + ' });\n');
  const git = (...args) => require('child_process').execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('init', '--bare', '-q', remote);
  fs.writeFileSync(path.join(root, '.gitignore'), visibleGuardArchives ? '.planning/\n' : '.planning/\n.shipyard-*\n');
  fs.writeFileSync(path.join(root, 'owned.txt'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  const oid = git('rev-parse', 'HEAD');
  for (const name of [epicBranch, renamedParent, carrierBranch]) git('branch', name);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main', epicBranch, renamedParent, carrierBranch);
  git('remote', 'set-url', 'origin', 'git@github.com:' + prRepo + '.git');
  const planPath = path.join(root, '.planning', 'phases', '55-native-test', '55-11-PLAN.md');
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.mkdirSync(path.join(root, '.planning', 'architecture'));
  fs.writeFileSync(path.join(root, '.planning', 'architecture', 'ADR-014-native.md'), '# ADR-014\n\nHonor selected models and effort.\n');
  const planText = '# Successor\n\n## Context\nFollows ADR-014.\n\n## Acceptance criteria\n\n- Bind the approved base.\n\n## Verification commands\n\n- `node --version`\n';
  fs.writeFileSync(planPath, planText);
  const planSha256 = crypto.createHash('sha256').update(planText).digest('hex');
  const row = branch => ({ phase: '55', title: branch, branch, epic: epicBranch,
    pr_base: epicBranch, depends_on: [], files, plan: path.relative(root, planPath), repo: null,
    risk: 'low', human_checkpoint: false });
  const tickets = { [ticket]: { ...row(branch), primary_parent: parent, pr_base: parentBranch, depends_on: [parent] },
    [parent]: row(parentBranch), ...(landing || multipleGuards ? { [carrier]: row(carrierBranch) } : {}) };
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({ tickets }));
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
    pipeline: { integration_mode: 'epic-stacked', max_concurrent_agents: slots },
  }));
  const prState = (id, name, number) => ({
    status: 'pr-open', branch: tickets[id].branch, base: epicBranch, base_oid: oid,
    pr_base: epicBranch, pr_base_sha: oid, head_sha: oid, pr: number, pr_branch: name,
    matched_by: 'recorded', pr_binding: { ticket: id, repo: prRepo, number, branch: name },
    checks: { total: 1, failing: 1 }, ready: true,
  });
  const state = {
    [ticket]: { status: 'pending', branch, base, base_oid: oid, ready: true },
    [parent]: { ...prState(parent, renamedParent, 31),
      ...(multipleGuards ? { checks: { total: 1, passing: 1 }, epic: epicBranch, merge_scope: 'stacked' } : {}),
      ...(guardDuty === 'merge' ? { checks: { total: 1, failing: 0, pending: 0 }, merge_scope: 'stacked',
        integration_branch: 'main', epic: epicBranch, review_decision: 'APPROVED' } : {}),
      ...(landing ? { status: 'merged', merged_into: carrierBranch, merge_sha: oid } : {}) },
    ...(landing || multipleGuards ? { [carrier]: prState(carrier, carrierBranch, 32) } : {}),
  };
  const { bindEpic, createRunController } = script('run-controller');
  const controller = createRunController({ leaseTtlMs: 120000 });
  const { binding } = controller.beginEpic(bindEpic({ graphDir, phase: 55 }));
  const verified = landing && controller.updateEpic(binding, cp => {
    cp.handoff[parent] = {
      status: 'verified', outcome: 'external', repository: prRepo, epic: epicBranch,
      parent: { ticket: parent, number: 31, branch: renamedParent, headOid: oid },
      intentId: 'external-merge', landingOid: oid, targetOid: oid,
      target: carrierBranch, targetRef: 'refs/remotes/origin/' + carrierBranch,
      children: { [ticket]: { status: 'absent' } }, childBases: { [ticket]: carrierBranch },
    };
  });
  const admissionEligibility = verified
    ? { [ticket]: { parked: false, handoff: script('run-store').digest(verified.checkpoint.handoff[parent]) } }
    : undefined;
  publishNativeFixture(graphDir, tickets, state, binding.epoch, admissionEligibility, multipleGuards);
  script('lock').transitionGitGuard(root, facts => ({
    ...facts, intakeClosed: true, inventoryComplete: true, processes: [],
  }));
  const prChanges = new Map();
  const live = number => ({ number, state: 'OPEN', headRefName: number === 31 ? renamedParent : carrierBranch,
    headRefOid: oid, baseRefName: epicBranch, baseRefOid: oid, isCrossRepository: false, ...prChanges.get(number) });
  const gh = path.join(tmp, 'gh');
  fs.writeFileSync(gh, [
    '#!/bin/sh',
    'case "$3" in',
    `31) printf '%s' '${JSON.stringify(live(31))}' ;;`,
    `*) printf '%s' '${JSON.stringify(live(32))}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o700 });
  const env = {
    ...process.env, PATH: tmp + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
    GIT_SSH_COMMAND: offlineSsh, GIT_SSH_VARIANT: 'ssh', T5511_ORIGIN: remote, SHIPYARD_WORKTREE_ROOT: worktrees,
    SHIPYARD_GRAPH_DIR: graphDir, SHIPYARD_EPIC_BINDING: JSON.stringify(binding),
    SHIPYARD_RUNTIME: runtime,
    SHIPYARD_CAPACITY_STORE: path.join(tmp, 'capacity'), SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test',
    SHIPYARD_CAPACITY_PROVIDER: runtime === 'codex' ? 'openai' : 'anthropic',
  };
  if (runtime === 'claude') {
    delete env.CODEX_SANDBOX;
    delete env.CODEX_SANDBOX_NETWORK_DISABLED;
  }
  const settings = { env, observePr: (_slug, number) => live(number) };
  const admission = script('epic-admission');
  if (guardOnly) {
    const prWorktree = path.join(worktrees, parent);
    git('worktree', 'add', '-q', prWorktree, renamedParent);
    const openGuard = (anchor = parent) => {
      env.SHIPYARD_EPIC_BINDING = JSON.stringify(binding);
      try {
        const request = { graphDir, runtime, ticket: anchor, dispatchId: 'dd-' + crypto.randomUUID() };
        const guard = admission.guardAttempt(request, settings).guard;
        admission.advanceDispatch({ ...request, guard }, settings);
        admission.advanceDispatch({ ...request, guard, pid: process.pid }, settings);
        env.SHIPYARD_EPIC_ATTEMPT = guard;
        return guard;
      } finally { delete env.SHIPYARD_EPIC_BINDING; }
    };
    const guard = openGuard();
    const updatePr = (number, change, board) => {
      prChanges.set(number, change);
      if (board) {
        Object.assign(state[number === 31 ? parent : carrier], board);
        publishNativeFixture(graphDir, tickets, state, binding.epoch, admissionEligibility, multipleGuards);
      }
    };
    return { script, guard, root, graphDir, settings, ticket: parent, second: carrier, oid, live, binding, prWorktree, openGuard, updatePr };
  }
  const claim = admission.trackerChallenge({ graphDir, ticket, stage: 'claim' }, settings).claim;
  const request = { graphDir, ticket, claim, runtime };
  const prepared = await admission.prepare(request, { ...settings, ensureDependencies() {} });
  assert.equal(prepared.base.base, base);
  assert.equal(prepared.base.proof.kind, landing ? 'stack-landing' : 'open-parent');
  admission.trackerChallenge({ ...request, stage: 'setup' }, settings);
  admission.confirmSetup(request, settings);
  admission.trackerChallenge({ ...request, stage: 'native' }, settings);
  const dispatch = { ...request, dispatchId: 'dd-' + crypto.randomUUID() };
  admission.advanceDispatch(dispatch, settings);
  if (link) admission.advanceDispatch({ ...dispatch, pid: process.pid }, settings);
  delete env.SHIPYARD_EPIC_BINDING;
  env.SHIPYARD_EPIC_ATTEMPT = claim;
  const inheritedGraph = path.join(tmp, 'inherited', '.planning', 'graph');
  fs.mkdirSync(inheritedGraph, { recursive: true });
  fs.writeFileSync(path.join(inheritedGraph, 'tickets.json'), JSON.stringify({ tickets: {
    [ticket]: { ...tickets[ticket], branch: 'ticket/inherited-graph-branch' },
  } }));
  env.SHIPYARD_GRAPH_DIR = inheritedGraph;
  assert.equal(fs.existsSync(path.join(prepared.worktree, '.planning')), false);
  return { ...prepared, ticket, root, row: tickets[ticket], branch, base, oid, planPath, planText,
    planSha256, script, settings, inheritedGraph, binding, dispatch };
}

// @invariant: synchronous native fixtures starve timers, so they start only after earlier async cases settle.
let fixtureQueue = Promise.allSettled(earlierOutcomes);
const nativeFixtureTest = (name, body) => test(name, () => {
  fixtureQueue = fixtureQueue.catch(() => {}).then(body);
  return fixtureQueue;
});

nativeFixtureTest('epic claim launches both native delivery hosts once from each verified base', async () => {
  for (const runtime of ['codex', 'claude']) {
    for (const landing of [false, true]) {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-native-proof-')));
        const { userInfo, homedir } = os;
        os.userInfo = () => ({ homedir: tmp });
        os.homedir = () => tmp;
        const signer = require('../../plugins/delivery-pipeline/scripts/commit-signer.cjs');
        const fingerprint = signer.signerFingerprint;
        signer.signerFingerprint = () => 'A'.repeat(40);
        try {
          const f = await prepareNativeFixture(tmp, runtime, landing);
          const storageRoot = path.join(tmp, 'host');
          const recorder = boundaryModule.createDurableRecorder(path.join(storageRoot, 'receipts'));
          const file = path.join(tmp, 'launch.json');
          const delivery = f.script('deliver-dispatch');
          const scope = { run_id: f.claim, ticket: f.ticket, worktree: f.worktree, phase: 55, runtime };
          const status = { id: f.ticket, status: 'blocked', summary: 'Offline native result', blocking_count: 1 };
          let actualEffects = 0;
          const nativeEffect = boundaryModule.epicNativeSpawn(runtime, () => { actualEffects++; return {}; });
          const execute = () => nativeEffect('offline-native', runtime === 'codex'
            ? ['--ignore-user-config', 'default_permissions="shipyard-runtime"', 'permissions.shipyard-runtime.filesystem={}']
            : ['--strict-mcp-config', '--settings', JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true,
              filesystem: { denyRead: [], denyWrite: [] } }, permissions: { deny: [] } }), '--tools', 'Read', '--allowedTools', 'Read'],
          { cwd: f.worktree, env: {} });
          let run;
          const options = { ...f.settings, graphDir: f.inheritedGraph, storageRoot, recorder,
            verificationAllowList: [{ argv: ['node', '--version'], profile: 'host' }],
            probe: { status: 'available' }, preflightStderr: { write() {} } };
          if (runtime === 'codex') {
            const request = delivery.buildCodexExecutorRequest({ id: f.ticket, row: f.row,
              worktreePath: f.worktree, planSha256: f.planSha256, attempt: f.claim });
            fs.writeFileSync(file, JSON.stringify(request));
            const host = { scope: { ...scope, provider: 'openai' }, recorder, capabilities: {
              supportedModels: ['gpt-6.1-sol', 'gpt-6-luna'], supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            },
              launch(selection, context) {
                execute();
                context.onCompleted({ launch_id: 'codex-offline', last_agent_message: JSON.stringify(status) });
                return { launch_id: 'codex-offline', applied_model: selection.model, observed_model: selection.model,
                  applied_effort: selection.reasoning_effort, observed_effort: selection.reasoning_effort };
              },
            };
            run = () => f.script('codex-delivery-host').runCli(['--args-file', file], { write() {} }, { ...options, host });
          } else {
            const packet = delivery.buildExecutorPacket({ worktreePath: f.worktree, row: f.row, id: f.ticket,
              planPath: f.planPath, planSha256: f.planSha256, planInWorktree: false, sourceRevision: f.oid, planText: f.planText });
            const request = delivery.buildClaudeExecutorRequest({ id: f.ticket, row: { ...f.row, pr_base: f.base },
              worktreePath: f.worktree, planPath: f.planPath, planSha256: f.planSha256,
              packet, projectRoot: f.root, attempt: f.claim,
              resolve: input => policy.resolveDispatch({ runtime: input.runtime, role: input.role, signals: input.signals }) });
            fs.writeFileSync(file, JSON.stringify(request));
            const evidence = new WeakMap();
            const { transcriptEvidence } = require('./claude-test-evidence.cjs');
            run = () => f.script('claude-delivery-host').runClaudeDeliveryCli(
              ['--workflow', 'executors', '--request-file', file], { write() {} }, { ...options, preflightEnv: f.settings.env,
                createRuntimeHost(runtimeOptions) {
                  return { ...runtimeOptions, recorder, capabilities: {
                    supportedModels: Object.values(f.script('claude-dispatch-adapter').CLAUDE_MODEL_ALIASES),
                    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], observedModel: true, observedEffort: true,
                  },
                    agent(_prompt, selected) {
                      execute();
                      const result = { ...status };
                      evidence.set(result, transcriptEvidence({ launch_id: 'claude-offline', applied_model: selected.model,
                        observed_model: selected.model, applied_effort: selected.effort, observed_effort: selected.effort }));
                      return result;
                    },
                    applicationEvidence: ({ result }) => evidence.get(result),
                  };
                },
              });
          }
          const originalPr = f.settings.observePr;
          options.now = () => Date.now() + 35000;
          await assert.rejects(run, { code: 'TRACKER_REQUIRED' });
          delete options.now;
          options.observePr = (...args) => ({ ...originalPr(...args), headRefOid: 'a'.repeat(40) });
          await assert.rejects(run, { code: 'BASE_PROOF_REQUIRED' });
          assert.equal(actualEffects, 0);
          options.observePr = originalPr;
          const attempts = await Promise.allSettled([run(), run()]);
          assert.equal(actualEffects, 1, JSON.stringify(attempts.map(item => item.reason?.stack || item.value)));
          assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
          const id = 'dispatch-' + f.claim.slice('successor-'.length);
          const native = recorder.getVerifiedRecord(id);
          assert.equal(native.epic.attempt, f.claim);
          assert.equal(native.epic.capacity_id, f.claim);
          assert.equal(native.epic.graph_dir, f.graph_dir);
          assert.deepEqual(recorder.getReservation(id).epic, native.epic);
          assert.equal(f.script('run-store').createGraphRunStore(f.graph_dir).read().epics[
            f.script('run-store').epicKey({ ...native.epic, repository: gitCommon(f.root), phase: 55 })
          ]?.checkpoint.recovery.admission.attempts[f.claim]?.status, 'native');
        } catch (error) {
          throw new Error(runtime + (landing ? ' verified landing carrier: ' : ' verified renamed parent: ') + error.stack);
        } finally {
          signer.signerFingerprint = fingerprint;
          os.userInfo = userInfo;
          os.homedir = homedir;
          fs.rmSync(tmp, { recursive: true, force: true });
        }
    }
  }
});

function gitCommon(root) {
  return require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs').repositoryIdentity(root);
}

nativeFixtureTest('epic ineligible guard duty settles without submitting and a later exact guard can run', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-guard-refusal-')));
  const family = { userInfo: os.userInfo, homedir: os.homedir };
  os.userInfo = () => ({ homedir: tmp });
  os.homedir = () => tmp;
  try {
    const runtime = 'codex';
    const role = 'pr-sentinel';
    const f = await prepareNativeFixture(tmp, runtime, false, { guardOnly: true, guardDuty: 'merge' });
    const admission = f.script('epic-admission');
    const recorder = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
    const host = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
    const { createGraphRunStore, epicKey, digest } = f.script('run-store');
    const graph = createGraphRunStore(f.graphDir);
    const attempts = () => graph.read().epics[epicKey(f.binding)].checkpoint.recovery.admission.attempts;
    const capacity = f.script('capacity-lease').createCapacityCoordinator({ storeDir: f.settings.env.SHIPYARD_CAPACITY_STORE,
      projectId: f.graphDir, provider: 'openai', accountScope: 'test', max: 1 });
    const consume = env => boundaryModule.consumeEpicAdmission({ graphDir: f.graphDir, ticket: f.ticket,
      worktree: f.root, runtime, role }, { ...f.settings, env });
    const run = async (epic, duty, execGuardCommand) => {
      await boundaryModule.withEpicAdmission(epic, () => host.dispatch({ runtime, role },
        { ticket: f.ticket, worktreePath: f.root }));
      const result = await boundaryModule.applyGuardRequests(epic, [{ ticket: f.ticket, duty }],
        { ...f.settings, execGuardCommand });
      epic.complete(result, result.pending_duties);
      return result;
    };
    const epic = consume(f.settings.env);
    assert.equal(epic.checked.members[0].duty, 'merge');
    const blocked = await run(epic, 'ci-fix', () => assert.fail('an ineligible request cannot invoke the guard helper'));
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.refused[0].reason, /outside the current scoped duty/);
    assert.deepEqual(blocked.pending_duties, []);
    assert.deepEqual(Object.keys(attempts()), [f.guard]);
    assert.equal(attempts()[f.guard].status, 'settled');
    assert.deepEqual(Object.keys(attempts()[f.guard].native_dispatch.mutations || {}), []);
    assert.equal(attempts()[f.guard].native_dispatch.result_digest, digest(blocked));
    assert.equal(capacity.snapshot().in_flight, 0);
    const env = { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding), SHIPYARD_EPIC_ATTEMPT: undefined };
    const request = { graphDir: f.graphDir, runtime, ticket: f.ticket, dispatchId: 'dd-' + crypto.randomUUID() };
    const settings = { ...f.settings, env };
    const sibling = f.script('capacity-lease').createCapacityCoordinator({ storeDir: env.SHIPYARD_CAPACITY_STORE,
      projectId: 'sibling-epic', provider: 'openai', accountScope: 'test', max: 1 });
    const slot = { attempt: 'sibling-slot', fingerprint: 'sibling-capacity', role: 'executor' };
    assert.equal(sibling.reserveAttempt(slot).created, true);
    assert.throws(() => admission.guardAttempt(request, settings), { code: 'CAPACITY_HELD' });
    assert.equal(sibling.releaseAttempt(slot.attempt, slot.fingerprint).released, true);
    const { guard } = admission.guardAttempt(request, settings);
    admission.advanceDispatch({ ...request, guard }, settings);
    admission.advanceDispatch({ ...request, guard, pid: process.pid }, settings);
    let commands = 0;
    const allowed = await run(consume({ ...env, SHIPYARD_EPIC_ATTEMPT: guard }), 'merge', (_node, args) => {
      commands++;
      assert.equal(args[args.indexOf('--guard') + 1], guard);
      assert.equal(args[args.indexOf('--action') + 1], 'merge');
      return JSON.stringify({ merged: true });
    });
    assert.equal(allowed.outcome, 'clear');
    assert.equal(commands, 1);
    assert.equal(attempts()[guard].status, 'settled');
    assert.equal(capacity.snapshot().in_flight, 0);
  } finally {
    Object.assign(os, family);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function crashAfterSharedSettlement(f, guard, duty, target, key) {
  const home = os.userInfo().homedir;
  const effects = path.join(home, '.local', 'state', 'shipyard', 'delivery-effects');
  const result = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const [scripts, home, effects, reference, guard, duty, target, key] = process.argv.slice(1);
    os.userInfo = () => ({ homedir: home });
    const { createRunController } = require(path.join(scripts, 'run-controller.cjs'));
    const boundary = require(path.join(scripts, 'dispatch-boundary.cjs'));
    const { createGraphRunStore, epicKey } = require(path.join(scripts, 'run-store.cjs'));
    const binding = JSON.parse(reference);
    const store = createGraphRunStore(binding.graph_dir);
    const attempt = id => store.read().epics[epicKey(binding)].checkpoint.recovery.admission.attempts[id];
    const controller = createRunController({ observeEffect({ claim }) {
      const observed = claim.intent_id === guard ? boundary.observeStoppedGuardCi(attempt(guard), binding.graph_dir, binding)
        : boundary.observeNativeDisposition(attempt(duty), binding.graph_dir);
      if (!observed?.quiescent || observed.attempt !== claim.intent_id) throw new Error('fixture lacks a verified disposition');
      const evidence = { receipt_digest: observed.receipt_digest };
      if (observed.recovered_guard) evidence.recovery_digest = observed.recovered_guard.result_digest;
      return { owner_quiescent: true, disposition: observed.disposition, evidence };
    } });
    const owner = controller.attachEpic(binding.graph_dir, reference);
    if (target === guard) controller.settleEffect(owner, duty);
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      rename(source, destination);
      if (destination === path.join(effects, 'effects.json')
          && JSON.parse(fs.readFileSync(destination, 'utf8')).intents[key]?.status === 'settled') {
        process.kill(process.pid, 'SIGKILL');
      }
    };
    controller.settleEffect(owner, target);
  `, path.dirname(require.resolve('../../plugins/delivery-pipeline/scripts/run-controller.cjs')),
  home, effects, JSON.stringify(f.binding), guard, duty, target, key], { cwd: f.root, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.throws(() => process.kill(result.pid, 0), { code: 'ESRCH' });
  const locks = [path.join(effects, 'repository-effects.lock'), path.join(f.graphDir, 'runs', '.locks', 'runs.lock')];
  for (const lock of locks) {
    const file = path.join(lock, 'owner.json');
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(owner.pid, result.pid);
    fs.writeFileSync(file, JSON.stringify({ ...owner, at: '2000-01-01T00:00:00.000Z' }));
  }
}

async function assertProtectedGuardRollback(f, { pending, childPid, guardReceipt, split }) {
  const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey, digest } = f.script('run-store');
  const graph = createGraphRunStore(f.graphDir);
  const shared = createRepositoryEffectStore();
  const record = () => graph.read().epics[epicKey(f.binding)];
  const guardKey = intentKey(f.binding, f.guard);
  const dutyKey = intentKey(f.binding, pending.duty);
  const configuredStore = f.settings.env.SHIPYARD_CAPACITY_STORE;
  const capacity = f.script('capacity-lease').createCapacityCoordinator({ storeDir: configuredStore,
    projectId: f.graphDir, provider: 'openai', accountScope: 'test', max: 2 });
  const unrelated = { attempt: 'unrelated-capacity', fingerprint: 'unrelated-fingerprint', role: 'executor' };
  const child = record().checkpoint.recovery.admission.attempts[pending.duty];
  assert.equal(child.status, 'native');
  assert.equal(child.native_dispatch.spawn_started, undefined);
  assert.equal(child.native_dispatch.host_pid, childPid);
  assert.equal(capacity.hasAttempt(pending.duty, child.fingerprint).reserved, true);
  assert.equal(capacity.reserveAttempt(unrelated).created, true);
  for (const journal of [record().checkpoint.intents, shared.read().intents]) {
    assert.ok(Object.keys(journal).indexOf(guardKey) < Object.keys(journal).indexOf(dutyKey));
    assert.equal(journal[guardKey].status, 'linked');
    assert.equal(journal[dutyKey].status, 'linked');
  }
  if (split) {
    const id = split === 'guard' ? f.guard : pending.duty;
    const key = intentKey(f.binding, id);
    crashAfterSharedSettlement(f, f.guard, pending.duty, id, key);
    assert.equal(shared.read().intents[key].status, 'settled');
    assert.equal(record().checkpoint.intents[key].status, 'linked');
    assert.equal(capacity.hasAttempt(pending.duty, child.fingerprint).reserved, true);
  }

  execFileSync('git', ['-C', f.root, 'config', 'protocol.allow', 'never']);
  const read = name => JSON.parse(fs.readFileSync(path.join(f.graphDir, name)));
  const tickets = read('tickets.json').tickets;
  const live = f.live(31);
  const repo = { full_name: 'acme/native-fixture' };
  const pr = { number: live.number, state: 'open',
    head: { ref: live.headRefName, sha: live.headRefOid, repo },
    base: { ref: live.baseRefName, sha: live.baseRefOid, repo } };
  let generation = 1;
  const restart = f.script('epic-restart').createRestart({ graphDir: f.graphDir, phase: 55, ownerPid: process.pid,
    fixtureIO: { async step(script, args) {
      if (script === 'base-merge.cjs') {
        assert.deepEqual(args, ['--publish-capabilities']);
        return { stages: ['pre-pr-merge', 'pre-pr-reconcile'] };
      }
      if (script === 'gh') {
        const head = new URLSearchParams(args.at(-1).split('?')[1]).get('head');
        assert.equal(args.at(-1).split('?')[0], 'repos/acme/native-fixture/pulls');
        assert.ok(['acme:' + live.headRefName, 'acme:' + tickets[pending.ticket].branch].includes(head));
        return [head === 'acme:' + live.headRefName ? [pr] : []];
      }
      if (script === 'git') {
        assert.deepEqual(args, ['ls-remote', '--exit-code', '--refs', 'origin', 'refs/heads/' + live.baseRefName]);
        return true;
      }
      assert.equal(script, 'state-sync.cjs');
      assert.deepEqual(args, ['--graph', f.graphDir]);
      publishNativeFixture(f.graphDir, tickets, read('delivery-state.json'), null, undefined, false, ++generation);
    } } });
  const now = Date.now();
  const proof = {
    approval: { kind: 'fixture', identity: restart.status().identity, approved_at: now,
      approved_by: 'fixture operator', abort_by: 'fixture operator', reference: 'interrupted native CI duty' },
    deadline_at: now + 60_000, grace_ms: 1000,
  };
  const drained = restart.request('rollback', proof);
  const guard = f.script('lock').gitGuardStatus(f.root);
  const inventory = () => ({ ...proof, transition: drained.restart.id,
    epic: { intake_closed: true, complete: true, observed_at: Date.now(),
      processes: [{ pid: childPid, pgid: childPid }], prior_epoch: drained.restart.prior_owner.epoch,
      prior_lease: drained.restart.prior_owner.lease_id },
    repositories: [{ checkout: f.root, common: guard.common, generation: guard.generation,
      legacy_lock: guard.lock?.identity ?? null, worktrees: [f.root, f.prWorktree],
      intake_closed: true, complete: true, observed_at: Date.now(), processes: [] }] });

  const held = await restart.reconcile(inventory());
  assert.equal(held.restart.holds[0]?.code, 'RESTART_CAPACITY', JSON.stringify(held.restart.holds));
  assert.equal(record().checkpoint.recovery.admission.attempts[pending.duty].status, 'native');
  const childSettlement = { disposition: 'not_applied', evidence: { receipt_digest: digest(child) } };
  const guardReceiptDigest = digest(guardReceipt);
  const guardSettlement = { disposition: 'applied', evidence: { receipt_digest: guardReceiptDigest,
    recovery_digest: digest({ receipt_digest: guardReceiptDigest, released: { [pending.duty]: digest(childSettlement) } }) } };
  const assertSettlements = () => {
    for (const journal of [record().checkpoint.intents, shared.read().intents]) {
      assert.deepEqual(journal[dutyKey].settlement, childSettlement);
      assert.deepEqual(journal[guardKey].settlement, guardSettlement);
    }
  };
  assertSettlements();
  assert.equal(capacity.hasAttempt(pending.duty, child.fingerprint).reserved, true);
  const evidence = { ...inventory(), capacity: { openai: { account: 'test', store: configuredStore } } };
  const reconciled = await restart.reconcile(evidence);
  assert.deepEqual(reconciled.restart.holds, []);
  assert.equal(reconciled.restart.stage, 'publishing');
  const complete = restart.complete(evidence);
  assert.equal(complete.restart.stage, 'complete');
  assert.equal(complete.mode, 'legacy');
  assert.equal((await restart.reconcile(evidence)).restart.id, complete.restart.id);
  assertSettlements();
  const attempts = record().checkpoint.recovery.admission.attempts;
  assert.equal(attempts[pending.duty].status, 'settled');
  assert.equal(attempts[f.guard].status, 'settled');
  assert.equal(capacity.hasAttempt(pending.duty, child.fingerprint).reserved, false);
  assert.equal(capacity.hasAttempt(unrelated.attempt, unrelated.fingerprint).reserved, true);
}

async function exerciseGuardFixture(cases) {
  for (const [runtime, preflight, split] of cases) {
    const tmp = preflight === 'protected-rollback'
      ? fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'shipyard-epic-restart-'))
      : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-guard-proof-')));
    const family = { userInfo: os.userInfo, homedir: os.homedir };
    os.userInfo = () => ({ homedir: tmp });
    os.homedir = () => tmp;
    try {
      const f = await prepareNativeFixture(tmp, runtime, false, { guardOnly: true });
      const dispatchId = 'dispatch-' + f.guard.slice('guard-'.length);
      const storageRoot = path.join(tmp, 'host');
      const recorder = boundaryModule.createDurableRecorder(path.join(storageRoot, 'receipts'));
      const requested = { requested_duties: [{ ticket: f.ticket, duty: 'ci-fix' }] };
      let actualEffects = 0;
      const options = { ...f.settings, graphDir: f.graphDir, storageRoot };
      let result;
      if (runtime === 'codex') {
        const role = 'pr-sentinel';
        const selection = policy.resolveDispatch({ runtime, role, signals: {} });
        const agentDir = path.join(tmp, 'agents');
        writeStaticAgent(agentDir, selection, 'read-only');
        const scope = { run_id: f.guard, worktree: f.root, ticket: f.ticket, phase: 55, runtime, provider: 'openai' };
        const host = { scope, recorder, capabilities: {
          supportedModels: ['gpt-6.1-sol', 'gpt-6-luna'], supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        }, launchStatic(applied, context) {
          actualEffects++;
          context.onCompleted({ launch_id: 'codex-guard-offline', last_agent_message: JSON.stringify(requested) });
          return { launch_id: 'codex-guard-offline', applied_model: applied.model,
            applied_effort: applied.reasoning_effort, observed_model: applied.model,
            observed_effort: applied.reasoning_effort, agent_file_digest: applied.agent_file_digest };
        } };
        const argsFile = path.join(tmp, 'guard.json');
        fs.writeFileSync(argsFile, JSON.stringify({ scope, role, context: { prompt: 'Guard the verified PR' } }));
        result = await f.script('codex-delivery-host').runCli(['--args-file', argsFile], { write() {} },
          { ...options, host, agentDir, recorder, probe: { status: 'available' } });
      } else {
        const roleHost = f.script('claude-role-host');
        const argsFile = path.join(tmp, 'guard.json');
        fs.writeFileSync(argsFile, JSON.stringify({ schema: roleHost.REQUEST_SCHEMA,
          role: 'pr-sentinel', worktree: f.root, phase: '55' }));
        result = await roleHost.runClaudeRoleCli(['--args-file', argsFile], { write() {} }, {
          ...options, preflightEnv: f.settings.env, probe: { status: 'available' },
          getPullRequest: ({ pr }) => ({ ...f.live(pr), isDraft: false }),
          defaultBranch: 'main',
          preflightRound() { throw new Error('an installed guard must use its already verified round'); },
          listPullRequests() { throw new Error('an installed guard must not enumerate its phase'); },
          createRuntimeHost(runtimeOptions) {
            let evidence;
            return { ...runtimeOptions, scope: { worktree: f.root }, recorder, capabilities: {
              supportedModels: Object.values(f.script('claude-dispatch-adapter').CLAUDE_MODEL_ALIASES),
              supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], observedModel: true, observedEffort: true,
            }, agent(_prompt, applied) {
              actualEffects++;
              evidence = require('./claude-test-evidence.cjs').transcriptEvidence({ launch_id: 'claude-guard-offline',
                applied_model: applied.model, observed_model: applied.model,
                applied_effort: applied.effort, observed_effort: applied.effort });
              return { output: requested };
            }, applicationEvidence: () => evidence };
          },
        });
        assert.deepEqual(result.round.tickets, [f.ticket]);
      }
      assert.equal(actualEffects, 1);
      assert.equal(recorder.getVerifiedRecord(dispatchId).epic.attempt, f.guard);
      assert.equal(result.result.performed[0].status, 'handed-back');
      const [pending] = result.result.pending_duties;
      assert.equal(pending.ticket, f.ticket);
      assert.equal(pending.action, 'ci-fix');
      const capacity = f.script('capacity-lease').createCapacityCoordinator({ storeDir: f.settings.env.SHIPYARD_CAPACITY_STORE,
        projectId: f.graphDir, provider: f.settings.env.SHIPYARD_CAPACITY_PROVIDER, accountScope: 'test', max: 1 });
      assert.equal(capacity.snapshot().in_flight, 0);
      const board = f.script('run-store').createGraphRunStore(f.graphDir).read();
      const epic = board.epics[f.script('run-store').epicKey(f.binding)];
      assert.equal(epic.checkpoint.recovery.admission.attempts[pending.duty].parent, f.guard);
      const env = { ...f.settings.env, SHIPYARD_EPIC_ATTEMPT: undefined, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) };
      const fixer = boundaryModule.consumeEpicAdmission({ graphDir: f.graphDir, ticket: f.ticket,
        worktree: f.prWorktree, runtime, role: 'ci-fix', duty: pending.duty }, { ...f.settings, env });
      if (preflight) {
        const live = f.live(31);
        const result = { status: 'base_refresh', ci_outcome: { outcome: 'base_refresh',
          base: live.baseRefName, base_head: live.baseRefOid, head: live.headRefOid,
          pr: live.number, repo: 'acme/native-fixture' } };
        const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey } = f.script('run-store');
        const graph = createGraphRunStore(f.graphDir);
        if (preflight === 'success') {
          fixer.beginCiPreflight();
          assert.throws(() => fixer.completeCiPreflight({ ...result,
            ci_outcome: { ...result.ci_outcome, head: 'f'.repeat(40) } }), { code: 'RECONCILE_REQUIRED' });
          fixer.completeCiPreflight(result);
        } else {
          const authorityModule = require.resolve('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
          const request = { graphDir: f.graphDir, ticket: f.ticket, worktree: f.prWorktree,
            runtime, role: 'ci-fix', duty: pending.duty };
          const runner = spawnSync(process.execPath, ['-e', `
            const boundary = require(process.argv[1]);
            const request = JSON.parse(process.argv[2]);
            const authority = boundary.consumeEpicAdmission(request);
            authority.beginCiPreflight();
            if (process.argv[3]) {
              authority.start(boundary.createDurableRecorder(process.argv[3]),
                { runtime: request.runtime, role: request.role, dispatch_id: authority.dispatchId },
                { worktreePath: request.worktree, ticket: request.ticket });
            }
            process.kill(process.pid, 'SIGKILL');
          `, authorityModule, JSON.stringify(request), preflight === 'protected-rollback' ? path.join(storageRoot, 'ci-receipts') : ''],
          { cwd: f.prWorktree, env, detached: preflight === 'protected-rollback', timeout: 10000, encoding: 'utf8' });
          assert.equal(runner.signal, 'SIGKILL', runner.stderr);
          graph.transact(state => {
            const epic = state.epics[epicKey(f.binding)];
            if (preflight === 'protected-rollback') epic.owner.pid = runner.pid;
            const attempted = epic.checkpoint.recovery.admission.attempts;
            assert.equal(attempted[pending.duty].ci_preflight_pid, runner.pid);
            const guard = attempted[f.guard];
            guard.native_dispatch.host_pid = runner.pid;
            if (preflight === 'protected-rollback') guard.native_dispatch.host_group = runner.pid;
            guard.detached_pid = runner.pid;
            if (['interrupted-parent', 'rollback-proof', 'protected-rollback'].includes(preflight)) {
              guard.status = 'native';
              guard.native_dispatch.spawn_started = true;
              guard.native_dispatch.child_pid = runner.pid;
              guard.native_dispatch.host_group = runner.pid;
              delete guard.native_dispatch.receipt_digest;
              delete guard.native_dispatch.result_digest;
              delete guard.native_dispatch.quiescent;
              delete guard.native_dispatch.pending_duties;
              guard.native_dispatch.mutations = { ...guard.native_dispatch.mutations, ['native-' + pending.duty]: {
                state: 'starting', group: runner.pid,
                subject: { ticket: f.ticket, pr: live.number, head: live.headRefOid, base: live.baseRefOid },
              } };
            }
          });
          if (preflight === 'protected-rollback') {
            await assertProtectedGuardRollback(f, { pending, childPid: runner.pid, guardReceipt: recorder.getVerifiedRecord(dispatchId), split });
            continue;
          }
          const recoveryOptions = { ...f.settings, env };
          const attempts = () => graph.read().epics[epicKey(f.binding)].checkpoint.recovery.admission.attempts;
          if (preflight === 'rollback-proof') {
            assert.equal(boundaryModule.observeStoppedGuardCi(attempts()[f.guard], f.graphDir, f.binding, recoveryOptions), null);
            const admitted = structuredClone(attempts()[pending.duty]);
            boundaryModule.reconcileEpicNative({ graphDir: f.graphDir, attempt: pending.duty }, recoveryOptions);
            const settled = structuredClone(attempts()[pending.duty]);
            graph.transact(state => {
              state.epics[epicKey(f.binding)].checkpoint.recovery.admission.attempts[pending.duty] = admitted;
            });
            assert.notEqual(attempts()[pending.duty].status, 'settled');
            const before = graph.read();
            const observed = boundaryModule.observeStoppedGuardCi(attempts()[f.guard], f.graphDir, f.binding, recoveryOptions);
            assert.equal(observed?.disposition, 'applied');
            assert.equal(observed.recovered_guard.mutations['native-' + pending.duty].evidence.disposition, 'not_applied');
            assert.deepEqual(graph.read(), before);
            graph.transact(state => {
              state.epics[epicKey(f.binding)].checkpoint.recovery.admission.attempts[pending.duty] = settled;
            });
          } else if (preflight === 'interrupted-capacity') {
            boundaryModule.reconcileEpicNative({ graphDir: f.graphDir, attempt: pending.duty }, recoveryOptions);
            const duty = attempts()[pending.duty];
            assert.equal(duty.status, 'settled');
            graph.transact(state => {
              state.epics[epicKey(f.binding)].checkpoint.recovery.admission.attempts[pending.duty].runtime = 'codex';
            });
            assert.equal(capacity.reserveAttempt({ attempt: pending.duty, fingerprint: duty.fingerprint, role: 'ci-fix' }).admitted, true);
            assert.equal(capacity.snapshot().in_flight, 1);
          }
          const recovered = boundaryModule.reconcileEpicNative({ graphDir: f.graphDir, attempt: f.guard }, recoveryOptions);
          assert.equal(recovered.status, 'settled');
        }
        const record = graph.read().epics[epicKey(f.binding)];
        const duty = record.checkpoint.recovery.admission.attempts[pending.duty];
        assert.equal(duty.status, 'settled');
        assert.equal(duty.native_dispatch, undefined);
        const key = intentKey(f.binding, pending.duty);
        const effect = record.checkpoint.intents[key];
        assert.equal(effect.settlement.disposition, 'not_applied');
        assert.deepEqual(createRepositoryEffectStore().read().intents[key], effect);
        const guard = record.checkpoint.recovery.admission.attempts[f.guard];
        assert.equal(guard.status, 'settled');
        if (['interrupted-parent', 'rollback-proof'].includes(preflight)) {
          assert.equal(guard.native_dispatch.quiescent, true);
          const stage = guard.native_dispatch.mutations['native-' + pending.duty];
          assert.equal(stage.state, 'observed');
          assert.equal(stage.evidence.disposition, 'not_applied');
          assert.equal(stage.evidence.duty, pending.duty);
        }
        assert.equal(capacity.snapshot().in_flight, 0);
        continue;
      }
      let nestedEffects = 0;
      const roleBoundary = boundaryModule.createDispatchBoundary({ recorder,
        adapters: { [runtime]: fakeAdapter({ onLaunch() { nestedEffects++; } }) } });
      const fixed = await boundaryModule.withEpicAdmission(fixer, () => roleBoundary.dispatch({
        runtime, role: 'ci-fix', signals: { signatureState: 'first' },
      }, { ticket: f.ticket, worktreePath: f.prWorktree }));
      assert.equal(nestedEffects, 1);
      assert.equal(fixed.epic.capacity_id, pending.duty);
      fixer.complete({ status: 'no-op' });
      assert.equal(capacity.snapshot().in_flight, 0);
    } catch (error) {
      throw new Error(runtime + ' guard: ' + error.stack);
    } finally {
      Object.assign(os, family);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

nativeFixtureTest('epic guard admits existing PRs and hands native duties back with one shared slot', () => exerciseGuardFixture([
  ['codex', false], ['claude', false], ['codex', 'success'], ['codex', 'interrupted'], ['codex', 'interrupted-parent'],
  ['codex', 'rollback-proof'], ['codex', 'protected-rollback'], ['codex', 'interrupted-capacity'],
]));

for (const split of ['child', 'guard']) {
  nativeFixtureTest(`epic guard rollback repairs a split ${split} settlement after a crash`, () =>
    exerciseGuardFixture([['codex', 'protected-rollback', split]]));
}

for (const mode of ['recurring', 'terminal first member', 'published terminal first member', 'changed selected member']) {
  nativeFixtureTest(`epic offline Claude guard preserves ${mode}`, async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-recurring-guard-')));
    const family = { userInfo: os.userInfo, homedir: os.homedir };
    os.userInfo = () => ({ homedir: tmp });
    os.homedir = () => tmp;
    try {
      const recurring = mode === 'recurring';
      const f = await prepareNativeFixture(tmp, 'claude', false, {
        guardOnly: true, multipleGuards: !recurring, visibleGuardArchives: true,
      });
      const roleHost = f.script('claude-role-host');
      const receipts = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
      const options = { ...f.settings, graphDir: f.graphDir, storageRoot: path.join(tmp, 'host'), defaultBranch: 'main',
        getPullRequest: ({ pr }) => ({ ...f.live(pr), isDraft: false }),
        listPullRequests() { assert.fail('offline bound guard must not enumerate the phase'); },
      };
      const ran = [];
      let launches = 0;
      const execute = requested => roleHost.createClaudeRoleHost({ ...options,
        execGuardCommand(_file, args) {
          const ticket = args[2];
          const action = args[args.indexOf('--action') + 1];
          const guard = args[args.indexOf('--guard') + 1];
          const store = f.script('run-store');
          const attempt = store.createGraphRunStore(f.graphDir).read().epics[store.epicKey(f.binding)]
            .checkpoint.recovery.admission.attempts[guard];
          assert.equal(action, !recurring && ticket === f.ticket ? 'merge' : 'rerun');
          assert.equal(attempt.members.find(member => member.ticket === ticket)?.duty, action === 'merge' ? 'merge' : 'fix');
          ran.push(ticket);
          if (recurring) f.updatePr(31, { headRefOid: (ran.length === 1 ? 'b' : 'c').repeat(40) });
          if (!recurring && ticket === f.ticket) {
            f.updatePr(31, { state: 'MERGED' }, mode === 'published terminal first member' ? { status: 'merged' } : undefined);
            if (mode === 'changed selected member') f.updatePr(32, { headRefOid: 'f'.repeat(40) });
          }
          return JSON.stringify(action === 'merge' ? { merged: true } : { applied: true });
        },
        createRuntimeHost(runtimeOptions) {
          let evidence;
          return { ...runtimeOptions, scope: { worktree: f.root }, recorder: receipts, capabilities: {
            supportedModels: Object.values(f.script('claude-dispatch-adapter').CLAUDE_MODEL_ALIASES),
            supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], observedModel: true, observedEffort: true,
          }, agent(_prompt, applied) {
            launches++;
            evidence = require('./claude-test-evidence.cjs').transcriptEvidence({ launch_id: `offline-guard-${launches}`,
              applied_model: applied.model, observed_model: applied.model,
              applied_effort: applied.effort, observed_effort: applied.effort });
            return { output: { requested_duties: requested.map(ticket => ({ ticket,
              duty: !recurring && ticket === f.ticket ? 'merge' : 'rerun' })) } };
          }, applicationEvidence: () => evidence };
        },
      }).run({ schema: roleHost.REQUEST_SCHEMA, role: 'pr-sentinel', worktree: f.root, phase: '55' });
      const round = await execute(recurring ? [f.ticket] : [f.ticket, f.second]);
      if (recurring) {
        assert.equal(round.result.outcome, 'clear');
        const previous = fs.readFileSync(round.artifact.ref);
        const source = path.join(f.root, '.shipyard-sentinel-evidence.md');
        const leftFixedSource = fs.existsSync(source);
        fs.writeFileSync(source, 'legacy evidence stays intact');
        f.updatePr(31, { headRefOid: 'b'.repeat(40) }, { head_sha: 'b'.repeat(40) });
        f.openGuard();
        const next = await execute([f.ticket]);
        assert.equal(next.result.outcome, 'clear');
        assert.notEqual(round.artifact.ref, next.artifact.ref);
        assert.deepEqual(fs.readFileSync(round.artifact.ref), previous);
        assert.equal(f.script('role-artifact').authenticatedArchivePins(f.root).length, 6);
        assert.equal(leftFixedSource, false);
        assert.equal(fs.readFileSync(source, 'utf8'), 'legacy evidence stays intact');
        assert.deepEqual(ran, [f.ticket, f.ticket]);
        f.updatePr(31, { headRefOid: 'c'.repeat(40) }, { head_sha: 'c'.repeat(40) });
        const third = f.openGuard();
        assert.throws(() => f.script('epic-admission').verifyGuardMember({ graphDir: f.graphDir, guard: third, ticket: 'T-55-11' },
          { ...f.settings, env: { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) } }),
        { code: 'EPIC_MEMBERSHIP_MISMATCH' });
        fs.writeFileSync(path.join(path.dirname(round.artifact.ref), 'unsealed.txt'), 'unexpected');
        await assert.rejects(() => execute([f.ticket]), { code: 'ARCHIVE_AUTHORITY_INVALID' });
        assert.equal(launches, 2);
      } else if (mode === 'terminal first member' || mode === 'published terminal first member') {
        assert.equal(round.result.outcome, 'clear');
        assert.deepEqual(ran, [f.ticket, f.second]);
      } else {
        assert.equal(round.result.outcome, 'blocked');
        assert.deepEqual(ran, [f.ticket]);
        assert.equal(round.result.refused[0].ticket, f.second);
        assert.match(round.result.refused[0].reason, /guard member head or target moved/);
      }
    } finally {
      Object.assign(os, family);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

nativeFixtureTest('epic reservation survives an interrupted native receipt and refuses replay', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-epic-crash-')));
  const family = { userInfo: os.userInfo, homedir: os.homedir };
  os.userInfo = () => ({ homedir: tmp });
  os.homedir = () => tmp;
  try {
    const f = await prepareNativeFixture(tmp, 'codex', false);
    const recorder = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
    const subject = { runtime: 'codex', role: 'executor', ticket: f.ticket, worktree: f.worktree,
      phase: 55, graphDir: f.inheritedGraph, plan: f.planSha256 };
    const epic = boundaryModule.consumeEpicAdmission(subject, f.settings);
    let effects = 0;
    const launch = boundaryModule.epicNativeSpawn('codex', () => {
      effects++;
      const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { detached: true });
      assert.equal(child.status, 0);
      return child;
    });
    const boundary = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: {
      launch() {
        launch('offline-native', ['--ignore-user-config', 'default_permissions="shipyard-runtime"',
          'permissions.shipyard-runtime.filesystem={}'], { cwd: f.worktree, env: {} });
        throw new Error('injected loss before the native receipt');
      },
    } } });
    const invoke = () => boundaryModule.withEpicAdmission(epic, () => boundary.dispatch(
      { runtime: 'codex', role: 'executor' }, { ticket: f.ticket, worktreePath: f.worktree }));
    assert.throws(invoke, /injected loss before the native receipt/);
    assert.throws(invoke, { code: 'NATIVE_ADMISSION_REQUIRED' });
    assert.equal(effects, 1);
    assert.equal(recorder.getVerifiedRecord(epic.dispatchId), null);
    assert.equal(recorder.getReservation(epic.dispatchId).epic.capacity_id, f.claim);
    const env = { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) };
    assert.throws(() => boundaryModule.reconcileEpicNative({ graphDir: f.graph_dir, attempt: f.claim }, { env }),
      { code: 'RECONCILE_REQUIRED' });
    const capacity = f.script('capacity-lease').createCapacityCoordinator({ storeDir: env.SHIPYARD_CAPACITY_STORE,
      projectId: f.graph_dir, provider: 'openai', accountScope: 'test', max: 1 });
    assert.equal(capacity.hasAttempt(f.claim, epic.link.fingerprint).reserved, true);
  } finally {
    Object.assign(os, family);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('epic recovery releases only a quiescent Codex launcher known to lack permission', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-epic-ci-launch-'));
  try {
    const recorder = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
    const native = { dispatch_id: 'gated-ci', receipt_store: recorder.storeDir,
      spawn_started: true, spawn_authorized: false };
    const observe = overrides => boundaryModule.observeNativeDisposition({
      attempt: 'gated-ci', native_dispatch: { ...native, ...overrides },
    }, tmp);
    assert.equal(observe({}).disposition, 'not_applied');
    assert.equal(observe({ host_pid: process.pid }), null);
    assert.equal(observe({ child_pid: process.pid }), null);
    assert.equal(observe({ spawn_authorized: undefined }), null);
    assert.equal(observe({ spawn_authorized: true }), null);
    assert.equal(observe({ result_digest: 'unexpected-result' }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('epic CI recovery requires sealed abandonment before releasing an authorized launcher', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-epic-ci-abandon-')));
  try {
    const worktree = path.join(tmp, 'project');
    const graphDir = path.join(worktree, '.planning', 'graph');
    fs.mkdirSync(graphDir, { recursive: true });
    const sha = value => crypto.createHash('sha256').update(value).digest('hex');
    const policyHash = policy.POLICY_HASH;
    const canonical = require('../../plugins/delivery-pipeline/scripts/model-policy-internal.cjs').stableStringify;
    const recorder = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
    const epic = { attempt: 'duty-test', epoch: 1, graph_dir: graphDir, ticket: 'T-56-08', runtime: 'codex',
      role: 'ci-fix', fingerprint: sha('duty'), dispatch_id: 'dispatch-test' };
    const envelope = (format, payload, key) => ({ format, payload,
      integrity: { algorithm: 'hmac-sha256', mac: crypto.createHmac('sha256', key).update(canonical(payload)).digest('hex') } });
    const reservationKey = fs.readFileSync(path.join(tmp, '.shipyard-dispatch-authority-' + sha(recorder.storeDir) + '.key'));
    fs.writeFileSync(path.join(recorder.storeDir, 'reservation-' + sha(epic.dispatch_id) + '.json'),
      JSON.stringify(envelope('adr-014.durable-boundary.v1', { dispatch_id: epic.dispatch_id, epic }, reservationKey)), { mode: 0o600 });
    const child = spawnSync(process.execPath, ['-e', ''], { detached: true });
    assert.equal(child.status, 0);
    const head = sha('head').slice(0, 40);
    const base = sha('base').slice(0, 40);
    const common = path.join(worktree, '.git');
    const entry = { kind: 'duty', action: 'ci-fix', attempt: epic.attempt, epoch: epic.epoch,
      fingerprint: epic.fingerprint, worktree, ticket: epic.ticket,
      native_dispatch: { ...epic, receipt_store: recorder.storeDir, host_pid: child.pid, child_pid: child.pid,
        spawn_started: true, spawn_authorized: true },
      member: { common, slug: 'acme/repo', head: 'ticket/example', pr: 12, head_oid: head, base: 'main', base_oid: base } };
    const storageRoot = path.join(tmp, 'host');
    const root = path.join(storageRoot, 'finalization', sha(worktree));
    const key = crypto.randomBytes(32);
    fs.mkdirSync(path.join(root, 'finalization-authority'), { recursive: true });
    fs.mkdirSync(path.join(root, 'ci-lineage'));
    fs.writeFileSync(path.join(root, 'finalization-authority', 'hmac.key'), key, { mode: 0o600 });
    const scope = { graph_dir: graphDir, repo: 'acme/repo', repository: common, ticket: epic.ticket, policy_hash: policyHash,
      worktree, branch: entry.member.head, pr: 12, base: 'main', base_head: base };
    const file = path.join(root, 'ci-lineage', sha(canonical({ ticket: epic.ticket, policy_hash: policyHash })) + '.json');
    const attempt = { scope, status: 'pending', stage: 'launching', head, dispatch_id: epic.dispatch_id,
      owner: { host: os.hostname(), pid: child.pid, run_id: 'original' }, native_group: child.pid,
      receipt_store: recorder.storeDir };
    const write = () => fs.writeFileSync(file, JSON.stringify(envelope('shipyard.host-authenticated.v1',
      { scope, attempts: [attempt] }, key)), { mode: 0o600 });
    const observe = () => boundaryModule.observeNativeDisposition(entry, graphDir, { storageRoot });
    assert.equal(observe(), null);
    write();
    assert.equal(observe().disposition, 'not_applied');
    attempt.stage = 'rejected';
    write();
    assert.equal(observe().disposition, 'not_applied');
    attempt.owner.pid = process.pid;
    write();
    assert.equal(observe(), null);
    attempt.owner.pid = child.pid;
    write();
    fs.writeFileSync(path.join(root, 'candidates', sha('candidate') + '.json'),
      JSON.stringify(envelope('shipyard.host-authenticated.v1', { dispatch_id: epic.dispatch_id }, key)), { mode: 0o600 });
    assert.equal(observe(), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

nativeFixtureTest('epic reservation reconciles a detached native receipt after the host exits', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-epic-recovery-')));
  const family = { userInfo: os.userInfo, homedir: os.homedir };
  os.userInfo = () => ({ homedir: tmp });
  os.homedir = () => tmp;
  try {
    const f = await prepareNativeFixture(tmp, 'codex', false, { link: false });
    const recorderDir = path.join(tmp, 'receipts');
    const countFile = path.join(tmp, 'native-effect');
    const code = [
      'const fs = require("node:fs");',
      'const { spawnSync } = require("node:child_process");',
      'const [boundaryPath, graphDir, ticket, recorderDir, countFile] = process.argv.slice(1);',
      'const worktree = process.cwd();',
      'const api = require(boundaryPath);',
      'const epic = api.consumeEpicAdmission({ graphDir, ticket, worktree, runtime: "codex", role: "executor" });',
      'const native = api.epicNativeSpawn("codex", (_file, _args, options) => {',
      '  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], options);',
      '  if (child.status !== 0) throw new Error("offline native spawn failed");',
      '  fs.appendFileSync(countFile, ' + JSON.stringify('effect\n') + ');',
      '  return child;',
      '});',
      'const boundary = api.createDispatchBoundary({ recorder: api.createDurableRecorder(recorderDir), adapters: { codex: {',
      '  launch(resolution) {',
      '    native("codex-fake", ["--ignore-user-config", "default_permissions=\\"shipyard-runtime\\"",',
      '      "permissions.shipyard-runtime.filesystem={}"], { cwd: worktree, env: {} });',
      '    return (' + receiptFor.toString() + ')(resolution);',
      '  },',
      '} } });',
      'api.withEpicAdmission(epic, () => boundary.dispatch({ runtime: "codex", role: "executor" }, { ticket, worktreePath: worktree }));',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', code, require.resolve('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs'),
      f.inheritedGraph, f.ticket, recorderDir, countFile], { cwd: f.worktree, env: f.settings.env, detached: true });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = require('node:events').once(child, 'close');
    const env = { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) };
    f.script('epic-admission').advanceDispatch({ ...f.dispatch, pid: child.pid }, { ...f.settings, env });
    const [exit] = await done;
    assert.equal(exit, 0, stderr);
    assert.equal(fs.readFileSync(countFile, 'utf8'), 'effect\n');
    const recovery = boundaryModule.reconcileEpicNative({ graphDir: f.graph_dir, attempt: f.claim }, { ...f.settings, env });
    assert.equal(recovery.status, 'settled');
    assert.equal(recovery.dispatchId, 'dispatch-' + f.claim.slice('successor-'.length));
    const capacity = f.script('capacity-lease').createCapacityCoordinator({ storeDir: env.SHIPYARD_CAPACITY_STORE,
      projectId: f.graph_dir, provider: 'openai', accountScope: 'test', max: 1 });
    assert.equal(capacity.snapshot().in_flight, 0);
    assert.equal(fs.readFileSync(countFile, 'utf8'), 'effect\n');
  } finally {
    Object.assign(os, family);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function withNativeHome(prefix, body) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const family = { userInfo: os.userInfo, homedir: os.homedir };
  os.userInfo = () => ({ homedir: tmp });
  os.homedir = () => tmp;
  try { await body(tmp); }
  finally {
    Object.assign(os, family);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const ledgerOf = f => () => f.script('run-store').createGraphRunStore(f.graph_dir || f.graphDir).read().epics[
  f.script('run-store').epicKey(f.binding)].checkpoint.recovery.admission.attempts;

nativeFixtureTest('epic comment finding settles a successor without a result digest and a repeat stays unsettled', () =>
  withNativeHome('shipyard-comment-successor-', async tmp => {
    const f = await prepareNativeFixture(tmp, 'codex', false);
    const admission = f.script('epic-admission');
    const recorder = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
    const boundary = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
    const attempts = ledgerOf(f);
    const launched = async () => {
      const epic = boundaryModule.consumeEpicAdmission({ graphDir: f.graph_dir, ticket: f.ticket, worktree: f.worktree,
        runtime: 'codex', role: 'executor' }, f.settings);
      await boundaryModule.withEpicAdmission(epic, () => boundary.dispatch({ runtime: 'codex', role: 'executor' },
        { ticket: f.ticket, worktreePath: f.worktree }));
      return epic;
    };
    const first = await launched();
    assert.equal(first.entry.comment_retry, undefined);
    fs.appendFileSync(path.join(f.worktree, 'owned.txt'), '// narrate\n');
    const finding = { findings: [{ path: 'owned.txt', line: 2, text: '// narrate' }], head: f.oid, tree: 'b'.repeat(40) };
    first.mutate('unfinished', () => null, () => new Promise(() => {}));
    assert.throws(() => first.completeWithFinding(finding), { code: 'RECONCILE_REQUIRED' });
    assert.equal(attempts()[f.claim].comment_finding, undefined);
    f.script('run-store').createGraphRunStore(f.graph_dir).transact(facts => {
      delete facts.epics[f.script('run-store').epicKey(f.binding)].checkpoint.recovery.admission.attempts[f.claim]
        .native_dispatch.mutations.unfinished;
    });
    assert.throws(() => first.completeWithFinding({ ...finding, findings: [] }), { code: 'RECONCILE_REQUIRED' });
    assert.equal(first.completeWithFinding(finding), true);
    const settled = attempts()[f.claim];
    assert.equal(settled.status, 'settled');
    assert.deepEqual(settled.comment_finding, finding);
    assert.equal(settled.native_dispatch.result_digest, undefined);
    assert.equal(settled.native_dispatch.quiescent, true);
    assert.equal(settled.native_dispatch.receipt_digest,
      f.script('run-store').digest(recorder.getVerifiedRecord(first.dispatchId)));
    const capacity = f.script('capacity-lease').createCapacityCoordinator({ storeDir: f.settings.env.SHIPYARD_CAPACITY_STORE,
      projectId: f.graph_dir, provider: 'openai', accountScope: 'test', max: 1 });
    assert.equal(capacity.snapshot().in_flight, 0);
    const exited = require('child_process').spawnSync(process.execPath, ['-e', '']).pid;
    f.script('run-store').createGraphRunStore(f.graph_dir).transact(facts => {
      const entry = facts.epics[f.script('run-store').epicKey(f.binding)].checkpoint.recovery.admission.attempts[f.claim];
      for (const holder of [entry, entry.native_dispatch])
        for (const name of Object.keys(holder)) if (/_pid$|_group$/.test(name) && holder[name]) holder[name] = exited;
    });
    assert.equal(boundaryModule.reconcileEpicNative({ graphDir: f.graph_dir, attempt: f.claim },
      { ...f.settings, env: { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) } }).status, 'settled');
    assert.deepEqual(attempts()[f.claim].comment_finding, finding);
    assert.equal(attempts()[f.claim].native_dispatch.result_digest, undefined);

    const env = { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) };
    delete env.SHIPYARD_EPIC_ATTEMPT;
    const settings = { ...f.settings, env };
    const claim = admission.trackerChallenge({ graphDir: f.graph_dir, ticket: f.ticket, stage: 'claim' }, settings).claim;
    assert.deepEqual(attempts()[claim].comment_retry, { previous: f.claim, ...finding });
    const request = { graphDir: f.graph_dir, ticket: f.ticket, claim, runtime: 'codex' };
    await admission.prepare(request, { ...settings, ensureDependencies() {} });
    admission.trackerChallenge({ ...request, stage: 'setup' }, settings);
    admission.confirmSetup(request, settings);
    admission.trackerChallenge({ ...request, stage: 'native' }, settings);
    const dispatch = { ...request, dispatchId: 'dd-' + crypto.randomUUID() };
    admission.advanceDispatch(dispatch, settings);
    admission.advanceDispatch({ ...dispatch, pid: process.pid }, settings);
    f.settings.env.SHIPYARD_EPIC_ATTEMPT = claim;
    const retry = await launched();
    assert.deepEqual(retry.entry.comment_retry, { previous: f.claim, ...finding });
    assert.equal(retry.completeWithFinding(finding), false);
    assert.equal(attempts()[claim].status, 'native');
    assert.equal(attempts()[claim].comment_finding, undefined);
    assert.throws(() => admission.trackerChallenge({ graphDir: f.graph_dir, ticket: f.ticket, stage: 'claim' }, settings),
      { code: 'RECONCILE_REQUIRED' });
  }));

for (const mode of ['a non-zero nested exit', 'a zero nested exit', 'a repeated finding', 'no free capacity']) {
  nativeFixtureTest('epic guard duty comment finding admits one second duty after ' + mode, () =>
    withNativeHome('shipyard-comment-duty-', async tmp => {
      const runtime = 'codex';
      const f = await prepareNativeFixture(tmp, runtime, false, { guardOnly: true, slots: 2, parentHead: 'ticket/parent' });
      const recorder = boundaryModule.createDurableRecorder(path.join(tmp, 'receipts'));
      const boundary = boundaryModule.createDispatchBoundary({ recorder, adapters: { codex: fakeAdapter() } });
      const attempts = ledgerOf(f);
      const duties = () => Object.values(attempts()).filter(entry => entry.kind === 'duty');
      const guard = boundaryModule.consumeEpicAdmission({ graphDir: f.graphDir, ticket: f.ticket, worktree: f.root,
        runtime, role: 'pr-sentinel' }, f.settings);
      await boundaryModule.withEpicAdmission(guard, () => boundary.dispatch({ runtime, role: 'pr-sentinel' },
        { ticket: f.ticket, worktreePath: f.root }));
      fs.writeFileSync(path.join(f.prWorktree, '.shipyard-ci-evidence.log'), 'the job is red\n');
      const finding = { findings: [{ path: 'owned.txt', line: 1, text: '// narrate' }], head: f.oid, tree: 'b'.repeat(40) };
      const sibling = f.script('capacity-lease').createCapacityCoordinator({ storeDir: f.settings.env.SHIPYARD_CAPACITY_STORE,
        projectId: 'sibling-epic', provider: 'openai', accountScope: 'test', max: 2 });
      const exit = () => { throw Object.assign(new Error('codex-delivery-host exited 1'), { stderr: '' }); };
      const rounds = [];
      const controllerPath = require.resolve('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
      const controller = require(controllerPath);
      require.cache[controllerPath].exports = { ...controller, async runEffectCommand(_file, _args, { cwd, env, authorize }) {
        authorize(process.pid);
        rounds.push(env.SHIPYARD_EPIC_DUTY);
        const duty = boundaryModule.consumeEpicAdmission({ graphDir: f.graphDir, ticket: f.ticket, worktree: cwd,
          runtime, role: 'ci-fix', duty: env.SHIPYARD_EPIC_DUTY }, { ...f.settings, env });
        await boundaryModule.withEpicAdmission(duty, () => boundary.dispatch(
          { runtime, role: 'ci-fix', signals: { signatureState: 'first' } }, { ticket: f.ticket, worktreePath: cwd }));
        if (rounds.length === 1) {
          assert.equal(duty.entry.comment_retry, undefined);
          assert.equal(duty.completeWithFinding(finding), true);
          if (mode === 'no free capacity') {
            assert.equal(sibling.reserveAttempt({ attempt: 'sibling-slot', fingerprint: 'sibling', role: 'executor' }).created, true);
          }
          if (mode === 'a zero nested exit') return JSON.stringify([{ status: 'verification_failed' }]);
          return exit();
        }
        assert.deepEqual(duty.entry.comment_retry, { previous: rounds[0], ...finding });
        if (mode === 'a repeated finding') {
          assert.equal(duty.completeWithFinding(finding), false);
          return exit();
        }
        duty.complete({ status: 'fixed' });
        return JSON.stringify({ status: 'fixed' });
      } };
      let result;
      try {
        result = await boundaryModule.withEpicAdmission(guard, () => boundaryModule.applyGuardRequests(guard,
          [{ ticket: f.ticket, duty: 'ci-fix', evidence: '.shipyard-ci-evidence.log' }], { ...f.settings }));
      } finally { require.cache[controllerPath].exports = controller; }

      assert.equal(duties().length, 2, JSON.stringify(result));
      const first = attempts()[rounds[0]];
      assert.equal(first.status, 'settled');
      assert.deepEqual(first.comment_finding, finding);
      assert.equal(first.native_dispatch.result_digest, undefined);
      const second = duties().find(entry => entry.attempt !== first.attempt);
      assert.deepEqual(second.comment_retry, { previous: first.attempt, ...finding });
      const row = status => ({ ticket: f.ticket, duty: 'ci-fix', status, duty_id: second.attempt });
      if (mode === 'no free capacity') {
        assert.equal(rounds.length, 1);
        assert.deepEqual(result.performed, [row('handed-back')]);
        assert.deepEqual(result.pending_duties.map(item => item.duty), [second.attempt]);
        assert.equal(second.status, 'registered');
        return;
      }
      assert.equal(rounds.length, 2);
      assert.equal(rounds[1], second.attempt);
      assert.deepEqual(result.pending_duties, []);
      if (mode === 'a repeated finding') {
        assert.deepEqual(result.performed, []);
        assert.equal(result.refused.length, 1, JSON.stringify(result));
        assert.equal(second.status, 'native');
        assert.equal(second.comment_finding, undefined);
        return;
      }
      assert.deepEqual(result.refused, []);
      assert.deepEqual(result.performed, [row('complete')]);
      guard.complete(result, result.pending_duties);
      assert.equal(attempts()[f.guard].status, 'settled');
      assert.deepEqual(Object.keys(attempts()[f.guard].native_dispatch.mutations).sort(), [f.ticket + '-ci-fix',
        f.ticket + '-ci-fix-retry', 'native-' + first.attempt, 'native-' + second.attempt].sort());
    }));
}

const REFUSED_LINE = 'module.exports = 42; // the answer';

async function nextSuccessor(f, runtime) {
  const admission = f.script('epic-admission');
  const env = { ...f.settings.env, SHIPYARD_EPIC_BINDING: JSON.stringify(f.binding) };
  delete env.SHIPYARD_EPIC_ATTEMPT;
  const settings = { ...f.settings, env };
  const claim = admission.trackerChallenge({ graphDir: f.graph_dir, ticket: f.ticket, stage: 'claim' }, settings).claim;
  const request = { graphDir: f.graph_dir, ticket: f.ticket, claim, runtime };
  await admission.prepare(request, { ...settings, ensureDependencies() {} });
  admission.trackerChallenge({ ...request, stage: 'setup' }, settings);
  admission.confirmSetup(request, settings);
  admission.trackerChallenge({ ...request, stage: 'native' }, settings);
  const dispatch = { ...request, dispatchId: 'dd-' + crypto.randomUUID() };
  admission.advanceDispatch(dispatch, settings);
  admission.advanceDispatch({ ...dispatch, pid: process.pid }, settings);
  f.settings.env.SHIPYARD_EPIC_ATTEMPT = claim;
  return claim;
}

function executorRound(f, tmp, prompts) {
  const storageRoot = path.join(tmp, 'host');
  const recorder = boundaryModule.createDurableRecorder(path.join(storageRoot, 'receipts'));
  const file = path.join(tmp, 'launch.json');
  const delivery = f.script('deliver-dispatch');
  const options = { ...f.settings, graphDir: f.inheritedGraph, storageRoot, recorder,
    verificationAllowList: [{ argv: ['node', '--version'], profile: 'host' }],
    probe: { status: 'available' }, preflightStderr: { write() {} } };
  const work = () => {
    fs.writeFileSync(path.join(f.worktree, 'code.js'), REFUSED_LINE + '\n');
    fs.writeFileSync(path.join(f.worktree, '.shipyard-pr-body.md'), 'Implement scoped behavior.\n');
    fs.writeFileSync(path.join(f.worktree, '.shipyard-evidence.md'), 'Verification is pending.\n');
  };
  const answer = { id: f.ticket, status: 'ready', summary: 'Implemented scoped behavior.', blocking_count: 0 };
  if (f.settings.env.SHIPYARD_RUNTIME === 'claude') return async claim => {
    const env = { ...f.settings.env, GSD_HOME: tmp };
    const packet = delivery.buildExecutorPacket({ worktreePath: f.worktree, row: f.row, id: f.ticket,
      planPath: f.planPath, planSha256: f.planSha256, planInWorktree: false, sourceRevision: f.oid, planText: f.planText });
    fs.writeFileSync(file, JSON.stringify(delivery.buildClaudeExecutorRequest({ id: f.ticket, row: { ...f.row, pr_base: f.base },
      worktreePath: f.worktree, planPath: f.planPath, planSha256: f.planSha256, packet, projectRoot: f.root, attempt: claim,
      resolve: input => policy.resolveDispatch({ runtime: input.runtime, role: input.role, signals: input.signals }) })));
    const evidence = new WeakMap();
    const { transcriptEvidence } = require('./claude-test-evidence.cjs');
    return f.script('claude-delivery-host').runClaudeDeliveryCli(['--workflow', 'executors', '--request-file', file],
      { write() {} }, { ...options, env, preflightEnv: env,
        createRuntimeHost(runtimeOptions) {
          return { ...runtimeOptions, recorder, capabilities: {
            supportedModels: Object.values(f.script('claude-dispatch-adapter').CLAUDE_MODEL_ALIASES),
            supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], observedModel: true, observedEffort: true,
          },
            agent(prompt, selected) {
              prompts.push(prompt);
              work();
              const result = { ...answer, status: 'committed' };
              evidence.set(result, transcriptEvidence({ launch_id: 'offline-' + claim, applied_model: selected.model,
                observed_model: selected.model, applied_effort: selected.effort, observed_effort: selected.effort }));
              return result;
            },
            applicationEvidence: ({ result }) => evidence.get(result),
          };
        },
      });
  };
  return async claim => {
    const scope = { run_id: claim, ticket: f.ticket, worktree: f.worktree, phase: 55, runtime: 'codex' };
    fs.writeFileSync(file, JSON.stringify(delivery.buildCodexExecutorRequest({ id: f.ticket, row: f.row,
      worktreePath: f.worktree, planSha256: f.planSha256, attempt: claim })));
    const host = { scope: { ...scope, provider: 'openai' }, recorder, capabilities: {
      supportedModels: ['gpt-6.1-sol', 'gpt-6-luna'], supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
      launch(selection, context) {
        prompts.push(context.prompt);
        work();
        context.onCompleted({ launch_id: 'offline-' + claim, last_agent_message: JSON.stringify(answer) });
        return { launch_id: 'offline-' + claim, applied_model: selection.model, observed_model: selection.model,
          applied_effort: selection.reasoning_effort, observed_effort: selection.reasoning_effort };
      },
    };
    return f.script('codex-delivery-host').runCli(['--args-file', file], { write() {} },
      { ...options, env: { ...f.settings.env, GSD_HOME: tmp }, host });
  };
}

for (const runtime of ['codex', 'claude']) {
  nativeFixtureTest('epic comment retry reaches the ' + runtime + ' executor once in its dirty worktree', () =>
    withNativeHome('shipyard-comment-host-', async tmp => {
      const f = await prepareNativeFixture(tmp, runtime, false, { files: ['owned.txt', 'code.js'] });
      const { execFileSync } = require('child_process');
      const git = (...args) => execFileSync('git', ['-C', f.worktree, ...args], { encoding: 'utf8' }).trim();
      const key = path.join(tmp, 'signing-key');
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'ignore' });
      git('config', 'gpg.format', 'ssh');
      git('config', 'user.signingkey', key + '.pub');
      const attempts = ledgerOf(f);
      const prompts = [];
      const round = executorRound(f, tmp, prompts);
      const finding = [{ path: 'code.js', line: 1, text: REFUSED_LINE }];

      await round(f.claim);
      const first = attempts()[f.claim];
      assert.equal(first.status, 'settled');
      assert.deepEqual(first.comment_finding.findings, finding);
      assert.equal(first.comment_finding.head, f.oid);
      assert.equal(first.native_dispatch.result_digest, undefined);
      assert.ok(!prompts[0].includes('COMMENT-POLICY-FINDINGS'));

      const claim = await nextSuccessor(f, runtime);
      assert.deepEqual(attempts()[claim].comment_retry, { previous: f.claim, ...first.comment_finding });
      await round(claim);
      const block = /<COMMENT-POLICY-FINDINGS>\n([\s\S]*?)\n<\/COMMENT-POLICY-FINDINGS>/.exec(prompts[1]);
      assert.ok(block, 'the retry prompt carries the findings block');
      assert.deepEqual(JSON.parse(block[1]), finding);
      assert.equal(attempts()[claim].status, 'native');
      assert.equal(attempts()[claim].comment_finding, undefined);
      assert.equal(git('rev-parse', 'HEAD'), f.oid);
    }));
}

done();
