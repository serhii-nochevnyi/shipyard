'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const scope = require('../../plugins/delivery-pipeline/scripts/run-scope.cjs');
const { createRunStore } = require('../../plugins/delivery-pipeline/scripts/run-store.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-run-store-'));
}

function makeRun(ownerId = 'owner-a', runId = 'run-store-test') {
  return scope.createRunScope({
    run_id: runId,
    repository_id: 'shipyard/test',
    phase: 37,
    ticket: 'T-37-02',
    worktree: '/tmp/shipyard-run-store',
    runtime: 'codex',
    owner_id: ownerId,
    dispatch: { dispatch_id: `dispatch-${runId}`, role: 'executor', model: 'luna', effort: 'max' },
  });
}

test('run store creates, reloads and validates an immutable run record', () => {
  const root = tempDir();
  try {
    const store = createRunStore({ storeDir: root, now: () => 1000 });
    const run = makeRun();
    const record = {
      schema: 'shipyard.run-record.v1', version: 1, run,
      owner: { owner_id: 'owner-a', lease_id: run.lease.lease_id, epoch: 0, acquired_at: 1000, heartbeat_at: 1000, expires_at: 2000, status: 'active' },
      retry: {}, checkpoint: null, successor: null, idempotency: {}, history: [],
    };
    const created = store.create(record);
    assert.equal(created.created, true);
    assert.equal(store.get(run.run_id).run.ticket.ticket, 'T-37-02');
    assert.equal(store.read().generation, 1);
    const reloaded = createRunStore({ storeDir: root, now: () => 1000 });
    assert.equal(reloaded.get(run.run_id).owner.owner_id, 'owner-a');
    assert.throws(
      () => reloaded.create({ ...record, run: { ...run, authority: { run_id: run.run_id } } }),
      (error) => error.code === 'SERIALIZED_AUTHORITY',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store transactions fence stale state revisions atomically', () => {
  const root = tempDir();
  try {
    const store = createRunStore({ storeDir: root, now: () => 1000 });
    const run = makeRun();
    store.create({
      schema: 'shipyard.run-record.v1', version: 1, run,
      owner: { owner_id: 'owner-a', lease_id: run.lease.lease_id, epoch: 0, acquired_at: 1000, heartbeat_at: 1000, expires_at: 2000, status: 'active' },
      retry: {}, checkpoint: null, successor: null, idempotency: {}, history: [],
    });
    store.transaction(run.run_id, (record) => { record.run = { ...record.run, state_revision: { ...record.run.state_revision, value: 1 }, lease: { ...record.run.lease, state_revision: 1 } }; }, { expected_revision: 0 });
    assert.throws(
      () => store.transaction(run.run_id, () => {}, { expected_revision: 0 }),
      (error) => error.code === 'STALE_REVISION',
    );
    assert.equal(store.get(run.run_id).run.state_revision.value, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a store holding a historical INV planning-research run reads unchanged and accepts the next planner run', () => {
  const root = tempDir();
  try {
    const store = createRunStore({ storeDir: root, now: () => 1000 });
    const planningRun = (runId, role, input) => scope.createRunScope({ run_id: runId, repository_id: 'shipyard/test', phase: 29,
      ticket: `phase=29;input=${input};repository=shipyard/test`, worktree: '/tmp/shipyard-run-store', runtime: 'codex', owner_id: 'owner-a',
      dispatch: { dispatch_id: `dispatch-${runId}`, role, model: 'sol', effort: 'high' } });
    const record = run => ({ schema: 'shipyard.run-record.v1', version: 1, run,
      owner: { owner_id: 'owner-a', lease_id: run.lease.lease_id, epoch: 0, acquired_at: 1000, heartbeat_at: 1000, expires_at: 2000, status: 'active' },
      retry: {}, checkpoint: null, successor: null, idempotency: {}, history: [] });
    const historical = planningRun('historical-research', 'research', 'INV-028-editor-action-contracts');
    fs.writeFileSync(store.storeFile, JSON.stringify({ schema: 'shipyard.run-store.v1', version: 1, generation: 0, updated_at: null,
      runs: { [historical.run_id]: record(historical) } }));
    const bytes = fs.readFileSync(store.storeFile, 'utf8');
    assert.deepEqual(Object.keys(store.read().runs), ['historical-research']);
    assert.equal(fs.readFileSync(store.storeFile, 'utf8'), bytes, 'reading never rewrites the historical record');
    const planner = planningRun('next-planner', 'decomposition', 'INV-030-editor-eval-semantics');
    assert.equal(store.create(record(planner)).created, true);
    const next = planningRun('next-research', 'research', 'INV-030-editor-eval-semantics');
    assert.equal(store.create(record(next)).created, true);
    assert.deepEqual(Object.keys(store.read().runs).sort(), ['historical-research', 'next-planner', 'next-research']);
    assert.deepEqual(store.get('historical-research').run, JSON.parse(bytes).runs['historical-research'].run);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runs recorded under a retired policy are skipped on read while current-policy siblings survive', () => {
  const root = tempDir();
  try {
    const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
    const store = createRunStore({ storeDir: root, now: () => 1000 });
    const palettes = { codex: { sol: 'gpt-6.1-sol', luna: 'gpt-6-luna', astra: 'gpt-6-astra' }, claude: { sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', fable: 'fable' } };
    const runs = {};
    for (const [runtime, palette] of Object.entries(palettes)) for (const [key, model] of Object.entries(palette)) {
      const run = JSON.parse(JSON.stringify(makeRun('owner-a', `fixture-${runtime}-${key}`)));
      run.runtime = { ...run.runtime, runtime, provider: runtime === 'codex' ? 'openai' : 'anthropic' };
      run.dispatch = { ...run.dispatch, runtime, provider: run.runtime.provider, model_key: key, model, policy_version: policy.POLICY_VERSION, policy_hash: policy.POLICY_HASH };
      runs[run.run_id] = { schema: 'shipyard.run-record.v1', version: 1, run, owner: { owner_id: 'owner-a', lease_id: run.lease.lease_id, epoch: 0, acquired_at: 1000, heartbeat_at: 1000, expires_at: 2000, status: 'active' }, retry: {}, checkpoint: null, successor: null, idempotency: {}, history: [] };
    }
    const current = Object.keys(runs);
    assert.equal(current.length, 6);
    for (const version of ['adr-014.v6', 'adr-014.v7', 'adr-014.v8', 'adr-014.v9', 'adr-014.v10']) {
      const retired = JSON.parse(JSON.stringify(runs[current[0]]));
      retired.run.run_id = `retired-${version}`;
      retired.run.dispatch.policy_version = version;
      runs[retired.run.run_id] = retired;
    }
    fs.writeFileSync(store.storeFile, JSON.stringify({ schema: 'shipyard.run-store.v1', version: 1, generation: 0, updated_at: null, runs }));
    const bytes = fs.readFileSync(store.storeFile, 'utf8');
    assert.deepEqual(Object.keys(store.read().runs).sort(), current.slice().sort());
    assert.equal(store.get('retired-adr-014.v6'), null);
    assert.equal(fs.readFileSync(store.storeFile, 'utf8'), bytes);
    for (const id of current) store.transaction(id, record => { record.history.push({ event: 'synthetic-note' }); }, { expected_revision: 0 });
    const disk = JSON.parse(fs.readFileSync(store.storeFile));
    assert.deepEqual(Object.keys(disk.runs).sort(), current.slice().sort());
    for (const id of current) assert.deepEqual(disk.runs[id].history, [{ event: 'synthetic-note' }]);

    const id = current[0];
    const valid = fs.readFileSync(store.storeFile, 'utf8');
    for (const invalid of [policy.POLICY_HASH.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')), 'a'.repeat(64)]) {
      assert.throws(() => store.transaction(id, record => { record.run = { ...record.run, dispatch: { ...record.run.dispatch, policy_hash: invalid } }; }), { code: 'POLICY_IDENTITY_CONFLICT' });
      assert.equal(fs.readFileSync(store.storeFile, 'utf8'), valid);
      const corrupted = JSON.parse(valid); corrupted.runs[id].run.dispatch.policy_hash = invalid;
      fs.writeFileSync(store.storeFile, JSON.stringify(corrupted));
      assert.throws(() => store.read(), { code: 'POLICY_IDENTITY_CONFLICT' });
      fs.writeFileSync(store.storeFile, valid);
    }
    assert.throws(() => store.transaction(id, record => { record.run = { ...record.run, dispatch: { ...record.run.dispatch, model: 'gpt-6-luna' } }; }), { code: 'RUNTIME_MODEL_MISMATCH' });
    assert.equal(fs.readFileSync(store.storeFile, 'utf8'), valid);
    const unknown = JSON.parse(valid); unknown.runs[id].run.dispatch.policy_version = 'adr-014.v12';
    fs.writeFileSync(store.storeFile, JSON.stringify(unknown));
    assert.throws(() => store.read(), { code: 'UNSUPPORTED_POLICY_VERSION' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('graph publication heads compare and set independently of epic ownership and survive historical writes', (t) => {
  const { execFileSync } = require('node:child_process');
  const { createGraphRunStore, digest, PUBLICATION_HEAD_SCHEMA } = require('../../plugins/delivery-pipeline/scripts/run-store.cjs');
  const { bindEpic, createRunController } = require('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
  const { metadataIdentity } = require('../../plugins/delivery-pipeline/scripts/tracker-record.cjs');
  const root = fs.realpathSync(tempDir());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  execFileSync('git', ['-C', root, 'init', '-q']);
  const graphDir = path.join(root, 'graph');
  fs.mkdirSync(graphDir);
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({ tickets: {
    'T-55-01': { phase: '55', branch: 'ticket/ticket-one' },
  } }));
  const alias = path.join(root, 'graph-alias');
  fs.symlinkSync(graphDir, alias);
  const publisher = createGraphRunStore(alias, { now: () => 1100 });
  const reader = createGraphRunStore(graphDir);
  const controller = createRunController({ storeDir: path.join(graphDir, 'runs'), now: () => 1000 });
  const run = makeRun();
  controller.begin(run);
  assert.equal(Object.hasOwn(controller.store.read(), 'epics'), false);
  assert.equal(reader.readPublicationHead(), null);
  const epic = controller.beginEpic(bindEpic({ graphDir, phase: 55 }));
  const metadata = path.join(graphDir, 'delivery-state-meta.json');
  function publishMetadata(generation) {
    const staged = metadata + '.tmp';
    fs.writeFileSync(staged, JSON.stringify({ generation }));
    fs.renameSync(staged, metadata);
    return {
      schema: PUBLICATION_HEAD_SCHEMA, version: 1, graph_dir: graphDir,
      metadata_digest: digest(metadataIdentity(graphDir)),
    };
  }
  const a = publishMetadata(1);
  assert.equal(publisher.compareAndSetPublicationHead(null, a), true);
  const b = publishMetadata(1);
  assert.notEqual(a.metadata_digest, b.metadata_digest, 'replacement metadata has a different identity even with identical bytes');
  assert.equal(publisher.compareAndSetPublicationHead(null, b), false);
  assert.throws(() => publisher.compareAndSetPublicationHead(a, a), { code: 'PUBLICATION_METADATA_MISMATCH' });
  assert.equal(publisher.compareAndSetPublicationHead(a, b), true);
  assert.throws(() => publisher.compareAndSetPublicationHead(b, { ...b, graph_dir: root }), { code: 'SCOPE_MISMATCH' });
  assert.throws(() => publisher.compareAndSetPublicationHead(b, { ...b, metadata_digest: 'x'.repeat(64) }), { code: 'INVALID_STORE' });
  const read = reader.readPublicationHead();
  read.metadata_digest = 'c'.repeat(64);
  assert.deepEqual(reader.readPublicationHead(), b);
  controller.updateEpic(epic.binding, checkpoint => { checkpoint.recovery = { resumed: true }; });
  controller.checkpoint(run.run_id, { checkpoint_id: 'ticket-checkpoint' });
  assert.deepEqual(reader.readPublicationHead(), b);
  assert.deepEqual(Object.values(reader.read().epics)[0].checkpoint.recovery, { resumed: true });

  const base = controller.store.read();
  const invalidEpic = structuredClone(base);
  Object.values(invalidEpic.epics)[0].owner = null;
  fs.writeFileSync(controller.store.storeFile, JSON.stringify(invalidEpic));
  assert.throws(() => reader.read(), { code: 'INVALID_STORE' });
  const missingEpic = structuredClone(base);
  delete missingEpic.epics;
  fs.writeFileSync(controller.store.storeFile, JSON.stringify(missingEpic));
  assert.throws(() => controller.readEpic(bindEpic({ graphDir, phase: 55 })), { code: 'EPIC_RECONCILIATION_REQUIRED' });
  assert.throws(() => controller.beginEpic(bindEpic({ graphDir, phase: 55 })), { code: 'EPIC_RECONCILIATION_REQUIRED' });
});
