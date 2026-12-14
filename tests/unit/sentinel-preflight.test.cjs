'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');

const SCRIPT = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/sentinel-preflight.cjs');
const pre = require(SCRIPT);

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-preflight-')));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let counter = 0;

function fixture({ trackGraph = false } = {}) {
  counter += 1;
  const dir = path.join(ROOT, `f${counter}`);
  const origin = path.join(dir, 'origin.git');
  const wt = path.join(dir, 'wt');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '--quiet', origin, wt);
  fs.mkdirSync(path.join(wt, '.planning', 'graph'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.planning', 'graph', 'delivery-state.json'), '{}');
  fs.writeFileSync(path.join(wt, '.planning', 'graph', 'tickets.json'), JSON.stringify({ tickets: {
    'T-00-01': { branch: 'ticket/local', pr_base: 'main' },
    'T-01-01': { branch: 'ticket/foreign', pr_base: 'main', repo: 'acme/frontend' },
  } }));
  fs.writeFileSync(path.join(wt, 'src.txt'), 'base\n');
  git(wt, 'add', trackGraph ? '.' : 'src.txt');
  git(wt, 'commit', '--quiet', '-m', 'seed');
  git(wt, 'push', '--quiet', 'origin', 'main');
  const graphDir = path.join(wt, '.planning', 'graph');
  return { dir, origin, wt, graphDir };
}

function foreignRepo(dir) {
  const origin = path.join(dir, 'foreign-origin.git');
  const wt = path.join(dir, 'foreign-wt');
  git(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '--quiet', origin, wt);
  fs.writeFileSync(path.join(wt, 'f.txt'), 'base\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '--quiet', '-m', 'seed foreign');
  git(wt, 'push', '--quiet', 'origin', 'main');
  return { origin, wt };
}

function noopRun() {}

suite('sentinel-preflight: single repository');

test('unreachable origin refuses with a scoped preflight retry', () => {
  const f = fixture();
  git(f.wt, 'remote', 'set-url', 'origin', path.join(f.dir, 'missing.git'));
  assert.throws(
    () => pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: noopRun }),
    (error) => error.code === 'BASE_FETCH_FAILED'
      && error.message.includes(`--worktree '${fs.realpathSync(f.wt)}' --base 'main' --graph-dir '${fs.realpathSync(f.graphDir)}'`)
      && !error.message.includes('git fetch'),
  );
});

test('a behind local base is fast-forwarded to the fetched origin tip', () => {
  const f = fixture();
  const other = `${f.wt}-other`;
  git(f.dir, 'clone', '--quiet', f.origin, other);
  fs.writeFileSync(path.join(other, 'src.txt'), 'advanced\n');
  git(other, 'add', '.');
  git(other, 'commit', '--quiet', '-m', 'advance origin');
  git(other, 'push', '--quiet', 'origin', 'main');
  const advanced = git(other, 'rev-parse', 'main');
  const behind = git(f.wt, 'rev-parse', 'main');
  assert.notStrictEqual(behind, advanced);

  const result = pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: noopRun });
  assert.strictEqual(result.base_oid, advanced);
  assert.strictEqual(git(f.wt, 'rev-parse', 'refs/heads/main'), advanced);
  assert.strictEqual(result.synced, true);
});

test('a diverged local base refuses, naming branch -f and the rebase alternative', () => {
  const f = fixture();
  const other = `${f.wt}-other`;
  git(f.dir, 'clone', '--quiet', f.origin, other);
  fs.writeFileSync(path.join(other, 'src.txt'), 'origin-side\n');
  git(other, 'add', '.');
  git(other, 'commit', '--quiet', '-m', 'origin-side commit');
  git(other, 'push', '--quiet', 'origin', 'main');

  fs.writeFileSync(path.join(f.wt, 'local-only.txt'), 'local\n');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '--quiet', '-m', 'local-only commit');

  assert.throws(
    () => pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: noopRun }),
    (error) => error.code === 'BASE_DIVERGED'
      && error.message.includes(`git -C ${f.wt} branch -f main origin/main`)
      && error.message.includes(`git -C ${f.wt} rebase origin/main main`),
  );
});

test('state-sync output in untracked .planning/ passes and commits nothing', () => {
  const f = fixture();
  const run = () => {
    fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({ synced: true }));
  };
  const before = git(f.wt, 'rev-parse', 'HEAD');
  pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run });
  assert.strictEqual(git(f.wt, 'rev-parse', 'HEAD'), before);
});

test('a tracked state file dirtied by state-sync refuses and is not committed', () => {
  const f = fixture({ trackGraph: true });
  const run = () => {
    fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({ synced: true }));
  };
  const before = git(f.wt, 'rev-parse', 'HEAD');
  assert.throws(
    () => pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run }),
    (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes('.planning/graph/delivery-state.json')
      && error.message.includes("git rm -r --cached -- .planning/graph ':!.planning/graph/tickets.json' ':!.planning/graph/tickets.yaml', then commit the removal"),
  );
  assert.strictEqual(git(f.wt, 'rev-parse', 'HEAD'), before);
});

test('a dirty tracked tickets.json is the operator\'s own edit: the hint never untracks it', () => {
  const f = fixture({ trackGraph: true });
  fs.writeFileSync(path.join(f.graphDir, 'tickets.json'), '{"edited":1}');
  assert.throws(
    () => pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: noopRun }),
    (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes('.planning/graph/tickets.json')
      && error.message.includes('commit or discard') && !error.message.includes('git rm'),
  );
});

test('a dirty tracked source file refuses, naming status', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.wt, 'src.txt'), 'dirty\n');
  assert.throws(
    () => pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: noopRun }),
    (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes(`git -C ${f.wt} status`)
      && error.message.includes('src.txt'),
  );
});

test('a state-sync failure refuses, naming the command to run', () => {
  const f = fixture();
  assert.throws(
    () => pre.preflight({
      worktree: f.wt, base: 'main', graphDir: f.graphDir,
      run: () => { throw new Error('boom'); },
    }),
    (error) => error.code === 'STATE_SYNC_FAILED' && error.message.includes('boom')
      && error.message.includes(`cd '${f.wt}' && node`) && error.message.includes('state-sync.cjs'),
  );
});

test('this repository ignores conveyor runtime state but tracks the ticket graph', () => {
  const ignored = (file) => {
    try { git(path.resolve(__dirname, '../..'), 'check-ignore', '-q', file); return true; } catch { return false; }
  };
  assert.strictEqual(ignored('.planning/graph/dispatches.json'), true);
  assert.strictEqual(ignored('.planning/graph/delivery-state.json'), true);
  assert.strictEqual(ignored('.planning/graph/tickets.json'), false);
  assert.strictEqual(ignored('.planning/graph/tickets.yaml'), false);
});

suite('sentinel-preflight: multi-repository round (D-44)');

test('each base is fetched in its own clone and both base oids are returned', () => {
  const f = fixture();
  const foreign = foreignRepo(f.dir);
  const foreignHead = git(foreign.wt, 'rev-parse', 'HEAD');
  const projectMainBefore = git(f.wt, 'rev-parse', 'main');
  fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({
    'T-01-01': { repo_resolution: { resolution: 'configured', executable: true, repository_root: foreign.wt } },
  }));

  const result = pre.preflightRound({
    projectWorktree: f.wt,
    graphDir: f.graphDir,
    prs: [
      { ticket: 'T-00-01', repo: null, base: 'main' },
      { ticket: 'T-01-01', repo: 'acme/frontend', base: 'main' },
    ],
    run: noopRun,
  });

  assert.strictEqual(result.repos.length, 2);
  const project = result.repos.find((entry) => entry.repo === null);
  const frontend = result.repos.find((entry) => entry.repo === 'acme/frontend');
  assert.strictEqual(project.root, path.resolve(f.wt));
  assert.strictEqual(project.base_oid, projectMainBefore);
  assert.strictEqual(frontend.root, path.resolve(foreign.wt));
  assert.strictEqual(frontend.base_oid, foreignHead);
  assert.notStrictEqual(project.base_oid, frontend.base_oid);
});

test('a dirty file and a behind local base in the second clone are left untouched and do not refuse the round', () => {
  const f = fixture();
  const foreign = foreignRepo(f.dir);
  const other = `${foreign.wt}-other`;
  git(f.dir, 'clone', '--quiet', foreign.origin, other);
  fs.writeFileSync(path.join(other, 'f.txt'), 'advanced\n');
  git(other, 'add', '.');
  git(other, 'commit', '--quiet', '-m', 'advance foreign origin');
  git(other, 'push', '--quiet', 'origin', 'main');
  const advanced = git(other, 'rev-parse', 'main');
  const behindLocal = git(foreign.wt, 'rev-parse', 'main');
  assert.notStrictEqual(behindLocal, advanced);
  fs.writeFileSync(path.join(foreign.wt, 'f.txt'), 'dirty and uncommitted\n');

  fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({
    'T-01-01': { repo_resolution: { resolution: 'configured', executable: true, repository_root: foreign.wt } },
  }));

  const result = pre.preflightRound({
    projectWorktree: f.wt,
    graphDir: f.graphDir,
    prs: [{ ticket: 'T-01-01', repo: 'acme/frontend', base: 'main' }],
    run: noopRun,
  });

  assert.strictEqual(result.repos[0].base_oid, advanced);
  assert.strictEqual(git(foreign.wt, 'rev-parse', 'refs/heads/main'), behindLocal);
  assert.strictEqual(fs.readFileSync(path.join(foreign.wt, 'f.txt'), 'utf8'), 'dirty and uncommitted\n');
});

test('an executable:false resolution refuses REPO_UNRESOLVED naming the pipeline.repos key', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({
    'T-01-01': { repo_resolution: { resolution: 'undiscovered', executable: false, repository_root: null, reason: 'no checkout found' } },
  }));
  assert.throws(
    () => pre.preflightRound({
      projectWorktree: f.wt,
      graphDir: f.graphDir,
      prs: [{ ticket: 'T-01-01', repo: 'acme/frontend', base: 'main' }],
      run: noopRun,
    }),
    (error) => error.code === 'REPO_UNRESOLVED'
      && error.message.includes('T-01-01') && error.message.includes('acme/frontend')
      && error.message.includes('pipeline.repos["acme/frontend"]'),
  );
});

test('the same branch name with different oids in two repositories is not a conflict', () => {
  const f = fixture();
  const foreign = foreignRepo(f.dir);
  fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({
    'T-01-01': { repo_resolution: { resolution: 'configured', executable: true, repository_root: foreign.wt } },
  }));
  const result = pre.preflightRound({
    projectWorktree: f.wt,
    graphDir: f.graphDir,
    prs: [
      { ticket: 'T-00-01', repo: null, base: 'main' },
      { ticket: 'T-01-01', repo: 'acme/frontend', base: 'main' },
    ],
    run: noopRun,
  });
  assert.strictEqual(result.repos.length, 2);
});

function metadataFiles(root, directory = root, files = new Map()) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    files.set(path.relative(root, file), entry.isDirectory() ? null : fs.readFileSync(file));
    if (entry.isDirectory()) metadataFiles(root, file, files);
  }
  return files;
}

for (const form of ['missing', 'monolithic', 'split']) test(`protected preflight CLI fetch preserves adjacent refs, ${form} graph, tags and FETCH_HEAD`, () => {
  const f = fixture();
  const other = path.join(f.dir, 'other');
  const initial = git(f.wt, 'rev-parse', 'HEAD');
  git(f.wt, 'push', 'origin', 'HEAD:refs/heads/neighbor');
  git(f.wt, 'fetch', 'origin');
  git(f.dir, 'clone', '--quiet', f.origin, other);
  git(other, 'checkout', '-q', '-B', 'neighbor', 'origin/neighbor');
  git(other, 'commit', '--allow-empty', '-qm', 'adjacent change');
  git(other, 'push', 'origin', 'neighbor');
  git(other, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(other, 'additional'), 'packed object\n');
  git(other, 'add', 'additional');
  git(other, 'commit', '-qm', 'scoped change');
  git(other, 'tag', 'remote-only');
  git(other, 'push', 'origin', 'main', 'remote-only');
  const advanced = git(other, 'rev-parse', 'HEAD');
  git(other, 'checkout', '-qb', 'bundle-only');
  git(other, 'commit', '--allow-empty', '-qm', 'bundle-only commit');
  const bundleOid = git(other, 'rev-parse', 'HEAD');
  const bundle = path.join(f.dir, 'extra.bundle');
  git(other, 'bundle', 'create', bundle, 'bundle-only');
  const commandBundle = path.join(f.dir, 'command.bundle');
  fs.copyFileSync(bundle, commandBundle);
  git(f.wt, 'tag', 'local-only');
  git(f.wt, 'update-ref', 'refs/remotes/origin/deleted', initial);
  git(f.wt, 'config', '--add', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/neighbor');
  for (const [key, value] of Object.entries({
    'fetch.prune': 'true', 'fetch.pruneTags': 'true', 'remote.origin.prune': 'true',
    'remote.origin.pruneTags': 'true', 'remote.origin.tagOpt': '--tags',
    'fetch.bundleURI': bundle, 'fetch.writeCommitGraph': 'true', 'fetch.unpackLimit': '1',
    'maintenance.auto': 'true', 'gc.auto': '1',
  })) git(f.wt, 'config', key, value);
  const common = path.join(fs.realpathSync(f.wt), '.git');
  if (form !== 'missing') git(f.wt, 'commit-graph', 'write', '--reachable', ...(form === 'split' ? ['--split'] : []));
  const fetchHead = git(f.wt, 'rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD');
  if (form === 'missing') fs.unlinkSync(fetchHead);
  else fs.writeFileSync(fetchHead, 'existing FETCH_HEAD bytes\n');
  const before = metadataFiles(common);
  const trace = path.join(f.dir, 'trace.jsonl');
  const stub = path.join(f.dir, 'bin');
  fs.mkdirSync(stub);
  const fetchLock = path.join(f.dir, 'fetch-lock');
  fs.writeFileSync(path.join(stub, 'git'), [
    '#!/bin/sh',
    'for arg do',
    '  if [ "$arg" = fetch ]; then',
    '    for lock in "$T5507_STATE_LOCK" "$T5507_TRACKER_LOCK" "$T5507_GIT_LOCK"; do',
    '      if [ -e "$lock" ]; then echo held; else echo absent; fi',
    '    done > "$T5507_FETCH_LOCK"',
    '  fi',
    'done',
    'exec "$T5507_TEST_GIT" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(stub, 'gh'), '#!/bin/sh\ncase "$1" in repo) printf "main\\n";; pr) printf "[]";; api) printf "main\\n";; esac\n',
    { mode: 0o755 });
  fs.writeFileSync(path.join(f.wt, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
  }));
  fs.writeFileSync(path.join(f.graphDir, 'tickets.json'), JSON.stringify({ tickets: {
    'T-01-01': { phase: '01', branch: 'ticket/a', title: 'A', depends_on: [], pr_base: 'main' },
  } }));
  const result = execFileSync(process.execPath, [SCRIPT, '--worktree', f.wt, '--base', 'main',
    '--graph-dir', f.graphDir, '--json'], { cwd: f.wt, encoding: 'utf8',
    env: { ...process.env, PATH: stub + path.delimiter + process.env.PATH, GIT_TRACE2_EVENT: trace,
      GIT_TRACE2_CONFIG_PARAMS: 'fetch.bundleURI,fetch.writeCommitGraph,maintenance.auto,gc.auto',
      T5507_TEST_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
      T5507_STATE_LOCK: path.join(f.graphDir, '.locks', 'state.lock'),
      T5507_TRACKER_LOCK: path.join(f.graphDir, '.locks', 'tracker-record.lock'),
      T5507_GIT_LOCK: path.join(common, 'shipyard-git.lock'), T5507_FETCH_LOCK: fetchLock,
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'fetch.bundleURI', GIT_CONFIG_VALUE_0: commandBundle,
      GIT_CONFIG_KEY_1: 'fetch.writeCommitGraph', GIT_CONFIG_VALUE_1: 'true' } });
  assert.equal(JSON.parse(result).base_oid, advanced);
  assert.equal(git(f.wt, 'rev-parse', 'refs/heads/main'), advanced);
  assert.equal(git(f.wt, 'rev-parse', 'refs/remotes/origin/main'), advanced);
  assert.equal(git(f.wt, 'rev-parse', 'refs/remotes/origin/neighbor'), initial);
  assert.equal(git(f.wt, 'rev-parse', 'refs/remotes/origin/deleted'), initial);
  assert.equal(git(f.wt, 'tag', '--list'), 'local-only');
  assert.equal(git(f.wt, 'for-each-ref', '--format=%(refname)', 'refs/bundle', 'refs/heads/bundle-only'), '');
  assert.throws(() => git(f.wt, 'cat-file', '-e', bundleOid));
  assert.equal(fs.readFileSync(fetchLock, 'utf8'), 'absent\nabsent\nheld\n');
  const after = metadataFiles(common);
  const allowedPaths = new Set(['ORIG_HEAD', 'index', 'refs/heads/main', 'refs/remotes/origin/main',
    'logs/HEAD', 'logs/refs/heads/main', 'logs/refs/remotes/origin/main']);
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    if (allowedPaths.has(file) || (!before.has(file) && /^objects\/(?:[0-9a-f]{2}(?:\/[0-9a-f]+)?|pack\/pack-[0-9a-f]+\.(?:pack|idx|rev))$/.test(file))) continue;
    assert.deepEqual(after.get(file), before.get(file), file);
  }
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const fetches = events.filter(event => event.event === 'start' && event.argv.includes('fetch'));
  assert.equal(fetches.length, 1);
  for (const flag of ['--refmap=', '--no-tags', '--no-prune', '--no-prune-tags', '--no-write-fetch-head',
    '--no-recurse-submodules', '--no-auto-maintenance', 'fetch.bundleURI=', 'fetch.writeCommitGraph=false']) {
    assert.ok(fetches[0].argv.includes(flag), flag);
  }
  const settings = new Map(events.filter(event => event.event === 'def_param' && event.sid === fetches[0].sid)
    .map(event => [event.param, event.value]));
  assert.deepEqual(Object.fromEntries(settings), {
    'fetch.bundleuri': '', 'fetch.writecommitgraph': 'false', 'maintenance.auto': 'false', 'gc.auto': '0',
  });
  const allowedCommands = new Set(['rev-parse', 'remote', 'version', 'config', 'check-ref-format', 'fetch',
    'upload-pack', 'pack-objects', 'index-pack', 'unpack-objects', 'rev-list', 'merge-base', 'symbolic-ref',
    'merge', 'status', 'cat-file', 'worktree', 'for-each-ref', 'branch', 'show-ref', 'log']);
  const commands = events.filter(event => event.event === 'cmd_name').map(event => event.name);
  for (const command of commands) assert.ok(allowedCommands.has(command), command);
  assert.ok(commands.includes('index-pack') || commands.includes('unpack-objects'));
  assert.ok(!events.some(event => /unbundle|download-bundle/.test(event.label || '')));
});

done();
