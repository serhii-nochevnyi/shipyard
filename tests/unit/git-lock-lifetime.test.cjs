'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { pushFixture } = require('./rc55-fixture.cjs');

const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const lock = require(path.join(scripts, 'lock.cjs'));

async function until(condition) {
  const end = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < end, 'process barrier timed out');
    await delay(20);
  }
}

function project(t) {
  const f = pushFixture(t);
  f.git('checkout', '-q', 'main');
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const wrappers = path.join(f.extra, 'wrappers');
  fs.mkdirSync(wrappers);
  const bin = path.join(wrappers, 'git');
  const entered = path.join(f.extra, 'fetch-started');
  const proceed = path.join(f.extra, 'fetch-proceed');
  const trace = path.join(f.extra, 'git.trace');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$TEST_TRACE"',
    'for arg do',
    '  if [ "$arg" = "${TEST_BAD_CONFIG:-}" ]; then printf "%s\\000" "$TEST_BAD_VALUE"; exit 0; fi',
    '  if [ "$arg" = fetch ] && [ -n "${TEST_PAUSE:-}" ]; then',
    '    printf "%s\\n" "$$" > "$TEST_ENTERED"',
    '    while [ ! -f "$TEST_PROCEED" ]; do sleep 0.02; done',
    '    break',
    '  fi',
    'done',
    'exec "$TEST_GIT" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const env = {
    ...f.env, PATH: wrappers + path.delimiter + f.env.PATH, TEST_TRACE: trace, TEST_ENTERED: entered, TEST_PROCEED: proceed, TEST_GIT: realGit,
    SHIPYARD_WORKTREE_ROOT: path.join(f.extra, 'worktrees'), SHIPYARD_LOCK_WAIT_MS: '350',
  };
  const gitLock = path.join(f.root, '.git', 'shipyard-git.lock');
  const run = (script, args, extra = {}) => {
    const child = spawn('bash', [path.join(scripts, script + '.sh'), ...args], {
      cwd: f.root, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    });
    t.after(() => child.kill('SIGKILL'));
    return { child, done };
  };
  t.after(() => { if (fs.existsSync(f.extra)) fs.closeSync(fs.openSync(proceed, 'a')); });
  return { ...f, env, run, gitLock, entered, proceed, trace };
}

for (const signal of [null, 'SIGINT', 'SIGTERM', 'SIGKILL']) {
  test(`two callers hold a live Git child through ${signal || 'normal exit'}`, { timeout: 20000 }, async (t) => {
    const f = project(t);
    assert.equal(lock.transitionGitGuard(f.root, snapshot => closedIntake(snapshot)).mode, 'active');
    const first = f.run('ticket-worktree', ['create', 'T-55-05', 'ticket/first', 'main'], { TEST_PAUSE: 'yes' });
    try {
      await until(() => fs.existsSync(f.entered));
      fs.utimesSync(f.gitLock, new Date(0), new Date(0));
      if (signal) first.child.kill(signal);
      const contenders = [
        f.run('epic-branch', ['ensure', 'epic/second', 'main']),
        f.run('ticket-worktree', ['create', 'T-55-06', 'ticket/third', 'main']),
      ];
      for (const contender of contenders) {
        const result = await contender.done;
        assert.equal(result.status, 75, result.stderr);
      }
      assert.ok(fs.existsSync(f.gitLock));
      assert.equal(fs.readFileSync(f.trace, 'utf8').split('\n').filter(line => /(?:^| )fetch /.test(line)).length, 1);
    } finally {
      fs.writeFileSync(f.proceed, '');
      await first.done;
    }
    const result = await first.done;
    if (!signal) assert.equal(result.status, 0, result.stderr);
    if (signal === 'SIGINT') assert.equal(result.status, 130, result.stderr);
    if (signal === 'SIGTERM') assert.equal(result.status, 143, result.stderr);
    await until(() => !fs.existsSync(f.gitLock));
    const retry = await f.run('epic-branch', ['ensure', 'epic/second', 'main']).done;
    assert.equal(retry.status, 0, retry.stderr);
  });
}

function closedIntake(snapshot, processes = []) {
  return { ...snapshot, intakeClosed: true, inventoryComplete: true, processes };
}

test('cutover requires the repository-wide fence, a complete inventory, and legacy lock identity', async (t) => {
  const f = project(t);
  const old = path.join(f.extra, 'old');
  const childReady = path.join(f.extra, 'old-child');
  const release = path.join(f.extra, 'old-release');
  fs.mkdirSync(f.gitLock);
  fs.utimesSync(f.gitLock, new Date(0), new Date(0));
  fs.writeFileSync(old, 'starting');
  const caller = spawn('bash', ['-c', [
    '[[ -d "$1" && "$1" -ot "$2" ]] || exit 5',
    'echo paused > "$2"',
    'while [[ ! -e "$3" ]]; do sleep .02; done',
    'rm -rf -- "$1"',
  ].join('\n'), 'legacy-B', f.gitLock, old, release], { detached: true, stdio: 'ignore' });
  const callerDone = new Promise(resolve => caller.once('exit', resolve));
  try {
    await until(() => fs.readFileSync(old, 'utf8') === 'paused\n');
    assert.equal(lock.transitionGitGuard(f.root).mode, 'migrating');
    assert.match(lock.transitionGitGuard(f.root, state => ({
      ...closedIntake(state), inventoryComplete: false,
    })).reason, /unverified/);
    const paused = lock.transitionGitGuard(f.root, state => closedIntake(state, [{ pid: caller.pid, pgid: caller.pid }]));
    assert.match(paused.reason, /writer or descendant/);
    const call = await f.run('epic-branch', ['ensure', 'epic/held', 'main']).done;
    assert.equal(call.status, 75, call.stderr);
  } finally {
    fs.writeFileSync(release, '');
    await callerDone;
  }

  fs.rmSync(release);
  const legacy = spawn('bash', ['-c', [
    'bash -c \'printf "%s" "$$" > "$1"; while [[ ! -e "$2" ]]; do sleep .02; done\' child "$1" "$2" &',
    'wait',
  ].join('\n'), 'legacy-parent', childReady, release], { detached: true, stdio: 'ignore' });
  const legacyDone = new Promise(resolve => legacy.once('exit', resolve));
  let child;
  try {
    await until(() => fs.existsSync(childReady) && fs.readFileSync(childReady, 'utf8') !== '');
    child = Number(fs.readFileSync(childReady, 'utf8'));
    legacy.kill('SIGKILL');
    await legacyDone;
    const held = lock.transitionGitGuard(f.root, state => closedIntake(state, [{ pid: child, pgid: legacy.pid }]));
    assert.match(held.reason, /writer or descendant/);
    assert.equal(lock.gitGuardStatus(f.root).mode, 'migrating');
  } finally {
    fs.writeFileSync(release, '');
  }
  await until(() => {
    try { process.kill(-legacy.pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  });
  assert.equal(lock.transitionGitGuard(f.root, state => closedIntake(state, [{ pid: child, pgid: legacy.pid }])).mode, 'active');
  assert.equal(lock.gitGuardStatus(f.root).mode, 'active');
  const result = await f.run('epic-branch', ['ensure', 'epic/available', 'main']).done;
  assert.equal(result.status, 0, result.stderr);
});

test('missing quiescence proof yields a bounded hold even for an old owner record', async (t) => {
  const f = project(t);
  assert.equal(lock.transitionGitGuard(f.root, closedIntake).mode, 'active');
  fs.mkdirSync(f.gitLock);
  fs.writeFileSync(path.join(f.gitLock, 'owner.json'), JSON.stringify({
    pid: process.pid, token: 'unproven', at: new Date(0).toISOString(),
  }));
  fs.utimesSync(f.gitLock, new Date(0), new Date(0));
  const record = fs.readFileSync(path.join(f.gitLock, 'owner.json'));
  const [a, b] = await Promise.all([
    f.run('epic-branch', ['refresh', 'epic/held', 'main']).done,
    f.run('ticket-worktree', ['create', 'T-55-05', 'ticket/held', 'main']).done,
  ]);
  assert.equal(a.status, 75, a.stderr);
  assert.equal(b.status, 75, b.stderr);
  assert.deepEqual(fs.readFileSync(path.join(f.gitLock, 'owner.json')), record);
});

function manifest(root) {
  const files = new Map();
  function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        files.set(relative + '/', null);
        walk(file, relative + '/');
      } else {
        files.set(relative, entry.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file));
      }
    }
  }
  walk(root, '');
  return files;
}

function changes(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(file => {
    if (before.has(file) !== after.has(file)) return true;
    const a = before.get(file), b = after.get(file);
    return Buffer.isBuffer(a) && Buffer.isBuffer(b) ? !a.equals(b) : a !== b;
  });
}

function assertGitEffects(before, after, { branches, tracking, worktrees, configuration }) {
  const allowed = new Set([
    ...branches.flatMap(name => [`refs/heads/${name}`, `logs/refs/heads/${name}`]),
    ...tracking.flatMap(name => [`refs/remotes/origin/${name}`, `logs/refs/remotes/origin/${name}`]),
  ]);
  const directories = new Set();
  for (const file of allowed) {
    for (let dir = path.dirname(file); dir !== '.'; dir = path.dirname(dir)) directories.add(dir + '/');
  }
  for (const file of changes(before, after)) {
    if (allowed.has(file) || (directories.has(file) && !before.has(file))) continue;
    if (file === 'config' && configuration) continue;
    if (file === 'worktrees/' && worktrees.length && !before.has(file)) continue;
    if (worktrees.some(name => file.startsWith(`worktrees/${name}/`))) continue;
    if (!before.has(file) && /^objects\/(?:[a-f0-9]{2}\/(?:[a-f0-9]+)?|pack\/pack-[a-f0-9]+\.(?:pack|idx|rev|promisor))$/.test(file)) continue;
    assert.fail(`unexpected change to common Git metadata: ${file}`);
  }
}

function inspectTrace(file, { effects, checkout }) {
  const { fetches, branches, tracking, path: worktree, commit } = effects;
  const events = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const commands = events.filter(event => event.event === 'cmd_name').map(event => event.name);
  assert.ok(!commands.some(name => ['maintenance', 'gc', 'bundle', 'commit-graph', 'prune', 'pack-refs'].includes(name)), commands.join(', '));
  const allowed = new Set(['rev-parse', 'version', 'config', 'check-ref-format', 'remote', 'ls-remote', 'fetch',
    'upload-pack', 'pack-objects', 'index-pack', 'unpack-objects', 'rev-list', 'worktree', 'symbolic-ref',
    'status', 'cat-file', 'merge-base', 'show-ref', 'branch', 'merge', 'commit', 'push', 'receive-pack',
    'update-ref', 'checkout', 'reset', 'diff', 'stash', 'for-each-ref']);
  for (const command of commands) assert.ok(allowed.has(command), `unexpected Git command ${command}`);
  const starts = events.filter(event => event.event === 'start').map(event => event.argv);
  const observed = starts.filter(args => args.includes('fetch'));
  assert.equal(observed.length, fetches.length);
  for (const [index, argv] of observed.entries()) {
    const branch = fetches[index];
    assert.deepEqual(argv.slice(1), ['-C', checkout, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
      '-c', 'fetch.bundleURI=', '-c', 'fetch.writeCommitGraph=false', 'fetch', '--no-auto-maintenance',
      '--refmap=', '--no-prune', '--no-prune-tags', '--no-tags', '--no-write-fetch-head',
      '--no-recurse-submodules', '--upload-pack=git -c maintenance.auto=false -c gc.auto=0 upload-pack',
      'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  }
  if (fetches.length) assert.ok(commands.includes('index-pack') || commands.includes('unpack-objects'), commands.join(', '));
  if (commit) assert.ok(commands.includes('commit'), commands.join(', '));
  assert.ok(!events.some(event => /unbundle|download-bundle/.test(event.label || '')), 'bundle import started');
  const directCommands = starts.map(args => {
    let index = 1;
    while (args[index] === '-C' || args[index] === '-c') index += 2;
    return args.slice(index);
  });
  const updates = new Set([
    ...branches.map(name => `refs/heads/${name}`),
    ...tracking.map(name => `refs/remotes/origin/${name}`),
  ]);
  for (const [command, ...argv] of directCommands) {
    if (command === 'update-ref') assert.ok(updates.has(argv[0]), argv.join(' '));
    if (command === 'branch') assert.ok(branches.some(branch => argv.includes(branch)), argv.join(' '));
    if (command === 'stash') assert.deepEqual(argv, ['create']);
    if (command === 'push') {
      assert.ok(commit);
      assert.match(argv.at(-1), /^[0-9a-f]{40,64}:refs\/heads\/epic\/refresh$/);
    }
    if (command === 'worktree' && ['add', 'remove'].includes(argv[0])) {
      const temporary = commit && argv.find(arg => arg.endsWith('/epic-refresh'));
      assert.ok(argv.includes(worktree) || temporary, argv.join(' '));
      if (temporary) assert.ok(!fs.existsSync(temporary), 'temporary refresh checkout was removed');
    }
  }
}

for (const [form, hasFetchHead] of [['absent', false], ['monolithic', true], ['split', false]]) {
  test(`scoped linked-worktree operations preserve adjacent refs and ${form} graph`, { timeout: 60000 }, async (t) => {
    const f = project(t);
    const common = path.join(f.root, '.git');
    const checkout = path.join(f.extra, 'linked');
    const seed = path.join(f.extra, 'seed');
    const bundle = path.join(f.extra, 'only.bundle');
    const trace2 = path.join(f.extra, 'trace2.jsonl');
    const commandBundle = path.join(f.extra, 'command.bundle');
    const gcWorktree = path.join(f.env.SHIPYARD_WORKTREE_ROOT, 'T-55-06');
    const created = path.join(f.env.SHIPYARD_WORKTREE_ROOT, 'T-55-05');
    const at = (dir, ...args) => f.git('-C', dir, ...args);
    f.git('clone', '-q', f.remote, seed);
    at(seed, 'config', 'user.name', 'Local seed');
    at(seed, 'config', 'user.email', 'seed@example.invalid');
    at(seed, 'config', 'commit.gpgsign', 'false');
    at(seed, 'checkout', '-qb', 'bundle-only', 'origin/main');
    fs.writeFileSync(path.join(seed, 'bundle-only'), 'bundle-only\n');
    at(seed, 'add', '.');
    at(seed, 'commit', '-qm', 'bundle only');
    at(seed, 'bundle', 'create', bundle, 'refs/heads/bundle-only');
    const bundleOid = at(seed, 'rev-parse', 'HEAD');
    fs.copyFileSync(bundle, commandBundle);
    at(seed, 'checkout', '-q', 'main');
    at(seed, 'tag', 'unrelated-tag', 'HEAD');
    at(seed, 'push', '-q', 'origin', 'refs/tags/unrelated-tag');

    f.git('worktree', 'add', '-q', '--detach', checkout, 'main');
    f.git('worktree', 'add', '-q', '-b', 'ticket/gc', gcWorktree, 'main');
    const start = f.git('rev-parse', 'main');
    for (const branch of ['neighbor', 'outside', 'epic/ensure', 'epic/refresh', 'integration', 'base/create', 'ticket/gc']) {
      f.git('update-ref', `refs/remotes/origin/${branch}`, start);
    }
    f.git('update-ref', 'refs/remotes/unrelated/custom', start);
    f.git('config', '--add', 'remote.origin.fetch', '+refs/heads/neighbor:refs/remotes/unrelated/custom');
    f.git('config', '--add', 'remote.origin.fetch', '+refs/heads/epic/refresh:refs/remotes/unrelated/refresh');
    f.git('config', 'fetch.bundleURI', bundle);
    f.git('config', 'fetch.writeCommitGraph', 'true');
    f.git('config', 'fetch.unpackLimit', '1');
    f.git('config', 'maintenance.auto', 'true');
    f.git('config', 'maintenance.autoDetach', 'false');
    f.git('config', 'gc.auto', '1');
    fs.writeFileSync(path.join(common, 'hooks', 'post-merge'), [
      '#!/bin/sh',
      'test "$(git config --bool --get maintenance.auto)" = false || exit 3',
      'test "$(git config --int --get gc.auto)" = 0 || exit 3',
      'git commit --allow-empty -m "Verify inherited Git settings" > /dev/null',
      '',
    ].join('\n'), { mode: 0o755 });
    if (form !== 'absent') f.git('commit-graph', 'write', '--reachable', ...(form === 'split' ? ['--split'] : []));
    assert.equal(fs.existsSync(path.join(common, 'objects', 'info', 'commit-graph')), form === 'monolithic');
    assert.equal(fs.existsSync(path.join(common, 'objects', 'info', 'commit-graphs', 'commit-graph-chain')), form === 'split');
    const fetchHead = at(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD');
    if (hasFetchHead) fs.writeFileSync(fetchHead, 'existing linked FETCH_HEAD\n');
    fs.writeFileSync(path.join(common, 'FETCH_HEAD'), 'existing main FETCH_HEAD\n');
    const graph = path.join(checkout, '.planning', 'graph');
    fs.mkdirSync(graph, { recursive: true });
    fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: { 'T-55-06': { branch: 'ticket/gc' } } }));
    fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ 'T-55-06': { status: 'merged' } }));
    assert.equal(lock.transitionGitGuard(checkout, closedIntake).mode, 'active');

    const overrides = {
      GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'fetch.bundleURI', GIT_CONFIG_VALUE_0: commandBundle,
      GIT_CONFIG_KEY_1: 'fetch.writeCommitGraph', GIT_CONFIG_VALUE_1: 'true',
      GIT_CONFIG_KEY_2: 'maintenance.auto', GIT_CONFIG_VALUE_2: 'true',
      GIT_CONFIG_KEY_3: 'gc.auto', GIT_CONFIG_VALUE_3: '1',
      GIT_CONFIG_PARAMETERS: `'fetch.bundleURI'='${commandBundle}' 'fetch.writeCommitGraph'='true'`,
      GIT_TRACE2_EVENT: trace2,
    };
    const env = { ...f.env, ...(form === 'absent' ? { GIT_TRACE2_EVENT: trace2 } : overrides),
      SHIPYARD_LOCK_WAIT_MS: '5000' };
    const launch = (script, args) => spawnSync('bash', [path.join(scripts, script + '.sh'), ...args], {
      cwd: checkout, env, encoding: 'utf8', timeout: 15000,
    });
    let count = 0;
    function advance(branch, file) {
      at(seed, 'checkout', '-qB', 'advance', 'main');
      fs.writeFileSync(path.join(seed, file), `${++count}\n`);
      at(seed, 'add', '.');
      at(seed, 'commit', '-qm', `advance ${branch}`);
      at(seed, 'push', '--force', '-q', 'origin', `HEAD:refs/heads/${branch}`);
      return at(seed, 'rev-parse', 'HEAD');
    }
    function run(script, args, effects) {
      advance('neighbor', 'neighbor.txt');
      const before = manifest(common);
      const checkoutBefore = manifest(checkout);
      const refMap = () => new Map(f.git('for-each-ref', '--format=%(refname) %(objectname)').split('\n')
        .filter(Boolean).map(line => line.split(' ')));
      const localConfig = () => at(checkout, 'config', '--local', '--null', '--list').split('\0').filter(Boolean);
      const refsBefore = refMap();
      const configBefore = localConfig();
      fs.writeFileSync(trace2, '');
      const result = launch(script, args);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assertGitEffects(before, manifest(common), effects);
      assert.deepEqual(changes(checkoutBefore, manifest(checkout)), []);
      const refAllowlist = new Set([
        ...effects.branches.map(branch => `refs/heads/${branch}`),
        ...effects.tracking.map(branch => `refs/remotes/origin/${branch}`),
      ]);
      for (const ref of changes(refsBefore, refMap())) assert.ok(refAllowlist.has(ref), ref);
      const intentional = new Set(effects.configuration ? effects.branches.flatMap(branch => [
        `branch.${branch}.remote\norigin`, `branch.${branch}.merge\nrefs/heads/${branch}`,
      ]) : []);
      assert.deepEqual(localConfig().filter(entry => !intentional.has(entry)), configBefore);

      inspectTrace(trace2, { effects, checkout });
      assert.equal(f.git('rev-parse', 'refs/remotes/origin/neighbor'), start);
      assert.equal(f.git('rev-parse', 'refs/remotes/unrelated/custom'), start);
      assert.equal(at(checkout, 'config', '--get', 'fetch.bundleURI'), bundle);
      assert.equal(at(checkout, 'config', '--get', 'fetch.writeCommitGraph'), 'true');
      for (const [key, value] of [['fetch.bundleURI', ''], ['fetch.writeCommitGraph', 'false']]) {
        const effective = spawnSync('git', ['-C', checkout, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
          '-c', 'fetch.bundleURI=', '-c', 'fetch.writeCommitGraph=false', 'config', '--get', key],
        { env, encoding: 'utf8' });
        assert.equal(effective.status, 0, effective.stderr);
        assert.equal(effective.stdout.trim(), value);
      }
      assert.equal(spawnSync('git', ['-C', checkout, 'cat-file', '-e', bundleOid], { env: f.env }).status, 1);
      return result;
    }

    const createOid = advance('base/create', 'create.txt');
    run('ticket-worktree', ['create', 'T-55-05', 'ticket/create', 'base/create'], {
      branches: ['ticket/create'], tracking: ['base/create'], worktrees: ['T-55-05'], fetches: ['base/create'], path: created,
    });
    assert.equal(at(created, 'rev-parse', 'HEAD'), createOid);

    const ensureOid = advance('epic/ensure', 'ensure.txt');
    run('epic-branch', ['ensure', 'epic/ensure', 'integration'], {
      branches: ['epic/ensure'], tracking: ['epic/ensure'], worktrees: [], configuration: true, fetches: ['epic/ensure'],
    });
    assert.equal(at(checkout, 'rev-parse', 'refs/heads/epic/ensure'), ensureOid);

    const refreshedBefore = advance('epic/refresh', 'epic.txt');
    const integration = advance('integration', 'integration.txt');
    const refreshed = run('epic-branch', ['refresh', 'epic/refresh', 'integration'], {
      branches: ['epic/refresh', 'integration'], tracking: ['epic/refresh', 'integration'],
      worktrees: [], configuration: true, fetches: ['epic/refresh', 'integration'], commit: true,
    });
    const output = JSON.parse(refreshed.stdout);
    assert.equal(output.epic_before, refreshedBefore);
    assert.equal(output.integration_oid, integration);
    at(checkout, 'merge-base', '--is-ancestor', integration, output.epic_after);

    const unavailable = path.join(f.extra, 'unavailable.git');
    fs.renameSync(f.remote, unavailable);
    try {
      const unknown = launch('ticket-worktree', ['gc', '--prune', '--json']);
      assert.equal(unknown.status, 0, unknown.stderr);
      assert.equal(JSON.parse(unknown.stdout).worktrees.find(row => row.ticket === 'T-55-06').verdict, 'review');
      assert.ok(fs.existsSync(gcWorktree));
    } finally {
      fs.renameSync(unavailable, f.remote);
    }
    advance('ticket/gc', 'gc.txt');
    const live = run('ticket-worktree', ['gc', '--prune', '--json'], {
      branches: [], tracking: [], worktrees: [], fetches: [],
    });
    assert.equal(JSON.parse(live.stdout).worktrees.find(row => row.ticket === 'T-55-06').verdict, 'live');
    assert.ok(fs.existsSync(gcWorktree));
    at(seed, 'push', '-q', 'origin', ':refs/heads/ticket/gc');
    run('ticket-worktree', ['gc', '--prune', '--json'], {
      branches: [], tracking: [], worktrees: ['T-55-06'], fetches: [], path: gcWorktree,
    });
    assert.ok(!fs.existsSync(gcWorktree));
    assert.equal(f.git('rev-parse', 'refs/remotes/origin/ticket/gc'), start);
  });
}

test('actual ref and worktree targets require the controller reservation across both entrypoints', { timeout: 30000 }, async (t) => {
  const f = project(t);
  const os = require('node:os');
  const { bindEpic, bindEffectTarget, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  t.mock.method(os, 'userInfo', () => ({ homedir: f.extra }));
  const preload = path.join(f.extra, 'home.cjs');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.extra)} });\n`);
  const authEnv = { NODE_OPTIONS: `--require="${preload}"` };
  const branch = 'ticket/protected';
  const epic = 'epic/protected';
  const ticket = 'T-55-05';
  const wt = path.join(f.env.SHIPYARD_WORKTREE_ROOT, ticket);
  const graph = path.join(f.root, '.planning', 'graph');
  f.write('.planning/graph/tickets.json', JSON.stringify({
    tickets: { [ticket]: { branch, epic, phase: 55, files: ['app.js'] } },
  }));
  f.write('.planning/graph/delivery-state.json', JSON.stringify({ [ticket]: { reapable: true } }));
  assert.equal(lock.transitionGitGuard(f.root, closedIntake).mode, 'active');
  const owner = createRunController({
    observeEffect: ({ claim }) => ({
      owner_quiescent: true, disposition: 'applied', evidence: { worktree: wt, action: claim.operation.action },
    }),
  });
  const { binding } = owner.beginEpic(bindEpic({ graphDir: graph, phase: 55 }));
  for (const [command, args] of [
    ['epic-branch', ['ensure', epic, 'main']],
    ['epic-branch', ['refresh', epic, 'main']],
    ['ticket-worktree', ['create', 'T-55-06', branch, 'main']],
    ['ticket-worktree', ['create', ticket, 'ticket/alias', 'main']],
    ['ticket-worktree', ['create', 'T-55-06', 'ticket/disjoint', epic]],
  ]) {
    const refused = await f.run(command, args, authEnv).done;
    assert.equal(refused.status, 75, refused.stderr + refused.stdout);
    assert.match(refused.stderr, /authenticated reservation/);
  }
  assert.ok(!fs.existsSync(wt));
  assert.equal(fs.readFileSync(f.trace, 'utf8').split('\n').filter(line => /(?:^| )fetch /.test(line)).length, 0);

  const pin = f.git('rev-parse', 'origin/main');
  const specification = ['create', ticket, branch, 'main', '--graph', graph,
    '--base-ref', 'refs/remotes/origin/main', '--base-oid', pin];
  owner.reserveEffect(binding, { intentId: 'create', action: 'create', base: pin,
    target: bindEffectTarget({ worktree: f.root, ticket, branch }) });
  const env = { ...f.env, ...authEnv };
  const create = await lock.runReservedGit(f.root, 'ticket-worktree', specification, {
    controller: owner, owner: binding, intentId: 'create', env,
  });
  assert.equal(create, 0);
  assert.equal(f.git('-C', wt, 'rev-parse', 'HEAD'), pin);
  assert.equal(owner.settleEffect(binding, 'create').claim.status, 'settled');

  const refused = await f.run('ticket-worktree', ['remove', ticket], authEnv).done;
  assert.equal(refused.status, 75, refused.stderr);
  const report = await f.run('ticket-worktree', ['gc', '--prune', '--json'], authEnv).done;
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).worktrees[0].verdict, 'review');
  assert.ok(fs.existsSync(wt));
  assert.equal(JSON.parse(fs.readFileSync(path.join(graph, 'delivery-state.json')))[ticket].reapable, true);
  owner.reserveEffect(binding, { intentId: 'cleanup', action: 'cleanup', head: pin,
    target: bindEffectTarget({ worktree: f.root, ticket, branch, managedWorktree: wt }) });
  const cleanup = await lock.runReservedGit(f.root, 'ticket-worktree', ['cleanup', ticket, branch, pin], {
    controller: owner, owner: binding, intentId: 'cleanup', env,
  });
  assert.equal(cleanup, 0);
  assert.ok(!fs.existsSync(wt));
  assert.equal(f.git('branch', '--list', branch), '');
});

test('late release compares the persisted owner under the same latch', { timeout: 20000 }, async (t) => {
  const f = project(t);
  assert.equal(lock.transitionGitGuard(f.root, closedIntake).mode, 'active');
  const first = f.run('ticket-worktree', ['create', 'T-55-05', 'ticket/first', 'main'], { TEST_PAUSE: 'yes' });
  try {
    await until(() => fs.existsSync(f.entered));
    const file = path.join(f.gitLock, 'owner.json');
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    const successor = JSON.stringify({ ...before, token: 'different-generation-owner' });
    fs.writeFileSync(file, successor);
    fs.writeFileSync(f.proceed, '');
    const result = await first.done;
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, /ownership changed/);
    assert.equal(fs.readFileSync(file, 'utf8'), successor);
  } finally {
    fs.writeFileSync(f.proceed, '');
    await first.done;
  }
});

for (const recovery of ['acquire', 'active transition', 'legacy cutover']) {
  test(`a lost Git supervisor fences its live group before recovery by ${recovery}`, { timeout: 20000 }, async (t) => {
    const f = project(t);
    const legacy = recovery === 'legacy cutover';
    const generation = legacy ? null : lock.transitionGitGuard(f.root, closedIntake).generation;
    const first = f.run('ticket-worktree', ['create', 'T-55-05', 'ticket/first', 'main'], { TEST_PAUSE: 'yes' });
    try {
      await until(() => fs.existsSync(f.entered));
      const owner = JSON.parse(fs.readFileSync(path.join(f.gitLock, 'owner.json'), 'utf8'));
      const child = Number(fs.readFileSync(f.entered, 'utf8'));
      process.kill(owner.pid, 'SIGKILL');
      process.kill(child, 0);
      const held = await f.run('epic-branch', ['ensure', 'epic/held', 'main']).done;
      assert.equal(held.status, 75, held.stderr);
      const snapshot = lock.gitGuardStatus(f.root);
      assert.equal(snapshot.lock.owner.quiescent, false);
      const attempted = lock.transitionGitGuard(f.root, closedIntake);
      assert.equal(attempted.mode, legacy ? 'migrating' : 'active');
      assert.equal(lock.gitGuardStatus(f.root).lock.identity, snapshot.lock.identity);
      fs.writeFileSync(f.proceed, '');
      await first.done;
      await until(() => [owner.pid, owner.group, -owner.group].every(id => {
        try { process.kill(id, 0); return false; }
        catch (error) { return error.code === 'ESRCH'; }
      }));
      if (recovery !== 'acquire') {
        const active = lock.transitionGitGuard(f.root, prompt => {
          assert.equal(prompt.legacyLock, snapshot.lock.identity);
          return closedIntake(prompt);
        });
        assert.equal(active.mode, 'active');
        assert.equal(active.generation, generation ?? attempted.generation);
        assert.equal(lock.gitGuardStatus(f.root).lock, null);
      }
      const retry = await f.run('ticket-worktree', ['create', 'T-55-06', 'ticket/retry', 'main']).done;
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(lock.gitGuardStatus(f.root).lock, null);
    } finally {
      fs.writeFileSync(f.proceed, '');
      await first.done;
    }
  });
}

test('a killed control participant does not wedge migration or let a stale contender move its successor',
  { timeout: 20000 }, async t => {
    const f = project(t);
    const start = (role) => {
      const ready = path.join(f.extra, 'ready-' + role);
      const release = path.join(f.extra, 'release-' + role);
      const child = spawn(process.execPath, ['-e', `
        const fs = require('node:fs');
        const [library, root, role, ready, release] = process.argv.slice(1);
        const pause = () => {
          fs.writeFileSync(ready, 'held');
          const wait = new Int32Array(new SharedArrayBuffer(4));
          while (!fs.existsSync(release)) Atomics.wait(wait, 0, 0, 10);
        };
        if (role === 'contender') {
          const rename = fs.renameSync;
          fs.renameSync = (from, to) => {
            if (from.endsWith('shipyard-git.control.owner-v1') && to.includes('.retired-')) pause();
            rename(from, to);
          };
        }
        try {
          require(library).transitionGitGuard(root, challenge => {
            pause();
            return { ...challenge, intakeClosed: true, inventoryComplete: true, processes: [] };
          });
        } catch (error) {
          if (error.code !== 'GIT_CONTROL_BUSY') throw error;
          process.exitCode = 75;
        }
      `, path.join(scripts, 'lock.cjs'), f.root, role, ready, release], { stdio: 'ignore' });
      const done = new Promise(resolve => child.once('exit', (status, signal) => resolve({ status, signal })));
      t.after(() => child.kill('SIGKILL'));
      return { child, ready, release: () => fs.writeFileSync(release, ''), done };
    };
    const killed = start('initial');
    await until(() => fs.existsSync(killed.ready));
    assert.throws(() => lock.gitGuardStatus(f.root), { code: 'GIT_CONTROL_BUSY' });
    killed.child.kill('SIGKILL');
    assert.deepEqual(await killed.done, { status: null, signal: 'SIGKILL' });
    const contender = start('contender');
    await until(() => fs.existsSync(contender.ready));
    const successor = start('successor');
    await until(() => fs.existsSync(successor.ready));
    const latch = path.join(f.root, '.git', 'shipyard-git.control');
    const current = fs.readlinkSync(latch);
    contender.release();
    assert.deepEqual(await contender.done, { status: 75, signal: null });
    assert.equal(fs.readlinkSync(latch), current);
    assert.throws(() => lock.gitGuardStatus(f.root), { code: 'GIT_CONTROL_BUSY' });
    successor.release();
    assert.deepEqual(await successor.done, { status: 0, signal: null });
    assert.equal(lock.gitGuardStatus(f.root).mode, 'active');
    const result = await f.run('epic-branch', ['ensure', 'epic/after-control', 'main']).done;
    assert.equal(result.status, 0, result.stderr);
  });

test('Git control recovery preserves an ownerless legacy latch', t => {
  const f = project(t);
  const legacy = path.join(f.root, '.git', 'shipyard-git.control');
  fs.mkdirSync(legacy);
  fs.utimesSync(legacy, new Date(0), new Date(0));
  const before = fs.statSync(legacy);
  assert.throws(() => lock.gitGuardStatus(f.root), { code: 'GIT_CONTROL_BUSY' });
  assert.equal(fs.statSync(legacy).ino, before.ino);
});

for (const legacy of [false, true]) {
  test(`repair guard recovers an exact ${legacy ? 'legacy' : 'current'} owner only after its Git group stops`,
    { timeout: 25000 }, async t => {
      const f = project(t);
      assert.equal(lock.transitionGitGuard(f.root, closedIntake).mode, 'active');
      const operation = 'base-repair-' + 'a'.repeat(64);
      const common = fs.realpathSync(path.join(f.root, '.git'));
      const child = spawn(process.execPath, ['-e', `
        const [library, root, common, operation] = process.argv.slice(1);
        require(library).gitLifetime({ root, common }, operation, run =>
          run(['fetch', 'origin', 'main'], { env: process.env, authorize() {} })
        ).catch(error => { console.error(error.message); process.exitCode = 1; });
      `, path.join(scripts, 'base-merge.cjs'), f.root, common, operation],
      { env: { ...f.env, TEST_PAUSE: 'yes' }, stdio: 'ignore' });
      const done = new Promise(resolve => child.once('exit', resolve));
      const file = path.join(f.gitLock, 'owner.json');
      let observed;
      try {
        await until(() => fs.existsSync(f.entered));
        const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.equal(persisted.operation, operation);
        assert.equal(persisted.pid, child.pid);
        child.kill('SIGKILL');
        await done;
        if (legacy) {
          const { protocol, generation, quiescent, group, pid } = persisted;
          fs.writeFileSync(file, JSON.stringify({ protocol, generation, operation, group, pid,
            quiescent, repair_supervisor: true, token: 'a'.repeat(48) }));
        }
        observed = lock.gitGuardStatus(f.root).lock;
        assert.equal(lock.gitGuardStatus(f.root, { recoverAbandoned: true, expectedLock: observed.identity }).lock.identity, observed.identity);
        process.kill(-persisted.group, 0);
        fs.writeFileSync(f.proceed, '');
        await until(() => [persisted.group, -persisted.group].every(id => {
          try { process.kill(id, 0); return false; }
          catch (error) { return error.code === 'ESRCH'; }
        }));
        const repair = require(path.join(scripts, 'base-merge.cjs'));
        await assert.rejects(() => repair.gitLifetime({ root: f.root, common }, 'base-repair-' + 'b'.repeat(64),
          () => assert.fail('an unrelated repair must not acquire the abandoned owner')),
        { code: 'GIT_GUARD_HELD' });
        assert.equal(lock.gitGuardStatus(f.root, { recoverAbandoned: true, expectedLock: 'another-owner' }).lock.identity, observed.identity);
        assert.equal(lock.gitGuardStatus(f.root, { recoverAbandoned: true, expectedLock: observed.identity }).lock, null);
      } finally {
        fs.writeFileSync(f.proceed, '');
        child.kill('SIGKILL');
        await done;
      }
      const result = await f.run('epic-branch', ['ensure', 'epic/after-repair', 'main']).done;
      assert.equal(result.status, 0, result.stderr);
    });
}

test('an absent epic is distinguished from a stale tracking tip and a transport error', async (t) => {
  const f = project(t);
  const old = f.git('rev-parse', 'main');
  f.git('update-ref', 'refs/remotes/origin/epic/absent', old);
  const refresh = await f.run('epic-branch', ['refresh', 'epic/absent', 'main']).done;
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.equal(JSON.parse(refresh.stdout).epic_before, null);
  assert.equal(f.git('rev-parse', 'refs/remotes/origin/epic/absent'), old);
  const unavailable = path.join(f.extra, 'disconnected');
  fs.renameSync(f.remote, unavailable);
  try {
    const unknown = await f.run('epic-branch', ['ensure', 'epic/absent', 'main']).done;
    assert.equal(unknown.status, 75, unknown.stderr);
    assert.equal(f.git('branch', '--list', 'epic/absent'), '');
  } finally {
    fs.renameSync(unavailable, f.remote);
  }
  const created = await f.run('epic-branch', ['ensure', 'epic/absent', 'main']).done;
  assert.equal(created.status, 0, created.stderr);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/epic/absent').split('\t')[0], old);
});

test('fetch holds before a remote command when an effective override cannot be proven', async (t) => {
  const f = project(t);
  for (const [key, value] of [['fetch.bundleURI', 'potential-bundle'], ['fetch.writeCommitGraph', 'true']]) {
    const held = await f.run('ticket-worktree', ['create', 'T-55-05', 'ticket/held', 'main'], {
      TEST_BAD_CONFIG: key, TEST_BAD_VALUE: value,
    }).done;
    assert.equal(held.status, 75, held.stderr);
    assert.match(held.stderr, /git config --show-origin --get-all fetch.bundleURI/);
    assert.ok(!fs.existsSync(f.gitLock));
  }
  assert.equal(f.git('branch', '--list', 'ticket/held'), '');
  assert.equal(fs.readFileSync(f.trace, 'utf8').split('\n').filter(line => /(?:^| )(?:fetch|ls-remote) /.test(line)).length, 0);
});
