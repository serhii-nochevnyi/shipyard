'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { mock } = require('node:test');

const SCRIPT = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/sentinel-preflight.cjs');
const pre = require(SCRIPT);
const { gitGuardStatus, transitionGitGuard } = require(path.join(path.dirname(SCRIPT), 'lock.cjs'));
const { effectProcessPresent } = require(path.join(path.dirname(SCRIPT), 'run-controller.cjs'));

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

const GSD_SYNC = path.join(path.dirname(SCRIPT), 'gsd-sync.cjs');

function projectionFixture() {
  const f = fixture();
  const planning = path.join(f.wt, '.planning');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(planning, file)), { recursive: true });
    fs.writeFileSync(path.join(planning, file), text);
  };
  write('PROJECT.md', '# shipyard\n\n## Core Value\nOne truthful workflow\n');
  write('ROADMAP.md', ['# Roadmap: shipyard', '', '## Requirements', '', '- **SYNC-01** — State matches the graph.', '',
    '## Phases', '', '### Phase 1: Foundation', '**Requirements**: SYNC-01', ''].join('\n'));
  write('phases/01-foundation/01-01-PLAN.md', ['---', 'phase: 1', 'plan: 1', 'title: Projection',
    'files_modified: [src.txt]', 'requirements: [SYNC-01]', 'delivery:', '  ticket: T-01-01', '---', '',
    '## Goal', '', 'Project the merged plan.', ''].join('\n'));
  write('phases/01-foundation/INTEGRATION.md',
    '# Integration\n\nVerdict: passed\n\n## Verification evidence\n- node --test tests/unit/gsd-sync.test.cjs: exit 0\n');
  write('graph/tickets.json', JSON.stringify({ tickets: { 'T-01-01': { phase: '1', branch: 'ticket/merged', pr_base: 'main' } } }));
  const observe = (entry) => write('graph/delivery-state.json', JSON.stringify({ 'T-01-01': entry }));
  const env = { ...process.env, SHIPYARD_PLANNING_WRITER_ROOT: path.join(f.dir, 'writers') };
  const project = () => execFileSync(process.execPath, [GSD_SYNC, '--graph', f.graphDir], { cwd: f.wt, env, stdio: 'pipe' });
  observe({ status: 'merged', pr: 7, since: '2026-09-10T10:00:00Z' });
  project();
  fs.writeFileSync(path.join(f.wt, '.gitignore'), '.planning/graph/delivery-state.json\n.planning/graph/*.lock\n');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '--quiet', '-m', 'verified projection');
  git(f.wt, 'push', '--quiet', 'origin', 'main');
  const lostPr = () => {
    observe({ branch: 'ticket/merged', pr: null, status: 'pending', since: '2026-12-01T00:00:00Z' });
    project();
  };
  const preflight = (extra = {}) => {
    const account = mock.method(os, 'userInfo', () => ({ homedir: f.dir }));
    try { return pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: lostPr, ...extra }); }
    finally { account.mock.restore(); }
  };
  const tracked = () => git(f.wt, 'status', '--porcelain', '--untracked-files=no');
  return { ...f, planning, preflight, tracked };
}

suite('sentinel-preflight: projection drift (D-11)');

test('a merged ticket whose PR is no longer found does not stop this round or the next', () => {
  const f = projectionFixture();
  f.preflight();
  assert.strictEqual(f.tracked(), 'M .planning/STATE.md');
  f.preflight();
  f.preflight({ keepLocal: true });
});

const refusesOnly = (file) => (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes(file)
  && !error.message.includes('.planning/STATE.md');

test('a hand-edited tracked file still refuses beside the tolerated projection drift', () => {
  const f = projectionFixture();
  f.preflight();
  for (const file of ['.planning/REQUIREMENTS.md', '.planning/phases/01-foundation/01-01-SUMMARY.md',
    '.planning/phases/01-foundation/01-01-PLAN.md', '.planning/ROADMAP.md', 'src.txt']) {
    const target = path.join(f.wt, file);
    const original = fs.readFileSync(target, 'utf8');
    fs.appendFileSync(target, '\nA hand edit.\n');
    assert.throws(() => f.preflight(), refusesOnly(file), file);
    fs.writeFileSync(target, original);
  }
  f.preflight();
});

test('a generated file the sync did not write, or a staged one, still refuses', () => {
  const f = projectionFixture();
  const stateFile = path.join(f.planning, 'STATE.md');
  fs.appendFileSync(stateFile, '\nA hand edit.\n');
  assert.throws(() => f.preflight({ run: noopRun }),
    (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes('.planning/STATE.md'));
  f.preflight();
  git(f.wt, 'add', '.planning/STATE.md');
  assert.throws(() => f.preflight(),
    (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes('.planning/STATE.md'));
});

test('a base commit that changes STATE.md still fast-forwards over the drifted projection', () => {
  const f = projectionFixture();
  f.preflight();
  assert.strictEqual(f.tracked(), 'M .planning/STATE.md');
  const other = path.join(f.dir, 'other');
  git(f.dir, 'clone', '--quiet', f.origin, other);
  fs.appendFileSync(path.join(other, '.planning', 'STATE.md'), '\nChanged on the base.\n');
  git(other, 'commit', '--quiet', '-am', 'base changes STATE.md');
  git(other, 'push', '--quiet', 'origin', 'main');
  const pushed = git(other, 'rev-parse', 'HEAD');
  assert.strictEqual(f.preflight().base_oid, pushed);
  assert.strictEqual(git(f.wt, 'rev-parse', 'HEAD'), pushed);
});

test('a modified planning file whose name Git quotes refuses with local edits pinned', () => {
  const f = projectionFixture();
  const file = path.join(f.planning, 'hand notes.md');
  fs.writeFileSync(file, 'one\n');
  git(f.wt, 'add', '.planning/hand notes.md');
  git(f.wt, 'commit', '--quiet', '-m', 'notes');
  git(f.wt, 'push', '--quiet', 'origin', 'main');
  fs.appendFileSync(file, 'two\n');
  assert.throws(() => f.preflight({ keepLocal: true }),
    (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes('.planning/hand notes.md'));
});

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

test('a dirty tracked source file does not stop a round that pins it; dirty planning does, naming status', () => {
  const f = fixture({ trackGraph: true });
  fs.writeFileSync(path.join(f.wt, 'src.txt'), 'dirty\n');
  const run = () => pre.preflight({ worktree: f.wt, base: 'main', graphDir: f.graphDir, run: noopRun, ...pin });
  let pin = {};
  assert.throws(run, (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes('src.txt'));
  pin = { keepLocal: true };
  run();
  assert.strictEqual(fs.readFileSync(path.join(f.wt, 'src.txt'), 'utf8'), 'dirty\n');
  fs.writeFileSync(path.join(f.graphDir, 'tickets.json'), '{"edited":1}');
  assert.throws(run, (error) => error.code === 'WORKTREE_DIRTY' && error.message.includes(`git -C ${f.wt} status`)
    && !error.message.includes('src.txt'));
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

test('guarded preflight checks the fetched pin and authority before conditionally publishing the tracking ref', () => {
  const scripts = path.dirname(SCRIPT);
  const admission = require(path.join(scripts, 'epic-admission.cjs'));
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { createGraphRunStore, createRepositoryEffectStore } = require(path.join(scripts, 'run-store.cjs'));
  const { loadConfig } = require(path.join(scripts, 'pipeline-config.cjs'));
  const { projectPhaseDependencies } = require(path.join(scripts, 'phase-dependencies.cjs'));
  const { dependencyDigest } = require(path.join(scripts, 'front.cjs'));
  const publication = require(path.join(scripts, 'wait-events.cjs'));
  const mocked = mock.method(os, 'userInfo', () => ({ homedir: ROOT }));
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    for (const change of ['remote', 'authority', 'tracking', 'none', 'timeout']) {
      const f = fixture();
      const other = path.join(f.dir, 'other');
      const original = git(f.wt, 'rev-parse', 'main');
      git(f.dir, 'clone', '--quiet', f.origin, other);
      git(other, 'commit', '--allow-empty', '-qm', 'next base');
      git(other, 'push', '-q', 'origin', 'main');
      const next = git(other, 'rev-parse', 'main');
      const pinned = change === 'remote' ? original : next;
      const ticket = 'T-55-19';
      const repo = 'fixture/disposable';
      const branch = 'ticket/preflight';
      const tickets = { [ticket]: { phase: 55, title: 'Preflight fixture', branch, epic: 'main', pr_base: 'main' } };
      const put = (name, value) => fs.writeFileSync(path.join(f.graphDir, name), JSON.stringify(value));
      put('tickets.json', { tickets });
      const ctl = createRunController();
      const scope = bindEpic({ graphDir: f.graphDir, phase: 55 });
      const owner = ctl.beginEpic(scope);
      const projection = projectPhaseDependencies(tickets, new Set([ctl.readEpic(scope)])).tickets;
      const state = { [ticket]: {
        status: 'pr-open', matched_by: 'head', branch, ready: true, base: 'main', base_oid: pinned,
        pr_base: 'main', pr_base_sha: pinned, pr: 19, head_sha: original, draft: false, merge_state: 'CLEAN',
        dependency_mode: 'independent', dependency_epoch: owner.binding.epoch,
        dependency_digest: dependencyDigest(projection[ticket]),
        checks: { total: 1, failing: 1, pending: 0 }, pr_binding: { ticket, repo, branch, number: 19 },
      } };
      const observation = {
        scheduling: { maxConcurrentAgents: 4, admission_policy: admission.policyFingerprint(loadConfig(f.wt).config) },
        tickets: { [ticket]: { status: 'pr-open', pr: 19, head: original } },
      };
      observation.admission = publication.candidateRevisions(undefined, admission.candidateDigests({
        graphDir: f.graphDir, tickets: projection, state, observation, ids: [ticket],
      }));
      const front = { actionable: {}, waiting: {}, parked_by_run: [] };
      put('delivery-state.json', state);
      put('delivery-front.json', front);
      const now = new Date().toISOString();
      put('delivery-state-meta.json', { schema_version: 1, generation: 1, observation_generation: 1,
        generated_at: now, observed_at: now, observation_projection: observation,
        binding: { schema_version: 1, observation_generation: 1, state_digest: publication.digest(JSON.stringify(state)),
          front_digest: publication.digest(JSON.stringify(front)), observation_digest: publication.digest(observation) } });
      assert.equal(createGraphRunStore(f.graphDir).compareAndSetPublicationHead(null, publication.publicationHead(f.graphDir)), true);

      const bin = path.join(f.dir, 'bin');
      const trace = path.join(f.dir, 'fetch');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'git'), [
        '#!/bin/sh',
        'for arg do',
        '  if [ "$arg" = fetch ]; then',
        '    printf "%s\\n" "$@" > "$TEST_FETCH"',
        ...(change === 'timeout' ? [
          '    "$TEST_GIT" "$@" || exit',
          '    exec node -e "setInterval(() => {}, 1000)"',
        ] : []),
        '  fi',
        'done',
        'exec "$TEST_GIT" "$@"',
      ].join('\n'), { mode: 0o700 });
      const tracking = 'refs/remotes/origin/main';
      let updated = false;
      const options = { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
        SHIPYARD_EPIC_BINDING: JSON.stringify(owner.binding), SHIPYARD_CAPACITY_STORE: path.join(f.dir, 'capacity'),
        SHIPYARD_CAPACITY_PROVIDER: 'openai', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'fixture', TEST_FETCH: trace, TEST_GIT: realGit,
      }, observePr() {
        const fetched = fs.existsSync(trace);
        if (fetched && change === 'tracking' && !updated) {
          git(f.wt, 'update-ref', '-d', tracking, original);
          updated = true;
        }
        return { number: 19, state: 'OPEN', headRefName: branch, headRefOid: original,
          baseRefName: 'main', baseRefOid: fetched && change === 'authority' ? original : pinned, isCrossRepository: false };
      } };
      const { guard } = admission.guardAttempt({ graphDir: f.graphDir, ticket, runtime: 'codex' }, options);
      const invoke = () => pre.preflight({ ...options, worktree: f.wt, base: 'main', graphDir: f.graphDir, guard, ticket, run: noopRun });
      if (change === 'none') assert.equal(invoke().base_oid, next);
      else if (change === 'remote') assert.throws(invoke, /authorized base changed during fetch/);
      else if (change === 'authority') assert.throws(invoke, { code: 'GUARD_CHANGED' });
      else if (change === 'timeout') {
        const previous = process.env.SHIPYARD_PREFLIGHT_FETCH_TIMEOUT_MS;
        process.env.SHIPYARD_PREFLIGHT_FETCH_TIMEOUT_MS = '1500';
        try { assert.throws(invoke, { code: 'BASE_FETCH_FAILED', uncertainGit: true }); }
        finally {
          if (previous === undefined) delete process.env.SHIPYARD_PREFLIGHT_FETCH_TIMEOUT_MS;
          else process.env.SHIPYARD_PREFLIGHT_FETCH_TIMEOUT_MS = previous;
        }
      } else assert.throws(invoke, /cannot lock ref/);
      const claims = Object.values(createRepositoryEffectStore().read().intents);
      const effect = claims.find(row => row.operation.action === 'preflight' && row.operation.details.parent === guard);
      assert.ok(effect);
      assert.ok(fs.readFileSync(trace, 'utf8').includes('refs/heads/main:refs/shipyard/preflight/' + effect.intent_id));
      const scratch = `refs/shipyard/preflight/${effect.intent_id}`;
      assert.equal(git(f.wt, 'for-each-ref', '--format=%(refname)', 'refs/shipyard/preflight'), change === 'timeout' ? scratch : '');
      assert.equal(git(f.wt, 'rev-parse', 'main'), change === 'none' ? next : original);
      if (change === 'timeout') {
        assert.equal(git(f.wt, 'rev-parse', scratch), next);
        assert.equal(git(f.wt, 'rev-parse', tracking), original);
        assert.equal(effect.settlement, undefined);
        assert.ok(gitGuardStatus(f.wt).lock.owner.abandoned);
      } else if (change === 'tracking') {
        assert.equal(git(f.wt, 'for-each-ref', '--format=%(refname)', tracking), '');
      } else {
        assert.equal(git(f.wt, 'rev-parse', tracking), change === 'none' ? next : original);
        assert.equal(effect.settlement.disposition, change === 'none' ? 'applied' : 'not_applied');
      }
    }
  } finally { mocked.mock.restore(); }
});

async function until(check, description, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(15);
  }
  assert.fail(description);
}

for (const killWaiter of [false, true]) {
  test(`preflight recovers a stalled fetch after ${killWaiter ? 'waiter loss' : 'timeout with the waiter alive'}`, async () => {
    const f = fixture();
    const active = transitionGitGuard(f.wt, observed => ({ ...observed, intakeClosed: true, inventoryComplete: true, processes: [] }));
    assert.equal(active.mode, 'active');
    const bin = path.join(f.dir, 'bin');
    const ready = path.join(f.dir, 'ready');
    const response = path.join(f.dir, 'response');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'authority.cjs'), `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(f.dir)} });`);
    fs.writeFileSync(path.join(bin, 'stall.cjs'), `
      const fs = require('node:fs');
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: 'ignore' });
      fs.writeFileSync(process.env.TEST_READY + '.tmp', JSON.stringify([process.pid, child.pid]));
      fs.renameSync(process.env.TEST_READY + '.tmp', process.env.TEST_READY);
      setTimeout(() => {}, 12000);
    `);
    fs.writeFileSync(path.join(bin, 'git'), [
      '#!/bin/sh',
      'for arg do',
      '  if [ "$arg" = fetch ] && [ -n "$TEST_STALL" ]; then exec node "$TEST_STALL"; fi',
      'done',
      'exec "$TEST_GIT" "$@"',
    ].join('\n'), { mode: 0o700 });
    const code = `
      const fs = require('node:fs');
      const preflight = require(${JSON.stringify(SCRIPT)}).preflight;
      const params = ${JSON.stringify({ worktree: f.wt, graphDir: f.graphDir, base: 'main' })};
      let result;
      try { result = preflight({ ...params, run() {} }); }
      catch (error) { result = { code: error.code, error: error.message }; }
      if (process.env.TEST_STALL) {
        const file = ${JSON.stringify(response)};
        fs.writeFileSync(file + '.tmp', JSON.stringify(result));
        fs.renameSync(file + '.tmp', file);
        setInterval(() => {}, 1000);
      } else console.log(JSON.stringify(result));
    `;
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
      NODE_OPTIONS: `--require=${path.join(bin, 'authority.cjs')}`,
      TEST_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim() };
    const retry = () => {
      const result = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8', timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const waiter = spawn(process.execPath, ['-e', code], { stdio: 'ignore', env: { ...env,
      TEST_READY: ready, TEST_STALL: path.join(bin, 'stall.cjs'), SHIPYARD_PREFLIGHT_FETCH_TIMEOUT_MS: '3500' } });
    const exited = once(waiter, 'exit');
    let group;
    try {
      await until(() => fs.existsSync(ready), 'fetch never reached its stall fixture');
      const pids = JSON.parse(fs.readFileSync(ready, 'utf8'));
      const live = gitGuardStatus(f.wt).lock;
      ({ group } = live.owner);
      assert.equal(live.owner.pid, waiter.pid);
      assert.equal(live.owner.generation, active.generation);
      assert.match(live.owner.token, /^[a-f0-9]{64}$/);
      assert.ok(live.owner.deadline > Date.now());
      assert.ok(pids.every(effectProcessPresent));
      if (killWaiter) {
        assert.equal(waiter.kill('SIGKILL'), true);
        assert.deepEqual(await exited, [null, 'SIGKILL']);
      }
      assert.equal(retry().code, 'GIT_GUARD_HELD');
      assert.equal(gitGuardStatus(f.wt).lock.identity, live.identity);
      if (!killWaiter) {
        await until(() => fs.existsSync(response), 'the live waiter did not return a fetch timeout');
        const result = JSON.parse(fs.readFileSync(response, 'utf8'));
        assert.equal(result.code, 'BASE_FETCH_FAILED');
        assert.match(result.error, /timed out/);
        assert.ok(effectProcessPresent(waiter.pid));
      }
      await until(() => !effectProcessPresent(-group) && pids.every(pid => !effectProcessPresent(pid)),
        'registered fetch group or descendant survived its deadline');
      const abandoned = gitGuardStatus(f.wt).lock;
      assert.equal(abandoned.owner.group, group);
      assert.equal(abandoned.owner.token, live.owner.token);
      assert.equal(Boolean(abandoned.owner.abandoned), !killWaiter);
      assert.equal(gitGuardStatus(f.wt, { recoverAbandoned: true, expectedLock: 'another-lock' }).lock.identity,
        abandoned.identity);
      if (killWaiter) {
        assert.equal(gitGuardStatus(f.wt, { recoverAbandoned: true, expectedLock: abandoned.identity }).lock, null);
      }
      assert.deepEqual(retry(), { base_oid: git(f.wt, 'rev-parse', 'main'), synced: true });
      assert.equal(gitGuardStatus(f.wt).lock, null);
    } finally {
      if (group && effectProcessPresent(-group)) process.kill(-group, 'SIGKILL');
      waiter.kill('SIGKILL');
      await exited;
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  });
}

test('a UUID-only preflight owner holds until an exact Git intake inventory proves custody and quiescence', async () => {
  const f = fixture();
  const inventory = (observed, processes = []) => ({ ...observed, intakeClosed: true, inventoryComplete: true, processes });
  const active = transitionGitGuard(f.wt, observed => inventory(observed));
  const prior = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
  await once(prior, 'exit');
  const lock = path.join(f.wt, '.git', 'shipyard-git.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ protocol: active.protocol,
    pid: prior.pid, token: require('node:crypto').randomUUID(), generation: active.generation, quiescent: false }));
  const held = gitGuardStatus(f.wt, { recoverAbandoned: true }).lock;
  assert.match(held.reason, /UUID.*no process-group custody/);
  assert.throws(() => pre.preflight({ worktree: f.wt, graphDir: f.graphDir, base: 'main', run: noopRun }),
    { code: 'GIT_GUARD_HELD', message: /UUID.*no process-group custody/ });
  assert.throws(() => transitionGitGuard(f.wt, observed => inventory(observed)), /no process-group custody/);
  const processes = [{ pid: prior.pid, pgid: prior.pid }];
  assert.throws(() => transitionGitGuard(f.wt, observed => ({ ...inventory(observed, processes), legacyLock: 'different' })),
    /inventory is unverified/);
  assert.equal(gitGuardStatus(f.wt).lock.identity, held.identity);
  assert.deepEqual(transitionGitGuard(f.wt, observed => inventory(observed, processes)), active);
  assert.equal(gitGuardStatus(f.wt).lock, null);
  fs.rmSync(f.dir, { recursive: true, force: true });
});

done();
