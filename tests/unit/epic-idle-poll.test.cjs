'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { bindEpic, createRunController } = require('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
const { acquire } = require('../../plugins/delivery-pipeline/scripts/lock.cjs');
const observer = require('../../plugins/delivery-pipeline/scripts/session-observer.cjs');

const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const parent = 'T-55-01';
const parallel = 'T-55-02';
const child = 'T-55-03';
const repo = 'acme/widgets';
const landing = 'c'.repeat(40);

function fixturePreload() {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = process.env.EPIC_FIXTURE_ROOT;
  const program = path.basename(process.argv[1] || '');
  const read = fs.readFileSync;
  require('node:os').userInfo = () => ({ homedir: root });
  if (process.env.EPIC_FIXTURE_CLOCK) {
    const clock = path.join(root, 'clock');
    Date.now = () => Number(read(clock, 'utf8'));
    if (program === 'ci-wait.cjs') {
      const timers = require('node:timers/promises');
      const sleep = timers.setTimeout;
      timers.setTimeout = (ms, ...args) => {
        if (ms < 20) return sleep(ms, ...args);
        fs.writeFileSync(clock, String(Date.now() + ms));
        return Promise.resolve();
      };
    }
  }
  const record = (event) => fs.appendFileSync(path.join(root, 'trace'), JSON.stringify(event) + '\n');
  const fileNames = /^(?:tickets\.json|delivery-state.*\.json|delivery-front\.json|delivery-log\.jsonl|wait-events\.json|session-observations\.jsonl)$/;
  if (program === 'ci-wait.cjs') {
    fs.readFileSync = (file, ...args) => {
      if (typeof file === 'string' && fileNames.test(path.basename(file))) {
        record({ kind: 'history-read', at: Date.now(), file: path.basename(file) });
      }
      return read(file, ...args);
    };
  }
  if (program === 'gsd-sync.cjs') {
    record({ kind: 'projection', at: Date.now(), deadline: Number(process.env.SHIPYARD_STATE_SYNC_DEADLINE_MS) });
    if (process.env.EPIC_FIXTURE_MODE === 'projection-overrun') {
      const worker = require('node:child_process').spawn(process.execPath, ['-e',
        'const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);',
        path.join(root, 'projection-descendant')], { stdio: 'inherit' });
      worker.unref();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    }
  }
}

function offlineGitHub() {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = process.env.EPIC_FIXTURE_ROOT;
  const args = process.argv.slice(2);
  const kind = args.slice(0, 2).join(' ');
  const scope = process.env.SHIPYARD_STATE_SYNC_DEADLINE_MS ? 'refresh' : 'active';
  const mode = process.env.EPIC_FIXTURE_MODE;
  const at = Date.now();
  const afterFirstPoll = at > Number(process.env.EPIC_FIXTURE_CLOCK);
  const merged = mode === 'merge' && afterFirstPoll;
  const baseMoved = mode === 'integration' && afterFirstPoll;
  const prs = [101, 102, 103].map((number, index) => {
    const id = `T-55-0${index + 1}`;
    return {
      number, title: id, headRefName: `ticket/${id}`, baseRefName: number === 103 ? 'ticket/T-55-01' : 'epic/current',
      headRefOid: String(index + 1).repeat(40), baseRefOid: (number === 103 ? '1' : baseMoved ? 'f' : 'd').repeat(40),
      state: number === 101 && merged ? 'MERGED' : 'OPEN',
      isDraft: false, reviewDecision: null, mergeStateStatus: 'CLEAN',
      url: `https://github.com/acme/widgets/pull/${number}`,
      ...(number === 101 && merged ? { mergeCommit: { oid: 'c'.repeat(40) }, mergedAt: new Date().toISOString() } : {}),
    };
  });
  fs.appendFileSync(path.join(root, 'trace'), JSON.stringify({ kind: 'github', scope, at, args,
    deadline: Number(process.env.SHIPYARD_STATE_SYNC_DEADLINE_MS) }) + '\n');
  if (mode === 'github-overrun' && scope === 'refresh' && kind === 'pr list') {
    fs.writeFileSync(path.join(root, 'github-overrun'), String(process.pid));
    setTimeout(() => console.log(JSON.stringify(prs)), 30000);
    return;
  }
  const output = value => process.stdout.write(JSON.stringify(value));
  const pr = prs.find(row => row.number === Number(args[2]));
  if (kind === 'pr list') {
    const head = args[args.indexOf('--head') + 1];
    if (args.includes('--head')) output(prs.filter(row => row.headRefName === head));
    else output(prs.filter(row => row.state === 'OPEN'));
  } else if (kind === 'pr view' && pr) {
    output(pr);
  } else if (kind === 'pr checks' && pr) {
    if (mode === 'outage' && scope === 'active') {
      process.exitCode = 1;
    } else {
      const pass = pr.number === 103 || pr.number === 101 && (mode === 'checks' && afterFirstPoll || mode === 'partial-state');
      output([{ name: 'CI', state: pass ? 'SUCCESS' : 'IN_PROGRESS', bucket: pass ? 'pass' : 'pending' }]);
      process.exitCode = pass ? 0 : 8;
    }
  } else if (kind === 'repo view') output({ owner: { login: 'acme' }, name: 'widgets' });
  else if (args[1]?.endsWith('/branches')) {
    process.stdout.write(['main', 'epic/current', ...prs.map(row => row.headRefName)].join('\n'));
  } else if (args[1]?.includes('/compare/')) {
    process.stdout.write(args[1].endsWith('main...epic/current') ? '1' : '0');
  } else if (args[1]?.includes('/statuses')) output([]);
  else if (args[1]?.endsWith('/pulls/101')) output({ state: merged ? 'closed' : 'open', merged, head: { sha: prs[0].headRefOid } });
  else process.exitCode = 1;
}

function project(t, history = 10) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-idle-poll-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const planning = path.join(root, '.planning');
  const graph = path.join(planning, 'graph');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = name => JSON.parse(fs.readFileSync(path.join(graph, name), 'utf8'));
  const seed = Date.now();
  const bin = path.join(root, 'bin');
  const preload = path.join(bin, 'fixture.cjs');
  write(preload, `(${fixturePreload})();\n`);
  const gh = path.join(bin, 'gh');
  write(gh, `#!/usr/bin/env node\n(${offlineGitHub})();\n`);
  fs.chmodSync(gh, 0o755);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:SHIPYARD_|GSD_|CLAUDE_|CODEX_|NODE_OPTIONS$|NODE_PATH$|GIT_)/.test(name)));
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--require=${preload}`, EPIC_FIXTURE_ROOT: root });
  function git(...args) {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  git('init', '-q', '-b', 'main');
  git('config', '--local', 'remote.origin.url', `https://github.com/${repo}.git`);
  write(path.join(planning, 'config.json'), { git: { base_branch: 'main' }, pipeline: { integration_mode: 'epic-stacked' } });
  const epics = { 55: { branch: 'epic/current' } };
  const tickets = {};
  const prior = {};
  const entries = {};
  for (const id of [parent, parallel, child]) {
    tickets[id] = { phase: 55, branch: `ticket/${id}`, epic: 'epic/current', depends_on: id === child ? [parent] : [],
      ...(id === child ? { primary_parent: parent } : {}) };
  }
  for (let index = 0; index < history; index++) {
    const phase = 20 + Math.floor(index / 90);
    const id = `T-${phase}-${String(1 + index % 90).padStart(2, '0')}`;
    const branch = `ticket/${id}`;
    const epic = `epic/history-${phase}`;
    epics[phase] = { branch: epic };
    tickets[id] = { phase, branch, epic, depends_on: [] };
    const number = 1000 + index;
    entries[id] = { number, head: branch, repo: null, created_at: new Date(seed).toISOString() };
    prior[id] = { status: 'merged', branch, pr: number, merge_sha: landing, merged_into: epic,
      epic_pr: { number: 4000 + phase, branch: epic, base: 'main', state: 'MERGED', landed: true, merge_sha: landing } };
  }
  const phases = Object.keys(epics);
  write(path.join(planning, 'PROJECT.md'), '# Project\n\n## Core Value\nIndependent delivery\n');
  write(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n' +
    phases.map(phase => `### Phase ${phase}: Phase ${phase}\n`).join('\n'));
  for (const [id, { phase }] of Object.entries(tickets)) {
    const plan = id.split('-').at(-1);
    write(path.join(planning, 'phases', `${phase}-delivery`, `${phase}-${plan}-PLAN.md`), [
      '---', `phase: ${phase}`, `plan: "${plan}"`, `title: "${id}"`, 'delivery:', `  ticket: ${id}`, '  risk: low', '---', '',
    ].join('\n'));
  }
  write(path.join(graph, 'tickets.json'), { tickets, epics });
  write(path.join(graph, 'delivery-state.json'), prior);
  write(path.join(graph, 'pr-ledger.json'), { schema: 'shipyard.pr-ledger.v1', entries });
  write(path.join(graph, 'session-observations.jsonl'), Array.from({ length: history }, (_, i) =>
    JSON.stringify({ observation_id: `history-${i}`, revision: 1 })).join('\n') + '\n');
  const originalUserInfo = os.userInfo;
  let binding;
  try {
    os.userInfo = () => ({ homedir: root });
    const controller = createRunController({ storeDir: path.join(graph, 'runs'), leaseTtlMs: 300000 });
    binding = controller.beginEpic(bindEpic({ graphDir: graph, phase: 55 })).binding;
  } finally { os.userInfo = originalUserInfo; }
  const args = ['--graph', graph, '--epic-binding', JSON.stringify(binding)];
  function run(script, extra, overrides) {
    return spawnSync(process.execPath, [path.join(scripts, script), ...args, ...extra], {
      cwd: root, encoding: 'utf8', env: { ...env, ...overrides }, timeout: 20000, killSignal: 'SIGKILL',
    });
  }
  const initial = run('state-sync.cjs', []);
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  assert.equal(Object.values(read('delivery-state.json')).filter(row => row.status === 'merged').length, history);
  return {
    root, graph, read,
    wait({ mode = 'quiet', clock = true, timeout = '5', interval = '1', extraEnv = {} } = {}) {
      const now = Math.max(seed, Date.now());
      write(path.join(root, 'clock'), String(now));
      write(path.join(root, 'trace'), '');
      const start = performance.now();
      const result = run('ci-wait.cjs', ['--json', '--timeout', timeout, '--interval', interval], {
        EPIC_FIXTURE_MODE: mode, ...(clock ? { EPIC_FIXTURE_CLOCK: String(now) } : {}), ...extraEnv,
      });
      assert.equal(result.error, undefined, result.error?.message);
      assert.ok(result.stdout, result.stderr);
      const events = fs.readFileSync(path.join(root, 'trace'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      return { result, body: JSON.parse(result.stdout), events, now, elapsed: performance.now() - start };
    },
  };
}

test('ordinary bound rounds use the same deduplicated heads with 10 and 1,000 completed plans', (t) => {
  const measurements = [];
  for (const completed of [10, 1000]) {
    const fixture = project(t, completed);
    const { result, body, events, now } = fixture.wait();
    assert.equal(result.status, 0, result.stdout);
    assert.equal(body.timed_out, true);
    assert.deepEqual(body.watched.map(({ id, via }) => ({ id, via })), [
      { id: parent, via: [child] }, { id: parallel, via: [] },
    ]);
    const cost = body.poll_cost;
    assert.ok(cost.quiet_rounds >= 3);
    assert.deepEqual(cost.reconciliations, { restart: 1 });
    assert.equal(cost.gsd_builds, 1);
    assert.equal(cost.plan_scans, 1);
    assert.equal(cost.plan_rows, completed + 3);
    assert.equal(cost.publication_observation_rows, completed + 3);
    assert.ok(cost.publication_observation_bytes > 0);
    assert.equal(cost.observer_rows_read + cost.observer_rows_written + cost.observer_bytes_read + cost.observer_bytes_written, 0);
    assert.ok(cost.gsd_state_lock_ms > 0 && cost.publication_state_lock_ms > 0 && cost.publication_read_lock_ms > 0);
    assert.equal(events.filter(event => event.kind === 'projection').length, 1);
    assert.deepEqual(events.filter(event => event.at > now && event.kind === 'history-read'), []);
    const active = events.filter(event => event.scope === 'active');
    assert.equal(cost.quiet_remote_calls, cost.quiet_rounds * 4);
    assert.equal(active.length, cost.quiet_remote_calls);
    assert.equal(events.filter(event => event.scope === 'refresh').length, cost.refresh_remote_calls);
    assert.ok(active.every(({ args }) => ['checks', 'view'].includes(args[1]) && ['101', '102'].includes(args[2])));
    assert.equal(fs.existsSync(path.join(fixture.graph, 'wait-events.json')), false);
    measurements.push(active.map(({ args }) => args.slice(0, 3)));
  }
  assert.deepEqual(measurements[0], measurements[1]);
});

for (const [mode, boundary] of [['checks', 'checks'], ['merge', 'merge'], ['integration', 'integration-refresh']]) {
  test(`${mode} wakes the bound waiter only after authoritative reconciliation`, (t) => {
    const fixture = project(t);
    const before = fixture.read('delivery-state-meta.json').generation;
    const { result, body, events } = fixture.wait({ mode });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(body.interrupted, true);
    assert.deepEqual(body.poll_cost.reconciliations, { restart: 1, [boundary]: 1 });
    assert.equal(fixture.read('delivery-state-meta.json').generation, before + 2);
    assert.equal(events.filter(event => event.kind === 'projection').length, 2);
    const row = fixture.read('delivery-state.json')[parent];
    if (mode === 'merge') {
      assert.equal(row.status, 'merged');
      assert.equal(row.merge_sha, landing);
    } else if (mode === 'integration') assert.equal(row.pr_base_sha, 'f'.repeat(40));
    else assert.equal(row.checks.pending, 0);
  });
}

test('a periodic reconciliation also wakes a long poll interval', (t) => {
  const fixture = project(t);
  const { result, body, events, now } = fixture.wait({ timeout: '70', interval: '65' });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.timed_out, true);
  assert.deepEqual(body.poll_cost.reconciliations, { restart: 1, periodic: 1 });
  assert.deepEqual(events.filter(event => event.kind === 'projection').map(event => event.at - now), [0, 60000]);
});

test('a sustained CI outage remains distinct from projection lag', (t) => {
  const fixture = project(t);
  const { result, body } = fixture.wait({ mode: 'outage' });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.outage, true);
  assert.equal(body.projection_lag, undefined);
  assert.deepEqual(body.poll_cost.reconciliations, { restart: 1, checks: 1 });
  assert.ok(body.poll_cost.quiet_rounds >= 3);
});

for (const history of [10, 1000]) {
  test(`observer read and rewrite costs are independent of reconciliation with ${history} stored observations`, (t) => {
    const fixture = project(t, history);
    const file = path.join(fixture.graph, 'session-observations.jsonl');
    const read = fs.readFileSync;
    const write = fs.writeFileSync;
    const cost = { readRows: 0, writtenRows: 0, readBytes: 0, writtenBytes: 0 };
    const record = { observation_id: 'history-0' };
    const before = fixture.read('delivery-state-meta.json').generation;
    try {
      fs.readFileSync = (target, ...args) => {
        const data = read(target, ...args);
        if (target === file) {
          cost.readBytes += Buffer.byteLength(data);
          cost.readRows += String(data).trim().split('\n').length;
        }
        return data;
      };
      fs.writeFileSync = (target, data, ...args) => {
        if (typeof target === 'string' && path.basename(target).startsWith('.session-observations.jsonl.tmp-')) {
          cost.writtenBytes += Buffer.byteLength(data);
          cost.writtenRows += String(data).trim().split('\n').length;
        }
        return write(target, data, ...args);
      };
      assert.equal(observer.persist(fixture.graph, [record]).appended, 0);
      assert.equal(cost.readRows, history);
      assert.equal(cost.writtenRows, 0);
      assert.equal(observer.persist(fixture.graph, [{ ...record, finalized: true }]).appended, 1);
      assert.equal(cost.readRows, 2 * history);
      assert.equal(cost.writtenRows, history + 1);
      assert.ok(cost.readBytes > 0 && cost.writtenBytes > 0);
    } finally {
      fs.readFileSync = read;
      fs.writeFileSync = write;
    }
    assert.equal(fixture.read('delivery-state-meta.json').generation, before);
  });
}

test('the real state-sync child stops before publication when GitHub exceeds the window', (t) => {
  const fixture = project(t);
  const before = fixture.read('delivery-state-meta.json').generation;
  const { result, body, events, elapsed } = fixture.wait({ mode: 'github-overrun', clock: false, timeout: '1.8' });
  assert.equal(result.status, 3, result.stdout);
  assert.equal(body.stage, 'github');
  assert.equal(body.timed_out, true);
  assert.equal(body.projection_lag, false);
  assert.equal(body.publication, null);
  assert.equal(fixture.read('delivery-state-meta.json').generation, before);
  assert.ok(fs.existsSync(path.join(fixture.root, 'github-overrun')));
  assert.equal(events.filter(event => event.kind === 'projection').length, 0);
  assert.ok(elapsed < 2700, `elapsed ${elapsed}ms`);
});

test('tracker lock wait shares the deadline and does not start publication', (t) => {
  const fixture = project(t);
  const before = fixture.read('delivery-state-meta.json').generation;
  const held = acquire(path.join(fixture.graph, '.locks'), 'tracker-record', { waitMs: 0 });
  assert.ok(held);
  try {
    const { result, body, elapsed } = fixture.wait({ clock: false, timeout: '2' });
    assert.equal(result.status, 3, result.stdout);
    assert.equal(body.stage, 'tracker-lock');
    assert.equal(body.publication, null);
    assert.equal(body.projection_lag, false);
    assert.equal(fixture.read('delivery-state-meta.json').generation, before);
    assert.ok(elapsed < 2800, `elapsed ${elapsed}ms`);
  } finally { held.release(); }
});

test('a real projection child overrun leaves the committed generation and a separate lag result', (t) => {
  const fixture = project(t);
  const before = fixture.read('delivery-state-meta.json').generation;
  const { result, body, events, elapsed } = fixture.wait({ mode: 'projection-overrun', clock: false, timeout: '2.5' });
  assert.equal(result.status, 3, result.stdout);
  assert.equal(body.stage, 'projection');
  assert.equal(body.publication, 'committed');
  assert.equal(body.projection_lag, true);
  assert.equal(body.timed_out, true);
  assert.equal(body.outage, undefined);
  assert.equal(fixture.read('delivery-state-meta.json').generation, before + 1);
  assert.ok(fs.existsSync(path.join(fixture.root, 'projection-descendant')));
  const [projection] = events.filter(event => event.kind === 'projection');
  assert.ok(projection.deadline > projection.at);
  assert.ok(events.filter(event => event.scope === 'refresh').every(event => event.deadline === projection.deadline));
  assert.ok(elapsed < 3500, `elapsed ${elapsed}ms`);
  const retry = fixture.wait();
  if (retry.body.recovery_hold) {
    assert.equal(retry.body.quiescent, false);
    assert.ok(body.recovery_hold);
    assert.equal(retry.events.filter(event => event.scope === 'refresh').length, 0);
  } else {
    assert.equal(retry.result.status, 0, retry.result.stdout);
    assert.equal(fixture.read('delivery-state-meta.json').generation, before + 2);
  }
});

test('restart repairs a snapshot interrupted before its commit marker', (t) => {
  const fixture = project(t);
  const before = fixture.read('delivery-state-meta.json').generation;
  const partial = fixture.wait({ mode: 'partial-state', extraEnv: { SHIPYARD_STATE_SYNC_FAIL_AFTER: 'state' } });
  assert.equal(partial.result.status, 3, partial.result.stdout);
  assert.equal(partial.body.stage, 'publication');
  assert.equal(partial.body.projection_lag, false);
  assert.equal(fixture.read('delivery-state-meta.json').generation, before);
  const statePayload = fs.readFileSync(path.join(fixture.graph, 'delivery-state.json'));
  assert.notEqual(crypto.createHash('sha256').update(statePayload).digest('hex'),
    fixture.read('delivery-state-meta.json').binding.state_digest);
  const repaired = fixture.wait();
  assert.equal(repaired.result.status, 0, repaired.result.stdout);
  assert.equal(repaired.body.timed_out, true);
  assert.equal(fixture.read('delivery-state.json')[parent].checks.pending, 1);
  assert.equal(fixture.read('delivery-state-meta.json').generation, before + 1);
});
