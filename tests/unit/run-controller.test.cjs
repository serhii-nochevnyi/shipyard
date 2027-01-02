'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const scope = require('../../plugins/delivery-pipeline/scripts/run-scope.cjs');
const controllerScript = require.resolve('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
const { bindEpic, bindEffectTarget, createRunController, effectProcessPresent, renewVerifiedLease } = require(controllerScript);

test('a detached effect deadline survives loss of its dispatcher', { timeout: 10000 }, async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { setTimeout: delay } = require('node:timers/promises');
  const root = tempDir();
  const ready = path.join(root, 'started');
  const command = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ['-e', `
    const { runEffectCommand } = require(${JSON.stringify(controllerScript)});
    runEffectCommand(process.execPath, ['-e', ${JSON.stringify(command)}], {
      deadline: Date.now() + 2000,
      authorize(group) { console.log(group); },
    }).then(console.log, error => { console.error(error.message); process.exitCode = 1; });
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  let group;
  t.after(() => {
    parent.kill('SIGKILL');
    if (group && effectProcessPresent(-group)) process.kill(-group, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const exited = once(parent, 'exit');
  const readline = require('node:readline').createInterface({ input: parent.stdout });
  [group] = (await once(readline, 'line')).map(Number);
  assert.ok(group > 1);
  const startedBy = Date.now() + 1500;
  while (!fs.existsSync(ready) && Date.now() < startedBy) await delay(10);
  assert.ok(fs.existsSync(ready));
  assert.ok(effectProcessPresent(Number(fs.readFileSync(ready, 'utf8'))));
  parent.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const end = Date.now() + 4000;
  while (effectProcessPresent(-group) && Date.now() < end) await delay(20);
  assert.equal(effectProcessPresent(-group), false);
});

test('a detached effect accounts for descendants after the direct command exits', { timeout: 15000 }, async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { createInterface } = require('node:readline');
  const { setTimeout: delay } = require('node:timers/promises');
  for (const dispatcherLost of [false, true]) {
    await t.test(dispatcherLost ? 'deadline after dispatcher loss' : 'normal completion', async t => {
      const root = tempDir();
      const ready = path.join(root, 'started');
      const release = path.join(root, 'release');
      const descendant = `
        const fs = require('node:fs');
        setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 10);
        setTimeout(() => process.exit(0), 8000);
      `;
      const command = `
        const fs = require('node:fs');
        const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}],
          { stdio: 'ignore' });
        const ready = ${JSON.stringify(ready)};
        fs.writeFileSync(ready + '.tmp', JSON.stringify({ commandPid: process.pid, descendantPid: child.pid }));
        fs.renameSync(ready + '.tmp', ready);
        child.unref();
        console.log('command output');
      `;
      const parent = spawn(process.execPath, ['-e', `
        const { runEffectCommand } = require(${JSON.stringify(controllerScript)});
        const deadline = Date.now() + 3000;
        runEffectCommand(process.execPath, ['-e', ${JSON.stringify(command)}], {
          deadline,
          authorize(group) { console.log(JSON.stringify({ group, deadline })); },
        }).then(output => process.stdout.write(output), error => {
          console.error(error.message);
          process.exitCode = 1;
        });
      `], { stdio: ['ignore', 'pipe', 'pipe'] });
      let group;
      t.after(() => {
        parent.kill('SIGKILL');
        try {
          if (Number.isSafeInteger(group) && group > 1 && effectProcessPresent(-group)) process.kill(-group, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
      const closed = once(parent, 'close');
      let stdout = '';
      let stderr = '';
      parent.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      parent.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const [registration] = await once(createInterface({ input: parent.stdout }), 'line');
      const { group: registeredGroup, deadline } = JSON.parse(registration);
      assert.ok(Number.isSafeInteger(registeredGroup) && registeredGroup > 1);
      group = registeredGroup;

      while (!fs.existsSync(ready) && Date.now() < deadline - 500) await delay(10);
      assert.ok(fs.existsSync(ready));
      const { commandPid, descendantPid } = JSON.parse(fs.readFileSync(ready, 'utf8'));
      while (effectProcessPresent(commandPid) && Date.now() < deadline - 500) await delay(10);
      assert.equal(effectProcessPresent(commandPid), false);
      assert.ok(effectProcessPresent(descendantPid));
      assert.ok(effectProcessPresent(-group));
      assert.ok(Date.now() < deadline);

      if (dispatcherLost) {
        assert.ok(parent.kill('SIGKILL'));
        assert.deepEqual(await closed, [null, 'SIGKILL']);
        while (effectProcessPresent(-group) && Date.now() < deadline + 1500) await delay(20);
        assert.equal(effectProcessPresent(-group), false);
        assert.equal(effectProcessPresent(descendantPid), false);
      } else {
        const waiting = await Promise.race([closed.then(() => false), delay(100, true)]);
        assert.ok(waiting, 'the dispatcher returned while the descendant was live');
        fs.writeFileSync(release, '');
        assert.deepEqual(await closed, [0, null], stderr);
        assert.equal(stdout, registration + '\ncommand output\n');
        assert.equal(effectProcessPresent(-group), false);
      }
    });
  }
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-run-controller-'));
}

function makeRun(ownerId = 'owner-a', runId = 'run-controller-test') {
  return scope.createRunScope({
    run_id: runId,
    repository_id: 'shipyard/test',
    phase: 37,
    ticket: 'T-37-02',
    worktree: '/tmp/shipyard-run-controller',
    runtime: 'claude',
    owner_id: ownerId,
    dispatch: { dispatch_id: `dispatch-${runId}`, role: 'executor', model: 'sonnet', effort: 'max' },
  });
}

function controller(root, ownerId, clock, options = {}) {
  return createRunController({ storeDir: root, ownerId, now: clock, leaseTtlMs: 1000, retryBackoffMs: 10, retryLimit: 3, ...options });
}

test('begin is idempotent and an expired owner can be fenced by a successor', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const first = controller(root, 'owner-a', () => now, { leaseTtlMs: 10 });
    const second = controller(root, 'owner-b', () => now, { leaseTtlMs: 10 });
    const run = makeRun('owner-a');
    const started = first.begin(run);
    assert.equal(started.state, 'running');
    assert.equal(started.idempotent, false);
    assert.equal(first.begin(run).idempotent, true);
    assert.throws(() => second.begin(run), (error) => error.code === 'RUN_LEASE_HELD');
    now = 1011;
    const takeover = second.begin(run);
    assert.equal(takeover.applied, true);
    assert.equal(takeover.status.owner.owner_id, 'owner-b');
    assert.throws(() => first.heartbeat(run.run_id), (error) => ['SESSION_FENCED', 'SCOPE_MISMATCH'].includes(error.code));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lease-recovery: a run owner renews its own expired lease and no other operation accepts it', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const first = controller(root, 'owner-a', () => now, { leaseTtlMs: 10 });
    const run = makeRun('owner-a', 'run-expired-renewal');
    first.begin(run);
    now = 1500;
    const refused = [
      () => first.assertOwner(run.run_id),
      () => first.wait(run.run_id, { wake_id: 'wake-1', kind: 'ci', condition: 'ci pending' }),
      () => first.retry(run.run_id, { reason: 'host failure' }),
      () => first.checkpoint(run.run_id, { checkpoint_id: 'checkpoint-1' }),
      () => first.complete(run.run_id),
      () => first.fail(run.run_id),
      () => first.release(run.run_id),
    ];
    for (const operation of refused) assert.throws(operation, { code: 'LEASE_EXPIRED' });
    assert.throws(() => first.heartbeat(run.run_id), { code: 'LEASE_EXPIRED' });
    first.heartbeat(run.run_id, { recoverExpired: true });
    assert.equal(first.status(run.run_id).owner.expires_at, 1510);
    assert.equal(first.assertOwner(run.run_id), true);
    assert.equal(first.complete(run.run_id).state, 'completed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lease-recovery: a taken-over, checkpointed, released or completed owner cannot renew', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const first = controller(root, 'owner-a', () => now, { leaseTtlMs: 10 });
    const second = controller(root, 'owner-b', () => now, { leaseTtlMs: 10 });
    const taken = makeRun('owner-a', 'run-taken-over');
    first.begin(taken);
    now = 1500;
    second.begin(taken);
    assert.throws(() => first.heartbeat(taken.run_id, { recoverExpired: true }), { code: 'SESSION_FENCED' });
    now = 2000;
    assert.throws(() => first.heartbeat(taken.run_id, { recoverExpired: true }), { code: 'SESSION_FENCED' });
    assert.equal(second.status(taken.run_id).owner.owner_id, 'owner-b');

    for (const [ending, codes] of [
      ['checkpoint', ['SESSION_FENCED']],
      ['complete', ['SESSION_FENCED']],
      ['fail', ['SESSION_FENCED']],
      ['release', ['HOST_AUTHORITY_REQUIRED', 'SESSION_FENCED']],
    ]) {
      const run = makeRun('owner-a', 'run-ended-' + ending);
      first.begin(run);
      first[ending](run.run_id, ending === 'release' ? 'done' : {});
      now += 500;
      assert.throws(() => first.heartbeat(run.run_id, { recoverExpired: true }), error => codes.includes(error.code), ending);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lease-recovery: a renewal failure hides neither a takeover nor a finished verification result', () => {
  const failure = code => Object.assign(new Error(code), { code });
  const renew = ({ renewals, live = true, passed }) => {
    const calls = { heartbeat: 0, assertOwner: 0 };
    renewVerifiedLease({
      heartbeat(_runId, options) {
        assert.deepEqual(options, { recoverExpired: true });
        const code = renewals[calls.heartbeat++];
        if (code) throw failure(code);
      },
      assertOwner() { calls.assertOwner++; if (!live) throw failure('LEASE_EXPIRED'); },
    }, 'run-renewal', passed);
    return calls;
  };
  for (const passed of [true, false]) {
    assert.deepEqual(renew({ renewals: ['STATE_LOCK_FAILED'], passed }), { heartbeat: 2, assertOwner: 0 });
    for (const code of ['SESSION_FENCED', 'HOST_AUTHORITY_REQUIRED']) {
      assert.throws(() => renew({ renewals: [code], passed }), { code });
      assert.throws(() => renew({ renewals: ['STATE_LOCK_FAILED', code], passed }), { code });
    }
  }
  const broken = ['STATE_LOCK_FAILED', 'STATE_LOCK_FAILED'];
  assert.deepEqual(renew({ renewals: broken, live: false, passed: false }), { heartbeat: 2, assertOwner: 0 });
  assert.deepEqual(renew({ renewals: broken, passed: true }), { heartbeat: 2, assertOwner: 1 });
  assert.throws(() => renew({ renewals: broken, live: false, passed: true }), { code: 'LEASE_EXPIRED' });
});

test('wait, wake, retry and complete replay idempotently', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const runController = controller(root, 'owner-a', () => now);
    const run = makeRun('owner-a', 'run-replay');
    runController.begin(run);
    const waiting = runController.wait(run.run_id, { event_id: 'wait-1', wake_id: 'wake-1', kind: 'ci', due_at: 1010, condition: 'ci pending' });
    assert.equal(waiting.state, 'waiting');
    assert.equal(runController.wait(run.run_id, { event_id: 'wait-1', wake_id: 'wake-1', kind: 'ci', due_at: 1010, condition: 'ci pending' }).idempotent, true);
    const woken = runController.wake(run.run_id, { event_id: 'wake-1', wake_id: 'wake-1' });
    assert.equal(woken.state, 'running');
    assert.equal(runController.wake(run.run_id, { event_id: 'wake-1', wake_id: 'wake-1' }).idempotent, true);
    const unavailable = runController.retry(run.run_id, { event_id: 'retry-1', target_state: 'runtime_unavailable', reason: 'Claude host unavailable', delay_ms: 10 });
    assert.equal(unavailable.state, 'runtime_unavailable');
    assert.equal(unavailable.run.runtime.runtime, 'claude');
    assert.equal(unavailable.run.runtime.provider, 'anthropic');
    assert.equal(unavailable.run.dispatch.model, 'claude-sonnet-5-6');
    assert.equal(runController.retry(run.run_id, { event_id: 'retry-1', target_state: 'runtime_unavailable', reason: 'Claude host unavailable', delay_ms: 10 }).idempotent, true);
    assert.throws(() => runController.wake(run.run_id, { event_id: 'wake-2' }), (error) => error.code === 'RETRY_NOT_DUE');
    now = 1010;
    assert.equal(runController.wake(run.run_id, { event_id: 'wake-2' }).state, 'running');
    const completed = runController.complete(run.run_id, { event_id: 'complete-1' });
    assert.equal(completed.state, 'completed');
    assert.equal(runController.complete(run.run_id, { event_id: 'complete-1' }).idempotent, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runtime unavailability records a bounded machine retry without switching runtime', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const runController = controller(root, 'owner-a', () => now, { retryLimit: 2, retryBackoffMs: 5 });
    const run = makeRun('owner-a', 'run-unavailable');
    runController.begin(run);
    const parked = runController.markUnavailable(run.run_id, { event_id: 'unavailable-1', reason: 'Codex binary missing', delay_ms: 5 });
    assert.equal(parked.state, 'runtime_unavailable');
    assert.equal(parked.status.retry.next_at, 1005);
    assert.match(parked.status.retry.condition, /^retry-at:/);
    assert.equal(parked.run.runtime.runtime, 'claude');
    assert.equal(parked.run.runtime.provider, 'anthropic');
    assert.equal(parked.run.dispatch.model, 'claude-sonnet-5-6');
    assert.equal(parked.run.dispatch.effort, 'max');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkpoint recovery blocks unsafe resume and prevents duplicate successor dispatch', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const first = controller(root, 'owner-a', () => now);
    const second = controller(root, 'owner-b', () => now);
    const run = makeRun('owner-a', 'run-checkpoint');
    first.begin(run);
    const checkpoint = first.checkpoint(run.run_id, { checkpoint_id: 'checkpoint-1', head: 'head-1', base: 'base-1', worktree: '/tmp/shipyard-run-controller', clean: true, children: [] });
    assert.equal(checkpoint.state, 'human_checkpoint');
    const before = first.status(run.run_id);
    const acknowledged = first.acknowledge(run.run_id, { event_id: 'ack-1', successor_id: 'successor-1' });
    assert.equal(acknowledged.status.checkpoint.acknowledged, true);
    assert.equal(first.acknowledge(run.run_id, { event_id: 'ack-1', successor_id: 'successor-1' }).idempotent, true);
    assert.equal(first.status(run.run_id).successor.successor_id, 'successor-1');
    assert.equal(before.state_revision, first.status(run.run_id).state_revision);
    assert.throws(
      () => second.resume(run.run_id, { successor_id: 'successor-1', evidence: { clean: false, head: 'head-1', base: 'base-1', children: [] } }),
      (error) => error.code === 'DIRTY_WORK',
    );
    assert.throws(
      () => second.resume(run.run_id, { successor_id: 'successor-1', evidence: { clean: true, head: 'head-2', base: 'base-1', children: [] } }),
      (error) => error.code === 'LIVE_STATE_STALE',
    );
    assert.throws(
      () => second.resume(run.run_id, { successor_id: 'successor-1', evidence: { clean: true, head: 'head-1', base: 'base-1', children: ['child-1'] } }),
      (error) => error.code === 'ACTIVE_CHILDREN',
    );
    assert.throws(
      () => second.resume(run.run_id, { successor_id: 'successor-1', evidence: { clean: true, children: [] } }),
      (error) => error.code === 'LIVE_STATE_STALE',
    );
    assert.equal(first.status(run.run_id).state, 'human_checkpoint');
    assert.equal(first.status(run.run_id).checkpoint.checkpoint_id, 'checkpoint-1');
    const resumed = second.resume(run.run_id, { successor_id: 'successor-1', evidence: { clean: true, head: 'head-1', base: 'base-1', worktree: '/tmp/shipyard-run-controller', children: [] } });
    assert.equal(resumed.state, 'running');
    assert.equal(resumed.status.owner.owner_id, 'owner-b');
    assert.equal(resumed.status.successor.status, 'resumed');
    assert.equal(second.resume(run.run_id, { successor_id: 'successor-1', evidence: { clean: true, head: 'head-1', base: 'base-1', worktree: '/tmp/shipyard-run-controller', children: [] } }).idempotent, true);
    assert.equal(second.status(run.run_id).successor.successor_id, 'successor-1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a checkpoint can be resumed after a crash before acknowledgement', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const first = controller(root, 'owner-a', () => now);
    const successor = controller(root, 'owner-b', () => now);
    const run = makeRun('owner-a', 'run-before-ack');
    first.begin(run);
    first.checkpoint(run.run_id, { checkpoint_id: 'checkpoint-before-ack', head: 'head-1', base: 'base-1', clean: true, children: [] });
    const resumed = successor.resume(run.run_id, { evidence: { clean: true, head: 'head-1', base: 'base-1', children: [] } });
    assert.equal(resumed.state, 'running');
    assert.equal(resumed.status.successor.status, 'resumed');
    assert.equal(successor.resume(run.run_id, { evidence: { clean: true, head: 'head-1', base: 'base-1', children: [] } }).idempotent, true);
    assert.equal(successor.status(run.run_id).successor.successor_id, resumed.status.successor.successor_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an exhausted retry remains technical state and cannot wake without force', () => {
  const root = tempDir();
  let now = 1000;
  try {
    const runController = controller(root, 'owner-a', () => now, { retryLimit: 1, retryBackoffMs: 0 });
    const run = makeRun('owner-a', 'run-retry-cap');
    runController.begin(run);
    const parked = runController.retry(run.run_id, { event_id: 'retry-cap', target_state: 'runtime_unavailable', reason: 'host missing', delay_ms: 0 });
    assert.equal(parked.state, 'runtime_unavailable');
    assert.equal(parked.status.retry.exhausted, true);
    assert.equal(parked.status.retry.condition, 'retry-cap-exhausted');
    assert.throws(() => runController.wake(run.run_id, { event_id: 'wake-cap' }), (error) => error.code === 'RETRY_EXHAUSTED');
    assert.equal(runController.wake(run.run_id, { event_id: 'wake-cap-force', force: true }).state, 'running');
    assert.equal(runController.status(run.run_id).scope.runtime.runtime, 'claude');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function epicFixture(t, graphs) {
  const { execFileSync } = require('node:child_process');
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  const worktree = path.join(root, 'repo');
  fs.mkdirSync(worktree);
  const git = (...args) => execFileSync('git', ['-C', worktree, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:Shipyard/Example.git');
  const dirs = graphs.map((rows, index) => {
    const dir = path.join(worktree, 'graph-' + index);
    fs.mkdirSync(dir);
    const tickets = Object.fromEntries(rows.map(([ticket, branch, phase = 55]) => [ticket, { branch, phase }]));
    fs.writeFileSync(path.join(dir, 'tickets.json'), JSON.stringify({ tickets }));
    return dir;
  });
  return { root, worktree, dirs };
}

function epicProof({ owner }) {
  return { owner_quiescent: true, local_effects_accounted: true, lease_id: owner.lease_id,
    epoch: owner.epoch, evidence: { supervised_process_and_children: 'quiescent' } };
}

test('merge handoff read requires the current epic owner and a verified checkpoint', (t) => {
  const { dirs } = epicFixture(t, [[['T-55-01', 'ticket/one']]]);
  const scope = bindEpic({ graphDir: dirs[0], phase: 55 });
  let now = 100;
  const controller = createRunController({ now: () => now, leaseTtlMs: 10 });
  const epic = controller.beginEpic(scope);
  assert.equal(controller.readMergeHandoff(epic.binding, 'T-55-01'), null);
  controller.updateEpic(epic.binding, cp => {
    cp.handoff['T-55-01'] = { status: 'pending', target: 'epic/55' };
  });
  assert.equal(controller.readMergeHandoff(epic.binding, 'T-55-01'), null);
  now += 11;
  assert.throws(() => controller.readMergeHandoff(epic.binding, 'T-55-01'), { code: 'LEASE_EXPIRED' });
});

async function raceEpicProcesses(t, root, entries, worker) {
  const { spawn } = require('node:child_process');
  const script = `
    const fs = require('node:fs');
    const os = require('node:os');
    const [modulePath, root, entry, slot] = process.argv.slice(1);
    os.userInfo = () => ({ homedir: root });
    function barrier() {
      fs.writeFileSync(root + '/ready-' + slot, '');
      const delay = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(root + '/go')) {
        if (Date.now() > deadline) throw new Error('barrier timed out');
        Atomics.wait(delay, 0, 0, 10);
      }
    }
    (${worker.toString()})(require(modulePath), JSON.parse(entry), barrier);
  `;
  const children = entries.map((entry, index) => {
    const child = spawn(process.execPath, ['-e', script,
      require.resolve('../../plugins/delivery-pipeline/scripts/run-controller.cjs'), root, JSON.stringify(entry), String(index)]);
    t.after(() => child.kill());
    return new Promise((resolve) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr }));
    });
  });
  let aborted = false;
  const ready = async () => {
    const deadline = Date.now() + 10000;
    while (!entries.every((_entry, index) => fs.existsSync(path.join(root, 'ready-' + index)))) {
      if (aborted) return;
      if (Date.now() > deadline) assert.fail('racer barrier timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await Promise.race([ready(), ...children.map(result => result.then(outcome => {
    assert.fail('racer exited before the barrier: ' + outcome.stderr);
  }))]).catch(error => {
    aborted = true;
    fs.writeFileSync(path.join(root, 'go'), '');
    throw error;
  });
  fs.writeFileSync(path.join(root, 'go'), '');
  const results = await Promise.all(children);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  return results.map(result => result.stdout);
}

test('merge handoff admits one child retarget across roots and reopens its unlinked reservation', { timeout: 15000 }, async t => {
  const { root, dirs, worktree } = epicFixture(t, [[['T-55-01', 'ticket/one']], [['T-55-02', 'ticket/two']]]);
  const entries = dirs.map((graphDir, index) => ({ graphDir, worktree, ticket: `T-55-0${index + 1}`,
    branch: index ? 'ticket/two' : 'ticket/one', intentId: `retarget-${index}` }));
  const outcomes = (await raceEpicProcesses(t, root, entries, ({ bindEpic, bindEffectTarget, createRunController }, entry, barrier) => {
    const ctl = createRunController();
    const epic = ctl.beginEpic(bindEpic({ graphDir: entry.graphDir, phase: 55 }));
    const target = bindEffectTarget({ worktree: entry.worktree, ticket: entry.ticket, branch: entry.branch, pr: 91 });
    barrier();
    try {
      ctl.reserveEffect(epic.binding, { intentId: entry.intentId, target, action: 'retarget', head: 'head', base: 'former' });
      console.log(JSON.stringify({ binding: epic.binding, intentId: entry.intentId }));
    } catch (error) {
      if (error.code !== 'EFFECT_HELD') throw error;
      console.log('null');
    }
  })).map(JSON.parse);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const winner = outcomes.find(Boolean);
  const reopened = createRunController();
  const binding = reopened.attachEpic(winner.binding.graph_dir, winner.binding);
  assert.equal(reopened.readEffect(binding, winner.intentId).claim.status, 'reserved');
  assert.equal(reopened.linkEffect(binding, winner.intentId, { resumeReserved: true }).granted, true);
  assert.equal(reopened.linkEffect(binding, winner.intentId, { resumeReserved: true }).granted, false);
});

test('epic owner race through graph aliases has one real process winner', { timeout: 15000 }, async (t) => {
  const { root, dirs } = epicFixture(t, [[['T-55-01', 'ticket/one']], [['T-55-02', 'ticket/two']]]);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(dirs[0], alias);
  const results = await raceEpicProcesses(t, root, [{ graphDir: dirs[0], phase: '55' }, { graphDir: alias, phase: '055' }],
    ({ bindEpic, createRunController }, selector, barrier) => {
      const scope = bindEpic(selector);
      const controller = createRunController({ now: () => 1000 });
      barrier();
      try { controller.beginEpic(scope); console.log('acquired'); }
      catch (error) {
        if (error.code !== 'EPIC_LEASE_HELD') throw error;
        console.log(error.code);
      }
    });
  assert.deepEqual(results.sort(), ['EPIC_LEASE_HELD', 'acquired']);
  const controller = createRunController({ now: () => 1000 });
  assert.equal(controller.beginEpic(bindEpic({ graphDir: dirs[1], phase: 55 })).mode, 'active');
  assert.throws(() => createRunController({ storeDir: path.join(root, 'alternate') })
    .beginEpic(bindEpic({ graphDir: dirs[0], phase: 55 })), { code: 'EPIC_STORE_MISMATCH' });
});

test('epic takeover needs positive evidence and preserves scoped checkpoint and historical ticket runs', (t) => {
  const { dirs } = epicFixture(t, [[['T-55-01', 'ticket/one'], ['T-55-02', 'ticket/two'], ['T-56-01', 'ticket/three', 56]]]);
  const grant = bindEpic({ graphDir: dirs[0], phase: 55, membership: ['T-55-01'] });
  const broad = bindEpic({ graphDir: dirs[0], phase: 55 });
  const storeDir = path.join(dirs[0], 'runs');
  let now = 1000;
  let proof = null;
  const first = createRunController({ storeDir, ownerId: 'original', now: () => now, leaseTtlMs: 10 });
  const successor = createRunController({ storeDir, ownerId: 'next', now: () => now, leaseTtlMs: 10,
    reconcileEpic: snapshot => snapshot.reason === 'takeover' && proof && epicProof(snapshot) });
  const ticket = makeRun('original', 'historical-receipt');
  const receipt = first.begin(ticket);
  const ticketCheckpoint = first.checkpoint(ticket.run_id, { checkpoint_id: 'ticket-checkpoint' });
  assert.equal(first.readEpic(grant).mode, 'legacy');
  assert.throws(() => first.beginEpic(receipt.run), { code: 'EPIC_BINDING_REQUIRED' });
  const acquired = first.beginEpic(grant);
  assert.throws(() => first.updateEpic(first.readEpic(grant), () => {}), { code: 'EPIC_OWNER_REQUIRED' });
  assert.throws(() => first.updateEpic(JSON.parse(JSON.stringify(acquired.binding)), () => {}), { code: 'EPIC_OWNER_REQUIRED' });
  first.updateEpic(acquired.binding, checkpoint => {
    checkpoint.parks['T-55-01'] = { reason: 'ci' };
    checkpoint.wait = { cursor: 9 };
    checkpoint.successor = { claim_id: 'prepared' };
  });
  assert.throws(() => first.updateEpic(acquired.binding, checkpoint => {
    checkpoint.parks['T-56-01'] = { reason: 'foreign' };
  }), { code: 'EPIC_MEMBERSHIP_MISMATCH' });
  now = 1011;
  assert.throws(() => successor.beginEpic(grant), { code: 'EPIC_RECONCILIATION_REQUIRED' });
  proof = true;
  const recovered = successor.beginEpic(broad);
  assert.equal(recovered.owner.epoch, acquired.owner.epoch + 1);
  assert.deepEqual(recovered.membership, ['T-55-01']);
  assert.deepEqual(recovered.checkpoint.parks, { 'T-55-01': { reason: 'ci' } });
  assert.deepEqual(recovered.checkpoint.wait, { cursor: 9 });
  assert.deepEqual(recovered.checkpoint.successor, { claim_id: 'prepared' });
  assert.throws(() => first.updateEpic(acquired.binding, () => assert.fail('late callback ran')), { code: 'SESSION_FENCED' });
  assert.deepEqual(successor.status(ticket.run_id).checkpoint, ticketCheckpoint.status.checkpoint);
  first.acknowledge(ticket.run_id, { successor_id: 'ticket-successor' });
  assert.deepEqual(successor.readEpic(grant).checkpoint, recovered.checkpoint);
});

test('repository intent reservations survive an interrupted link and block changed PR fingerprints', (t) => {
  const { dirs, worktree } = epicFixture(t, [
    [['T-55-01', 'ticket/one']], [['T-55-02', 'ticket/two']],
  ]);
  const scopeA = bindEpic({ graphDir: dirs[0], phase: 55 });
  const scopeB = bindEpic({ graphDir: dirs[1], phase: 55 });
  let now = 1000;
  const first = createRunController({ now: () => now, leaseTtlMs: 10 });
  const second = createRunController({ now: () => 1000 });
  const a = first.beginEpic(scopeA);
  const b = second.beginEpic(scopeB);
  const targetA = bindEffectTarget({ worktree, ticket: 'T-55-01', branch: 'ticket/one', pr: 7 });
  const targetB = bindEffectTarget({ worktree, ticket: 'T-55-02', branch: 'refs/heads/ticket/two', pr: '007' });
  const intentA = { intentId: 'merge-a', target: targetA, action: 'merge', head: 'a', base: 'main' };
  const intentB = { intentId: 'merge-b', target: targetB, action: 'retarget', head: 'changed', base: 'releases' };
  assert.equal(first.reserveEffect(a.binding, intentA).created, true);
  assert.equal(first.readEffect(scopeA, 'merge-a').local.status, 'prepared');
  assert.throws(() => second.reserveEffect(b.binding, intentB), { code: 'EFFECT_HELD' });
  const disjoint = { ...intentB, intentId: 'dispatch-b', action: 'dispatch',
    target: bindEffectTarget({ worktree, ticket: 'T-55-02', branch: 'ticket/two' }) };
  assert.equal(second.reserveEffect(b.binding, disjoint).created, true);
  assert.equal(second.linkEffect(b.binding, disjoint.intentId).granted, true);
  assert.equal(second.linkEffect(b.binding, disjoint.intentId).granted, false);
  now = 1011;
  let observation = null;
  const recovery = createRunController({ now: () => now,
    reconcileEpic: epicProof,
    observeEffect: () => observation });
  const recovered = recovery.beginEpic(scopeA);
  assert.equal(recovery.readEffect(scopeA, 'merge-a').claim.status, 'reserved');
  assert.throws(() => first.reserveEffect(a.binding, intentA), { code: 'SESSION_FENCED' });
  assert.throws(() => first.linkEffect(a.binding, 'merge-a'), { code: 'SESSION_FENCED' });
  assert.equal(recovery.reserveEffect(recovered.binding, intentA).created, false);
  assert.equal(recovery.linkEffect(recovered.binding, 'merge-a').granted, false);
  assert.throws(() => recovery.settleEffect(recovered.binding, 'merge-a'), { code: 'EFFECT_RECONCILIATION_REQUIRED' });
  observation = { owner_quiescent: true, disposition: 'applied', evidence: { landed: 'commit-id' } };
  assert.equal(recovery.settleEffect(recovered.binding, 'merge-a').claim.status, 'settled');
  assert.equal(recovery.readEffect(scopeA, 'merge-a').local.status, 'settled');
});

test('draining and rollback serialize legacy target admission and preserve disjoint work', (t) => {
  const { dirs, worktree } = epicFixture(t, [
    [['T-55-01', 'ticket/one']],
    [['T-55-09', 'refs/remotes/origin/ticket/one'], ['T-55-10', 'ticket/disjoint']],
    [['T-55-01', 'ticket/ticket-alias']],
  ]);
  const [scopeA, legacy, alias] = dirs.map(graphDir => bindEpic({ graphDir, phase: 55 }));
  const ctl = createRunController({ now: () => 1000, reconcileEpic: epicProof,
    observeEffect: ({ claim }) => ({ owner_quiescent: true, disposition: 'applied', evidence: { receipt: claim.intent_id } }) });
  const target = (ticket, branch, pr) => bindEffectTarget({ worktree, ticket, branch, pr });
  const legacyAlias = target('T-55-09', 'origin/ticket/one', 19);
  const active = target('T-55-01', 'ticket/one', 19);
  const sameTicket = target('T-55-01', 'ticket/ticket-alias');
  const disjoint = target('T-55-10', 'ticket/disjoint');
  const request = (intentId, observed) => ({ intentId, action: 'dispatch', head: 'head', base: 'base', target: observed });

  assert.equal(ctl.reserveEffect(legacy, request('already-running', legacyAlias)).created, true);
  const epic = ctl.beginEpic(scopeA, { targets: [active] });
  assert.equal(epic.mode, 'draining');
  assert.equal(ctl.lookupProtectedTarget(legacyAlias).protection.mode, 'draining');
  assert.throws(() => ctl.reserveEffect(legacy, request('new-legacy', legacyAlias)), { code: 'EFFECT_HELD' });
  assert.throws(() => ctl.reserveEffect(alias, request('same-ticket', sameTicket)), { code: 'EFFECT_HELD' });
  assert.throws(() => ctl.setEpicMode(epic.binding, 'active'), { code: 'EFFECT_HELD' });
  assert.equal(ctl.reserveEffect(legacy, request('disjoint', disjoint)).created, true);
  assert.equal(ctl.settleEffect(legacy, 'already-running').claim.status, 'settled');
  assert.equal(ctl.setEpicMode(epic.binding, 'active').mode, 'active');
  assert.equal(ctl.lookupProtectedTarget(bindEffectTarget({ worktree, pr: 19 })).status, 'protected');
  assert.equal(ctl.lookupProtectedTarget(bindEffectTarget({ worktree, pr: 20 })).status, 'hold');
  assert.equal(ctl.lookupProtectedTarget(disjoint).status, 'legacy');
  assert.equal(ctl.lookupProtectedTarget(bindEffectTarget({ worktree, ref: 'refs/heads/ticket/disjoint' })).status, 'legacy');

  assert.equal(ctl.reserveEffect(epic.binding, request('launch', active)).created, true);
  assert.equal(ctl.linkEffect(epic.binding, 'launch').granted, true);
  assert.equal(ctl.setEpicMode(epic.binding, 'rollback').mode, 'rollback');
  assert.equal(ctl.lookupProtectedTarget(legacyAlias).protection.mode, 'rollback');
  assert.throws(() => ctl.reserveEffect(legacy, request('during-rollback', legacyAlias)), { code: 'EFFECT_HELD' });
  assert.throws(() => ctl.setEpicMode(epic.binding, 'legacy'), { code: 'EFFECT_HELD' });
  assert.equal(ctl.settleEffect(epic.binding, 'launch').claim.status, 'settled');
  assert.equal(ctl.setEpicMode(epic.binding, 'legacy').mode, 'legacy');
  assert.equal(ctl.reserveEffect(legacy, request('after-rollback', legacyAlias)).created, true);
});

test('merge handoff deduplicates PR mutations across checkouts and origin spellings', { timeout: 15000 }, async (t) => {
  const { execFileSync } = require('node:child_process');
  const { root, dirs, worktree } = epicFixture(t, [[['T-55-01', 'ticket/one']], [['T-55-02', 'ticket/two']]]);
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  execFileSync('git', ['-C', other, 'init', '-q']);
  execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/shipyard/example']);
  const otherGraph = path.join(other, 'graph');
  fs.renameSync(dirs[1], otherGraph);
  const entries = [
    { graphDir: dirs[0], worktree, ticket: 'T-55-01', branch: 'ticket/one', intentId: 'first' },
    { graphDir: otherGraph, worktree: other, ticket: 'T-55-02', branch: 'ticket/two', intentId: 'second' },
  ];
  const results = await raceEpicProcesses(t, root, entries,
    ({ bindEpic, bindEffectTarget, createRunController }, { graphDir, intentId, ...facts }, barrier) => {
      const ctl = createRunController();
      const epic = ctl.beginEpic(bindEpic({ graphDir, phase: 55 }));
      const target = bindEffectTarget({ ...facts, pr: 99 });
      barrier();
      try {
        const reservation = ctl.reserveEffect(epic.binding, { intentId, target, action: 'merge', head: 'head', base: 'base' });
        if (!reservation.created) throw new Error('expected a fresh shared reservation');
        console.log(JSON.stringify(epic.binding));
      } catch (error) {
        if (error.code !== 'EFFECT_HELD') throw error;
        console.log(error.code);
      }
    });
  assert.equal(results.filter(result => result === 'EFFECT_HELD').length, 1);
  const ctl = createRunController();
  const scopes = entries.map(({ graphDir }) => bindEpic({ graphDir, phase: 55 }));
  assert.notEqual(ctl.readEpic(scopes[0]).identity.repository, ctl.readEpic(scopes[1]).identity.repository);
  const winner = results.findIndex(result => result !== 'EFFECT_HELD');
  const interrupted = ctl.readEffect(scopes[winner], entries[winner].intentId);
  assert.equal(interrupted.local.status, 'prepared');
  assert.equal(interrupted.claim.status, 'reserved');
  const reopened = ctl.attachEpic(entries[winner].graphDir, JSON.parse(results[winner]));
  assert.equal(ctl.linkEffect(reopened, entries[winner].intentId, { resumeReserved: true }).granted, true);
  assert.equal(ctl.linkEffect(reopened, entries[winner].intentId, { resumeReserved: true }).granted, false);
  assert.throws(() => bindEffectTarget({ worktree, ticket: 'T-55-01', branch: 'ticket/one', ref: 'refs/heads/other' }),
    { code: 'EFFECT_TARGET_UNKNOWN' });
});

test('the controller holds no review-request predecessor, continuation or bot-name literal', () => {
  const source = fs.readFileSync(controllerScript, 'utf8');
  for (const word of ['reviewPredecessor', 'reviewRequestCanContinue', 'sentinelReviewBinding', 'registerSentinelReviewRunner']) {
    assert.equal(source.includes(word), false, word);
  }
  assert.equal(/coderabbit/i.test(source), false);
  const exported = require(controllerScript);
  assert.equal(exported.reviewRequestCanContinue, undefined);
  assert.match(exported.reviewRequestIntent('Acme/Demo', 7, 'abc'), /^review-[0-9a-f]+$/);
  assert.equal(exported.reviewRequestIntent('Acme/Demo', 7, 'abc'), exported.reviewRequestIntent('acme/demo', 7, 'abc'));
  assert.notEqual(exported.reviewRequestIntent('acme/demo', 7, 'abc'), exported.reviewRequestIntent('acme/demo', 7, 'abc', 'prior'));
});

test('a review-request reservation is refused every reviewer action and settles as not_applied', (t) => {
  const { dirs } = epicFixture(t, [[['T-55-01', 'ticket/one']]]);
  const evidence = { retired: true, observed: false };
  const ctl = createRunController({ now: () => 1000,
    observeEffect: () => ({ disposition: 'not_applied', evidence, owner_quiescent: true }) });
  const epic = ctl.beginEpic(bindEpic({ graphDir: dirs[0], phase: 55 }));
  const { bindRemotePrTarget, reviewRequestIntent } = require(controllerScript);
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  for (const action of ['review-rerequest', 'ticket-publish']) {
    const id = action === 'review-rerequest' ? reviewRequestIntent('shipyard/example', 7, head) : 'publish-' + action;
    const target = bindRemotePrTarget({ repo: 'shipyard/example', number: 7, ticket: 'T-55-01', branch: 'ticket/one' });
    assert.equal(ctl.reserveEffect(epic.binding, { intentId: id, target, action, head, base: 'main' }).created, true);
    for (const reviewerAction of ['review-fix', 'finalize', 'comment']) {
      assert.throws(() => ctl.reviewerReservation(epic.binding, { id, action: reviewerAction, repo: 'shipyard/example', number: 7,
        branch: 'ticket/one', head, base: 'main', baseOid: base }), { code: 'EFFECT_HELD' }, action + ' ' + reviewerAction);
    }
    ctl.settleEffect(epic.binding, id);
    const settled = ctl.readEffect(epic.binding, id).claim;
    assert.equal(settled.status, 'settled');
    assert.equal(settled.settlement.disposition, 'not_applied');
    assert.deepEqual(settled.settlement.evidence, evidence);
  }
});

test('a publication repair result keeps the verification fields and refuses a differing second record', (t) => {
  const fixture = epicFixture(t, [[['T-55-01', 'ticket/one']]]);
  const worktree = fs.realpathSync(fixture.worktree);
  require('node:child_process').execFileSync('git', ['-C', worktree, 'symbolic-ref', 'HEAD', 'refs/heads/ticket/one']);
  const { bindEffectTarget } = require(controllerScript);
  const ctl = createRunController();
  const scope = bindEpic({ graphDir: fixture.dirs[0], phase: 55 });
  const head = 'a'.repeat(40), base = 'b'.repeat(40), id = 'legacy-publish-evidence';
  const details = { ticket: 'T-55-01', repository: 'github:shipyard/example', initial_ref: 'refs/heads/ticket/one',
    graph_dir: fixture.dirs[0], phase: 55, worktree, base: 'main', base_oid: base, initial_head: head };
  ctl.reserveEffect(scope, { intentId: id, action: 'legacy-publish', head, base, details,
    target: bindEffectTarget({ worktree, ticket: 'T-55-01', branch: 'ticket/one', managedWorktree: worktree }) });
  ctl.stagedEffect(scope, id, 'legacy-publish', claim => {
    claim.progress = { repair: { stage: 'pre-pr-merge' } };
    claim.runner = { id: 'runner', pid: process.pid, epoch: null };
  });
  const inputs = { stage: 'pre-pr-merge', ticket: 'T-55-01', worktree, base: 'main' };
  const result = { disposition: 'applied', head: 'c'.repeat(40), base,
    verification_evidence: 'd'.repeat(64), merged_tree: 'e'.repeat(40) };
  const { merged_tree: _tree, ...withoutTree } = result;
  const { verification_evidence: _evidence, ...withoutEvidence } = result;
  for (const partial of [withoutTree, withoutEvidence, { ...result, verification_evidence: 'short' }]) {
    assert.throws(() => ctl.recordPublishRepair(scope, id, inputs, partial), { code: 'EFFECT_HELD' });
  }
  assert.deepEqual(ctl.recordPublishRepair(scope, id, inputs, result).repair.result, result);
  assert.deepEqual(ctl.recordPublishRepair(scope, id, inputs, { ...result }).repair.result, result);
  for (const changed of [{ ...result, verification_evidence: 'f'.repeat(64) }, { ...result, merged_tree: 'f'.repeat(40) },
    { disposition: 'applied', head: result.head, base }]) {
    assert.throws(() => ctl.recordPublishRepair(scope, id, inputs, changed), { code: 'EFFECT_HELD' });
  }
  assert.deepEqual(ctl.readPublishRepair(scope, id, inputs).repair.result, result);
});
