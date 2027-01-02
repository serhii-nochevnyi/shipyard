'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const coordinator = require(path.join(scripts, 'epic-coordinator.cjs'));
const runtime = require(path.join(scripts, 'epic-runtime.cjs'));
const { runIteration } = require(path.join(scripts, 'epic-runner.cjs'));
const { phaseBinding, buildSubject } = require(path.join(scripts, 'architecture-target.cjs'));
const artifacts = require(path.join(scripts, 'role-artifact.cjs'));
const dispatcher = require(path.join(scripts, 'deliver-dispatch.cjs'));
const { createDispatchBoundary, createDurableRecorder } = require(path.join(scripts, 'dispatch-boundary.cjs'));

const oid = character => character.repeat(40);
const sha = character => character.repeat(64);
const installed = { source_oid: oid('2'), package_sha256: sha('3'), installed_bundle_sha256: sha('4') };

function fixtureReceipt(recorder, role, dispatch_id, ticket) {
  const launch = resolution => {
    const { runtime, model, effort, requested_model, requested_effort, policy_hash, agent_file, agent_file_digest } = resolution;
    const launch_id = 'fixture-' + dispatch_id;
    return { receipt_type: 'adr-014.application', runtime, role, dispatch_id, launch_id, agent_file, agent_file_digest,
      requested_model, requested_effort, applied_model: model, applied_effort: effort, observed_model: model,
      observed_effort: effort, policy_hash, compliance: 'verified',
      compliance_proof: { status: 'verified', boundary: 'adr-014.dispatch-boundary', dispatch_id, launch_id, policy_hash } };
  };
  createDispatchBoundary({ recorder, adapters: { codex: { launch, launchStatic: launch,
    validateGeneratedAgent({ agent_file, policy_hash }) {
      const agent_file_content = 'fixture agent ' + agent_file;
      return { valid: true, exists: true, content_verified: true, agent_file, policy_hash, agent_file_content,
        agent_file_digest: runtime.digest(agent_file_content) };
    } } } }).dispatch({ runtime: 'codex', role, dispatch_id }, { ticket });
  return recorder.getVerifiedRecord(dispatch_id);
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
  }).trim();
}

function write(file, value) {
  const temp = file + '.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function fixture(t, layout = 'tracked') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sy-epic-')));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'remote', 'add', 'origin', 'ssh://git@github.com/example/project.git');
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  const tickets = {};
  for (const phase of [57, 58]) {
    for (const name of ['01', '02']) {
      const id = 'T-' + phase + '-' + name;
      tickets[id] = { phase, branch: 'ticket/' + id, epic: 'epic/' + phase, pr_base: 'epic/' + phase };
    }
  }
  write(path.join(graph, 'tickets.json'), { tickets });
  if (layout === 'ignored') fs.writeFileSync(path.join(root, '.gitignore'), '.planning/graph/\n');
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(graph, alias, 'dir');
  const remote = path.join(dir, 'remote.json');
  const scenario = path.join(dir, 'scenario.json');
  write(scenario, {});
  const config = path.join(root, '.planning/config.json');
  function commit(value) {
    write(config, value);
    git(root, 'add', '.');
    git(root, 'commit', '--allow-empty', '-m', 'fixture approval');
    return git(root, 'rev-parse', 'HEAD');
  }
  function remoteAt(head, extra = {}) {
    write(remote, { defaultBranch: 'main', branches: { main: { sha: head, protected: true } }, ...extra });
  }
  const grant = (phase, changes = {}) => {
    const scope = coordinator.resolveScope(graph, phase);
    return {
      runtime: 'codex', repository: scope.repository, repository_id: scope.scope.repository_id, graph_dir: graph, phase,
      members: scope.members, members_sha256: scope.members_sha256, ...runtime.policyIdentity(),
      ...installed, operator: 'operator', abort_authority: 'abort-owner',
      expires_at: Date.now() + 60_000, startup_timeout_ms: 5000, poll_ms: 75, retry_timeout_ms: 1000, grace_ms: 3000,
      ...changes,
    };
  };
  const approve = (entries = { pilot: grant(57), other: grant(58) }) => {
    const head = commit({ ship: { epic_enrollments: entries } });
    remoteAt(head);
    return head;
  };
  t.after(() => {
    for (const phase of [57, 58]) {
      const row = readState(dir, phase);
      if (row?.owner?.pid) {
        try { process.kill(-row.owner.pid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const entry = path.join(dir, 'entry.cjs');
  fs.writeFileSync(entry, `require(${JSON.stringify(__filename)}).fixtureMain(${JSON.stringify(dir)});`);
  return { dir, entry, root, graph, alias, remote, scenario, grant, approve, config, remoteAt, commit };
}

function readState(dir, phase) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, phase + '.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function call(f, verb, { graph = f.graph, phase = 57, id = 'pilot', actual = false } = {}) {
  const args = [verb, '--graph-dir', graph, '--phase', String(phase)];
  if (verb !== 'status') args.push('--enrollment-id', id);
  const entry = actual ? path.join(scripts, 'epic-coordinator.cjs') : f.entry;
  let env = f.env;
  if (actual) {
    const bin = path.join(f.dir, 'offline-bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    env = { ...process.env, ...env, PATH: bin + path.delimiter + (env?.PATH ?? process.env.PATH) };
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: f.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 9000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      try { resolve({ code, ...JSON.parse(out) }); }
      catch { reject(new Error('CLI exit ' + code + '\n' + out + '\n' + err)); }
    });
  });
}

async function until(read, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(25);
  } while (Date.now() < end);
  assert.fail('durable observation did not appear');
}

if (require.main === module) {
  test('canonical origin rejects an effective Git URL rewrite', async t => {
    const f = fixture(t);
    f.approve();
    git(f.root, 'config', 'url.ssh://git@github.com/other/.insteadOf', 'ssh://git@github.com/example/');
    assert.equal((await call(f, 'probe')).reason, 'canonical_origin_unverified');
    assert.equal(readState(f.dir, 57), null);
  });

  test('protected config permits exact approval and denies local, foreign and unreachable grants', async t => {
    const f = fixture(t);
    const head = f.approve();
    assert.equal((await call(f, 'probe')).kind, 'supported');
    assert.equal(readState(f.dir, 57), null);
    write(f.config, { ship: { epic_enrollments: { fabricated: f.grant(57) } } });
    assert.equal((await call(f, 'start', { id: 'fabricated' })).reason, 'approval_withdrawn');
    f.approve({ pilot: f.grant(57, { repository: 'other/project' }) });
    assert.equal((await call(f, 'start')).reason, 'approval_scope_mismatch');
    f.remoteAt(oid('e'));
    assert.equal((await call(f, 'start')).reason, 'integration_object_missing');
    f.remoteAt(head, { branches: { main: { sha: head, protected: false } } });
    assert.equal((await call(f, 'start')).reason, 'integration_unprotected');
    f.approve({ pilot: f.grant(57, { installed_bundle_sha256: sha('f') }) });
    assert.equal((await call(f, 'start')).reason, 'approval_installation_mismatch');
    f.approve({ pilot: f.grant(57, { policy_hash: sha('f') }) });
    assert.equal((await call(f, 'start')).reason, 'approval_policy_mismatch');
    assert.equal(readState(f.dir, 57), null);
  });

  test('expired and withdrawn approval give zero fresh intake', async t => {
    const f = fixture(t);
    f.approve({ pilot: f.grant(57, { expires_at: Date.now() - 100 }) });
    assert.equal((await call(f, 'start')).reason, 'approval_expired');
    f.approve({});
    assert.equal((await call(f, 'start')).reason, 'approval_withdrawn');
    assert.equal(readState(f.dir, 57), null);
  });

  test('two real clients and a graph alias attach to one detached owner while a second phase owns independently', async t => {
    const f = fixture(t);
    f.approve();
    const [one, two] = await Promise.all([call(f, 'start'), call(f, 'start', { graph: f.alias })]);
    assert.deepEqual([one.kind, two.kind].sort(), ['attached', 'started']);
    assert.equal(one.owner.pid, two.owner.pid);
    assert.equal(one.owner.epoch, two.owner.epoch);
    assert.equal(one.scope.graph_dir, f.graph);
    assert.doesNotThrow(() => process.kill(-one.owner.pid, 0));
    assert.equal((await call(f, 'resume')).reason, 'predecessor_not_quiescent');
    const identity = path.join(f.dir, 'process-' + one.owner.pid + '.json');
    const previous = JSON.parse(fs.readFileSync(identity));
    write(identity, { ...previous, started: randomUUID() });
    assert.equal((await call(f, 'status')).owner.state, 'unknown');
    assert.equal((await call(f, 'resume')).reason, 'predecessor_not_quiescent');
    write(identity, previous);
    const other = await call(f, 'start', { phase: 58, id: 'other' });
    assert.equal(other.kind, 'started');
    assert.notEqual(other.owner.pid, one.owner.pid);
    assert.equal(other.owner.epoch, 0);
  });

  test('a start with stale empty inventory waits for the winning worker to become active', async t => {
    const f = fixture(t);
    f.approve();
    write(f.scenario, { pauseCutover: true });

    const observe = (reason, count) => until(() => {
      const files = fs.readdirSync(f.dir).filter(name => name.startsWith(`inventory-${reason}-`) && name.endsWith('.json'));
      return files.length === count && files.map(name => path.join(f.dir, name));
    });
    const first = call(f, 'start');
    const [firstInventory] = await observe('start', 1);
    const second = call(f, 'start', { graph: f.alias });
    const secondInventory = (await observe('start', 2)).find(file => file !== firstInventory);
    const loser = JSON.parse(fs.readFileSync(secondInventory));
    assert.equal(JSON.parse(fs.readFileSync(firstInventory)).owner, null);
    assert.equal(loser.owner, null);

    write(firstInventory + '.release', true);
    const [activation] = await observe('activate', 1);
    write(secondInventory + '.release', true);
    await until(() => {
      try { process.kill(loser.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') return true; throw error; }
      return false;
    });
    assert.equal(readState(f.dir, 57).mode, 'draining');
    assert.equal(await Promise.race([second.then(result => result.kind), delay(200, 'waiting')]), 'waiting');

    write(activation + '.release', true);
    const [winner, attached] = await Promise.all([first, second]);
    assert.equal(winner.kind, 'started', JSON.stringify(winner));
    assert.equal(attached.kind, 'attached', JSON.stringify(attached));
    assert.equal(attached.owner.pid, winner.owner.pid);
    assert.equal(attached.owner.epoch, winner.owner.epoch);
    assert.equal(attached.owner.state, 'live');
    assert.equal(attached.enrollment_id, winner.enrollment_id);
    assert.equal(attached.grant_digest, winner.grant_digest);
    assert.notEqual(attached.owner.pid, loser.pid);
  });

  test('a start with changed inventory preserves the hold when no matching owner becomes active', async t => {
    const f = fixture(t);
    f.approve({ pilot: f.grant(57, { startup_timeout_ms: 2500 }) });
    write(f.scenario, { pauseCutover: true });

    const start = call(f, 'start');
    const notice = await until(() => fs.readdirSync(f.dir)
      .find(name => name.startsWith('inventory-start-') && name.endsWith('.json')));
    const info = coordinator.resolveScope(f.graph, 57);
    const changed = { identity: { repository: info.common, graph_dir: f.graph, phase: 57 },
      mode: 'legacy', owner: null, checkpoint: { recovery: {} } };
    write(path.join(f.dir, '57.json'), changed);
    write(path.join(f.dir, notice + '.release'), true);

    const result = await start;
    assert.equal(result.kind, 'hold', JSON.stringify(result));
    assert.equal(result.reason, 'cutover_inventory_changed');
    assert.deepEqual(readState(f.dir, 57), changed);
  });

  test('recovers owners interrupted after initial acquisition and again after takeover', async t => {
    const f = fixture(t);
    f.approve({ pilot: f.grant(57, { startup_timeout_ms: 2500 }) });
    write(f.scenario, { interruptAcquire: true });

    async function interrupted(verb, epoch) {
      const callResult = call(f, verb);
      const retained = await until(async () => {
        const row = readState(f.dir, 57);
        if (row?.owner.epoch === epoch && (await call(f, 'status')).owner?.state === 'dead') return row;
      });
      assert.equal((await callResult).reason, 'owner_readiness_unconfirmed');
      assert.match(retained.owner.owner_id, new RegExp('^epic-coordinator-v1-' + retained.owner.pid + '-[a-f0-9]{64}$'));
      return retained;
    }

    const first = await interrupted('start', 0);
    assert.equal(first.checkpoint.recovery.coordinator, undefined);
    assert.equal((await call(f, 'start')).reason, 'resume_required');
    assert.equal((await call(f, 'resume')).reason, 'predecessor_lease_unexpired');
    await delay(Math.max(0, first.owner.expires_at - Date.now() + 30));

    write(f.scenario, { pauseBeforeInterrupt: true });
    const restarted = await call(f, 'resume');
    assert.equal(restarted.kind, 'started', JSON.stringify(restarted));
    assert.equal(restarted.owner.epoch, 1);
    const active = readState(f.dir, 57);
    assert.equal(active.checkpoint.recovery.coordinator.ready, true);
    await until(() => fs.existsSync(path.join(f.dir, 'interrupt-ready-' + active.owner.pid)));
    process.kill(-active.owner.pid, 'SIGKILL');
    await until(async () => (await call(f, 'status')).owner?.state === 'dead');
    const frozen = readState(f.dir, 57);
    await delay(Math.max(0, frozen.owner.expires_at - Date.now() + 30));

    write(f.scenario, { interruptAcquire: true });
    const successor = await interrupted('resume', 2);
    assert.deepEqual(successor.checkpoint.recovery, frozen.checkpoint.recovery);
    assert.equal((await call(f, 'status')).ready, undefined);
    assert.equal((await call(f, 'resume')).reason, 'predecessor_lease_unexpired');
    await delay(Math.max(0, successor.owner.expires_at - Date.now() + 30));
    write(f.scenario, {});
    const resumed = await call(f, 'resume');
    assert.equal(resumed.kind, 'started', JSON.stringify(resumed));
    assert.equal(resumed.owner.epoch, 3);
    assert.equal(readState(f.dir, 57).successors ?? 0, 0);
  });

  test('native status is read-only and start refuses missing cutover inventory', async t => {
    const f = fixture(t);
    f.approve();
    assert.equal((await call(f, 'status', { actual: true })).kind, 'idle');
    assert.equal((await call(f, 'status')).kind, 'idle');
    assert.equal(readState(f.dir, 57), null);
    write(f.scenario, { cutover: false });
    assert.equal((await call(f, 'start')).reason, 'cutover_inventory_unavailable');
    assert.equal(readState(f.dir, 57), null);
  });
}

function fixtureMain(dir) {
  function identifyProcess(pid) {
    try {
      process.kill(pid, 0);
      process.kill(-pid, 0);
      return JSON.parse(fs.readFileSync(path.join(dir, 'process-' + pid + '.json')));
    } catch { return null; }
  }
  if (process.argv[2] === '_worker') {
    process.kill(-process.pid, 0);
    write(path.join(dir, 'process-' + process.pid + '.json'),
      { pid: process.pid, group: process.pid, started: randomUUID() });
  }
  function scenario() { return JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'))); }
  function remote(endpoint) {
    const remote = JSON.parse(fs.readFileSync(path.join(dir, 'remote.json')));
    if (remote.unavailable) throw new Error('fixture GitHub outage');
    if (endpoint === 'repos/example/project') return { full_name: 'example/project', default_branch: remote.defaultBranch };
    const route = /^repos\/example\/project\/(branches|rules\/branches)\/(.+)$/.exec(endpoint);
    if (!route) throw new Error('unexpected remote read');
    const name = decodeURIComponent(route[2]);
    const branch = remote.branches[name];
    if (!branch) throw new Error('missing branch');
    return route[1] === 'branches' ? { name, protected: branch.protected, commit: { sha: branch.sha } } : [{ type: 'pull_request' }];
  }

  function controller(info, options) {
    const phase = info.scope.phase;
    const file = path.join(dir, phase + '.json');
    const store = require(path.join(scripts, 'run-store.cjs')).createRunStore({ storeDir: path.join(dir, 'locks-' + phase) });
    const native = require(path.join(scripts, 'run-controller.cjs')).createRunController({
      storeDir: path.join(dir, 'runs-' + phase), leaseTtlMs: 2000, ownerId: options.ownerId,
    });
    const { createRunScope } = require(path.join(scripts, 'run-scope.cjs'));
    const runId = 'fixture-epic-' + phase;
    const identity = { repository: info.common, graph_dir: info.scope.graph_dir, phase };
    const read = () => readState(dir, phase) || { identity, mode: 'legacy', owner: null, checkpoint: null };
    function transact(apply) {
      return store.transact(() => {
        const row = read();
        const value = apply(row);
        write(file, row);
        return value || row;
      });
    }
    function current(row, binding) {
      assert.equal(row.owner.lease_id, binding.lease_id);
      assert.equal(row.owner.epoch, binding.epoch);
      assert.equal(row.owner.pid, process.pid);
      assert.ok(row.owner.expires_at > Date.now());
    }
    return {
      read, transact, readEffect: id => read().claimEffects?.[id] || {},
      begin(input) {
        const acquired = transact(row => {
          assert.equal(input.mode, 'draining');
          const previous = row.owner;
          if (previous?.expires_at > Date.now()) throw Object.assign(new Error('held'), { code: 'EPIC_LEASE_HELD' });
          if (previous) {
            const proof = options.reconcileEpic({ ...row, reason: 'takeover' });
            assert.equal(proof.local_effects_accounted, true);
            assert.equal(proof.owner_quiescent, true);
            assert.equal(proof.epoch, previous.epoch);
          }
          native.begin(createRunScope({
            run_id: runId, repository_id: info.scope.repository_id, worktree: info.root, graph_dir: info.scope.graph_dir,
            phase, ticket: info.members[0], runtime: 'codex', owner_id: native.owner_id,
            dispatch: { dispatch_id: 'fixture-dispatch-' + phase, role: 'executor' },
          }));
          const ticket = native.store.get(runId);
          row.membership = info.members;
          row.mode = previous ? row.mode : 'draining';
          row.owner = { pid: process.pid, epoch: previous ? previous.epoch + 1 : 0,
            owner_id: ticket.owner.owner_id, lease_id: ticket.owner.lease_id,
            ...(previous && { reconciliation: { epoch: previous.epoch, lease_id: previous.lease_id } }),
            expires_at: Date.now() + (scenario().interruptAcquire ? 5000 : 2000) };
          row.checkpoint ??= { recovery: {}, intents: {}, handoff: {} };
          row.events ??= [];
          row.events.push('acquired:' + row.owner.epoch);
          return { ...row, binding: { ...identity, lease_id: row.owner.lease_id, epoch: row.owner.epoch } };
        });
        if (scenario().interruptAcquire) process.kill(process.pid, 'SIGKILL');
        return acquired;
      },
      update(binding, fn) {
        return transact(row => {
          current(row, binding);
          native.heartbeat(runId);
          const retained = runtime.digest(row.checkpoint.intents);
          fn(row.checkpoint, row);
          assert.equal(runtime.digest(row.checkpoint.intents), retained);
          row.owner.expires_at = Date.now() + 2000;
        });
      },
      setMode(binding, mode) {
        return transact(row => {
          current(row, binding);
          const predecessor = { active: 'draining', rollback: 'active', legacy: 'rollback' };
          assert.equal(row.mode, predecessor[mode]);
          if (mode === 'active' || mode === 'legacy') {
            assert.ok(options.reconcileEpic({ ...row, reason: mode === 'active' ? 'activate' : 'rollback-complete' }));
          }
          row.mode = mode;
          row.events.push('mode:' + mode);
        });
      },
    };
  }

  function runtimeAt(info, controller, grant) {
    const { scope } = info;
    const [ticket, successor] = info.members;
    function lineage(id, launched = false) {
      return { intent_id: id, attempt_id: id, dispatch_id: launched ? 'dd-4f5c2c45-4099-4efe-a1c3-29e3490a0024' : null,
        run_id: launched ? 'fixture-run' : null, native_dispatch_id: launched ? 'native-1' : null,
        receipt_id: null, process_group: launched ? 'group-1' : null };
    }
    const originalNative = 'successor-337b488d-306f-45ff-803d-8aaf6bf69aac';
    function action(kind, epoch, subject) {
      return { scope, epoch, kind, ticket, pr: null, head: oid('a'), base: oid('b'), base_ref: 'epic/57', issue: null,
        runtime: null, target: null, target_ref: null, attempt: null, ...subject };
    }
    async function inventory({ view, reason, deadline }) {
      if (scenario().cutover === false) throw runtime.refusal('cutover', 'cutover_inventory_unavailable', 'verify_fixture_inventory');
      if (scenario().pauseCutover && ['start', 'activate'].includes(reason)) {
        const file = path.join(dir, `inventory-${reason}-${process.pid}.json`);
        write(file, { pid: process.pid, owner: view.owner?.pid ?? null });
        await until(() => fs.existsSync(file + '.release'), Math.max(0, deadline - Date.now()));
      }
      return { complete: true, reason, scope, checkpoint_sha256: runtime.digest(view.checkpoint),
        owner_epoch: view.owner?.epoch ?? null, lease_id: view.owner?.lease_id ?? null,
        owner_quiescent: true, local_effects_accounted: !scenario().unaccounted, shared_effects_accounted: true,
        previous_writers_quiescent: true, targets_verified: true, targets: [],
        evidence: { complete_fixture_inventory: true }, effects_settled: !view.effect || view.effect.settled };
    }
    const sync = { runScopedStateSync(graphDir, argv, deadline) {
      assert.equal(graphDir, scope.graph_dir);
      assert.deepEqual(argv.slice(0, 3), ['--graph', graphDir, '--epic-binding']);
      const binding = JSON.parse(argv[3]);
      assert.ok(deadline > Date.now());
      const state = controller.read();
      assert.equal(binding.lease_id, state.owner.lease_id);
      assert.equal(state.mode, 'active');
      controller.transact(row => {
        row.refreshes ??= {};
        const epoch = binding.epoch;
        row.refreshes[epoch] = (row.refreshes[epoch] || 0) + 1;
        if (scenario().staleOnce && epoch > 0 && row.refreshes[epoch] === 1) {
          row.events.push('retained-publication:' + row.publication.epoch);
        } else {
          if (row.publication?.epoch !== epoch) row.events.push('published:' + epoch);
          row.publication = { epoch, anchor: 'committed-view-' + epoch + '-' + row.refreshes[epoch], observed_at: Date.now() };
        }
      });
      return { ok: true, publication: 'committed', quiescent: true };
    } };
    function pauseBeforeInterrupt() {
      fs.writeFileSync(path.join(dir, 'interrupt-ready-' + process.pid), '');
      // @invariant: Freeze the worker outside store locks until the test kills its process group.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    }
    const claimScenario = scenario().recoverClaim;
    if (claimScenario) {
      const { stage, claim, dispatch } = claimScenario;
      const graphDir = scope.graph_dir, repository = 'github:' + info.repository;
      const worktree = path.join(info.root, 'pickup'), branch = 'refs/heads/' + info.tickets[ticket].branch;
      const base = { base: 'epic/57', ref: 'refs/remotes/origin/epic/57', oid: oid('b') };
      const plan = sha('c');
      const store = path.join(dir, 'outer');
      const current = row => row.checkpoint.recovery.admission?.attempts[claim];
      let challengeStage;
      const actual = runtime.productionRuntime(info, controller, grant, {
        executor: true, sync,
        store: { createGraphRunStore: () => ({ read: () => ({ publication_head: controller.read().publication }) }) },
        wait: { readPublished: () => ({ ok: true, ...controller.read().publication }), matchesPublicationHead: () => true },
        front: { readEpicView: () => {
          const row = controller.read();
          return { ok: true, authorizedIds: info.members, generatedAt: new Date(row.publication.observed_at).toISOString(),
            state: Object.fromEntries(info.members.map(id => [id, { base: base.base, base_oid: base.oid,
              dependency_epoch: row.owner.epoch }])), front: { actionable: {} } };
        } },
        admission: {
          scopedFront: () => ({ candidates: controller.read().checkpoint.recovery.admission ? [] : [ticket] }),
          trackerChallenge(input) {
            challengeStage = input.stage;
            if (input.stage === 'claim') controller.transact(row => {
              assert.equal(row.checkpoint.recovery.admission, undefined);
              row.checkpoint.recovery.admission = { attempts: { [claim]: { kind: 'successor', attempt: claim,
                ticket, repository, epoch: row.owner.epoch, status: 'pending', runtime: 'codex',
                digest: sha('d'), policy: sha('e'), plan } } };
            });
            return { claim, stage: input.stage, tracker_required: true, challenge: 'nonce-' + input.stage,
              jira_key: 'EPIC-57', expires_at: Date.now() + 1000 };
          },
          recordTracker: () => ({ eligible: true }),
          prepare() {
            controller.transact(row => {
              const resources = [['ticket', ticket], ['ref', branch], ['worktree', worktree]]
                .map(([kind, value]) => ({ repository, kind, value }));
              const operation = { action: 'create', head: null, base: base.oid, branch, canonical_branch: branch,
                details: { ref: base.ref, worktree, runtime: 'codex', plan } };
              const fingerprint = runtime.digest({ resources, operation });
              const effect = { intent_id: claim, identity: row.identity, status: 'linked', resources, operation, fingerprint,
                epoch: row.owner.epoch, owner_id: row.owner.owner_id, lease_id: row.owner.lease_id };
              row.claimEffects = { [claim]: { local: effect, claim: effect } };
              row.capacity = { [claim]: fingerprint, unrelated: sha('f') };
              Object.assign(current(row), { status: 'setup', head: base.oid, base, runtime: 'codex', branch, worktree,
                fingerprint, checkout: { repository, common: info.common } });
            });
            return { claim, graph_dir: graphDir, worktree, base };
          },
          confirmSetup() {
            controller.transact(row => { current(row).status = 'prepared'; });
            return { claim, graph_dir: graphDir, worktree, base, status: 'prepared' };
          },
          reconcileAttempt(input, options) {
            assert.deepEqual(input, { graphDir, claim });
            const row = controller.read(), entry = current(row), effect = row.claimEffects?.[claim];
            const proof = options.observeReceipt({
              entry: scenario().allowClaimSettlement ? entry : { ...entry, dispatcher_pid: 42 },
              local: effect?.local, shared: effect?.claim,
            });
            assert.deepEqual(proof, { attempt: claim, quiescent: true, disposition: 'not_applied',
              receipt_digest: runtime.digest(entry) });
            controller.transact(state => {
              current(state).status = 'settled';
              if (!effect) return;
              const reservation = state.claimEffects[claim];
              for (const original of [reservation.local, reservation.claim]) {
                Object.assign(original, { status: 'settled', settlement: { disposition: proof.disposition,
                  evidence: { receipt_digest: proof.receipt_digest } } });
              }
              assert.equal(state.capacity[claim], entry.fingerprint);
              delete state.capacity[claim];
            });
            return { attempt: claim, status: 'settled' };
          },
        },
        tracker: issue => {
          if (stage === 'pending' || (stage === 'prepared' && challengeStage === 'native')) throw new Error('interrupted fixture launch');
          return { authenticated: true, issue, status: 'Ready', assignee: null, checked_at: Date.now() };
        },
        dispatcher: {
          launch() {
            controller.transact(row => {
              assert.equal(stage, 'linked');
              row.successors = (row.successors || 0) + 1;
              Object.assign(current(row), { dispatch_id: dispatch, dispatched: 'linked', detached_pid: 2147483647 });
            });
            return { dispatch_id: dispatch };
          },
          statusOnce: (id, options) => dispatcher.statusOnce(id, { ...options, stateDir: store }),
        },
      });
      return {
        ...actual, probe: () => ({}), inventory,
        wait(context) {
          const entry = current(controller.read());
          const retained = stage === 'linked' ? entry?.dispatch_id === dispatch : entry?.status === stage;
          if (context.binding.epoch === 0 && retained) return pauseBeforeInterrupt();
          return actual.wait(context);
        },
      };
    }
    const observed = (fields, facts) => ({ kind: 'ready',
      evidence: Object.fromEntries(fields.map(key => [key, 'fixture-exact-observation'])), facts });
    return runtime.driveRuntime(info, {
      owner: controller.read, inventory,
      wait({ deadline }) {
        return scenario().pauseBeforeInterrupt ? pauseBeforeInterrupt() : delay(Math.max(0, deadline - Date.now()));
      },
      probe() {
        return { cutover: { capability: 'cutover', blocks_start: true,
          state: scenario().cutover === false ? 'unavailable' : 'proven', reason: 'cutover_inventory_unavailable',
          next_observation: 'verify_fixture_inventory' } };
      },
      refresh: ({ binding, deadline }) => runtime.refreshScoped(sync, scope.graph_dir, binding, deadline),
      view({ binding }) {
        const row = controller.read();
        const settings = scenario();
        const common = { ok: true, ...row.publication, integration: { kind: 'pending' } };
        if (row.effect && !row.effect.settled) return { ...common, unresolved: [{ action: row.effect.action,
          stage: row.effect.action.kind === 'merge' ? 'remote_requested' : 'spawned' }] };
        if (settings.merge && !row.effect) return { ...common, eligible: [{ kind: 'action',
          action: action('merge', binding.epoch, { pr: 17, attempt: lineage('original-merge') }) }] };
        if (settings.linked && !row.effect || settings.merge && row.effect?.settled && !row.successors) {
          return { ...common, tracker: { kind: 'disabled' }, eligible: [{ kind: 'action', action: action('launch_successor',
            binding.epoch, { ticket: successor, runtime: 'codex', attempt: lineage(originalNative, true) }) }] };
        }
        return common;
      },
      verify(selected) {
        if (selected.kind === 'merge') return observed(['owner', 'current_target', 'ci_observation', 'current_review',
          'merge_policy', 'branch_protection', 'merge_fence'], { ci: 'green', review: 'approved', destination: 'stack' });
        return observed(['owner', 'current_target', 'prerequisites', 'capacity', 'admission_fence']);
      },
      async request(action, context) {
        controller.transact(row => {
          assert.equal(row.publication.epoch, context.binding.epoch);
          if (action.kind === 'merge') {
            assert.equal(row.effect, undefined);
            row.merge_submissions = 1;
            row.effect = { action, settled: false, accepted: true, guard: 'starting', child: 'ticket/T-57-01',
              landing: { repository: info.repository, pr: action.pr, head: action.head, base: action.base,
                base_ref: action.base_ref, landing_oid: oid('c'), reachable: true } };
            row.events.push('merge-remotely-accepted');
          } else {
            row.successors = (row.successors || 0) + 1;
            row.events.push('successor:' + context.binding.epoch);
            if (scenario().linked) row.effect = { action, settled: false, capacity: 'held' };
            else assert.equal(row.effect.child, action.base_ref);
          }
        });
        if (action.kind === 'merge') {
          pauseBeforeInterrupt();
        }
        return action.attempt.intent_id;
      },
      async reconcile(outstanding, context) {
        const original = outstanding.action;
        const row = controller.read();
        const common = { kind: 'applied', prior_owner_quiescent: true, local_effects_quiescent: true,
          lineage: original.attempt, evidence: { owner_quiescence: 'fixture-group-exit',
            local_quiescence: 'fixture-effect-quiescent', disposition: 'fixture-original-disposition' } };
        if (original.kind === 'merge') {
          const result = await runtime.reconcileMerge(original, {
            repository: info.repository, readLanding: () => row.effect.landing,
            ...(scenario().stuck ? {} : { settleExisting(id, landing) {
              assert.equal(id, 'original-merge');
              assert.equal(landing.landing_oid, oid('c'));
              assert.equal(landing.reachable, true);
              controller.transact(current => {
                current.effect.child = original.base_ref;
                current.events.push('child-retarget-settled');
                current.effect.guard = 'settled';
                current.effect.settled = true;
                current.events.push('original-merge-settled');
              });
            } }),
            readSettlement() {
              const effect = controller.read().effect;
              return { ...effect.landing, intent_id: original.attempt.intent_id, merge_settled: effect.settled,
                guard_settled: effect.guard === 'settled', children_settled: effect.child === original.base_ref };
            },
          });
          return { ...common, result: { landing_oid: result.landing_oid },
            evidence: { ...common.evidence, landing_reachability: result.evidence } };
        }

        const linked = await runtime.reconcileLinked(original, originalNative, {
          boundary: {
            reconcileEpicNative(input, options) {
              assert.deepEqual(input, { graphDir: scope.graph_dir, attempt: originalNative });
              assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), context.binding);
              if (!scenario().receipt) return { status: 'settled' };
              controller.transact(row => {
                row.effect.settled = true;
                row.effect.capacity = 'released';
                row.events.push('native-effect-settled');
              });
              return { status: 'settled' };
            },
          },
          graphDir: scope.graph_dir, options: { env: { SHIPYARD_EPIC_BINDING: JSON.stringify(context.binding) } },
          settlementAllowed: context.intake || scenario().settleAfterWithdrawal === true,
          readSettlement() {
            if (!controller.read().effect.settled) return null;
            return { settled: true, receipt_verified: true, local_quiescent: true, guard_duties_settled: true,
              shared_settled: true, remote_disposition: true, lineage: { ...original.attempt, receipt_id: 'receipt-1' } };
          },
        });
        return { ...common, lineage: linked.lineage, result: {},
          evidence: { ...common.evidence, authenticated_receipt: 'receipt-1' } };
      },
    });
  }

  return coordinator.cli(process.argv.slice(2), {
    entry: process.argv[1], github: remote, installedIdentity: () => installed, controller, runtime: runtimeAt, identifyProcess,
    fetchIntegration(root, commit) {
      execFileSync('git', ['-C', root, 'fetch', '-q', '--no-tags', path.join(dir, 'upstream'),
        '+refs/heads/main:refs/remotes/upstream/main'], { stdio: 'ignore', timeout: 30_000 });
      fs.writeFileSync(path.join(dir, 'fetched-' + commit), '');
    },
  });
}

module.exports.fixtureMain = fixtureMain;

if (require.main === module) {
  test('coordinator recovers original pending, prepared and terminal outer claims while holding ambiguous outer dispatches', async t => {
    const cases = [['pending', true], ['prepared', true], ['linked', true], ['linked', false]];
    await Promise.all(cases.map(([stage, settled]) => t.test(stage + (settled ? ' release' : ' hold'), async t => {
      const f = fixture(t);
      f.env = { ...process.env, SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture-account',
        SHIPYARD_CAPACITY_STORE: path.join(f.dir, 'capacity') };
      const claim = 'successor-' + randomUUID(), dispatch = 'dd-' + randomUUID();
      const recoverClaim = { stage, claim, dispatch };
      write(f.scenario, { recoverClaim });
      f.approve();
      const started = await call(f, 'start');
      assert.equal(started.kind, 'started', JSON.stringify(started));
      const state = () => readState(f.dir, 57);
      const entry = () => state()?.checkpoint.recovery.admission?.attempts?.[claim];
      await until(() => fs.existsSync(path.join(f.dir, 'interrupt-ready-' + started.owner.pid)));
      const original = entry();
      if (stage === 'linked') assert.equal(original.dispatch_id, dispatch);
      else assert.equal(original.status, stage);
      for (const store of ['locks-57', 'runs-57']) {
        assert.equal(fs.existsSync(path.join(f.dir, store, '.locks', 'runs.lock')), false, store);
      }
      process.kill(-started.owner.pid, 'SIGKILL');
      await until(async () => (await call(f, 'status')).owner?.state === 'dead');
      await delay(Math.max(0, state().owner.expires_at - Date.now() + 15));
      assert.deepEqual(entry(), original);
      write(f.scenario, { recoverClaim, allowClaimSettlement: true });
      if (stage === 'linked') {
        const outer = path.join(f.dir, 'outer', dispatch);
        fs.mkdirSync(outer, { recursive: true });
        write(path.join(outer, 'record.json'), { dispatch_id: dispatch, ticket: original.ticket, role: 'executor',
          runtime: 'codex', pid: settled ? original.detached_pid : original.detached_pid - 1, result: path.join(outer, 'result.jsonl') });
      }
      const resumed = await call(f, 'resume');
      assert.equal(resumed.kind, 'started', JSON.stringify(resumed));
      assert.equal(resumed.owner.epoch, 1);
      if (settled) {
        await until(() => entry()?.status === 'settled');
        assert.deepEqual(entry(), { ...original, status: 'settled' });
        if (stage !== 'pending') {
          assert.deepEqual(state().capacity, { unrelated: sha('f') });
          assert.equal(state().claimEffects[claim].claim.settlement.disposition, 'not_applied');
        }
      } else {
        await until(() => state()?.checkpoint.recovery.coordinator.outcome.reason === 'outer_dispatch_disposition_unverified');
        assert.deepEqual(entry(), original);
        assert.deepEqual(state().capacity, { [claim]: original.fingerprint, unrelated: sha('f') });
      }
      assert.equal(state().successors ?? 0, stage === 'linked' ? 1 : 0);
    })));
  });

  test('only a protected default branch selects an independently protected integration override', async t => {
    const f = fixture(t);
    const config = { git: { base_branch: 'release/pilot' }, ship: { epic_enrollments: { pilot: f.grant(57) } } };
    const head = f.commit(config);
    f.remoteAt(head, { branches: { main: { sha: head, protected: true },
      'release/pilot': { sha: head, protected: false } } });
    assert.equal((await call(f, 'probe')).reason, 'integration_unprotected');
    f.remoteAt(head, { branches: { main: { sha: head, protected: true },
      'release/pilot': { sha: head, protected: true } } });
    const result = await call(f, 'probe');
    assert.equal(result.kind, 'supported');
    assert.equal(result.integration_branch, 'release/pilot');
    assert.equal(result.integration_oid, head);
    const moved = f.commit({ ...config, ship: { epic_enrollments: {} } });
    f.remoteAt(head, { branches: { main: { sha: head, protected: true },
      'release/pilot': { sha: moved, protected: true } } });
    assert.equal((await call(f, 'start')).reason, 'approval_withdrawn');
  });

  test('native adapter exposes unproven capabilities and refuses incompatible refresh', async t => {
    const f = fixture(t);
    f.approve();
    const info = coordinator.resolveScope(f.graph, 57);
    const backend = runtime.productionRuntime(info, { read() { assert.fail('probe read the ledger'); } }, {});
    const caps = backend.probe();
    for (const key of ['scoped_refresh', 'native_executor_admission', 'step4_guard_consumer', 'linked_receipt',
      'scoped_publication', 'publication_reconciliation', 'recovered_publication', 'open_pr_finalization',
      'aggregate_create', 'aggregate_handoff']) {
      assert.equal(caps[key].state, 'unproven', key);
    }
    for (const key of ['cutover', 'merge_recovery', 'tracker_eligibility']) {
      assert.equal(caps[key].state, 'unavailable', key);
    }
    assert.throws(() => runtime.refreshScoped({ runScopedStateSync: true }, f.graph, {}, Date.now() + 500),
      err => err.epicHold.reason === 'scoped_refresh_unavailable');
    const token = { graph_dir: f.graph, epoch: 1, lease_id: 'anon-fixture' };
    const driver = runtime.driveRuntime(info, { refresh: () => ({ status: 0 }), view: () => assert.fail('invalid refresh reached the view') });
    const result = await driver.iteration({ binding: token, deadline: Date.now() + 200, intake: true }).prepare();
    assert.equal(result.reason, 'scoped_refresh_unsettled');
    assert.equal((await call(f, 'probe', { actual: true })).reason, 'github_approval_read_unavailable');
    assert.equal(readState(f.dir, 57), null);
  });

  test('production cutover requires a fresh scoped receipt from the installed inventory boundary', async t => {
    const f = fixture(t);
    const info = coordinator.resolveScope(f.graph, 57);
    const grant = { approval: f.grant(57), enrollmentId: 'pilot', digest: sha('a'), integrationOid: oid('b') };
    const view = { mode: 'legacy', owner: null, checkpoint: null };
    const args = { view, reason: 'start', grant, deadline: Date.now() + 5000 };
    let response;
    let current = view;
    const controller = { read: () => current };
    const provider = {
      schema: 'shipyard.protected-epic-cutover.v1',
      observe({ subject, members, approval }) {
        assert.deepEqual(members, info.tickets);
        assert.deepEqual(approval, grant.approval);
        return response(subject);
      },
      drain() { assert.fail('an initial inventory may only observe'); },
    };
    const legacy = runtime.productionRuntime(info, controller, grant, { restart: { createRestart() {}, rolloutProof() {} } });
    await assert.rejects(legacy.inventory(args), err => err.epicHold.reason === 'cutover_inventory_incompatible');

    const backend = runtime.productionRuntime(info, controller, grant, { restart: { protectedCutover: provider } });
    assert.equal(backend.probe().cutover.state, 'unproven');
    assert.equal(backend.probe().cutover.blocks_start, undefined);
    const receipt = subject => ({
      request_sha256: runtime.digest(subject), observed_at: Date.now(), ingress_closed: true,
      scope: subject.scope, reason: subject.reason, owner_epoch: subject.owner_epoch, lease_id: subject.lease_id,
      checkpoint_sha256: subject.checkpoint_sha256, complete: true, owner_quiescent: true, local_effects_accounted: true,
      shared_effects_accounted: true, previous_writers_quiescent: true, targets_verified: true, targets: [],
      evidence: { local_effects_sha256: sha('c'), shared_effects_sha256: sha('d'),
        writers_sha256: sha('e'), targets_sha256: sha('f') },
    });
    const invalid = err => err.epicHold.reason === 'cutover_inventory_unverified';
    for (const amend of [
      () => ({ complete: true, fixture: true }),
      s => ({ ...receipt(s), observed_at: s.started_at - 1 }),
      s => ({ ...receipt(s), ingress_closed: false }),
      s => ({ ...receipt(s), scope: { ...s.scope, phase: 58 } }),
      s => ({ ...receipt(s), checkpoint_sha256: sha('1') }),
      s => ({ ...receipt(s), evidence: { local_effects_sha256: sha('c') } }),
    ]) {
      response = amend;
      await assert.rejects(backend.inventory(args), invalid);
    }

    let captured;
    response = subject => { captured = receipt(subject); return captured; };
    const accepted = await backend.inventory(args);
    assert.equal(accepted.evidence.subject.grant_digest, grant.digest);
    assert.equal(accepted.evidence.subject.integration_oid, grant.integrationOid);
    assert.equal(accepted.evidence.subject.members_sha256, info.members_sha256);
    response = () => captured;
    await assert.rejects(backend.inventory(args), invalid);
    response = subject => {
      current = { ...view, mode: 'draining' };
      return receipt(subject);
    };
    await assert.rejects(backend.inventory(args), err => err.epicHold.reason === 'cutover_inventory_changed');
  });

  function scopedAdapter(f, info, state, actionable, attempts = {}, epoch = 0, grant = { config: {} }) {
    const binding = { repository: info.common, graph_dir: f.graph, phase: 57, lease_id: 'current-owner', epoch };
    const effects = {};
    const checkpoint = { recovery: { admission: { attempts } }, intents: {}, handoff: {} };
    const controller = { read: () => structuredClone({ checkpoint }), readEffect: id => structuredClone(effects[id] || {}) };
    let revision = 0;
    const seams = {
      sync: { runScopedStateSync: () => ({ ok: true, quiescent: true, publication: 'committed' }) },
      store: { createGraphRunStore: () => ({ read: () => ({ publication_head: { revision } }) }), digest: runtime.digest },
      wait: { readPublished: () => ({ ok: true }), matchesPublicationHead: () => true },
      front: { readEpicView: () => ({
        ok: true, authorizedIds: info.members, generatedAt: new Date().toISOString(),
        state: Object.fromEntries(info.members.map(id => [id, { ...state[id], dependency_epoch: epoch }])),
        front: { actionable },
      }) },
    };
    const backend = () => runtime.productionRuntime(info, controller, grant, seams);
    async function iterate() {
      const deadline = Date.now() + 3000;
      const iteration = backend().iteration({ binding, deadline, intake: true, authorizeNew: () => true });
      return await iteration.prepare() || iteration.outcome(await runIteration({
        kind: 'epic', scope: info.scope, epoch, deadline, poll_ms: 50,
      }, iteration.ports));
    }
    return { binding, effects, checkpoint, controller, seams, iterate, refreshAnchor: () => revision++ };
  }

  function aggregateFixture(t) {
    const f = fixture(t);
    const phaseDir = '57-aggregate-fixture';
    const branch = 'epic/57', baseRef = 'main', number = 570;
    const graphFile = path.join(f.graph, 'tickets.json');
    const graph = JSON.parse(fs.readFileSync(graphFile));
    graph.epics = { 57: { branch, phaseDir, repos: [null] } };
    for (const [id, row] of Object.entries(graph.tickets)) if (row.phase === 57) row.plan = `.planning/phases/${phaseDir}/${id}.md`;
    write(graphFile, graph);
    let base = f.commit({});
    const worktree = path.join(f.dir, 'epic');
    git(f.root, 'worktree', 'add', '-b', branch, worktree, base);
    const moveHead = () => {
      git(worktree, 'commit', '--allow-empty', '-m', 'fixture epic revision');
      return git(worktree, 'rev-parse', 'HEAD');
    };
    let head = moveHead();
    const info = coordinator.resolveScope(f.graph, 57);
    const state = Object.fromEntries(info.members.map((id, i) => [id, { status: 'merged', pr: 571 + i, merged_into: branch }]));
    const adapter = scopedAdapter(f, info, state, {}, {}, 1, { branch: baseRef, config: {} });
    const { binding, effects, checkpoint, controller, seams } = adapter;
    const repository = 'github:' + info.repository;
    const ref = 'refs/heads/' + branch, canonicalBase = 'refs/heads/' + baseRef;
    const url = `https://github.com/${info.repository}/pull/${number}`;
    const calls = [];
    const remote = { pr: null, history: 'available', lose: null, noDiff: false };
    const currentPr = draft => ({ number, state: 'open', draft, merged: false, html_url: url });
    const codeSubject = () => phaseBinding({ graph, state, phase: 57, repository: info.common, branch, pr: number, head, base }).subject;
    t.mock.method(os, 'homedir', () => f.dir);
    const integrationFiles = [];
    const recorder = createDurableRecorder(path.join(f.dir, 'integration-receipts'));
    const evidence = path.join(worktree, '.planning', 'phases', phaseDir, 'INTEGRATION.md');
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    fs.writeFileSync(evidence, 'Fixture integration evidence\n');
    let ambiguousOrder = false;
    let ci, code, architecture;
    let pdf = { state: 'not_applicable', reason: 'pdf_review_not_configured', pr: 0, head: '' };
    const pdfCalls = [];
    const currentMerge = () => runtime.digest([head, base]).slice(0, 40);
    const review = {
      ci() { ci = { head, base, merge: currentMerge() }; },
      code() { code = { subject: codeSubject(), artifact_ref: 'sealed-code-review', state: 'current', verdict: 'pass',
        blocking_count: 0, review_completeness: 'complete' }; },
      integration({ tickets: expected = info.members, outcome = 'passed' } = {}) {
        const dispatchId = 'integration-' + (integrationFiles.length + 1);
        const tickets = expected.map(id => ({ id, pr: state[id]?.pr || 580, head: oid('2'), base: branch, branch: graph.tickets[id].branch }));
        const ticketDigest = runtime.digest(JSON.stringify(tickets));
        const ticket = buildSubject('integrator', { phase: phaseDir, repository: info.common, tickets: ticketDigest });
        fixtureReceipt(recorder, 'integrator', dispatchId, ticket);
        git(worktree, 'update-ref', 'refs/remotes/origin/main', base);
        const result = { outcome, head, base: baseRef, base_tree: git(worktree, 'rev-parse', base + '^{tree}'),
          blocking_count: outcome === 'passed' ? 0 : 1,
          findings: outcome === 'passed' ? [] : [{ id: 'fixture-hold', type: 'violation', summary: 'Fixture adverse judgment',
            evidence: 'Fixture evidence' }] };
        const sealed = artifacts.sealJudgment({ role: 'integrator', worktreePath: worktree, phase: phaseDir,
          ticketSet: tickets, base: baseRef, recorder, dispatchId, result });
        integrationFiles.push(sealed.artifact_ref);
      },
      architecture() { architecture = { authenticated: true, verdict: 'conform', subject: codeSubject(), pr: number,
        head, base_commit: base, dispatch_id: 'sealed-architecture-review' }; },
    };
    const id = (operation, pr = null, oid = head) => operation + '-' + runtime.digest(operation === 'aggregate-create'
      ? [repository, ref, canonicalBase] : [repository, ref, canonicalBase, pr, oid, base]);
    function record(operation, pr) {
      const intent_id = id(operation, pr);
      const details = { repo: info.repository, repository, common: info.common, branch, ref, base: baseRef, baseRef: canonicalBase,
        head, baseOid: base, ...(pr ? { pr } : { known_pr: null, marker: '<!-- integration-publication:fixture -->' }) };
      const entry = { intent_id, epoch: binding.epoch, lease_id: binding.lease_id, owner_id: 'fixture-owner', status: 'linked',
        operation: { action: operation, head, base: baseRef, branch: ref, canonical_branch: ref, details } };
      entry.fingerprint = runtime.digest(entry.operation);
      const local = structuredClone(entry), claim = structuredClone(entry);
      checkpoint.intents[intent_id] = local;
      effects[intent_id] = { local, claim };
      return effects[intent_id];
    }
    function settle(effect) {
      const settlement = { disposition: 'applied', evidence: { pr: number, head, draft: remote.pr.draft } };
      for (const entry of [effect.local, effect.claim]) Object.assign(entry, { status: 'settled', settlement });
    }
    const result = state => ({ pr: remote.pr?.number ?? null, draft: remote.pr?.draft ?? null, head, base: baseRef, state });
    controller.api = {
      attachEpic(graphDir, owner, options) {
        assert.deepEqual([graphDir, owner, options], [f.graph, binding, { publication: true }]);
        return binding;
      },
      pendingStagedEffects(owner, target, operations) {
        assert.deepEqual([owner, target, operations], [binding, { worktree: f.root, branch }, ['aggregate-create', 'aggregate-ready']]);
        return Object.values(effects).map(({ claim }) => claim).filter(claim => claim.status !== 'settled');
      },
    };
    Object.assign(seams, {
      aggregate: true,
      controller: { bindEffectTarget: target => target },
      phaseReview: {
        status(input) {
          assert.deepEqual([input.graphDir, input.phase, input.worktree, input.pr, input.live.headRefOid, input.live.baseRefOid],
            [f.graph, 57, worktree, number, head, base]);
          return code;
        },
        evaluateGate: () => ({ ok: true }),
        pdfReviewOwed(input) { pdfCalls.push(input); return { ...pdf }; },
      },
      artifacts: { MANIFEST_NAME: artifacts.MANIFEST_NAME, authenticatedArchivePins: (...args) => {
        const pins = artifacts.authenticatedArchivePins(...args);
        return ambiguousOrder ? pins.map(pin => pin.dispatch_id ? { ...pin, sealed_at: new Date(0).toISOString() } : pin) : pins;
      },
        currentArchitectureVerdict: () => architecture },
      readRemote(input, endpoint, _deadline, options) {
        assert.equal(input.repository, info.repository);
        const side = (name, sha) => ({ ref: name, sha, repo: { full_name: info.repository } });
        if (endpoint.startsWith('pulls?')) {
          assert.equal(options.selectHead, branch);
          if (remote.history === 'unavailable') throw new Error('fixture observation refused');
          if (remote.history === 'malformed') return [];
          if (remote.history === 'conflicting') return [[{ number }], [{ number: number + 1 }]];
          return [remote.pr ? [{ number }] : []];
        }
        if (endpoint === 'pulls/' + number) return { ...remote.pr, head: side(branch, head), base: side(baseRef, base), merge_commit_sha: ci?.merge };
        if (endpoint === 'branches/' + encodeURIComponent(branch)) return { name: branch, commit: { sha: head } };
        if (endpoint === 'branches/' + baseRef) return { name: baseRef, commit: { sha: base } };
        if (endpoint === 'git/commits/' + ci?.merge) return { sha: ci.merge, parents: [{ sha: ci.base }, { sha: ci.head }] };
        if (endpoint === `commits/${ci?.merge}/check-runs?per_page=100`) return { total_count: 1,
          check_runs: [{ head_sha: ci.merge, status: 'completed', conclusion: ci.conclusion || 'success' }] };
        if (endpoint === `commits/${ci?.merge}/status?per_page=100`) return { sha: ci.merge, total_count: 0, statuses: [] };
        assert.fail('Unexpected remote read ' + endpoint);
      },
      dispatcher: { aggregateReadyIntent: dispatcher.aggregateReadyIntent, aggregateCreatePinsVersion: 1, async aggregatePr(args, options) {
        const [operation] = args;
        const selectors = ['--graph', f.graph, '--phase', '57', '--binding', JSON.stringify(binding), '--repo', info.repository];
        assert.equal(options.env.SHIPYARD_EPIC_BINDING, JSON.stringify(binding));
        calls.push(operation);
        if (operation === 'reconcile') {
          assert.deepEqual(args, ['reconcile', ...selectors]);
          const outstanding = Object.values(effects).filter(({ claim }) => claim.status !== 'settled');
          assert.equal(outstanding.length, 1);
          const [effect] = outstanding;
          if (!remote.pr || (effect.claim.operation.action === 'aggregate-ready' && remote.pr.draft)) return result('pending');
          settle(effect);
          return result(effect.claim.operation.action === 'aggregate-create' ? 'open' : 'ready');
        }
        if (operation === 'create') {
          assert.deepEqual(args, ['create', branch, baseRef, '--expected-head', head, '--expected-base', base, ...selectors]);
          assert.equal(options.cwd, f.root);
          assert.equal(remote.pr, null);
          assert.equal(effects[id('aggregate-create')], undefined);
          if (remote.noDiff) return result('no-diff');
          const effect = record('aggregate-create');
          remote.pr = currentPr(true);
          if (remote.lose === 'create') throw new Error('fixture creation acknowledgement lost');
          settle(effect);
          return result('open');
        }
        assert.deepEqual(args, ['ready', branch, '--pr', String(number), '--head', head, ...selectors]);
        assert.equal(options.cwd, worktree);
        assert.equal(remote.pr.draft, true);
        const subject = { worktree, graphDir: f.graph, phase: 57, pr: number, live: { headRefName: branch, headRefOid: head,
          baseRefName: baseRef, baseRefOid: base, state: 'OPEN', number } };
        assert.equal(options.aggregateReview(subject), true);
        const effect = record('aggregate-ready', number);
        if (remote.redAtFence) ci.conclusion = 'failure';
        if (!options.aggregateReview(subject)) throw new Error('fixture readiness fence refused');
        remote.pr = currentPr(false);
        if (remote.lose === 'ready') throw new Error('fixture readiness acknowledgement lost');
        settle(effect);
        return result('ready');
      } },
    });
    return { ...adapter, remote, calls, review, currentPr, id, integrationFiles, tieIntegrationOrder: () => { ambiguousOrder = true; },
      pdfCalls, worktree, number, repo: info.repository,
      pdf: (state, reason = 'pdf_review_' + state) => { pdf = { state, reason, pr: number, head }; },
      moveHead: () => { head = moveHead(); }, moveBase: () => { base = f.commit({ updated: true }); } };
  }

  test('production aggregate creates one protected draft only from authoritative absence', async t => {
    const f = aggregateFixture(t);
    const dispatcher = f.seams.dispatcher;
    delete f.seams.dispatcher;
    assert.equal((await f.iterate()).reason, 'aggregate_protected_dispatch_unavailable');
    f.seams.dispatcher = dispatcher;
    for (const [history, reason] of [['unavailable', 'aggregate_observation_unavailable'],
      ['malformed', 'aggregate_observation_unavailable'], ['conflicting', 'aggregate_history_conflicting']]) {
      f.remote.history = history;
      assert.equal((await f.iterate()).reason, reason);
    }
    f.remote.history = 'available';
    f.remote.pr = { ...f.currentPr(true), state: 'closed' };
    assert.equal((await f.iterate()).reason, 'aggregate_history_conflicting');
    assert.deepEqual(f.calls, []);
    f.remote.pr = null;
    f.remote.noDiff = true;
    assert.equal((await f.iterate()).reason, 'aggregate_no_diff');
    assert.equal(f.remote.pr, null);
    f.remote.noDiff = false;
    const created = await f.iterate();
    assert.equal(created.kind, 'effect_requested');
    assert.equal(created.action.kind, 'aggregate_create');
    assert.equal(created.action.pr, null);
    assert.equal(created.action.base_ref, 'main');
    assert.equal(created.reservation.durable_reservation, f.id('aggregate-create'));
    assert.equal(f.remote.pr.draft, true);
    assert.equal((await f.iterate()).reason, 'aggregate_ci_unverified');
    assert.deepEqual(f.calls, ['create', 'create']);
  });

  test('production aggregate reconciles lost creation acknowledgement and refuses an ambiguous successor', async t => {
    const f = aggregateFixture(t);
    f.remote.lose = 'create';
    assert.equal((await f.iterate()).reason, 'aggregate_request_disposition_unknown');
    const pr = f.remote.pr;
    f.remote.pr = null;
    assert.equal((await f.iterate()).reason, 'aggregate_effect_pending');
    const { claim } = f.effects[f.id('aggregate-create')];
    claim.operation.details.branch = 'epic/58';
    assert.equal((await f.iterate()).reason, 'aggregate_effect_identity_unverified');
    claim.operation.details.branch = 'epic/57';
    f.remote.pr = pr;
    const recovered = await f.iterate();
    assert.equal(recovered.kind, 'verified');
    assert.equal(recovered.action.kind, 'aggregate_create');
    assert.equal(recovered.progress.result.pr, pr.number);
    assert.equal(recovered.progress.result.draft, true);
    assert.equal((await f.iterate()).reason, 'aggregate_ci_unverified');
    assert.deepEqual(f.calls, ['create', 'reconcile', 'reconcile']);
  });

  test('production draft readiness uses the protected fence and reconciles a lost ready acknowledgement', async t => {
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(true);
    for (const attest of Object.values(f.review)) attest();
    f.remote.lose = 'ready';
    assert.equal((await f.iterate()).reason, 'aggregate_request_disposition_unknown');
    assert.equal(f.remote.pr.draft, false);
    const recovered = await f.iterate();
    assert.equal(recovered.kind, 'verified');
    assert.equal(recovered.action.kind, 'aggregate_handoff');
    assert.equal(recovered.progress.result.base, recovered.action.base);
    const handoff = await f.iterate();
    assert.equal(handoff.kind, 'human_action');
    assert.equal(handoff.reason, 'merge_aggregate_via_existing_policy');
    assert.deepEqual(f.calls, ['ready', 'reconcile']);
  });

  test('aggregate readiness follows the current authenticated integration judgment', async t => {
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(false);
    f.review.ci();
    f.review.code();
    f.review.architecture();
    f.review.integration({ outcome: 'human-review-required' });
    assert.equal((await f.iterate()).reason, 'aggregate_integration_review_unverified');
    f.review.integration();
    assert.equal((await f.iterate()).reason, 'merge_aggregate_via_existing_policy');
    f.review.integration({ outcome: 'needs-fix' });
    assert.equal((await f.iterate()).reason, 'aggregate_integration_review_unverified');
    f.review.integration();
    assert.equal((await f.iterate()).reason, 'merge_aggregate_via_existing_policy');
    f.tieIntegrationOrder();
    assert.equal((await f.iterate()).reason, 'aggregate_integration_review_unverified');
    assert.equal(f.integrationFiles.length, 4);
    assert.ok(f.integrationFiles.every(file => fs.existsSync(file)));
    assert.deepEqual(f.calls, []);
  });

  test('aggregate readiness accepts a report-mode review whose criteria are unmet or unanswered', async t => {
    const core = require(path.join(scripts, 'code-review-core.cjs'));
    const criteria = [1, 2].map(index => ({ ticket: 'T-57-01', index, path: '.planning/plan.md', line: index, occurrence: 1,
      occurrences: 1, line_text: '- Behavior ' + index, text: 'Behavior ' + index, files: ['source.js'] }));
    const answer = findings => ({ review_completeness: 'complete', limitations: [], unresolved_sources: [], findings,
      dispositions: [], criteria: [{ ticket: 'T-57-01', index: 1, verdict: 'not met', evidence: 'no guard' }] });
    const blocker = { id: 'model-blocker', rule: 'source-error', severity: 'BLOCKER', path: 'source.js', line: 1,
      line_text: 'broken', summary: 'Broken source', failure_scenario: 'A caller fails.',
      fix_ticket: { title: 'Repair', scope: 'Repair source', files: ['source.js'], depends_on: [] } };
    const normalized = findings => {
      const { verdict, blocking_count, review_completeness } = core.normalizeFinal(answer(findings), [], { round: 1,
        scope: 'full', criteria, criteriaReportOnly: true, readSource: () => 'broken\n' });
      return { verdict, blocking_count, review_completeness };
    };
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(false);
    for (const attest of Object.values(f.review)) attest();
    const status = f.seams.phaseReview.status;
    let findings = [];
    f.seams.phaseReview.status = input => ({ ...status(input), ...normalized(findings) });
    assert.equal((await f.iterate()).reason, 'merge_aggregate_via_existing_policy');
    findings = [blocker];
    assert.equal((await f.iterate()).reason, 'aggregate_code_review_unverified');
    assert.deepEqual(f.calls, []);
  });

  test('aggregate readiness refuses later red CI on the same synthetic merge at the effect fence', async t => {
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(true);
    for (const attest of Object.values(f.review)) attest();
    f.remote.redAtFence = true;
    assert.equal((await f.iterate()).reason, 'aggregate_request_disposition_unknown');
    assert.equal(f.remote.pr.draft, true);
    assert.deepEqual(f.calls, ['ready']);
  });

  for (const moving of ['Head', 'Base']) {
    test(`production already-ready aggregate re-owes CI and reviews after ${moving.toLowerCase()}-only movement`, async t => {
      const f = aggregateFixture(t);
      f.remote.pr = f.currentPr(false);
      for (const attest of Object.values(f.review)) attest();
      const original = await f.iterate();
      assert.equal(original.kind, 'human_action');
      assert.equal(original.reason, 'merge_aggregate_via_existing_policy');
      f['move' + moving]();
      assert.equal((await f.iterate()).reason, 'aggregate_ci_unverified');
      f.review.ci();
      assert.equal((await f.iterate()).reason, 'aggregate_code_review_unverified');
      f.review.code();
      assert.equal((await f.iterate()).reason, 'aggregate_integration_review_unverified');
      f.review.integration({ tickets: ['T-57-01', 'T-58-01'] });
      assert.equal((await f.iterate()).reason, 'aggregate_integration_review_unverified');
      f.review.integration();
      assert.equal((await f.iterate()).reason, 'aggregate_architecture_review_unverified');
      f.review.architecture();
      const refreshed = await f.iterate();
      assert.equal(refreshed.reason, 'merge_aggregate_via_existing_policy');
      const changed = moving.toLowerCase(), stable = changed === 'head' ? 'base' : 'head';
      assert.notEqual(refreshed.action[changed], original.action[changed]);
      assert.equal(refreshed.action[stable], original.action[stable]);
      assert.deepEqual(f.calls, []);
    });
  }

  for (const state of ['owed', 'human', 'unknown', 'unavailable_runtime']) {
    test(`REQ-256 aggregate readiness refuses while the pdf-review is ${state}`, async t => {
      const f = aggregateFixture(t);
      f.remote.pr = f.currentPr(false);
      for (const attest of Object.values(f.review)) attest();
      f.pdf(state);
      const refused = await f.iterate();
      assert.equal(refused.reason, 'aggregate_pdf_review_owed');
      assert.notEqual(refused.kind, 'human_action');
      assert.deepEqual(f.pdfCalls.at(-1), { worktree: f.worktree, repo: f.repo, pr: f.number });
      assert.deepEqual(f.calls, []);
      f.pdf('not_applicable', 'pdf_review_skipped');
      assert.equal((await f.iterate()).reason, 'merge_aggregate_via_existing_policy');
    });
  }

  for (const state of ['not_applicable', 'done']) {
    test(`REQ-256 aggregate readiness passes when the pdf-review is ${state}`, async t => {
      const f = aggregateFixture(t);
      f.remote.pr = f.currentPr(false);
      for (const attest of Object.values(f.review)) attest();
      f.pdf(state);
      const handoff = await f.iterate();
      assert.equal(handoff.kind, 'human_action');
      assert.equal(handoff.reason, 'merge_aggregate_via_existing_policy');
      assert.ok(f.pdfCalls.length > 0);
      assert.deepEqual(f.calls, []);
    });
  }

  test('REQ-256 a draft aggregate stays draft while the pdf-review is owed and is readied once it is done', async t => {
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(true);
    for (const attest of Object.values(f.review)) attest();
    f.pdf('owed');
    assert.equal((await f.iterate()).reason, 'aggregate_pdf_review_owed');
    assert.equal(f.remote.pr.draft, true);
    assert.deepEqual(f.calls, []);
    f.pdf('done');
    const ready = await f.iterate();
    assert.notEqual(ready.reason, 'aggregate_pdf_review_owed');
    assert.deepEqual(f.calls, ['ready']);
    assert.equal(f.remote.pr.draft, false);
  });

  test('REQ-256 the pdf-review term follows the architecture term and an unreadable answer refuses', async t => {
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(false);
    for (const [name, attest] of Object.entries(f.review)) if (name !== 'architecture') attest();
    f.pdf('owed');
    assert.equal((await f.iterate()).reason, 'aggregate_architecture_review_unverified');
    assert.deepEqual(f.pdfCalls, []);
    f.review.architecture();
    const answers = [undefined, null, {}, { state: 'maybe' }];
    for (const answer of answers) {
      f.seams.phaseReview.pdfReviewOwed = () => answer;
      assert.equal((await f.iterate()).reason, 'aggregate_pdf_review_owed', JSON.stringify(answer));
    }
  });

  test('REQ-256 a review seam without pdfReviewOwed is refused as an unavailable boundary', async t => {
    const f = aggregateFixture(t);
    f.remote.pr = f.currentPr(false);
    for (const attest of Object.values(f.review)) attest();
    delete f.seams.phaseReview.pdfReviewOwed;
    assert.equal((await f.iterate()).reason, 'aggregate_review_boundary_unavailable');
    assert.deepEqual(f.pdfCalls, []);
  });

  test('production publication takes the authenticated head from a branch-only board row and verifies PR readback', async t => {
    const f = fixture(t);
    t.mock.method(os, 'homedir', () => f.dir);
    const graph = JSON.parse(fs.readFileSync(path.join(f.graph, 'tickets.json'), 'utf8'));
    const ticket = 'T-57-01';
    const declared = graph.tickets[ticket];
    declared.plan = '.planning/fixture-plan.md';
    declared.primary_parent = 'T-57-02';
    declared.title = 'Fixture publication';
    fs.mkdirSync(path.join(f.root, 'plugins/delivery-pipeline/.claude-plugin'), { recursive: true });
    write(path.join(f.root, 'plugins/delivery-pipeline/.claude-plugin/plugin.json'), { name: 'shipyard' });
    fs.writeFileSync(path.join(f.root, declared.plan), 'Fixture PLAN\n');
    write(path.join(f.graph, 'tickets.json'), graph);
    const base = f.approve();
    const info = coordinator.resolveScope(f.graph, 57);
    const worktree = path.join(f.dir, 'executor');
    git(f.root, 'worktree', 'add', '-b', declared.branch, worktree, base);
    git(worktree, 'commit', '--allow-empty', '-m', 'completed executor fixture');
    const head = git(worktree, 'rev-parse', 'HEAD');
    const claim = 'successor-' + randomUUID();
    const dispatch = 'dd-' + randomUUID();
    const nativeId = 'executor-native';
    const receiptStore = path.join(f.dir, 'receipts');
    const baseRef = 'refs/remotes/origin/' + declared.epic;
    git(f.root, 'update-ref', baseRef, base);
    git(f.root, 'branch', declared.epic, base);
    const fingerprint = sha('e');
    const link = { attempt: claim, epoch: 0, graph_dir: f.graph, ticket, runtime: 'codex', role: 'executor',
      dispatch_id: nativeId, controller_dispatch_id: dispatch, capacity_id: claim, fingerprint };
    const recorder = createDurableRecorder(receiptStore);
    const authenticated = fixtureReceipt(recorder, 'executor', nativeId, ticket);
    const outerRecord = () => ({ ...authenticated, epic: link, run_id: 'original-executor-run',
      receipt: { ...authenticated.receipt, dispatch_id: observedDispatchId } });
    let observedDispatchId = nativeId;
    const record = outerRecord();
    fs.writeFileSync(path.join(worktree, artifacts.PR_BODY_NAME), `Ticket: ${ticket}\n\nFixture handback\n`);
    fs.writeFileSync(path.join(worktree, artifacts.EVIDENCE_NAME), 'Fixture executor evidence\n');
    const artifact = artifacts.seal({ role: 'executor', ticket, base: baseRef, recorder, dispatchId: nativeId,
      worktreePath: worktree, result: { id: ticket, status: 'committed', blocking_count: 0 } });
    const artifactBytes = fs.readFileSync(artifact.artifact_ref);
    const entry = {
      kind: 'successor', status: 'native', attempt: claim, ticket, epoch: 0, fingerprint, worktree,
      branch: 'refs/heads/' + declared.branch, head: base,
      plan: runtime.digest(fs.readFileSync(path.join(f.root, declared.plan))),
      base: { base: declared.epic, oid: base, ref: baseRef }, repository: 'github:' + info.repository,
      checkout: { common: info.common, repository: 'github:' + info.repository },
      dispatched: 'linked', dispatch_id: dispatch, detached_pid: 1234,
      native_dispatch: { dispatch_id: nativeId, spawn_started: true, receipt_store: receiptStore, result_digest: runtime.digest(artifact) },
    };
    const state = { [ticket]: { status: 'branched', branch: declared.branch, base: declared.epic, base_oid: base } };
    write(path.join(f.graph, 'delivery-state.json'), { tickets: state });
    const attempts = { [claim]: entry };
    const make = epoch => scopedAdapter(f, info, state, { publish: [ticket, 'T-58-01'] }, attempts, epoch);
    const sameEpoch = make(0);
    const takeover = make(1);
    const placement = { intent_id: claim, identity: { repository: info.common, graph_dir: f.graph, phase: 57 },
      epoch: 0, fingerprint, status: 'linked' };
    sameEpoch.effects[claim] = takeover.effects[claim] = { local: { ...placement }, claim: { ...placement } };
    let recoveryCalls = 0, publishCalls = 0, publishedBase = base, liveBase = base, ledgerValue = true;
    let stableBaseReads = Infinity;
    const intent = 'publish-' + claim;
    const pr = 710;
    function settlePublication(adapter, disposition) {
      const effect = { intent_id: intent, identity: placement.identity, epoch: 0, lease_id: 'original-owner', owner_id: 'original',
        fingerprint: sha('1'), status: disposition, operation: { action: 'ticket-publish', head, base, branch: entry.branch,
          details: { ticket, attempt: claim, initial_head: head, initial_ref: entry.branch, base_oid: base, base: declared.epic,
            graph_dir: f.graph, common: info.common, repo: info.repository, worktree, dispatch_id: nativeId,
            boundary_store: receiptStore, owner_epoch: 0, artifact: artifact.artifact_ref, artifact_digest: artifact.artifact_digest } } };
      if (disposition === 'settled') effect.settlement = { disposition: 'applied', evidence: { pr, head, ledger: true } };
      adapter.checkpoint.intents[intent] = effect;
      adapter.effects[intent] = { local: effect, claim: { ...effect, ...(disposition === 'settled' &&
        { fingerprint: sha('2'), original_fingerprint: sha('1'), progress: { pr, head, ledger: ledgerValue } }) } };
    }
    function observe(adapter) {
      Object.assign(adapter.seams, {
        publish: true,
        boundary: {
          reconcileEpicNative(input, options) {
            assert.deepEqual(input, { graphDir: f.graph, attempt: claim });
            assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), adapter.binding);
            recoveryCalls++;
            entry.status = 'settled';
            const receipt_digest = runtime.digest(record);
            Object.assign(entry.native_dispatch, { quiescent: true, receipt_digest });
            for (const effect of Object.values(adapter.effects[claim])) {
              Object.assign(effect, { status: 'settled', settlement: { disposition: 'applied', evidence: { receipt_digest } } });
            }
          },
          createDurableRecorder(store) {
            assert.equal(store, receiptStore);
            return { getVerifiedRecord: outerRecord, getReservation: () => ({ epic: link }) };
          },
        },
        dispatcher: {
          statusOnce(id) {
            assert.equal(id, dispatch);
            return { dispatch_id: id, status: 'exited-ok', role: 'executor', runtime: 'codex', ticket,
              boundary_store: receiptStore, run_id: record.run_id, boundary_dispatch_id: nativeId,
              result: { status: 'committed', artifact } };
          },
          launch() { assert.fail('publication attempted a new executor or guard'); },
          publish(argv, options) {
            assert.equal(adapter.binding.epoch, 0);
            assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), adapter.binding);
            assert.equal(options.cwd, worktree);
            assert.deepEqual(argv, [ticket, '--graph-dir', f.graph, '--claim', claim, '--boundary-store', receiptStore,
              '--dispatch-id', nativeId, '--artifact', artifact.artifact_ref, '--artifact-digest', artifact.artifact_digest]);
            options.beforeEffect(process.execPath, [path.join(scripts, 'base-merge.cjs')], worktree);
            publishCalls++;
            settlePublication(adapter, 'settled');
          },
          main(argv, _output, options) {
            assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), adapter.binding);
            assert.deepEqual(argv, ['publish-reconcile', ticket, '--claim', claim, '--graph-dir', f.graph]);
            settlePublication(adapter, 'settled');
            return 0;
          },
        },
        artifacts: { validate(input) { return artifacts.validate({ ...input, recorder }); } },
        readRemote(scope, endpoint) {
          assert.equal(scope.repository, info.repository);
          if (endpoint.startsWith('branches/')) {
            assert.equal(endpoint, 'branches/' + encodeURIComponent(declared.epic));
            const sha = stableBaseReads-- > 0 ? liveBase : oid('8');
            return { name: declared.epic, commit: { sha } };
          }
          assert.equal(endpoint, 'pulls/' + pr);
          const repo = { full_name: info.repository };
          return { number: pr, state: 'open', head: { ref: declared.branch, sha: head, repo },
            base: { ref: declared.epic, sha: publishedBase, repo } };
        },
      });
    }
    observe(sameEpoch);
    observe(takeover);

    const recovered = await takeover.iterate();
    assert.equal(recovered.kind, 'verified');
    assert.equal(recovered.progress.lineage.receipt_id, runtime.digest(record));
    assert.equal(recovered.progress.lineage.attempt_id, claim);
    assert.equal(recovered.action.epoch, 0);
    const priorEpoch = await takeover.iterate();
    assert.equal(priorEpoch.reason, 'prior_epoch_publication_adoption_unavailable');
    assert.equal(priorEpoch.action.head, head);
    assert.equal(priorEpoch.action.attempt.receipt_id, recovered.progress.lineage.receipt_id);
    assert.equal(priorEpoch.original_epoch, 0);
    assert.equal(recoveryCalls, 1);
    assert.equal(publishCalls, 0);

    observedDispatchId = 'foreign-dispatch';
    assert.equal((await sameEpoch.iterate()).reason, 'publication_artifact_unverified');
    observedDispatchId = nativeId;
    git(worktree, 'commit', '--allow-empty', '-m', 'moved sealed head');
    assert.equal((await sameEpoch.iterate()).reason, 'publication_artifact_unverified');
    git(worktree, 'update-ref', 'HEAD', head);
    git(worktree, 'update-ref', baseRef, head);
    assert.equal((await sameEpoch.iterate()).reason, 'publication_artifact_unverified');
    git(worktree, 'update-ref', baseRef, base);
    liveBase = oid('8');
    assert.equal((await sameEpoch.iterate()).reason, 'publication_base_moved');
    assert.equal(publishCalls, 0);
    liveBase = base;
    stableBaseReads = 2;
    assert.equal((await sameEpoch.iterate()).reason, 'publication_base_moved');
    assert.equal(publishCalls, 0);
    stableBaseReads = 3;
    assert.equal((await sameEpoch.iterate()).reason, 'publication_base_moved');
    assert.equal(publishCalls, 0);
    stableBaseReads = Infinity;
    const published = await sameEpoch.iterate();
    assert.equal(published.kind, 'effect_requested');
    assert.deepEqual([published.action.head, published.action.base, published.action.base_ref], [head, base, declared.epic]);
    assert.equal(published.reservation.durable_reservation, intent);
    assert.equal(publishCalls, 1);
    assert.deepEqual(fs.readFileSync(artifact.artifact_ref), artifactBytes);

    settlePublication(takeover, 'linked');
    publishedBase = oid('8');
    assert.equal((await takeover.iterate()).reason, 'exact_pr_subject_unverified');
    settlePublication(takeover, 'linked');
    publishedBase = base;
    ledgerValue = false;
    settlePublication(takeover, 'settled');
    assert.notEqual((await takeover.iterate()).kind, 'verified');
    ledgerValue = true;
    settlePublication(takeover, 'linked');
    const readback = await takeover.iterate();
    assert.equal(readback.kind, 'verified');
    assert.deepEqual(readback.progress.result, { pr, head, base, base_ref: declared.epic });
    assert.equal(publishCalls, 1);
  });

  function executorPublication(t) {
    const f = fixture(t);
    t.mock.method(os, 'homedir', () => f.dir);
    const graphFile = path.join(f.graph, 'tickets.json');
    const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
    const ticket = 'T-57-01';
    const declared = graph.tickets[ticket];
    declared.plan = '.planning/fixture-plan.md';
    declared.title = 'Fixture publication';
    fs.mkdirSync(path.join(f.root, 'plugins/delivery-pipeline/.claude-plugin'), { recursive: true });
    write(path.join(f.root, 'plugins/delivery-pipeline/.claude-plugin/plugin.json'), { name: 'shipyard' });
    fs.writeFileSync(path.join(f.root, declared.plan), 'Fixture PLAN\n');
    write(graphFile, graph);
    const base = f.commit({ git: { base_branch: 'main' }, ship: { epic_enrollments: { pilot: f.grant(57) } } });
    f.remoteAt(base);
    const baseRef = 'refs/remotes/origin/main';
    git(f.root, 'update-ref', baseRef, base);
    const info = coordinator.resolveScope(f.graph, 57);
    const repository = 'github:' + info.repository;
    const identity = { repository: info.common, graph_dir: f.graph, phase: 57 };
    const worktree = path.join(f.dir, 'executor');
    const receiptStore = path.join(f.dir, 'receipts');
    const recorder = createDurableRecorder(receiptStore);
    const attempts = {}, records = {}, outcomes = {}, state = {}, actionable = {};
    const adapter = scopedAdapter(f, info, state, actionable, attempts, 0);
    const pr = 710;
    const counts = { launches: 0, publications: 0 };
    let artifact, head;
    const claimFor = claim => ({ kind: 'successor', attempt: claim, ticket, epoch: 0, status: 'pending', repository,
      plan: runtime.digest(fs.readFileSync(path.join(f.root, declared.plan))), digest: sha('d'), policy: sha('e') });
    function prepare(entry) {
      if (!fs.existsSync(worktree)) git(f.root, 'worktree', 'add', '-b', declared.branch, worktree, base);
      return Object.assign(entry, { status: 'prepared', runtime: 'codex', fingerprint: sha('7'), worktree, head: base,
        branch: 'refs/heads/' + declared.branch, base: { base: 'main', oid: base, ref: baseRef },
        checkout: { common: info.common, repository } });
    }
    function settle(entry, outcome) {
      const dispatch = 'dd-' + randomUUID();
      Object.assign(entry, { status: 'settled', dispatched: 'linked', dispatch_id: dispatch, dispatcher_pid: 4321, detached_pid: 1234 });
      const effect = { intent_id: entry.attempt, identity, epoch: 0, fingerprint: entry.fingerprint, status: 'settled' };
      if (outcome === 'released') {
        effect.settlement = { disposition: 'not_applied', evidence: { receipt_digest: runtime.digest(entry) } };
      } else {
        const nativeId = 'native-' + entry.attempt;
        const link = { attempt: entry.attempt, epoch: 0, graph_dir: f.graph, ticket, runtime: 'codex', role: 'executor',
          dispatch_id: nativeId, controller_dispatch_id: dispatch, capacity_id: entry.attempt, fingerprint: entry.fingerprint };
        const record = records[nativeId] = { ...fixtureReceipt(recorder, 'executor', nativeId, ticket), epic: link,
          run_id: 'run-' + entry.attempt };
        if (outcome === 'committed' && !artifact) {
          git(worktree, 'commit', '--allow-empty', '-m', 'completed executor fixture');
          head = git(worktree, 'rev-parse', 'HEAD');
          fs.writeFileSync(path.join(worktree, artifacts.PR_BODY_NAME), `Ticket: ${ticket}\n\nFixture handback\n`);
          fs.writeFileSync(path.join(worktree, artifacts.EVIDENCE_NAME), 'Fixture executor evidence\n');
          artifact = artifacts.seal({ role: 'executor', ticket, base: baseRef, recorder, dispatchId: nativeId,
            worktreePath: worktree, result: { id: ticket, status: 'committed', blocking_count: 0 } });
        }
        entry.native_dispatch = { dispatch_id: nativeId, spawn_started: true, quiescent: true, receipt_store: receiptStore,
          receipt_digest: runtime.digest(record), ...(outcome === 'committed' && { result_digest: runtime.digest(artifact) }) };
        outcomes[dispatch] = { nativeId, outcome, run_id: record.run_id };
        effect.settlement = { disposition: 'applied', evidence: { receipt_digest: entry.native_dispatch.receipt_digest } };
      }
      adapter.effects[entry.attempt] = { local: effect, claim: { ...effect } };
      return entry;
    }
    function settlePublication(claim) {
      const entry = attempts[claim];
      const intent = 'publish-' + claim;
      const effect = { intent_id: intent, identity, epoch: 0, lease_id: 'current-owner', owner_id: 'current', fingerprint: sha('1'),
        status: 'settled', settlement: { disposition: 'applied', evidence: { pr, head, ledger: true, reviewers: true } },
        operation: { action: 'ticket-publish', head, base, branch: entry.branch, details: { ticket, attempt: claim,
          initial_head: head, initial_ref: entry.branch, base_oid: base, base: 'main', graph_dir: f.graph, common: info.common,
          repo: info.repository, worktree, dispatch_id: entry.native_dispatch.dispatch_id, boundary_store: receiptStore,
          owner_epoch: 0, artifact: artifact.artifact_ref, artifact_digest: artifact.artifact_digest } } };
      adapter.checkpoint.intents[intent] = effect;
      adapter.effects[intent] = { local: effect, claim: { ...effect, fingerprint: sha('2'), original_fingerprint: sha('1'),
        progress: { pr, head, ledger: true, reinit: 'complete' } } };
    }
    Object.assign(adapter.seams, {
      publish: true,
      boundary: { createDurableRecorder(store) {
        assert.equal(store, receiptStore);
        return { getVerifiedRecord: id => records[id] ?? null, getReservation: id => records[id] && { epic: records[id].epic } };
      } },
      dispatcher: {
        statusOnce(id) {
          const { nativeId, outcome, run_id } = outcomes[id];
          const committed = outcome === 'committed';
          return { dispatch_id: id, status: committed ? 'exited-ok' : 'exited-failed', role: 'executor', runtime: 'codex', ticket,
            boundary_store: receiptStore, run_id, boundary_dispatch_id: nativeId,
            result: committed ? { status: 'committed', artifact } : { status: 'failed' } };
        },
        launch() { assert.fail('the fixture did not expect an executor launch'); },
        publish(argv, options) {
          assert.equal(options.cwd, worktree);
          counts.publications++;
          settlePublication(argv[argv.indexOf('--claim') + 1]);
        },
      },
      artifacts: { validate: input => artifacts.validate({ ...input, recorder }) },
      readRemote(_scope, endpoint) {
        if (endpoint.startsWith('branches/')) {
          assert.equal(endpoint, 'branches/main');
          return { name: 'main', commit: { sha: base } };
        }
        assert.equal(endpoint, 'pulls/' + pr);
        const repo = { full_name: info.repository };
        return { number: pr, state: 'open', head: { ref: declared.branch, sha: head, repo }, base: { ref: 'main', sha: base, repo } };
      },
    });
    return { f, info, ticket, declared, base, worktree, attempts, state, actionable, adapter, counts, claimFor, prepare, settle,
      head: () => head };
  }

  test('a committed executor whose branch is absent from the remote is published once and not launched again', async t => {
    const fx = executorPublication(t);
    const { f, info, ticket, attempts, state, actionable, adapter, counts } = fx;
    const bin = path.join(f.dir, 'sync-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), [
      '#!/bin/sh',
      'case "$1 $2" in',
      '  "pr list") echo "[]";;',
      '  "api "*) case "$2" in */branches) printf "main\\n";; *) exit 1;; esac;;',
      '  *) exit 1;;',
      'esac', '',
    ].join('\n'), { mode: 0o700 });
    const { runScopedStateSync } = require(path.join(scripts, 'state-sync.cjs'));
    async function refresh() {
      const previous = { PATH: process.env.PATH, HOME: process.env.HOME };
      Object.assign(process.env, { PATH: bin + path.delimiter + previous.PATH, HOME: f.dir });
      let result;
      try { result = await runScopedStateSync(f.graph, ['--graph', f.graph], Date.now() + 120_000); }
      finally { Object.assign(process.env, previous); }
      assert.equal(result.ok, true, JSON.stringify(result));
      const board = JSON.parse(fs.readFileSync(path.join(f.graph, 'delivery-state.json'), 'utf8'));
      const front = JSON.parse(fs.readFileSync(path.join(f.graph, 'delivery-front.json'), 'utf8'));
      for (const id of info.members) state[id] = { ...board[id], base_oid: fx.base };
      Object.assign(actionable, front.actionable);
      return board[ticket];
    }
    Object.assign(adapter.seams, { executor: true, admission: {
      scopedFront: () => ({ candidates: actionable.execute.filter(id => !Object.values(attempts)
        .some(entry => entry.ticket === id && entry.status !== 'settled')) }),
      trackerChallenge(input) {
        const claim = input.claim || 'successor-' + randomUUID();
        attempts[claim] ??= fx.claimFor(claim);
        return { claim, stage: input.stage, tracker_required: false, challenge: 'nonce-' + input.stage,
          expires_at: Date.now() + 60_000 };
      },
      prepare(input) {
        const entry = fx.prepare(attempts[input.claim]);
        entry.status = 'setup';
        return { claim: input.claim, graph_dir: f.graph, worktree: fx.worktree, base: entry.base };
      },
      confirmSetup(input) {
        const entry = attempts[input.claim];
        entry.status = 'prepared';
        return { claim: input.claim, graph_dir: f.graph, worktree: fx.worktree, base: entry.base, status: 'prepared' };
      },
    } });
    adapter.seams.dispatcher.launch = (argv, options) => {
      assert.equal(options.cwd, fx.worktree);
      counts.launches++;
      return { dispatch_id: fx.settle(attempts[argv[argv.indexOf('--claim') + 1]], 'committed').dispatch_id };
    };

    const before = await refresh();
    assert.deepEqual([before.status, before.pr], ['pending', null]);
    assert.ok(actionable.execute.includes(ticket));
    const launched = await adapter.iterate();
    assert.equal(launched.kind, 'effect_requested', JSON.stringify(launched));
    assert.equal(launched.action.kind, 'launch_successor');

    const after = await refresh();
    assert.deepEqual([after.status, after.pr], ['pending', null]);
    assert.ok(actionable.execute.includes(ticket));
    assert.deepEqual(actionable.publish, []);
    const published = await adapter.iterate();
    assert.equal(published.kind, 'effect_requested', JSON.stringify(published));
    assert.equal(published.action.kind, 'publish');
    assert.deepEqual([published.action.head, published.action.base, published.action.base_ref], [fx.head(), fx.base, 'main']);
    assert.deepEqual(counts, { launches: 1, publications: 1 });
  });

  test('a settled comment finding gets one further successor launch and a repeat gets none', async t => {
    const fx = executorPublication(t);
    const { ticket, attempts, state, actionable, adapter, counts } = fx;
    const { commentRetryFor } = require(path.join(scripts, 'epic-admission.cjs'));
    state[ticket] = { status: 'pending', base: 'main', base_oid: fx.base };
    actionable.execute = [ticket];
    const finding = { findings: [{ path: 'owned.txt', line: 1, text: '// narrate' }], head: fx.base, tree: sha('9') };
    const claims = [];
    Object.assign(adapter.seams, { executor: true, admission: {
      scopedFront: () => ({ candidates: Object.values(attempts).some(entry => entry.status !== 'settled') ? [] : [ticket] }),
      trackerChallenge(input) {
        const claim = input.claim || 'successor-' + randomUUID();
        if (!attempts[claim]) {
          const entry = fx.claimFor(claim);
          attempts[claim] = { ...entry, ...commentRetryFor(attempts, entry) };
          claims.push(claim);
        }
        return { claim, stage: input.stage, tracker_required: false, challenge: 'nonce-' + input.stage,
          expires_at: Date.now() + 60_000 };
      },
      prepare(input) {
        const entry = Object.assign(fx.prepare(attempts[input.claim]), { status: 'setup' });
        return { claim: input.claim, graph_dir: fx.f.graph, worktree: fx.worktree, base: entry.base };
      },
      confirmSetup(input) {
        const entry = Object.assign(attempts[input.claim], { status: 'prepared' });
        return { claim: input.claim, graph_dir: fx.f.graph, worktree: fx.worktree, base: entry.base, status: 'prepared' };
      },
    } });
    adapter.seams.boundary.reconcileEpicNative = async () => {};
    adapter.seams.dispatcher.launch = argv => {
      const entry = attempts[argv[argv.indexOf('--claim') + 1]];
      const { dispatch_id } = fx.settle(entry, 'failed');
      Object.assign(entry, counts.launches++ ? { status: 'native' } : { comment_finding: finding });
      return { dispatch_id };
    };

    const first = await adapter.iterate();
    assert.deepEqual([first.kind, first.action?.kind], ['effect_requested', 'launch_successor'], JSON.stringify(first));
    assert.equal(attempts[claims[0]].comment_retry, undefined);

    const second = await adapter.iterate();
    assert.deepEqual([second.kind, second.action?.kind], ['effect_requested', 'launch_successor'], JSON.stringify(second));
    assert.equal(claims.length, 2);
    assert.deepEqual(attempts[claims[1]].comment_retry, { previous: claims[0], ...finding });

    for (let round = 0; round < 2; round++) {
      const after = await adapter.iterate();
      assert.deepEqual([after.kind, after.reason], ['hold', 'linked_native_disposition_unverified'], JSON.stringify(after));
    }
    assert.deepEqual({ launches: counts.launches, claims: claims.length }, { launches: 2, claims: 2 });
  });

  for (const prior of ['released', 'failed']) {
    test('publication selects the one committed retry after a ' + prior + ' executor attempt in the same epoch', async t => {
      const fx = executorPublication(t);
      const { ticket, declared, attempts, state, actionable, adapter, counts } = fx;
      state[ticket] = { status: 'branched', branch: declared.branch, base: 'main', base_oid: fx.base };
      actionable.publish = [ticket];
      const first = 'successor-' + randomUUID(), retry = 'successor-' + randomUUID();
      attempts[first] = fx.settle(fx.prepare(fx.claimFor(first)), prior);
      attempts[retry] = fx.settle(fx.prepare(fx.claimFor(retry)), 'committed');
      const duplicate = 'successor-' + randomUUID();
      attempts[duplicate] = fx.settle(fx.prepare(fx.claimFor(duplicate)), 'committed');
      assert.equal((await adapter.iterate()).reason, 'publication_artifact_unverified');
      delete attempts[duplicate];
      const published = await adapter.iterate();
      assert.equal(published.kind, 'effect_requested', JSON.stringify(published));
      assert.equal(published.action.attempt.attempt_id, retry);
      assert.equal(published.action.head, fx.head());
      assert.deepEqual(counts, { launches: 0, publications: 1 });
    });
  }

  function publicationSnapshot(fx, candidates) {
    const other = fx.info.members.find(id => id !== fx.ticket);
    fx.state[other] = { status: 'pending', branch: 'ticket/' + other, base: 'main', base_oid: oid('b') };
    Object.assign(fx.adapter.seams, { executor: true, admission: { scopedFront: () => ({ candidates }) } });
    return async () => {
      const iteration = runtime.productionRuntime(fx.info, fx.adapter.controller, { config: {} }, fx.adapter.seams)
        .iteration({ binding: fx.adapter.binding, deadline: Date.now() + 3000, intake: true, authorizeNew: () => true });
      const held = await iteration.prepare();
      return { held, snapshot: held ? null : iteration.ports.observe({ now: Date.now() }), other };
    };
  }

  for (const variant of ['epic', 'stacked parent', 'pushed branch']) {
    test('a committed result on a moved ' + variant + ' base is skipped without stalling other members', async t => {
      const fx = executorPublication(t);
      const { ticket, declared, attempts, state, actionable } = fx;
      const claim = 'successor-' + randomUUID();
      attempts[claim] = fx.settle(fx.prepare(fx.claimFor(claim)), 'committed');
      const stacked = variant === 'stacked parent', pushed = variant === 'pushed branch';
      const baseName = stacked ? 'ticket/parent' : 'main';
      if (stacked) attempts[claim].base = { base: baseName, oid: fx.base, ref: 'refs/remotes/origin/' + baseName };
      state[ticket] = { status: pushed ? 'branched' : 'pending', branch: declared.branch, base: baseName, base_oid: oid('c') };
      actionable.publish = pushed ? [ticket] : [];
      const observe = publicationSnapshot(fx, [fx.info.members.find(id => id !== ticket)]);
      const { held, snapshot, other } = await observe();
      assert.equal(held, null, JSON.stringify(held));
      assert.deepEqual(snapshot.eligible.map(item => [item.action.kind, item.action.ticket]), [['launch_successor', other]]);

      fx.adapter.seams.admission.scopedFront = () => ({ candidates: [] });
      const alone = await observe();
      assert.deepEqual([alone.held?.kind, alone.held?.reason, alone.held?.ticket], ['hold', 'publication_artifact_unverified', ticket]);
    });
  }

  test('a stale publication candidate does not hide a later current one', async t => {
    const fx = executorPublication(t);
    const { ticket, declared, attempts, state, actionable } = fx;
    const claim = 'successor-' + randomUUID();
    attempts[claim] = fx.settle(fx.prepare(fx.claimFor(claim)), 'committed');
    state[ticket] = { status: 'pending', branch: declared.branch, base: 'main', base_oid: fx.base };
    const observe = publicationSnapshot(fx, []);
    const stale = fx.info.members.find(id => id !== ticket);
    state[stale] = { status: 'branched', branch: 'ticket/' + stale, base: 'main', base_oid: fx.base };
    actionable.publish = [stale];
    const { held, snapshot } = await observe();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(snapshot.eligible.map(item => [item.action.kind, item.action.ticket]), [['publish', ticket]]);
  });

  test('a committed result on the current base is still published before other members launch', async t => {
    const fx = executorPublication(t);
    const { ticket, declared, attempts, state, actionable } = fx;
    const claim = 'successor-' + randomUUID();
    attempts[claim] = fx.settle(fx.prepare(fx.claimFor(claim)), 'committed');
    state[ticket] = { status: 'pending', branch: declared.branch, base: 'main', base_oid: fx.base };
    actionable.publish = [];
    const { held, snapshot } = await publicationSnapshot(fx, [fx.info.members.find(id => id !== ticket)])();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(snapshot.eligible.map(item => [item.action.kind, item.action.ticket, item.action.head]),
      [['publish', ticket, fx.head()]]);
  });

  function staleRetirement(t, { baseName = 'main', boardBase = baseName, pushed = false } = {}) {
    const fx = executorPublication(t);
    const { ticket, declared, attempts, state, actionable, adapter } = fx;
    const claim = 'successor-' + randomUUID();
    attempts[claim] = fx.settle(fx.prepare(fx.claimFor(claim)), 'committed');
    attempts[claim].base = { base: baseName, oid: fx.base, ref: 'refs/remotes/origin/' + baseName };
    const live = oid('c');
    const other = fx.info.members.find(id => id !== ticket);
    state[ticket] = { status: 'pending', branch: declared.branch, base: boardBase, base_oid: live };
    state[other] = { status: 'pending', branch: 'ticket/' + other, base: 'main', base_oid: live };
    actionable.publish = [];
    const remote = { [boardBase]: live };
    if (pushed) remote[declared.branch] = fx.head();
    const reads = [];
    adapter.seams.readRemote = (_scope, endpoint) => {
      reads.push(endpoint);
      const name = decodeURIComponent(endpoint.slice('branches/'.length));
      assert.ok(endpoint.startsWith('branches/'), endpoint);
      if (!remote[name]) throw new Error('gh: Branch not found (HTTP 404)');
      return { name, commit: { sha: remote[name] } };
    };
    adapter.controller.update = (_binding, change) => change(adapter.checkpoint);
    const admission = require(path.join(scripts, 'epic-admission.cjs'));
    const candidates = { ids: [ticket, other] };
    Object.assign(adapter.seams, { executor: true, admission: { retiredAttemptVersion: 1,
      scopedFront: () => ({ candidates: candidates.ids.filter(id => !admission.unpublishedCommit(attempts, id, state[id],
        { checkpoint: adapter.checkpoint })) }) } });
    async function observe() {
      const iteration = runtime.productionRuntime(fx.info, adapter.controller, { config: {} }, adapter.seams)
        .iteration({ binding: adapter.binding, deadline: Date.now() + 3000, intake: true, authorizeNew: () => true });
      const held = await iteration.prepare();
      return { held, snapshot: held ? null : iteration.ports.observe({ now: Date.now() }) };
    }
    const retirements = () => adapter.checkpoint.recovery.retired_attempts || {};
    return { ...fx, claim, live, other, observe, retirements, candidates, reads };
  }

  for (const [variant, options] of [['root epic', {}], ['stacked pushed parent', { baseName: 'ticket/parent' }],
    ['stacked merged parent', { baseName: 'ticket/parent', boardBase: 'main' }]]) {
    test('a never-pushed result on a moved ' + variant + ' base is retired and the ticket is relaunched on the live base', async t => {
      const fx = staleRetirement(t, options);
      const { held, snapshot } = await fx.observe();
      assert.equal(held, null, JSON.stringify(held));
      const record = fx.retirements()[fx.claim];
      assert.deepEqual(record, { ticket: fx.ticket, branch: 'refs/heads/' + fx.declared.branch, worktree: fx.worktree,
        head: fx.head(), archive: 'archive/' + fx.ticket + '-stale-' + fx.head().slice(0, 12), epoch: 0,
        sealed_base: { base: options.baseName || 'main', oid: fx.base },
        live_base: { base: options.boardBase || options.baseName || 'main', oid: fx.live } });
      assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket, action.base, action.base_ref]),
        [['launch_successor', fx.ticket, fx.live, options.boardBase || options.baseName || 'main']]);
      assert.equal(fx.counts.publications, 0);

      const again = await fx.observe();
      assert.equal(again.held, null, JSON.stringify(again.held));
      assert.equal(fx.retirements()[fx.claim], record);
      assert.deepEqual(Object.keys(fx.retirements()), [fx.claim]);
      assert.deepEqual(again.snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.ticket]]);
    });
  }

  test('a stale result whose branch is on the remote is not retired and keeps the member-scoped hold', async t => {
    const fx = staleRetirement(t, { pushed: true });
    const { held, snapshot } = await fx.observe();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(fx.retirements(), {});
    assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.other]]);
    fx.candidates.ids = [];
    const alone = await fx.observe();
    assert.deepEqual([alone.held?.reason, alone.held?.ticket], ['publication_artifact_unverified', fx.ticket]);
  });

  for (const dirt of ['tracked change', 'untracked file']) {
    test('a stale result with a ' + dirt + ' in its worktree is not retired and holds only that member', async t => {
      const fx = staleRetirement(t);
      if (dirt === 'tracked change') fs.appendFileSync(path.join(fx.worktree, '.planning/fixture-plan.md'), 'edited\n');
      else fs.writeFileSync(path.join(fx.worktree, 'notes.txt'), 'unsaved\n');
      const { held, snapshot } = await fx.observe();
      assert.equal(held, null, JSON.stringify(held));
      assert.deepEqual(fx.retirements(), {});
      assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.other]]);
      fx.candidates.ids = [];
      const alone = await fx.observe();
      assert.deepEqual([alone.held?.reason, alone.held?.ticket], ['stale_attempt_retirement_refused', fx.ticket]);
    });
  }

  test('a refused stale member does not block the retirement of another stale member', async t => {
    const fx = staleRetirement(t);
    fs.writeFileSync(path.join(fx.worktree, 'notes.txt'), 'unsaved\n');
    const secondDeclared = fx.info.tickets[fx.other];
    const secondTree = path.join(fx.f.dir, 'executor-second');
    git(fx.f.root, 'worktree', 'add', '-b', secondDeclared.branch, secondTree, fx.base);
    git(secondTree, 'commit', '--allow-empty', '-m', 'second executor fixture');
    fx.state[fx.other] = { ...fx.state[fx.other], branch: secondDeclared.branch };
    const claim = 'successor-' + randomUUID();
    fx.attempts[claim] = { ...fx.attempts[fx.claim], attempt: claim, ticket: fx.other, worktree: secondTree,
      branch: 'refs/heads/' + secondDeclared.branch, head: git(secondTree, 'rev-parse', 'HEAD') };
    const { held } = await fx.observe();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(Object.keys(fx.retirements()), [claim]);
    assert.equal(fx.retirements()[claim].ticket, fx.other);
  });

  test('a stale result is not retired while its publication intent exists or its archive name is taken', async t => {
    const fx = staleRetirement(t);
    fx.adapter.effects['publish-' + fx.claim] = { local: { intent_id: 'publish-' + fx.claim, status: 'linked' } };
    fx.candidates.ids = [];
    assert.deepEqual(fx.retirements(), {});
    assert.equal((await fx.observe()).held?.reason, 'publication_artifact_unverified');
    assert.deepEqual(fx.retirements(), {});
    delete fx.adapter.effects['publish-' + fx.claim];
    git(fx.worktree, 'branch', 'archive/' + fx.ticket + '-stale-' + fx.head().slice(0, 12), fx.base);
    assert.equal((await fx.observe()).held?.reason, 'stale_attempt_retirement_refused');
    assert.deepEqual(fx.retirements(), {});
  });

  test('a retired checkout dirtied before its relaunch holds only that member', async t => {
    const fx = staleRetirement(t);
    await fx.observe();
    assert.ok(fx.retirements()[fx.claim]);
    fs.writeFileSync(path.join(fx.worktree, 'notes.txt'), 'unsaved\n');
    const { held, snapshot } = await fx.observe();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.other]]);
    fs.rmSync(path.join(fx.worktree, 'notes.txt'));
    const resumed = await fx.observe();
    assert.deepEqual(resumed.snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.ticket]]);
  });

  for (const [change, mutate] of [
    ['amended', fx => git(fx.worktree, 'commit', '--amend', '--allow-empty', '-m', 'amended after retirement')],
    ['reset to its parent', fx => git(fx.worktree, 'reset', '--hard', 'HEAD~1')],
    ['detached', fx => git(fx.worktree, 'checkout', '--detach')],
  ]) {
    test('a retired checkout ' + change + ' before its relaunch holds only that member instead of wedging the epic', async t => {
      const fx = staleRetirement(t);
      await fx.observe();
      assert.ok(fx.retirements()[fx.claim]);
      mutate(fx);
      const { held, snapshot } = await fx.observe();
      assert.equal(held, null, JSON.stringify(held));
      assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.other]]);
      fx.candidates.ids = [fx.ticket];
      const alone = await fx.observe();
      assert.deepEqual([alone.held?.reason, alone.held?.ticket], ['stale_attempt_retirement_refused', fx.ticket]);
    });
  }

  test('a retired checkout whose worktree is already archived and branch renamed is released for the relaunch', async t => {
    const fx = staleRetirement(t);
    await fx.observe();
    const record = fx.retirements()[fx.claim];
    git(fx.f.root, 'worktree', 'move', fx.worktree, path.join(path.dirname(fx.worktree), fx.ticket + '.stale-' + record.head.slice(0, 12)));
    const moved = await fx.observe();
    assert.deepEqual(moved.snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.ticket]]);
    git(fx.f.root, 'branch', '-m', fx.declared.branch, record.archive);
    const renamed = await fx.observe();
    assert.deepEqual(renamed.snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.ticket]]);
  });

  const holdsOnly = async (fx) => {
    const { held, snapshot } = await fx.observe();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.other]]);
    fx.candidates.ids = [fx.ticket];
    const alone = await fx.observe();
    assert.deepEqual([alone.held?.reason, alone.held?.ticket], ['stale_attempt_retirement_refused', fx.ticket]);
  };

  test('a stale result whose checkout is locked is not retired and holds only that member', async t => {
    const fx = staleRetirement(t);
    git(fx.f.root, 'worktree', 'lock', fx.worktree);
    await holdsOnly(fx);
    assert.deepEqual(fx.retirements(), {});
  });

  test('a retired checkout that became locked holds only that member', async t => {
    const fx = staleRetirement(t);
    await fx.observe();
    git(fx.f.root, 'worktree', 'lock', fx.worktree);
    await holdsOnly(fx);
  });

  test('a retired record whose archive branch already exists at the retired head still holds only that member', async t => {
    const fx = staleRetirement(t);
    const record = (await fx.observe(), fx.retirements()[fx.claim]);
    git(fx.f.root, 'branch', record.archive, record.head);
    await holdsOnly(fx);
  });

  test('a retired checkout whose directory vanished while still registered holds only that member', async t => {
    const fx = staleRetirement(t);
    await fx.observe();
    fs.rmSync(fx.worktree, { recursive: true, force: true });
    await holdsOnly(fx);
    git(fx.f.root, 'worktree', 'prune');
    const resumed = await fx.observe();
    assert.deepEqual(resumed.snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.ticket]]);
  });

  test('a retired record is released once its ticket was re-cut and launched, even if the archive is later removed', async t => {
    const fx = staleRetirement(t);
    const record = (await fx.observe(), fx.retirements()[fx.claim]);
    git(fx.f.root, 'worktree', 'move', fx.worktree, path.join(path.dirname(fx.worktree), fx.ticket + '.stale-' + record.head.slice(0, 12)));
    git(fx.f.root, 'branch', '-m', fx.declared.branch, record.archive);
    git(fx.f.root, 'worktree', 'add', '-b', fx.declared.branch, fx.worktree, fx.base);
    fx.attempts['successor-' + randomUUID()] = { kind: 'successor', ticket: fx.ticket, epoch: 0, status: 'invalid',
      base: { base: 'main', oid: fx.live } };
    git(fx.f.root, 'worktree', 'remove', '--force', path.join(path.dirname(fx.worktree), fx.ticket + '.stale-' + record.head.slice(0, 12)));
    git(fx.f.root, 'branch', '-D', record.archive);
    const { held, snapshot } = await fx.observe();
    assert.equal(held, null, JSON.stringify(held));
    assert.deepEqual(snapshot.eligible.map(({ action }) => [action.kind, action.ticket]), [['launch_successor', fx.ticket]]);
  });

  test('approval monitor pauses on unreadable approval, fetches a missing integration commit and withdraws on denial', () => {
    let clock = 0, response = null;
    const fetched = [];
    const monitor = coordinator.approvalMonitor({ read: () => response, fetch: commit => fetched.push(commit),
      windowMs: 1000, now: () => clock });
    assert.equal(monitor(1).kind, 'current');
    response = { reason: 'github_approval_read_unavailable' };
    assert.equal(monitor(1).kind, 'unreadable');
    clock = 999;
    assert.equal(monitor(1).kind, 'unreadable');
    response = null;
    assert.equal(monitor(1).kind, 'current');
    clock = 2000;
    response = { reason: 'integration_object_missing', oid: oid('a') };
    assert.deepEqual(monitor(1), { kind: 'unreadable', denied: response, fetched: true });
    assert.deepEqual(fetched, [oid('a')]);
    clock = 3000;
    assert.equal(monitor(1).kind, 'withdrawn');
    for (const reason of ['approval_withdrawn', 'approval_expired', 'approval_moved', 'integration_unprotected']) {
      const denial = coordinator.approvalMonitor({ read: () => ({ reason }), fetch: () => assert.fail('fetched on denial'),
        windowMs: 1000, now: () => 0 });
      assert.equal(denial(1).kind, 'withdrawn', reason);
    }
  });

  test('a running owner pauses intake on unreadable approval, fetches an advanced commit and rolls back only on withdrawal', async t => {
    const f = fixture(t);
    const head = f.approve({ pilot: f.grant(57, { retry_timeout_ms: 240_000, grace_ms: 120_000 }), other: f.grant(58) });
    const bound = 120_000;
    const observe = condition => until(() => {
      const row = readState(f.dir, 57);
      return row?.checkpoint?.recovery?.coordinator && condition(row) && row;
    }, bound);
    const coordinatorOf = row => row.checkpoint.recovery.coordinator;
    const started = await call(f, 'start');
    assert.equal(started.kind, 'started', JSON.stringify(started));
    await observe(row => coordinatorOf(row).intake === true);

    f.remoteAt(head, { unavailable: true });
    const paused = await observe(row => coordinatorOf(row).outcome?.reason === 'github_approval_read_unavailable');
    assert.equal(coordinatorOf(paused).intake, false);
    assert.equal(paused.mode, 'active');
    assert.equal(paused.checkpoint.recovery.rollback_authority, undefined);
    f.remoteAt(head);
    await observe(row => coordinatorOf(row).intake === true);

    const upstream = path.join(f.dir, 'upstream');
    execFileSync('git', ['clone', '-q', f.root, upstream], { stdio: 'ignore' });
    git(upstream, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '-m', 'advanced integration');
    const advanced = git(upstream, 'rev-parse', 'HEAD');
    assert.throws(() => git(f.root, 'cat-file', '-e', advanced + '^{commit}'));
    f.remoteAt(advanced);
    const resumed = await observe(row => coordinatorOf(row).intake === true && coordinatorOf(row).integration_oid === advanced);
    assert.equal(resumed.mode, 'active');
    assert.equal(resumed.checkpoint.recovery.rollback_authority, undefined);
    assert.ok(fs.existsSync(path.join(f.dir, 'fetched-' + advanced)));

    f.approve({ other: f.grant(58) });
    const withdrawn = await observe(row => row.mode === 'legacy' && coordinatorOf(row).outcome?.kind === 'withdrawn');
    assert.deepEqual([coordinatorOf(withdrawn).outcome.kind, coordinatorOf(withdrawn).outcome.reason],
      ['withdrawn', 'approval_withdrawn']);
  });

  for (const moved of [false, true]) {
    test('production guard routes ' + (moved ? 'a base-moved PR' : 'green finalization') + ' through Step 4', async t => {
      const f = fixture(t);
      const base = f.approve();
      const info = coordinator.resolveScope(f.graph, 57);
      const [ticket] = info.members;
      const { branch, epic } = info.tickets[ticket];
      const head = oid('a'), number = 710;
      const checks = moved ? { total: 1, pending: 1 } : { total: 1, passing: 1 };
      const row = { status: 'pr-open', pr: number, draft: true, head_sha: head, pr_base: epic, pr_base_sha: base, checks,
        pr_binding: { number, branch, repo: info.repository }, merge_state: moved ? 'BEHIND' : 'CLEAN' };
      const adapter = scopedAdapter(f, info, { [ticket]: row }, { [moved ? 'fix' : 'finalize']: [ticket, 'T-58-01'] });
      const repo = { full_name: info.repository };
      let liveHead = head, liveBase = base, launches = 0;
      const dispatch_id = 'dd-' + randomUUID();
      Object.assign(adapter.seams, {
        guard: true,
        readRemote(_scope, endpoint) {
          assert.equal(endpoint, 'pulls/' + number);
          return { number, state: 'open', head: { ref: branch, sha: liveHead, repo }, base: { ref: epic, sha: liveBase, repo } };
        },
        dispatcher: { launch(argv, options) {
          assert.deepEqual(argv, ['--runtime', 'codex', '--role', 'pr-sentinel', '--ticket', ticket, '--graph-dir', f.graph]);
          assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), adapter.binding);
          adapter.refreshAnchor();
          assert.deepEqual(options.observePr(info.repository, number), { number, state: 'OPEN', headRefName: branch,
            headRefOid: head, baseRefName: epic, baseRefOid: base, isCrossRepository: false });
          launches++;
          return { dispatch_id };
        } },
      });
      const requested = await adapter.iterate();
      assert.equal(requested.kind, 'effect_requested');
      assert.equal(requested.action.kind, 'finalize');
      assert.equal(requested.action.attempt.dispatch_id, null);
      assert.equal(requested.reservation.durable_reservation, dispatch_id);
      assert.equal(launches, 1);
      liveBase = oid('8');
      assert.equal((await adapter.iterate()).kind, 'capability_unavailable');
      liveBase = base;
      liveHead = oid('8');
      assert.equal((await adapter.iterate()).kind, 'capability_unavailable');
      assert.equal(launches, 1);
    });
  }

  test('installed bundle digest binds manifest files modes and exact resolved runtime', t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sy-epic-install-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const bundleRoot = path.join(home, 'shipyard'), agentsDir = path.join(home, 'agents');
    const skillRoot = path.join(home, 'shipyard-native-skills');
    const manifestFile = path.join(agentsDir, '.shipyard-manifest.json');
    const policy = require(path.join(scripts, 'model-policy.cjs'));
    const manifest = { scriptsRoot: bundleRoot, codexHome: home, policy_id: policy.POLICY.id, ...runtime.policyIdentity() };
    function inventory(root, files) {
      for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'installed ' + file, { mode: 0o644 });
      }
      return Object.fromEntries(files.map(file => [file, runtime.digest('installed ' + file)]));
    }
    manifest.skill_files = ['shipyard-deliver/SKILL.md'];
    manifest.agent_files = ['shipyard-executor-base.toml'];
    manifest.bundle_files = ['epic-coordinator', 'epic-runtime', 'epic-runner', 'codex-delivery-host', 'codex-runtime-host',
      'dispatch-boundary', 'deliver-dispatch', 'run-controller', 'model-policy'].map(file => 'scripts/' + file + '.cjs');
    manifest.skill_file_digests = inventory(skillRoot, manifest.skill_files);
    manifest.agent_digests = inventory(agentsDir, manifest.agent_files);
    manifest.bundle_digests = inventory(bundleRoot, manifest.bundle_files);
    write(manifestFile, manifest);
    const resolved = { home, bundleRoot, agentsDir, skillRoot, manifestFile, manifest };
    const first = runtime.digestInstalledBundle(resolved);
    assert.match(first, /^[a-f0-9]{64}$/);
    fs.chmodSync(path.join(bundleRoot, manifest.bundle_files[0]), 0o755);
    assert.notEqual(runtime.digestInstalledBundle(resolved), first);
    fs.writeFileSync(path.join(bundleRoot, manifest.bundle_files[0]), 'tampered');
    assert.throws(() => runtime.digestInstalledBundle(resolved), /differs/);
    const escaped = { ...manifest, bundle_files: [...manifest.bundle_files, '../outside'] };
    assert.throws(() => runtime.digestInstalledBundle({ ...resolved, manifest: escaped }), /invalid manifest/);
    fs.writeFileSync(path.join(bundleRoot, 'scripts', 'unmanifested.cjs'), 'module.exports = {};');
    assert.throws(() => runtime.digestInstalledBundle(resolved), /untracked installed script/);
  });

  test('protected successor adapter binds tracker stages setup and native launch to the original claim', async t => {
    const f = fixture(t);
    const info = coordinator.resolveScope(f.graph, 57);
    const claim = 'successor-337b488d-306f-45ff-803d-8aaf6bf69aac';
    const subject = { ticket: info.members[0], base: oid('b'), base_ref: 'epic/57' };
    const deadline = Date.now() + 2000;
    const binding = { repository: info.common, graph_dir: f.graph, phase: 57, lease_id: 'fixture', epoch: 1 };
    const calls = [];
    const prepared = { claim, graph_dir: f.graph, worktree: f.root, base: { oid: subject.base, base: subject.base_ref } };
    const check = (input, options) => {
      assert.equal(input.ticket, subject.ticket);
      assert.equal(input.graphDir, f.graph);
      assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), binding);
    };
    const seams = { executor: true, tracker: (issue, until) => {
      assert.equal(issue, 'EPIC-57');
      assert.ok(until <= deadline);
      return { authenticated: true, issue, status: 'Ready', assignee: null, checked_at: Date.now() };
    }, admission: {
      trackerChallenge(input, options) {
        check(input, options);
        assert.equal(input.claim, input.stage === 'claim' ? undefined : claim);
        calls.push(input.stage);
        return { claim, stage: input.stage, tracker_required: true, challenge: 'nonce-' + input.stage,
          jira_key: 'EPIC-57', expires_at: deadline };
      },
      recordTracker(input, options) {
        check(input, options);
        assert.equal(input.claim, claim);
        assert.equal(input.assignee, 'none');
        assert.equal(input.status, 'Ready');
        calls.push(input.challenge);
        return { eligible: true };
      },
      prepare(input, options) {
        check(input, options);
        assert.equal(input.claim, claim);
        calls.push('prepare');
        return prepared;
      },
      confirmSetup(input, options) {
        check(input, options);
        calls.push('confirmSetup');
        return { ...prepared, status: 'prepared' };
      },
    }, dispatcher: {
      launch(argv, options) {
        assert.deepEqual(argv, ['--runtime', 'codex', '--ticket', subject.ticket, '--role', 'executor',
          '--graph-dir', f.graph, '--claim', claim]);
        assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), binding);
        assert.equal(options.cwd, f.root);
        calls.push('launch');
        return { dispatch_id: 'dd-4f5c2c45-4099-4efe-a1c3-29e3490a0024' };
      },
    } };
    const context = { deadline, binding, authorizeNew() { calls.push('recheck-approval'); return true; } };
    assert.equal(await runtime.launchSuccessor(info, seams, subject, context), claim);
    assert.deepEqual(calls, ['claim', 'nonce-claim', 'prepare', 'setup', 'nonce-setup', 'confirmSetup', 'native',
      'nonce-native', 'recheck-approval', 'launch']);
    calls.length = 0;
    await assert.rejects(() => runtime.launchSuccessor(info, { ...seams, tracker: null }, subject, context),
      err => err.epicHold.reason === 'tracker_provider_unavailable');
    assert.deepEqual(calls, ['claim']);
  });

  for (const interruptedStage of ['pending', 'claimed', 'setup', 'prepared', 'outer_no_spawn', 'native_no_spawn', 'linked']) {
    test('production runtime recovers the original ' + interruptedStage + ' successor after takeover', async t => {
      const f = fixture(t);
      const info = coordinator.resolveScope(f.graph, 57);
      const graphDir = f.graph;
      const [ticket] = info.members;
      const claim = 'successor-' + randomUUID();
      const dispatch = 'dd-' + randomUUID();
      const repository = 'github:' + info.repository;
      const identity = { repository: info.common, graph_dir: graphDir, phase: 57 };
      const base = { base: 'epic/57', ref: 'refs/remotes/origin/epic/57', oid: oid('b'), handoff_digest: null };
      const plan = sha('c');
      const pickup = path.join(f.root, 'worktree');
      const attempts = {};
      const row = { mode: 'active', identity, owner: { pid: process.pid, epoch: 0, owner_id: 'first-owner',
        lease_id: 'first-lease', expires_at: Date.now() + 60_000 },
        checkpoint: { recovery: { admission: { attempts } }, intents: {}, handoff: {} } };
      const effects = { local: null, claim: null };
      const capacityStore = path.join(f.dir, 'capacity');
      if (interruptedStage !== 'pending') {
        const capacityEnv = { SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture-account',
          SHIPYARD_CAPACITY_STORE: capacityStore };
        for (const [key, value] of Object.entries(capacityEnv)) {
          const previous = process.env[key];
          process.env[key] = value;
          t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
          });
        }
      }
      const foreignClaim = 'successor-' + randomUUID();
      const foreignReservation = { attempt: foreignClaim, phase: 58, fingerprint: sha('9') };
      const capacity = new Map([[foreignClaim, foreignReservation]]);
      const releasedCapacity = [];
      let heldCapacity = false;
      let launchCount = 0;
      let releaseCalls = 0;
      let linkedCalls = 0;
      let settlementCount = 0;
      let interruptRelease = false;
      let disposition = 'unknown';
      let trackerStage;
      const controller = { read: () => structuredClone(row), readEffect(id) {
        assert.equal(id, claim);
        return structuredClone(effects);
      }, update(binding, update) {
        assert.deepEqual(binding, { ...identity, lease_id: row.owner.lease_id, epoch: row.owner.epoch });
        const checkpoint = structuredClone(row.checkpoint);
        update(checkpoint);
        row.checkpoint.recovery.pre_dispatch_release = checkpoint.recovery.pre_dispatch_release;
      } };
      const anchor = { publication: 'committed' };
      const reservation = { epic: { graph_dir: graphDir, attempt: claim, epoch: 0, ticket,
        dispatch_id: 'native-1', fingerprint: sha('f') } };
      const record = { epic: reservation.epic, run_id: 'first-run' };
      function checkBinding(options) {
        assert.deepEqual(JSON.parse(options.env.SHIPYARD_EPIC_BINDING), {
          ...identity, lease_id: row.owner.lease_id, epoch: row.owner.epoch,
        });
      }
      const seams = {
        executor: true,
        sync: { runScopedStateSync: () => ({ ok: true, quiescent: true, publication: 'committed' }) },
        store: { createGraphRunStore: () => ({ read: () => ({ publication_head: anchor }) }), digest: runtime.digest },
        wait: { readPublished: () => ({ ok: true }), matchesPublicationHead: () => true },
        front: { readEpicView: () => ({
          ok: true, authorizedIds: info.members, generatedAt: new Date().toISOString(),
          state: Object.fromEntries(info.members.map(id => [id, {
            dependency_epoch: row.owner.epoch, base: base.base, base_oid: base.oid,
          }])), front: { actionable: {} },
        }) },
        tracker: issue => {
          if (interruptedStage === 'pending' || (interruptedStage === 'prepared' && trackerStage === 'native')
              || (interruptedStage === 'setup' && trackerStage === 'setup')) {
            throw new Error('coordinator interrupted before dispatch');
          }
          return { authenticated: true, issue, status: 'Ready', assignee: null, checked_at: Date.now() };
        },
        admission: {
          scopedFront: () => ({ candidates: [ticket] }),
          trackerChallenge(input, options) {
            checkBinding(options);
            assert.equal(input.ticket, ticket);
            trackerStage = input.stage;
            attempts[claim] ??= { kind: 'successor', attempt: claim, ticket, repository, epoch: 0,
              status: 'pending', digest: sha('d'), policy: sha('e'), plan, revision: 1, reset_epoch: 0 };
            return { claim, stage: input.stage, tracker_required: true, challenge: 'nonce-' + input.stage,
              jira_key: 'EPIC-57', expires_at: Date.now() + 1000 };
          },
          recordTracker: () => ({ eligible: true }),
          prepare(input, options) {
            checkBinding(options);
            assert.equal(input.claim, claim);
            const branch = 'refs/heads/' + info.tickets[ticket].branch;
            const resources = [['ticket', ticket], ['ref', branch], ['worktree', pickup]]
              .map(([kind, value]) => ({ repository, kind, value }));
            const operation = { action: 'create', branch, canonical_branch: branch, base: base.oid,
              head: null, details: { ref: base.ref, worktree: pickup, plan, runtime: 'codex' } };
            const fingerprint = runtime.digest({ resources, operation });
            effects.local = effects.claim = { identity, intent_id: claim, fingerprint, status: 'linked',
              epoch: 0, lease_id: row.owner.lease_id, owner_id: row.owner.owner_id, operation, resources };
            Object.assign(attempts[claim], { status: 'setup', head: oid('a'), base, branch, runtime: 'codex',
              fingerprint, worktree: pickup, checkout: { repository, common: info.common, root: f.root } });
            capacity.set(claim, { attempt: claim, phase: 57, fingerprint });
            heldCapacity = true;
            if (interruptedStage === 'claimed') {
              attempts[claim].status = 'claimed';
              delete attempts[claim].head;
              throw new Error('coordinator interrupted while creating the worktree');
            }
            return { claim, graph_dir: graphDir, worktree: pickup, base };
          },
          confirmSetup(input, options) {
            checkBinding(options);
            attempts[claim].status = 'prepared';
            return { claim, graph_dir: graphDir, worktree: pickup, base, status: 'prepared' };
          },
          reconcileAttempt(input, options) {
            checkBinding(options);
            assert.deepEqual(input, { graphDir, claim });
            releaseCalls++;
            const entry = structuredClone(attempts[claim]);
            if (disposition === 'unknown') entry.dispatcher_pid = 42;
            const before = { entry, local: structuredClone(effects.local), shared: structuredClone(effects.claim) };
            const proof = options.observeReceipt(before);
            const original = entry.status === 'settled' ? { ...entry, status: 'prepared' } : entry;
            assert.deepEqual(proof, { attempt: claim, quiescent: true, disposition: 'not_applied',
              receipt_digest: runtime.digest(original) });
            if (entry.status !== 'settled') {
              settlementCount++;
              attempts[claim].status = 'settled';
              if (effects.claim) Object.assign(effects.claim, { status: 'settled',
                settlement: { disposition: proof.disposition, evidence: { receipt_digest: proof.receipt_digest } } });
            }
            if (effects.claim) {
              assert.equal(options.env.SHIPYARD_CAPACITY_PROVIDER, 'openai');
              assert.equal(options.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE, 'fixture-account');
              assert.equal(options.env.SHIPYARD_CAPACITY_STORE, capacityStore);
              const slot = capacity.get(input.claim);
              assert.deepEqual(slot, { attempt: claim, phase: 57, fingerprint: before.shared.fingerprint });
              if (interruptRelease) throw new Error('interrupted after settlement and before shared capacity release');
              releasedCapacity.push(slot);
              capacity.delete(input.claim);
            } else assert.equal(options.env.SHIPYARD_CAPACITY_PROVIDER, '');
            heldCapacity = false;
            return { attempt: claim, status: 'settled' };
          },
        },
        dispatcher: {
          statusOnce(id, options) {
            assert.equal(id, dispatch);
            const exited = disposition === 'known' && !options.pidLive(attempts[claim].detached_pid);
            return { dispatch_id: id, status: exited ? 'exited-failed' : 'lost',
              ticket, runtime: 'codex', role: 'executor', boundary_dispatch_id: null, run_id: null };
          },
          launch(argv, options) {
            checkBinding(options);
            assert.ok(['linked', 'outer_no_spawn', 'native_no_spawn'].includes(interruptedStage));
            assert.equal(argv.at(-1), claim);
            launchCount++;
            const native = interruptedStage !== 'outer_no_spawn';
            Object.assign(attempts[claim], { status: native ? 'native' : 'prepared', dispatch_id: dispatch,
              dispatched: 'linked', detached_pid: 2147483647,
              ...(native && { native_dispatch: { dispatch_id: 'native-1', run_id: 'first-run' } }) });
            record.epic.fingerprint = attempts[claim].fingerprint;
            return { dispatch_id: dispatch };
          },
        },
        boundary: {
          reconcileEpicNative(input, options) {
            checkBinding(options);
            assert.deepEqual(input, { graphDir, attempt: claim });
            linkedCalls++;
            if (disposition === 'unknown') throw new Error('native group is live');
            attempts[claim].status = 'settled';
            if (attempts[claim].native_dispatch.spawn_started !== true) {
              Object.assign(effects.claim, { status: 'settled', settlement: { disposition: 'not_applied',
                evidence: { receipt_digest: runtime.digest({ ...attempts[claim], status: 'native' }) } } });
              capacity.delete(claim);
              heldCapacity = false;
              return;
            }
            Object.assign(attempts[claim].native_dispatch, { quiescent: true, receipt_store: 'fixture-store',
              receipt_digest: runtime.digest(record) });
            Object.assign(effects.claim, { status: 'settled', settlement: { disposition: 'applied' } });
            heldCapacity = false;
          },
          createDurableRecorder: () => ({ getVerifiedRecord: () => record, getReservation: () => reservation }),
        },
      };
      const production = () => runtime.productionRuntime(info, controller, { config: {} }, seams);
      async function iterate(backend, intake = true) {
        const binding = { ...identity, lease_id: row.owner.lease_id, epoch: row.owner.epoch };
        const deadline = Date.now() + 2000;
        const iteration = backend.iteration({ binding, deadline, intake, authorizeNew: () => true });
        assert.equal(await iteration.prepare(), null);
        return iteration.outcome(await runIteration({ kind: 'epic', scope: info.scope, epoch: binding.epoch,
          deadline, poll_ms: 50 }, iteration.ports));
      }

      const first = await iterate(production());
      const launched = ['linked', 'outer_no_spawn', 'native_no_spawn'].includes(interruptedStage);
      assert.equal(first.kind, launched ? 'effect_requested' : 'hold');
      const originalReceipt = runtime.digest(record);
      let retained = structuredClone(attempts[claim]);
      assert.equal(retained.status, ['linked', 'native_no_spawn'].includes(interruptedStage) ? 'native'
        : ['pending', 'claimed', 'setup'].includes(interruptedStage) ? interruptedStage : 'prepared');
      Object.assign(row.owner, { epoch: 1, lease_id: 'next-lease', owner_id: 'next-owner',
        reconciliation: { epoch: 0, lease_id: 'first-lease' } });
      const resumed = production();
      if (interruptedStage === 'linked') {
        assert.equal((await iterate(resumed)).reason, 'linked_native_disposition_unverified');
        assert.equal(linkedCalls, 1);
        assert.deepEqual(attempts[claim], retained);
        attempts[claim].native_dispatch.spawn_started = true;
        retained = structuredClone(attempts[claim]);
      }
      const unknown = await iterate(resumed);
      assert.equal(unknown.reason, ['linked', 'native_no_spawn'].includes(interruptedStage)
        ? 'linked_native_disposition_unverified' : interruptedStage === 'outer_no_spawn'
          ? 'outer_dispatch_disposition_unverified' : 'pre_dispatch_disposition_unverified');
      assert.deepEqual(attempts[claim], retained);
      assert.equal(heldCapacity, interruptedStage !== 'pending');
      if (interruptedStage === 'prepared') {
        effects.claim = { ...effects.local, operation: { ...effects.local.operation, base: oid('e') } };
        assert.equal((await iterate(resumed)).reason, 'pre_dispatch_disposition_unverified');
        assert.equal(releaseCalls, 1);
        assert.equal(heldCapacity, true);
        effects.claim = effects.local;
      }

      disposition = 'known';
      let recovery = resumed;
      if (interruptedStage === 'prepared') {
        interruptRelease = true;
        assert.equal((await iterate(resumed)).reason, 'pre_dispatch_disposition_unverified');
        assert.deepEqual(attempts[claim], { ...retained, status: 'settled' });
        assert.equal(heldCapacity, true);
        assert.equal(settlementCount, 1);
        assert.equal(releaseCalls, 2);
        assert.deepEqual(releasedCapacity, []);
        assert.equal(row.checkpoint.recovery.pre_dispatch_release.attempt, claim);

        Object.assign(row.owner, { epoch: 2, lease_id: 'recovery-lease', owner_id: 'recovery-owner',
          reconciliation: { epoch: 1, lease_id: 'next-lease' } });
        recovery = production();
        const originalSettlement = effects.local.settlement;
        effects.local.settlement = { ...originalSettlement, evidence: { receipt_digest: sha('1') } };
        assert.equal((await iterate(recovery)).reason, 'pre_dispatch_disposition_unverified');
        effects.local.settlement = originalSettlement;
        process.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE = 'foreign-account';
        assert.equal((await iterate(recovery)).reason, 'pre_dispatch_disposition_unverified');
        process.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE = 'fixture-account';
        assert.equal(releaseCalls, 2);
        assert.equal(heldCapacity, true);
        interruptRelease = false;
      }
      const verified = await iterate(recovery);
      assert.equal(verified.kind, 'verified');
      assert.equal(verified.progress.lineage.attempt_id, claim);
      assert.equal(attempts[claim].status, 'settled');
      assert.equal(heldCapacity, false);
      if (interruptedStage === 'linked') {
        assert.equal(launchCount, 1);
        assert.equal(releaseCalls, 0);
        assert.equal(linkedCalls, 3);
        assert.equal(verified.progress.kind, 'reused');
        assert.equal(verified.progress.lineage.dispatch_id, dispatch);
        assert.equal(verified.progress.lineage.receipt_id, originalReceipt);
        assert.equal(attempts[claim].native_dispatch.receipt_digest, originalReceipt);
      } else if (interruptedStage === 'native_no_spawn') {
        assert.equal(verified.reason, 'native_dispatch_claim_released');
        assert.equal(verified.progress.kind, 'released');
        assert.equal(verified.progress.lineage.dispatch_id, dispatch);
        assert.equal(verified.progress.lineage.native_dispatch_id, null);
        assert.equal(launchCount, 1);
        assert.equal(releaseCalls, 0);
        assert.equal(linkedCalls, 2);
        assert.equal(effects.claim.settlement.disposition, 'not_applied');
        assert.deepEqual([...capacity.values()], [foreignReservation]);
      } else if (interruptedStage === 'outer_no_spawn') {
        assert.equal(verified.reason, 'outer_dispatch_claim_released');
        assert.equal(verified.progress.lineage.dispatch_id, dispatch);
        assert.equal(verified.progress.lineage.native_dispatch_id, null);
        assert.equal(launchCount, 1);
        assert.equal(linkedCalls, 0);
        assert.equal(settlementCount, 1);
        assert.deepEqual([...capacity.values()], [foreignReservation]);
      } else {
        assert.equal(launchCount, 0);
        assert.equal(settlementCount, 1);
        assert.equal(releaseCalls, interruptedStage === 'prepared' ? 3 : 2);
        assert.equal(verified.reason, 'pre_dispatch_claim_released');
        assert.equal(verified.progress.lineage.dispatch_id, null);
        assert.equal(verified.progress.lineage.receipt_id, null);
        if (interruptedStage === 'prepared') {
          assert.deepEqual(releasedCapacity, [{ attempt: claim, phase: 57, fingerprint: retained.fingerprint }]);
          assert.deepEqual([...capacity.values()], [foreignReservation]);
          assert.equal(row.checkpoint.recovery.pre_dispatch_release, undefined);
          assert.notEqual((await iterate(recovery, false)).reason, 'pre_dispatch_claim_released');
          assert.equal(releaseCalls, 3);
          assert.equal(launchCount, 0);
        }
      }
    });
  }

  test('linked receipt uncertainty holds the attempt and confirmed recovery uses the exact active binding', async t => {
    const f = fixture(t);
    f.approve();
    write(f.scenario, { linked: true });
    const started = await call(f, 'start');
    assert.equal(started.kind, 'started');
    const held = await until(() => {
      const row = readState(f.dir, 57);
      return row?.checkpoint?.recovery?.coordinator?.outcome?.reason === 'linked_native_disposition_unverified' && row;
    });
    assert.equal(held.mode, 'active');
    assert.equal(held.effect.capacity, 'held');
    assert.equal(held.successors, 1);
    write(f.scenario, { linked: true, receipt: true });
    const settled = await until(() => {
      const row = readState(f.dir, 57);
      return row?.effect?.settled && row;
    });
    assert.equal(settled.effect.capacity, 'released');
    assert.equal(settled.successors, 1);
  });

  async function interrupted(t, layout, stuck) {
    const f = fixture(t, layout);
    f.approve();
    write(f.scenario, { merge: true, staleOnce: true, stuck });
    const started = await call(f, 'start');
    assert.equal(started.kind, 'started', JSON.stringify(started));
    const old = started.owner.pid;
    await until(() => fs.existsSync(path.join(f.dir, 'interrupt-ready-' + old)));
    const accepted = readState(f.dir, 57);
    assert.equal(accepted.effect.accepted, true);
    assert.equal(accepted.effect.guard, 'starting');
    assert.equal(accepted.merge_submissions, 1);
    assert.equal(accepted.publication.epoch, 0);
    process.kill(-old, 'SIGKILL');
    await until(async () => (await call(f, 'status')).owner?.state === 'dead');
    const frozen = fs.readFileSync(path.join(f.dir, '57.json'));
    const ledger = path.join(f.dir, 'runs-57', 'runs.json');
    const frozenLedger = fs.readFileSync(ledger);
    assert.equal((await call(f, 'start')).reason, 'resume_required');
    const read = await call(f, 'status');
    assert.equal(read.owner.epoch, 0);
    assert.deepEqual(fs.readFileSync(path.join(f.dir, '57.json')), frozen);
    assert.deepEqual(fs.readFileSync(ledger), frozenLedger);
    await delay(Math.max(0, read.owner.expires_at - Date.now() + 30));
    if (stuck) {
      write(f.scenario, { merge: true, staleOnce: true, stuck, unaccounted: true });
      assert.equal((await call(f, 'resume')).reason, 'cutover_inventory_unverified');
      assert.deepEqual(fs.readFileSync(path.join(f.dir, '57.json')), frozen);
      write(f.scenario, { merge: true, staleOnce: true, stuck });
    }
    const resumed = await call(f, 'resume');
    assert.equal(resumed.kind, 'started', JSON.stringify(resumed));
    assert.equal(resumed.owner.epoch, 1);
    assert.notEqual(resumed.owner.pid, old);
    return f;
  }

  for (const layout of ['tracked', 'ignored']) {
    test('lost protected merge acknowledgement reuses landing and settles child before one successor in ' + layout + ' graph', async t => {
      const f = await interrupted(t, layout, false);
      const row = await until(() => readState(f.dir, 57)?.successors === 1 && readState(f.dir, 57));
      assert.equal(row.merge_submissions, 1);
      assert.equal(row.effect.action.attempt.intent_id, 'original-merge');
      assert.equal(row.effect.landing.landing_oid, oid('c'));
      assert.equal(row.effect.guard, 'settled');
      assert.equal(row.effect.child, 'epic/57');
      assert.deepEqual(row.events.filter(e => ['retained-publication:0', 'published:1', 'child-retarget-settled',
        'original-merge-settled', 'successor:1'].includes(e)),
      ['retained-publication:0', 'published:1', 'child-retarget-settled', 'original-merge-settled', 'successor:1']);
      assert.equal(readState(f.dir, 58), null);
    });
  }

  test('stuck guard merge journal retains protection and exposes merge-recovery capability hold', async t => {
    const f = await interrupted(t, 'tracked', true);
    const row = await until(() => {
      const state = readState(f.dir, 57);
      return state?.checkpoint.recovery.coordinator.outcome.reason === 'protected_merge_recovery_unavailable' && state;
    });
    assert.equal(row.mode, 'active');
    assert.equal(row.effect.guard, 'starting');
    assert.equal(row.merge_submissions, 1);
    assert.equal(row.successors || 0, 0);
  });

  for (const policy of ['permits', 'refuses']) {
    test('withdrawal with a linked unsettled attempt closes intake and policy ' + policy + ' protected settlement', async t => {
      const f = fixture(t);
      f.approve();
      write(f.scenario, { linked: true, settleAfterWithdrawal: policy === 'permits' });
      assert.equal((await call(f, 'start')).kind, 'started');
      await until(() => readState(f.dir, 57)?.effect?.capacity === 'held');
      f.approve({});
      const closed = await until(() => {
        const row = readState(f.dir, 57);
        return row?.checkpoint?.recovery?.coordinator?.intake === false && row;
      });
      assert.equal(closed.mode, 'active');
      assert.equal(closed.effect.settled, false);
      assert.equal(closed.successors, 1);
      write(f.scenario, { linked: true, receipt: true, settleAfterWithdrawal: policy === 'permits' });
      if (policy === 'permits') {
        const drained = await until(() => readState(f.dir, 57)?.mode === 'legacy' && readState(f.dir, 57));
        assert.equal(drained.effect.capacity, 'released');
        assert.equal(drained.successors, 1);
        assert.deepEqual(drained.events.slice(-3), ['native-effect-settled', 'mode:rollback', 'mode:legacy']);
      } else {
        const held = await until(() => {
          const row = readState(f.dir, 57);
          return row?.checkpoint.recovery.coordinator.outcome.reason === 'linked_settlement_policy_refused' && row;
        });
        assert.equal(held.mode, 'active');
        assert.equal(held.effect.capacity, 'held');
        assert.equal(held.successors, 1);
        assert.equal(held.events.includes('mode:rollback'), false);
      }
    });
  }

  test('normal Codex source routing preserves disabled enrollment and invokes the authorized fixture coordinator', async t => {
    const source = fs.readFileSync(path.join(scripts, '../commands/deliver.md'), 'utf8');
    const start = source.indexOf('### Explicit Codex epic enrollment');
    const finish = source.indexOf('### Tracker eligibility read', start);
    assert.ok(source.indexOf('## Step 1 — Scope selection') < start && start < finish);
    const ingress = source.slice(start, finish);
    assert.match(ingress, /An ordinary Codex call without `--epic-enrollment` continues to the\s+tracker read and Step 2/);
    assert.match(ingress, /Keep the invocation in this route when held/);
    assert.match(ingress, /epic-coordinator\.cjs" start --graph-dir "\$GRAPH" --phase "\$PHASE" --enrollment-id "\$ENROLLMENT"/);
    const f = fixture(t);
    f.approve({ pilot: f.grant(57, { enabled: false }) });
    assert.equal((await call(f, 'start')).reason, 'approval_withdrawn');
    f.approve();
    assert.equal((await call(f, 'start', { actual: true })).reason, 'github_approval_read_unavailable');
    assert.equal((await call(f, 'start')).kind, 'started');
  });
}

if (require.main === module) {
  test('runtime and admission agree on a committed unpublished successor over every reachable state', () => {
    const admission = require(path.join(scripts, 'epic-admission.cjs'));
    const ticket = 'T-57-01';
    const committed = { kind: 'successor', attempt: 'successor-1', ticket, status: 'settled', dispatched: 'linked', epoch: 1,
      native_dispatch: { spawn_started: true, quiescent: true, result_digest: sha('d') } };
    const retiredRecord = { ticket, branch: 'refs/heads/ticket/' + ticket, worktree: '/tmp/' + ticket, head: oid('e'),
      archive: 'archive/' + ticket + '-stale-' + oid('e').slice(0, 12), epoch: 1 };
    const attemptSets = {
      committed: { [committed.attempt]: committed },
      unsettled: { [committed.attempt]: { ...committed, status: 'linked' } },
      unlinked: { [committed.attempt]: { ...committed, dispatched: 'outer' } },
      unspawned: { [committed.attempt]: { ...committed, native_dispatch: { ...committed.native_dispatch, spawn_started: false } } },
      busy: { [committed.attempt]: { ...committed, native_dispatch: { ...committed.native_dispatch, quiescent: false } } },
      undigested: { [committed.attempt]: { ...committed, native_dispatch: { ...committed.native_dispatch, result_digest: oid('d') } } },
      foreign: { [committed.attempt]: { ...committed, ticket: 'T-57-02' } },
      guard: { [committed.attempt]: { ...committed, kind: 'guard' } },
      none: {},
    };
    const boards = {
      pending: { status: 'pending' }, branched: { status: 'branched', branch: 'ticket/' + ticket },
      published: { status: 'pending', pr: 7 }, bound: { status: 'branched', pr_binding: { branch: 'ticket/' + ticket } },
    };
    const records = {
      none: { checkpoint: { recovery: {} } },
      retired: { checkpoint: { recovery: { retired_attempts: { [committed.attempt]: retiredRecord } } } },
      other: { checkpoint: { recovery: { retired_attempts: { 'successor-2': retiredRecord } } } },
    };
    let positives = 0;
    for (const [attemptName, attempts] of Object.entries(attemptSets)) {
      for (const [boardName, board] of Object.entries(boards)) {
        for (const [recordName, record] of Object.entries(records)) {
          const expected = admission.unpublishedCommit(attempts, ticket, board, record);
          assert.equal(runtime.unpublishedSuccessor(attempts, ticket, board, record), expected,
            [attemptName, boardName, recordName].join('/'));
          if (expected) positives += 1;
        }
      }
    }
    assert.equal(positives, 4);

    const divergent = (board, record) => [runtime.unpublishedSuccessor(attemptSets.committed, ticket, board, record),
      admission.unpublishedCommit(attemptSets.committed, ticket, board, record)];
    const retiring = fields => ({ checkpoint: { recovery: { retired_attempts: { [committed.attempt]: { ...retiredRecord, ...fields } } } } });
    assert.deepEqual(divergent({ status: 'merged' }, records.none), [false, true]);
    assert.deepEqual(divergent(boards.pending, retiring({ ticket: 'T-57-02' })), [false, true]);
    assert.deepEqual(divergent(boards.pending, retiring({ archive: undefined })), [true, false]);
    assert.deepEqual(divergent(boards.pending, retiring({ head: sha('e') })), [true, false]);
  });

  test('runtime merge recovery refuses a SHA-256 landing and an unconfirmed or mismatched settlement', async () => {
    const repository = 'example/project';
    const original = { kind: 'merge', ticket: 'T-57-01', pr: 7, head: oid('a'), base: oid('b'), base_ref: 'epic/57',
      attempt: { intent_id: 'merge-intent' } };
    const subject = { repository, pr: original.pr, head: original.head, base: original.base, base_ref: original.base_ref };
    const settlement = { ...subject, landing_oid: oid('c'), intent_id: 'merge-intent', merge_settled: true,
      guard_settled: true, children_settled: true };
    const reconcile = (landing, settled) => runtime.reconcileMerge(original, {
      repository, readLanding: () => ({ ...subject, reachable: true, ...landing }), readSettlement: () => settled,
    });
    const refused = reason => err => err.epicHold?.capability === 'merge_recovery' && err.epicHold.reason === reason;

    assert.deepEqual(await reconcile({ landing_oid: oid('c') }, settlement),
      { landing_oid: oid('c'), evidence: 'landing:' + oid('c') });
    await assert.rejects(reconcile({ landing_oid: sha('c') }, { ...settlement, landing_oid: sha('c') }),
      refused('original_merge_landing_unverified'));
    await assert.rejects(reconcile({ landing_oid: oid('c'), reachable: false }, settlement),
      refused('original_merge_landing_unverified'));
    await assert.rejects(reconcile({ landing_oid: oid('c') }, null), refused('protected_merge_recovery_unavailable'));
    await assert.rejects(reconcile({ landing_oid: oid('c') }, { ...settlement, landing_oid: oid('f') }),
      refused('protected_merge_recovery_unavailable'));
    await assert.rejects(reconcile({ landing_oid: oid('c') }, { ...settlement, merge_settled: false }),
      refused('protected_merge_recovery_unavailable'));
  });
}
