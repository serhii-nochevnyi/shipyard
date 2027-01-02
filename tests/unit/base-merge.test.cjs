'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const script = path.resolve(__dirname,'../../plugins/delivery-pipeline/scripts/base-merge.cjs');
for (const base of ['epic/47-policy', 'develop']) test(`public base-merge preserves scope and ${base === 'develop' ? 're-owes an integration review' : 'skips an epic review'}`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'architecture-base-'));
  const git = args => execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  try {
    git(['init','-q','-b','main']); git(['config','user.name','Test']);git(['config','user.email','test@example.test']);git(['config','commit.gpgsign','false']);
    fs.writeFileSync(path.join(root,'owned.txt'),'owned');git(['add','.']);git(['commit','-qm','seed']);
    git(['branch','ticket/T-47-01']);git(['switch','-c',base]);
    fs.writeFileSync(path.join(root,'other.txt'),'base');git(['add','.']);git(['commit','-qm','base change']);git(['switch','ticket/T-47-01']);
    const graph=path.join(root,'.planning/graph');fs.mkdirSync(graph,{recursive:true});
    fs.writeFileSync(path.join(root,'.planning/config.json'),JSON.stringify({git:{base_branch:'develop'}}));
    fs.writeFileSync(path.join(graph,'tickets.json'),JSON.stringify({tickets:{'T-47-01':{phase:47,files:['owned.txt'],epic:'epic/47-policy',branch:'ticket/T-47-01'}}}));
    fs.writeFileSync(path.join(graph,'delivery-state.json'),JSON.stringify({'T-47-01':{pr:9}}));
    const result=JSON.parse(execFileSync(process.execPath,[script,'T-47-01','--worktree',root,'--base',base,'--graph',graph,'--no-fetch','--json'],
      {encoding:'utf8'}));
    assert.equal(result.carry.carried,false);assert.equal(result.carry.architecture,base === 'develop' ? 'required' : 'skipped-by-target');
    assert.equal(result.carry.carry,base === 'develop' ? 're-owed' : 'skipped-by-target');
    assert.equal(fs.readFileSync(path.join(root,'owned.txt'),'utf8'),'owned');
    assert.equal(fs.readFileSync(path.join(root,'other.txt'),'utf8'),'base');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('exact CI base refresh fences the observed head and fetched base', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-base-exact-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  const remote = path.join(temp, 'origin.git');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const ticket = 'T-47-01';
  const branch = 'ticket/' + ticket;
  const base = 'epic/47-policy';
  git('init', '-q', '-b', branch);
  git('config', 'user.name', 'Base Fixture');
  git('config', 'user.email', 'base@example.test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'owned.txt'), 'ticket tree');
  git('add', '.');
  git('commit', '-qm', 'ticket base');
  const head = git('rev-parse', 'HEAD');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('switch', '-qc', base);
  fs.writeFileSync(path.join(root, 'base.txt'), 'original observed base');
  git('add', 'base.txt');
  git('commit', '-qm', 'first base');
  const original = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', base);
  fs.writeFileSync(path.join(root, 'base.txt'), 'current base');
  git('commit', '-qam', 'second base');
  const current = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', base);
  git('switch', '-q', branch);
  git('update-ref', 'refs/remotes/origin/' + base, original);
  const outside = git('commit-tree', original + '^{tree}', '-p', original, '-m', 'side branch');
  const unlisted = /reported base is not in the history of the remote base tip/;
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
    [ticket]: { phase: 47, files: ['owned.txt'], branch, epic: base, pr_base: base },
  } }));
  const boardFile = path.join(graph, 'delivery-state.json');
  const board = ref => fs.writeFileSync(boardFile, JSON.stringify({ [ticket]: { pr: 9, branch, base: ref } }));
  board(base);
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(bin);
  const gitBinary = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.slice(-3).join(' ') === 'remote get-url origin') console.log('https://github.com/acme/demo.git');
else {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(${JSON.stringify(gitBinary)}, args, { stdio: 'inherit' });
  if (r.status === 0 && args.includes('fetch') && process.env.FIXTURE_FETCH_TOUCH)
    require('node:fs').writeFileSync(process.env.FIXTURE_FETCH_TOUCH, 'fetched');
  if (args.includes('merge') && process.env.FIXTURE_MOVE_TRACKING) {
    const moved = spawnSync(${JSON.stringify(gitBinary)}, args.slice(0, 2).concat('update-ref',
      ${JSON.stringify('refs/remotes/origin/' + base)}, process.env.FIXTURE_MOVE_TRACKING), { stdio: 'inherit' });
    if (moved.status !== 0) process.exit(3);
  }
  process.exitCode = r.status ?? 1;
}
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(' ') === 'api repos/acme/demo/pulls/10' && process.env.FIXTURE_LANDING) {
  const identity = { repo: { full_name: 'acme/demo' } };
  console.log(JSON.stringify({ number: 10, state: 'closed', merged: true,
    merge_commit_sha: process.env.FIXTURE_LANDING,
    head: { ...identity, ref: 'ticket/T-47-02-parent', sha: process.env.FIXTURE_LANDING },
    base: { ...identity, ref: ${JSON.stringify(base)} } }));
  process.exit(0);
}
if (args.slice(0, 5).join(' ') !== 'pr view 9 --repo github.com/acme/demo') process.exit(2);
const fetched = process.env.FIXTURE_FETCH_TOUCH && require('node:fs').existsSync(process.env.FIXTURE_FETCH_TOUCH);
console.log(JSON.stringify({ number: 9, state: 'OPEN', headRefName: ${JSON.stringify(branch)},
  baseRefName: fetched ? 'epic/47-retargeted' : process.env.FIXTURE_LIVE_BASE, headRefOid: process.env.FIXTURE_LIVE_HEAD,
  baseRefOid: process.env.FIXTURE_LIVE_BASE_OID, isCrossRepository: false }));
`, { mode: 0o700 });
  const { spawnSync } = require('node:child_process');
  const refresh = (wantHead, wantBase, live = {}, wantRef = base) => spawnSync(process.execPath, [script, ticket,
    '--worktree', root, '--graph', graph, '--base', wantRef,
    '--expect-pr', '9', '--expect-head', wantHead, '--expect-base-oid', wantBase, '--json'], { encoding: 'utf8',
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FIXTURE_LIVE_BASE: base,
      FIXTURE_LIVE_HEAD: head, FIXTURE_LIVE_BASE_OID: current, ...live } });
  const fetchHead = path.join(root, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'previous fetch observation');
  const previousFetch = fs.readFileSync(fetchHead);
  assert.match(refresh(head, outside, { FIXTURE_LIVE_BASE_OID: outside }).stderr, unlisted);
  assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), original);
  assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
  assert.equal(git('for-each-ref', 'refs/shipyard/ci-base-refresh'), '');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.match(refresh(original, current).stderr, /head or fetched base changed/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  git('-c', 'tag.gpgSign=false', 'tag', 'origin/' + base, original);
  git('branch', 'origin/' + base, original);
  assert.match(refresh(head, outside, { FIXTURE_LIVE_BASE_OID: outside }).stderr, unlisted);
  assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), original);
  assert.equal(git('rev-parse', 'HEAD'), head);
  git('switch', '-qc', 'unrelated-same-head');
  assert.match(refresh(head, current).stderr, /branch differs from the ticket/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  git('switch', '-q', '--detach', head);
  assert.match(refresh(head, current).stderr, /branch differs from the ticket/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  git('switch', '-q', branch);
  for (const live of [{ FIXTURE_LIVE_BASE: 'epic/47-retargeted' },
    { FIXTURE_LIVE_HEAD: original }, { FIXTURE_LIVE_BASE_OID: original }]) {
    const refused = refresh(head, current, live);
    assert.match(refused.stderr, /live PR head or base changed/);
    assert.equal(git('rev-parse', 'HEAD'), head);
  }
  await t.test('base-pin: a trailing pin merges the remote tip', () => {
    try {
      const repaired = refresh(head, original, { FIXTURE_LIVE_BASE_OID: original });
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.equal(git('rev-parse', 'HEAD'), current);
      assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), current);
    } finally {
      git('reset', '--hard', head);
      git('update-ref', 'refs/remotes/origin/' + base, original);
    }
  });
  await t.test('inherited Git metadata cannot redirect an exact base refresh', () => {
    const other = path.join(temp, 'other-project');
    const gitDir = path.join(other, '.git');
    execFileSync('git', ['init', '-q', other]);
    const override = { GIT_DIR: gitDir };
    const reported = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel', '--absolute-git-dir'], {
      env: { ...process.env, ...override }, encoding: 'utf8',
    }).trim().split('\n');
    assert.deepEqual(reported, [fs.realpathSync(root), fs.realpathSync(gitDir)]);
    const refused = refresh(head, current, override);
    assert.match(refused.stderr, /refuses inherited Git checkout overrides/);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), original);
    assert.equal(fs.existsSync(path.join(gitDir, 'FETCH_HEAD')), false);
    assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
  });
  await t.test('a foreign base cannot update shared tracking or FETCH_HEAD', () => {
    const foreignBase = 'epic/47-retargeted';
    const ref = 'refs/remotes/origin/' + foreignBase;
    git('push', '-q', 'origin', current + ':refs/heads/' + foreignBase);
    git('update-ref', '-d', ref);
    board(foreignBase);
    try {
      assert.match(refresh(head, current, { FIXTURE_LIVE_BASE: foreignBase }, foreignBase).stderr, /graph base/);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.throws(() => git('rev-parse', '--verify', '--quiet', ref));
      assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
    } finally { board(base); }
  });
  await t.test('a PR retargeted during fetch cannot update shared tracking', () => {
    const fetched = path.join(temp, 'retarget-fetched');
    const refused = refresh(head, current, { FIXTURE_FETCH_TOUCH: fetched });
    assert.ok(fs.existsSync(fetched));
    assert.match(refused.stderr, /live PR head or base changed/);
    assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), original);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
    assert.equal(git('for-each-ref', 'refs/shipyard/ci-base-refresh'), '');
  });
  await t.test('a missing remote branch cannot reuse a cached matching object', () => {
    const ref = 'refs/heads/' + base;
    const tracking = 'refs/remotes/origin/' + base;
    git('--git-dir', remote, 'update-ref', '-d', ref);
    git('update-ref', tracking, current);
    try {
      assert.match(refresh(head, current).stderr, /fetch failed; refusing cached origin refs/);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.equal(git('rev-parse', tracking), current);
      assert.equal(git('for-each-ref', 'refs/shipyard/ci-base-refresh'), '');
      assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
    } finally { git('--git-dir', remote, 'update-ref', ref, current); }
  });
  await t.test('a local replacement cannot substitute the pinned clean merge tree', () => {
    git('replace', current, original);
    try {
      assert.equal(git('show', current + ':base.txt'), 'original observed base');
      const repaired = refresh(head, current);
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.equal(JSON.parse(repaired.stdout).result, 'merged cleanly');
      assert.equal(git('rev-parse', 'HEAD'), current);
      assert.equal(fs.readFileSync(path.join(root, 'base.txt'), 'utf8'), 'current base');
      git('--no-replace-objects', 'diff', '--quiet', 'HEAD', '--');
    } finally {
      git('replace', '-d', current);
      git('reset', '--hard', head);
    }
  });
  for (const substitution of ['replacement', 'graft']) {
    await t.test(`a local ${substitution} cannot substitute the pinned conflict tree or ancestry`, () => {
      fs.writeFileSync(path.join(root, 'base.txt'), 'old ticket snapshot');
      git('add', 'base.txt');
      git('commit', '-qm', 'diverged unowned path');
      const conflictedHead = git('rev-parse', 'HEAD');
      const env = { FIXTURE_LIVE_HEAD: conflictedHead };
      if (substitution === 'replacement') git('replace', current, original);
      else {
        env.GIT_GRAFT_FILE = path.join(temp, 'inherited-grafts');
        fs.writeFileSync(env.GIT_GRAFT_FILE, `${conflictedHead} ${current}\n`);
        assert.equal(spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', current, conflictedHead],
          { env: { ...process.env, GIT_GRAFT_FILE: env.GIT_GRAFT_FILE }, encoding: 'utf8' }).status, 0);
      }
      try {
        const repaired = refresh(conflictedHead, current, env);
        assert.equal(repaired.status, 0, repaired.stderr);
        assert.equal(JSON.parse(repaired.stdout).result, 'resolved mechanically');
        assert.equal(git('--no-replace-objects', 'show', '-s', '--format=%P', 'HEAD'), `${conflictedHead} ${current}`);
        assert.equal(fs.readFileSync(path.join(root, 'base.txt'), 'utf8'), 'current base');
      } finally {
        if (substitution === 'replacement') git('replace', '-d', current);
        git('reset', '--hard', head);
      }
    });
  }
  await t.test('a carrier with the verified epic landing goes through the exact merge command', () => {
    const graphFile = path.join(graph, 'tickets.json');
    const initialGraph = fs.readFileSync(graphFile);
    const initialBoard = fs.readFileSync(boardFile);
    const parentId = 'T-47-02';
    const carrierId = 'T-47-03';
    const parentBranch = 'ticket/T-47-02-parent';
    const carrier = 'ticket/T-47-03-carrier';
    const rows = JSON.parse(initialGraph).tickets;
    rows[ticket] = { ...rows[ticket], pr_base: parentBranch, primary_parent: parentId };
    rows[parentId] = { branch: parentBranch, phase: 47, epic: base, pr_base: base };
    rows[carrierId] = { branch: carrier, phase: 47, epic: base, pr_base: base };
    const bound = { ticket: parentId, repo: 'acme/demo', number: 10, branch: parentBranch };
    fs.writeFileSync(graphFile, JSON.stringify({ tickets: rows }));
    fs.writeFileSync(boardFile, JSON.stringify({
      [ticket]: { pr: 9, branch, status: 'pr-open', base: carrier, pr_base: carrier },
      [parentId]: { pr: 10, branch: parentBranch, status: 'merged', merged_into: base, merge_sha: original,
        matched_by: 'recorded', pr_binding: bound },
      [carrierId]: { branch: carrier, status: 'branched', base },
    }));
    git('push', '-q', 'origin', current + ':refs/heads/' + carrier);
    try {
      const applied = refresh(head, current, { FIXTURE_LIVE_BASE: carrier, FIXTURE_LANDING: original }, carrier);
      assert.equal(applied.status, 0, applied.stderr);
      assert.equal(git('rev-parse', 'HEAD'), current);
    } finally {
      git('reset', '--hard', head);
      fs.writeFileSync(graphFile, initialGraph);
      fs.writeFileSync(boardFile, initialBoard);
    }
  });
  git('config', 'remote.origin.fetch', '+refs/heads/unrelated:refs/remotes/origin/unrelated');
  git('update-ref', '-d', 'refs/remotes/origin/' + base);
  const accepted = refresh(head, current);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).result, 'merged cleanly');
  assert.equal(git('rev-parse', 'HEAD'), current);
  assert.equal(fs.readFileSync(path.join(root, 'base.txt'), 'utf8'), 'current base');
  for (const move of [false, true]) await t.test(move
    ? 'a tracking ref that moves during merge cannot supply the conflict contents'
    : 'a name collision cannot supply the mechanical conflict contents', () => {
    git('reset', '--hard', head);
    fs.writeFileSync(path.join(root, 'base.txt'), 'old ticket snapshot');
    git('add', 'base.txt');
    git('commit', '-qm', 'diverged unowned path');
    const conflictedHead = git('rev-parse', 'HEAD');
    if (move) {
      git('tag', '-d', 'origin/' + base);
      git('branch', '-D', 'origin/' + base);
    }
    const repaired = refresh(conflictedHead, current, { FIXTURE_LIVE_HEAD: conflictedHead,
      ...(move ? { FIXTURE_MOVE_TRACKING: original } : {}) });
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(JSON.parse(repaired.stdout).result, 'resolved mechanically');
    assert.equal(git('show', '-s', '--format=%P', 'HEAD'), `${conflictedHead} ${current}`);
    assert.equal(fs.readFileSync(path.join(root, 'base.txt'), 'utf8'), 'current base');
    if (move) assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), original);
    assert.equal(git('for-each-ref', 'refs/shipyard/ci-base-refresh'), '');
    assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
  });
});

test('failed default fetch refuses cached refs before changing the ticket HEAD', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-fetch-'));
  const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  try {
    git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@example.test']); git(['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(root, 'owned.txt'), 'owned'); git(['add', '.']); git(['commit', '-qm', 'seed']);
    git(['branch', 'ticket/T-47-01']); git(['switch', '-c', 'epic/47-policy']);
    fs.writeFileSync(path.join(root, 'base.txt'), 'new base'); git(['add', '.']); git(['commit', '-qm', 'base']);
    git(['update-ref', 'refs/remotes/origin/epic/47-policy', 'HEAD']); git(['switch', 'ticket/T-47-01']);
    git(['remote', 'add', 'origin', path.join(root, 'missing.git')]);
    const before = git(['rev-parse', 'HEAD']);
    const graph = path.join(root, '.planning/graph'); fs.mkdirSync(graph, { recursive: true });
    fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
      'T-47-01': { phase: '47-policy', files: ['owned.txt'], branch: 'ticket/T-47-01', epic: 'epic/47-policy' },
    } }));
    const result = require('node:child_process').spawnSync(process.execPath,
      [script, 'T-47-01', '--worktree', root, '--base', 'origin/epic/47-policy', '--graph', graph, '--json'],
      { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /fetch failed; refusing cached origin refs/);
    assert.equal(git(['rev-parse', 'HEAD']), before);
    assert.equal(fs.existsSync(path.join(root, '.git/MERGE_HEAD')), false);
    assert.equal(fs.existsSync(path.join(root, 'base.txt')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function squashFixture({ resolution = 'child\n', foreign = false, filename = 'owned.txt', declared = [filename] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'base-squash-')));
  const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = content => fs.writeFileSync(path.join(root, filename), content);
  git(['init', '-q', '-b', 'main']);
  for (const [key, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.test',
    'commit.gpgsign': 'false', 'rerere.enabled': 'true' })) git(['config', key, value]);
  write('seed\n'); git(['add', '.']); git(['commit', '-qm', 'seed']);
  git(['switch', '-c', 'parent']); write('parent\n'); git(['add', '.']); git(['commit', '-qm', 'parent']);
  git(['switch', '-c', 'ticket/T-49-02']); write('child\n'); git(['add', '.']); git(['commit', '-qm', 'child']);
  const head = git(['rev-parse', 'HEAD']), tree = git(['rev-parse', 'HEAD^{tree}']);
  git(['switch', 'main']); git(['switch', '-c', 'epic/49-policy']);
  write(foreign ? 'foreign\n' : 'parent\n'); git(['add', '.']); git(['commit', '-qm', 'squash']);
  const base = git(['rev-parse', 'HEAD']); git(['switch', 'ticket/T-49-02']);
  const conflict = require('node:child_process').spawnSync('git', ['-C', root, 'merge', '--no-edit', base], { encoding: 'utf8' });
  assert.notEqual(conflict.status, 0);
  assert.equal(git(['diff', '--name-only', '--diff-filter=U', '-z']), filename + '\0');
  write(resolution); git(['add', '--', filename]); git(['rerere']); git(['merge', '--abort']);
  git(['config', 'rerere.autoupdate', 'true']);
  const graph = path.join(root, '.planning/graph'); fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning/config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
    'T-49-02': { phase: 49, files: declared, branch: 'ticket/T-49-02', epic: 'epic/49-policy' },
  } }));
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ 'T-49-02': { pr: 9 } }));
  function run(injection = '') {
    const preload = path.join(root, 'inject.cjs');
    if (injection) fs.writeFileSync(preload, `const cp=require('node:child_process');const original=cp.spawnSync;cp.spawnSync=function(command,args,options){${injection}};`);
    return require('node:child_process').spawnSync(process.execPath,
      [...(injection ? ['--require', preload] : []), script, 'T-49-02', '--worktree', root,
        '--base', 'epic/49-policy', '--graph', graph, '--no-fetch', '--json'],
      { encoding: 'utf8' });
  }
  return { root, git, head, tree, base, run, write };
}

for (const filename of ['owned.txt', 'owned\nline.txt', 'owned\ttab.txt']) test(`fresh owned squash resolution preserves its full tree: ${JSON.stringify(filename)}`, () => {
  const f = squashFixture({ filename });
  try {
    const result = f.run(); assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result, 'resolved without content changes'); assert.equal(payload.carry.carried, false);
    assert.equal(f.git(['show', '-s', '--format=%P', 'HEAD']), `${f.head} ${f.base}`);
    assert.equal(f.git(['rev-parse', 'HEAD^{tree}']), f.tree);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

for (const [name, options] of [
  ['altered index', { resolution: 'altered\n' }], ['foreign ancestry', { foreign: true }],
  ['unowned resolution', { declared: ['different.txt'] }],
]) test(`squash refuses ${name}`, () => {
  const f = squashFixture(options);
  try { const r = f.run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /not guessing/);
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('preexisting MERGE_HEAD refuses before merge', () => {
  const f = squashFixture();
  try {
    const pending = require('node:child_process').spawnSync('git',
      ['-C', f.root, 'merge', '--no-edit', f.base], { encoding: 'utf8' });
    assert.notEqual(pending.status, 0, pending.stdout + pending.stderr);
    assert.equal(f.git(['rev-parse', '--verify', 'MERGE_HEAD']), f.base);
    assert.equal(f.git(['diff', '--name-only', '--diff-filter=U', '-z']), '');
    assert.equal(f.git(['write-tree']), f.tree);
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
    f.git(['update-ref', '-d', 'AUTO_MERGE']);
    const r = f.run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /absent/);
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('stale-auto-merge: a leftover ref alone does not stop the merge or change its tree', () => {
  const control = squashFixture(), f = squashFixture();
  try {
    f.git(['update-ref', 'AUTO_MERGE', f.tree]);
    const expected = control.run(); assert.equal(expected.status, 0, expected.stderr);
    const r = f.run(); assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).result, JSON.parse(expected.stdout).result);
    assert.equal(f.git(['rev-parse', 'HEAD^{tree}']), control.git(['rev-parse', 'HEAD^{tree}']));
  } finally { for (const fixture of [control, f]) fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

for (const [name, prepare, refusal] of [
  ['beside CHERRY_PICK_HEAD', f => f.git(['update-ref', 'CHERRY_PICK_HEAD', f.base]), /absent AUTO_MERGE/],
  ['in a dirty tracked tree', f => f.write('dirty\n'), /uncommitted changes to tracked files/],
]) test(`stale-auto-merge: a leftover ref ${name} still refuses`, () => {
  const f = squashFixture();
  try {
    f.git(['update-ref', 'AUTO_MERGE', f.tree]); prepare(f);
    const r = f.run(); assert.notEqual(r.status, 0); assert.match(r.stderr, refusal);
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
    assert.equal(f.git(['rev-parse', '--verify', 'AUTO_MERGE']), f.tree);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('stale-auto-merge: a reserved repair is not refused for a leftover ref at merge, reconcile or publish', t => {
  const f = linkedRepair(t);
  let head;
  for (const stage of ['merge', 'reconcile', 'publish']) {
    f.git(f.a, 'update-ref', 'AUTO_MERGE', f.git(f.a, 'rev-parse', 'HEAD^{tree}'));
    const done = f.run(f.id, f.a, f.refs.a, [], {}, stage);
    assert.equal(done.status, 0, done.stderr);
    head ??= JSON.parse(done.stdout).head;
    assert.throws(() => f.git(f.a, 'rev-parse', '--verify', 'AUTO_MERGE'));
  }
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branch), head);
});

test('stale-auto-merge: a settled claim leaves the leftover ref in place and is not refused for it', t => {
  const f = linkedRepair(t);
  for (const stage of ['merge', 'publish']) {
    const done = f.run(f.id, f.a, f.refs.a, [], {}, stage);
    assert.equal(done.status, 0, done.stderr);
  }
  const tree = f.git(f.a, 'rev-parse', 'HEAD^{tree}');
  f.git(f.a, 'update-ref', 'AUTO_MERGE', tree);
  const settled = f.run(f.id, f.a, f.refs.a, [], {}, 'reconcile');
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(f.git(f.a, 'rev-parse', '--verify', 'AUTO_MERGE'), tree);
});

test('dirty tracked start refuses before merge', () => {
  const f = squashFixture();
  try { f.write('dirty\n'); const r = f.run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /uncommitted/);
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

const afterMerge = body => `const r=original(command,args,options);if(command==='git'&&args[2]==='merge'){${body}}return r;`;
for (const [name, injection] of [
  ['rename with unowned old path', afterMerge("const fs=require('node:fs'),path=require('node:path');const alternate=path.join(args[1],'alternate-index');const env={...options.env,GIT_INDEX_FILE:alternate};const opt={...options,env};original('git',['-C',args[1],'read-tree','HEAD'],opt);original('git',['-C',args[1],'update-index','--force-remove','owned.txt'],opt);const blob=original('git',['-C',args[1],'rev-parse','HEAD:owned.txt'],options).stdout.trim();original('git',['-C',args[1],'update-index','--add','--cacheinfo','100644',blob,'foreign.txt'],opt);const tree=original('git',['-C',args[1],'write-tree'],opt).stdout.trim();original('git',['-C',args[1],'update-ref','AUTO_MERGE',tree],options);")],
  ['missing AUTO_MERGE', afterMerge("original('git',['-C',args[1],'update-ref','-d','AUTO_MERGE'],options);")],
  ['empty AUTO_MERGE diff', afterMerge("const tree=original('git',['-C',args[1],'write-tree'],options).stdout.trim();original('git',['-C',args[1],'update-ref','AUTO_MERGE',tree],options);")],
  ['moved base', afterMerge("original('git',['-C',args[1],'update-ref','refs/heads/epic/49-policy','HEAD'],options);")],
  ['moved HEAD', afterMerge("original('git',['-C',args[1],'update-ref','HEAD','HEAD^'],options);")],
  ['foreign MERGE_HEAD', afterMerge("require('node:fs').writeFileSync(require('node:path').join(args[1],'.git/MERGE_HEAD'),'0'.repeat(40)+'\\n');")],
  ['failed absence probe', "if(command==='git'&&args.includes('--quiet'))return {status:128,stdout:'',stderr:'injected failure'};return original(command,args,options);"],
  ['postcommit tree mismatch', "const r=original(command,args,options);if(command==='git'&&args[2]==='show'&&args.includes('--format=%T'))r.stdout='0'.repeat(40)+'\\n';return r;"],
  ['postcommit dirty worktree', "const r=original(command,args,options);if(command==='git'&&args[2]==='commit')require('node:fs').writeFileSync(require('node:path').join(args[1],'owned.txt'),'dirty');return r;"],
  ['failed write-tree', "if(command==='git'&&args[2]==='write-tree')return {status:128,stdout:'',stderr:'injected failure'};return original(command,args,options);"],
  ['failed diff', "if(command==='git'&&args[2]==='diff'&&args.includes('--no-renames'))return {status:128,stdout:'',stderr:'injected failure'};return original(command,args,options);"],
  ['failed ancestry', "if(command==='git'&&args[2]==='log')return {status:128,stdout:'',stderr:'injected failure'};return original(command,args,options);"],
  ['postcommit parent mismatch', "const r=original(command,args,options);if(command==='git'&&args[2]==='show'&&args.includes('--format=%P'))r.stdout='0'.repeat(40)+'\\n';return r;"],
]) test(`injected ${name} refuses`, () => {
  const f = squashFixture();
  try { const r = f.run(injection); assert.notEqual(r.status, 0, r.stdout);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('unstaged rerere result retains owned conflict', () => {
  const f = squashFixture();
  try { f.git(['config', 'rerere.autoupdate', 'false']); const r = f.run();
    assert.equal(r.status, 1, r.stderr); assert.equal(JSON.parse(r.stdout).result, 'conflicts remain');
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('protected repair advertises the dispatcher protocol without opening a worktree', () => {
  const result = JSON.parse(execFileSync(process.execPath, [script, '--publish-capabilities'], { encoding: 'utf8' }));
  assert.deepEqual(result.stages, ['pre-pr-merge', 'pre-pr-reconcile']);
});

function publishFixtureBoard(graph, state, observation, store) {
  const wait = require(path.join(path.dirname(script), 'wait-events.cjs'));
  const board = JSON.stringify(state), front = JSON.stringify({ actionable: {}, waiting: {} });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), board);
  fs.writeFileSync(path.join(graph, 'delivery-front.json'), front);
  fs.writeFileSync(path.join(graph, 'delivery-state-meta.json'), JSON.stringify({ schema_version: 1, generation: 1,
    observation_generation: 1, generated_at: now, observed_at: now, generation_identity: require('node:crypto').randomUUID(),
    previous_generation_identity: null, observation_projection: observation,
    binding: { schema_version: 1, observation_generation: 1, state_digest: wait.digest(board), front_digest: wait.digest(front),
      observation_digest: wait.digest(observation) } }));
  assert.equal(store.compareAndSetPublicationHead(null, wait.publicationHead(graph)), true);
}

function linkedRepair(t, { conflict = false, hosted = false, ownedB = false, cascade = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-linked-repair-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  const origin = path.join(temp, 'origin.git');
  const remoteWriter = path.join(temp, 'writer');
  const a = path.join(temp, 'A'), b = path.join(temp, 'B');
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(root);
  fs.mkdirSync(bin);
  const gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const git = (cwd, ...args) => execFileSync(gitBin, ['-C', cwd, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const refs = {
    a: 'epic/55-a', b: 'epic/56-b', branch: 'ticket/T-55-01-a', branchB: 'ticket/T-56-01-b',
  };
  const id = 'T-55-01', idB = 'T-56-01', slug = 'offline/repairs';
  git(temp, 'init', '--bare', '-q', origin);
  git(root, 'init', '-qb', 'main');
  for (const [key, value] of Object.entries({ 'user.name': 'Repair Test', 'user.email': 'repair@example.test',
    'commit.gpgsign': 'false', 'tag.gpgsign': 'false' })) git(root, 'config', key, value);
  fs.writeFileSync(path.join(root, 'owned.txt'), 'seed\n');
  if (conflict) fs.writeFileSync(path.join(root, 'base-a.txt'), 'shared seed\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'seed');
  const seed = git(root, 'rev-parse', 'HEAD');
  for (const ref of [refs.a, refs.b]) git(root, 'branch', ref);
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'worktree', 'add', '-qb', refs.branch, a);
  git(root, 'worktree', 'add', '-qb', refs.branchB, b);
  fs.writeFileSync(path.join(a, 'owned.txt'), 'ticket version\n');
  if (conflict) fs.writeFileSync(path.join(a, 'base-a.txt'), 'old stacked snapshot\n');
  git(a, 'add', '.');
  git(a, 'commit', '-qm', 'ticket change');
  const initial = git(a, 'rev-parse', 'HEAD');
  if (ownedB) {
    fs.writeFileSync(path.join(b, 'owned.txt'), 'ticket B version\n');
    git(b, 'commit', '-qam', 'ticket B change');
  }
  const initialB = git(b, 'rev-parse', 'HEAD');
  git(root, 'push', 'origin', refs.a, refs.b, refs.branch, refs.branchB);
  git(temp, 'clone', '-q', '-b', refs.a, origin, remoteWriter);
  git(remoteWriter, 'config', 'user.name', 'Remote');
  git(remoteWriter, 'config', 'user.email', 'remote@example.test');
  function advance(branch, file) {
    git(remoteWriter, 'switch', '-q', branch);
    fs.writeFileSync(path.join(remoteWriter, file), 'remote update\n');
    git(remoteWriter, 'add', file);
    git(remoteWriter, 'commit', '-qm', file);
    git(remoteWriter, 'push', 'origin', branch);
    return git(remoteWriter, 'rev-parse', 'HEAD');
  }
  const advancedA = advance(refs.a, 'base-a.txt');
  git(remoteWriter, 'tag', 'remote-tag');
  git(remoteWriter, 'push', 'origin', 'refs/tags/remote-tag');
  git(remoteWriter, 'switch', '-qc', refs.b, 'origin/' + refs.b);
  const advancedB = advance(refs.b, 'base-b.txt');
  git(remoteWriter, 'switch', '-qc', 'bundle-only', 'origin/' + refs.a);
  const bundleOid = advance('bundle-only', 'bundle.txt');
  git(remoteWriter, 'push', 'origin', ':refs/heads/bundle-only');
  const bundle = path.join(temp, 'local.bundle');
  git(remoteWriter, 'bundle', 'create', bundle, 'bundle-only');
  git(root, 'config', '--add', 'remote.origin.fetch', `+refs/heads/${refs.a}:refs/remotes/origin/${refs.b}`);
  for (const [key, value] of Object.entries({ 'fetch.prune': 'true', 'remote.origin.prune': 'true', 'fetch.pruneTags': 'true',
    'remote.origin.pruneTags': 'true', 'remote.origin.tagOpt': '--tags', 'remote.origin.mirror': 'false', 'fetch.unpackLimit': '1',
    'fetch.bundleURI': bundle, 'fetch.writeCommitGraph': 'true', 'maintenance.auto': 'true', 'gc.auto': '1' })) git(root, 'config', key, value);
  git(root, 'tag', 'local-only');
  git(root, 'update-ref', 'refs/remotes/origin/deleted', seed);
  const fetchHead = git(a, 'rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'existing worktree fetch head\n');
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  const declarations = { [id]: { phase: 55, branch: refs.branch, epic: refs.a, files: ['owned.txt'] },
    [idB]: { phase: 56, branch: refs.branchB, epic: refs.b, files: ['owned.txt'], ...(cascade && { primary_parent: 'T-56-00' }) },
    ...(cascade && { 'T-56-00': { phase: 56, branch: 'ticket/T-56-00-parent', epic: refs.b, files: ['parent.txt'] } }) };
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: declarations }));
  const prs = [[id, 14, refs.branch, initial, refs.a, advancedA], [idB, 15, refs.branchB, initialB, refs.b, advancedB]]
    .map(([ticket, number, branch, head, base, baseOid]) => ({ number, state: 'open', draft: false,
      title: ticket + ': Repair', body: 'Ticket: ' + ticket, html_url: `https://github.com/${slug}/pull/${number}`,
      head: { ref: branch, sha: head, repo: { full_name: slug } }, base: { ref: base, sha: baseOid, repo: { full_name: slug } },
    }));
  const board = Object.fromEntries(prs.map(pr => {
    const ticket = pr.title.split(':')[0];
    return [ticket, { status: 'pr-open', matched_by: 'head', branch: pr.head.ref, pr: pr.number, base: pr.base.ref,
      head_sha: pr.head.sha, pr_base: pr.base.ref, pr_binding: { ticket, number: pr.number, branch: pr.head.ref, repo: slug } }];
  }));
  if (cascade) git(root, 'push', 'origin', `${seed}:refs/heads/ticket/T-56-00-parent`);
  const landed = !cascade ? [] : [{ number: 30, state: 'closed', merged: true, merge_commit_sha: advancedB, draft: false,
    title: 'T-56-00: Parent', body: 'Ticket: T-56-00', html_url: `https://github.com/${slug}/pull/30`, head: { ref: 'ticket/T-56-00-parent', sha: seed, repo: { full_name: slug } },
    base: { ref: refs.b, sha: advancedB, repo: { full_name: slug } } }];
  const preload = path.join(temp, 'authority.cjs');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(temp)} });`);
  const reportFile = path.join(temp, 'reported-base.json');
  const report = (ref, oid) => fs.writeFileSync(reportFile, JSON.stringify({ [ref]: oid }));
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const prs = ${JSON.stringify([...prs, ...landed])};
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const reported = fs.existsSync(${JSON.stringify(reportFile)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(reportFile)}, 'utf8')) : {};
for (const pr of prs) {
  pr.base.sha = reported[pr.base.ref] || pr.base.sha;
  pr.head.sha = execFileSync(${JSON.stringify(gitBin)}, ['-C', ${JSON.stringify(origin)},
    'rev-parse', 'refs/heads/' + pr.head.ref], { encoding: 'utf8' }).trim();
}
const args = process.argv.slice(2);
if (args.slice(0, 2).join(' ') === 'pr view') {
  const pr = prs.find(row => row.number === Number(args[2]));
  if (!pr) process.exit(1);
  console.log(JSON.stringify({ number: pr.number, state: 'OPEN', headRefName: pr.head.ref,
    headRefOid: pr.head.sha, baseRefName: pr.base.ref, baseRefOid: pr.base.sha, isCrossRepository: false }));
  process.exit(0);
}
const endpoint = args.find(arg => arg.startsWith('repos/'));
const comparing = 'repos/${slug}/compare/';
if (endpoint === 'repos/${slug}/pulls') console.log(JSON.stringify(args.includes('--slurp') ? [prs] : prs));
else if (endpoint?.startsWith(comparing)) {
  const [from, to] = endpoint.slice(comparing.length).split('...');
  const shared = execFileSync(${JSON.stringify(gitBin)}, ['-C', ${JSON.stringify(origin)}, 'merge-base', from, to],
    { encoding: 'utf8' }).trim();
  const status = from === to ? 'identical' : shared === from ? 'ahead' : shared === to ? 'behind' : 'diverged';
  console.log(JSON.stringify({ status, merge_base_commit: { sha: shared } }));
} else {
  const row = prs.find(row => endpoint === 'repos/${slug}/pulls/' + row.number);
  if (!row) process.exit(1);
  console.log(JSON.stringify(row));
}
`, { mode: 0o755 });
  if (hosted) {
    const url = `https://github.com/${slug}.git`;
    git(root, 'config', 'remote.origin.url', url);
    fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
const routed = args.some(arg => ['ls-remote', 'fetch', 'push'].includes(arg))
  ? ['-c', ${JSON.stringify(`url.${origin}.insteadOf=${url}`)}, ...args] : args;
const result = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, routed, { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
`, { mode: 0o755 });
  }
  const { bindEpic, createRunController } = require(path.join(path.dirname(script), 'run-controller.cjs'));
  const original = os.userInfo;
  let protectedOwner;
  try {
    os.userInfo = () => ({ homedir: temp });
    protectedOwner = createRunController().beginEpic(bindEpic({ graphDir: graph, phase: 56 })).binding;
    const { createGraphRunStore } = require(path.join(path.dirname(script), 'run-store.cjs'));
    publishFixtureBoard(graph, board, { tickets: {} }, createGraphRunStore(graph));
  } finally { os.userInfo = original; }
  const trace = path.join(temp, 'git.jsonl');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
    GIT_TRACE2_EVENT: trace, GIT_TRACE2_CONFIG_PARAMS: 'fetch.bundleURI,fetch.writeCommitGraph,maintenance.auto,gc.auto' };
  const run = (ticket, checkout, base, extra = [], input = {}, stage = 'merge') => require('node:child_process').spawnSync(process.execPath,
    [script, ticket, '--worktree', checkout, '--base', base, '--graph', graph, '--stage', stage, '--json', ...extra],
    { cwd: checkout, env: { ...env, ...input }, encoding: 'utf8', timeout: 60000 });
  return { root, origin, a, b, git, graph, refs, seed, initial, initialB, advancedA, advancedB, bundle, bundleOid, fetchHead, trace,
    id, idB, protectedOwner, run, gitBin, temp, slug, bin, env, advance, report };
}

function journalBaseMerge(f, { ticket, pr, base, head, checkout, flag, selector, env = {} }) {
  return require('node:child_process').spawnSync(process.execPath, [path.join(path.dirname(script), 'log-event.cjs'),
    'base_merge', `ticket=${ticket}`, `pr=${pr}`, `base=${base}`, `head=${head}`, `repo=${f.slug}`, '--graph', f.graph,
    flag, selector], { cwd: checkout, env: { ...f.env, ...env }, encoding: 'utf8', timeout: 60000 });
}

function journaled(graph) {
  const file = path.join(graph, 'delivery-log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.event === 'base_merge');
}

for (const caughtUp of [false, true]) test(`remote-tip: a trailing report merges the remote tip and ${
  caughtUp ? 'still publishes after it catches up' : 'publishes while it still trails'}`, t => {
  const f = linkedRepair(t);
  const tip = f.advance(f.refs.a, 'base-newer.txt');
  assert.throws(() => f.git(f.root, 'cat-file', '-e', tip));
  const merge = f.run(f.id, f.a, f.refs.a);
  assert.equal(merge.status, 0, merge.stderr);
  const head = JSON.parse(merge.stdout).head;
  assert.equal(f.git(f.a, 'show', '-s', '--format=%P', head), `${f.initial} ${tip}`);
  if (caughtUp) f.report(f.refs.a, tip);
  const publish = f.run(f.id, f.a, f.refs.a, [], {}, 'publish');
  assert.equal(publish.status, 0, publish.stderr);
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branch), head);
  const logged = journalBaseMerge(f, { ticket: f.id, pr: 14, base: f.refs.a, head, checkout: f.a,
    flag: '--effect', selector: JSON.parse(publish.stdout).effect });
  assert.equal(logged.status, 0, logged.stderr);
  assert.equal(journaled(f.graph).length, 1);
});

test('remote-tip: a reported base outside the remote tip history is refused before any merge', t => {
  const f = linkedRepair(t);
  f.report(f.refs.a, f.bundleOid);
  const refused = f.run(f.id, f.a, f.refs.a);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /reported base is not in the history of the remote base tip/);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(f.git(f.root, 'rev-parse', 'origin/' + f.refs.a), f.seed);
});

test('remote-tip: an unreadable remote tip reserves nothing, so the next run repairs', t => {
  const f = linkedRepair(t);
  const tip = f.advance(f.refs.a, 'base-newer.txt');
  const failed = path.join(f.temp, 'ls-remote-failed');
  fs.writeFileSync(path.join(f.bin, 'git'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('ls-remote') && !fs.existsSync(${JSON.stringify(failed)})) {
  fs.writeFileSync(${JSON.stringify(failed)}, 'once');
  process.stderr.write('injected timeout');
  process.exit(128);
}
const result = require('node:child_process').spawnSync(${JSON.stringify(f.gitBin)}, args, { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
`, { mode: 0o755 });
  const refused = f.run(f.id, f.a, f.refs.a);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /remote base moved before repair/);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), f.initial);
  const retried = f.run(f.id, f.a, f.refs.a);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(f.git(f.a, 'show', '-s', '--format=%P', 'HEAD'), `${f.initial} ${tip}`);
});

test('remote-tip: a shallow clone asks the compare call before refusing a trailing base', t => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'base-shallow-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const origin = path.join(temp, 'origin'), shallow = path.join(temp, 'shallow'), bin = path.join(temp, 'bin');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  for (const [key, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.test',
    'commit.gpgsign': 'false', 'tag.gpgsign': 'false' })) git(origin, 'config', key, value);
  const commit = name => { git(origin, 'commit', '-q', '--allow-empty', '-m', name); return git(origin, 'rev-parse', 'HEAD'); };
  const old = commit('old');
  git(origin, 'tag', 'old');
  commit('middle');
  const tip = commit('tip');
  execFileSync('git', ['clone', '-q', '--depth=1', 'file://' + origin, shallow], { stdio: 'ignore' });
  git(shallow, 'fetch', '-q', '--depth=1', 'origin', 'refs/tags/old');
  assert.throws(() => git(shallow, 'merge-base', '--is-ancestor', old, tip), error => error.status === 1);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
if (process.argv.slice(2).join(' ') !== 'api repos/acme/demo/compare/${old}...${tip}') process.exit(1);
console.log(JSON.stringify({ status: 'ahead', merge_base_commit: { sha: '${old}' } }));
`, { mode: 0o755 });
  const probe = slug => execFileSync(process.execPath, ['-e',
    'console.log(require(process.argv[1]).includesBase(...process.argv.slice(2)))', script, shallow, slug, tip, old],
  { encoding: 'utf8', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } }).trim();
  assert.equal(probe('acme/demo'), 'true');
  assert.equal(probe('acme/other'), 'false');
});

for (const configured of ['local', 'command']) test(`protected repair isolates direct Git effects with ${configured}-scope settings`, t => {
  const f = linkedRepair(t, { conflict: configured === 'command' });
  const { git, root, refs } = f;
  const graph = git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'objects/info/commit-graph');
  if (configured === 'local') git(root, 'commit-graph', 'write', '--reachable');
  const graphBefore = fs.existsSync(graph) ? fs.readFileSync(graph) : null;
  const isolated = configured === 'command' ? {
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'fetch.bundleURI', GIT_CONFIG_VALUE_0: f.bundle,
    GIT_CONFIG_KEY_1: 'fetch.writeCommitGraph', GIT_CONFIG_VALUE_1: 'true',
  } : {};
  for (const [ticket, checkout, base, flags, env] of [
    [f.idB, f.b, refs.b, [], {}],
    [f.id, f.b, refs.a, [], {}],
    [f.id, f.a, refs.b, [], {}],
    [f.id, f.a, refs.a, ['--no-fetch'], {}],
    [f.id, f.a, refs.a, [], { SHIPYARD_EPIC_BINDING: JSON.stringify(f.protectedOwner) }],
    [f.id, f.a, refs.a, [], { SHIPYARD_EPIC_BINDING: JSON.stringify({ ...f.protectedOwner, epoch: f.protectedOwner.epoch + 1 }) }],
  ]) assert.notEqual(f.run(ticket, checkout, base, flags, env).status, 0);
  assert.equal(git(f.a, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(git(root, 'rev-parse', 'origin/' + refs.a), f.seed);
  const lock = path.join(root, '.git', 'shipyard-git.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'inherited' }));
  assert.notEqual(f.run(f.id, f.a, refs.a, [], { SHIPYARD_GIT_GUARD_KEY: 'inherited' }).status, 0);
  fs.rmSync(lock, { recursive: true });
  fs.writeFileSync(f.trace, '');
  const repaired = f.run(f.id, f.a, refs.a, [], isolated);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(git(root, 'rev-parse', 'origin/' + refs.a), f.advancedA);
  assert.equal(git(root, 'rev-parse', 'origin/' + refs.b), f.seed);
  assert.equal(git(f.a, 'merge-base', 'HEAD', f.advancedA), f.advancedA);
  assert.equal(git(root, 'rev-parse', 'origin/deleted'), f.seed);
  assert.equal(git(root, 'tag', '--list'), 'local-only');
  assert.equal(fs.readFileSync(f.fetchHead, 'utf8'), 'existing worktree fetch head\n');
  assert.deepEqual(fs.existsSync(graph) ? fs.readFileSync(graph) : null, graphBefore);
  assert.throws(() => git(root, 'cat-file', '-e', f.bundleOid));
  const trace = fs.readFileSync(f.trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const fetches = trace.filter(row => row.event === 'start' && row.argv.includes('fetch'));
  assert.equal(fetches.length, 1);
  assert.equal(JSON.parse(repaired.stdout).result, configured === 'command' ? 'resolved mechanically' : 'merged cleanly');
  if (configured === 'command') assert.ok(trace.some(row => row.event === 'start'
      && row.argv.includes('commit') && row.argv.includes('maintenance.auto=false') && row.argv.includes('gc.auto=0')));
  for (const option of ['--refmap=', '--no-tags', '--no-prune', '--no-prune-tags', '--no-write-fetch-head',
    '--no-auto-maintenance', '--no-recurse-submodules', 'fetch.bundleURI=', 'fetch.writeCommitGraph=false']) {
    assert.ok(fetches[0].argv.includes(option), option);
  }
  assert.ok(!trace.some(row => row.event === 'child_start' && row.argv?.some(arg => /^(?:maintenance|gc)$/.test(arg))));
});

function asRepairHost(f, run) {
  const original = os.userInfo;
  try {
    os.userInfo = () => ({ homedir: f.temp });
    return run();
  } finally { os.userInfo = original; }
}

function memberDuty(f, status = 'native') {
  const { bindEffectTarget, createRunController } = require(path.join(path.dirname(script), 'run-controller.cjs'));
  const epoch = f.protectedOwner.epoch;
  const selector = 'duty-00000000-0000-0000-0000-000000000003';
  const attached = () => {
    const controller = createRunController();
    return { controller, owner: controller.attachEpic(f.graph, f.protectedOwner) };
  };
  asRepairHost(f, () => {
    const { controller, owner } = attached();
    const target = bindEffectTarget({ worktree: f.b, ticket: f.idB, branch: f.refs.branchB, managedWorktree: f.b, pr: 15 });
    const { claim } = controller.reserveEffect(owner, { intentId: selector, target, action: 'ci-fix', head: f.initialB, base: f.refs.b });
    assert.equal(controller.linkEffect(owner, selector).granted, true);
    controller.updateEpic(owner, checkpoint => {
      checkpoint.recovery.admission = { attempts: { [selector]: {
        attempt: selector, status, kind: 'duty', epoch, action: 'ci-fix', ticket: f.idB,
        fingerprint: claim.fingerprint, worktree: f.b,
        member: { repository: claim.resources[0].repository, slug: f.slug, head: f.refs.branchB, pr: 15, head_oid: f.initialB,
          base: f.refs.b, base_oid: f.advancedB, common: f.protectedOwner.repository, ticket: f.idB },
      } } };
    });
  });
  const amend = change => asRepairHost(f, () => {
    const { controller, owner } = attached();
    controller.updateEpic(owner, checkpoint => change(checkpoint.recovery.admission.attempts[selector].member));
  });
  return { selector, env: { SHIPYARD_EPIC_BINDING: JSON.stringify(f.protectedOwner) }, amend };
}

function memberBase(f) {
  const graphFile = path.join(f.graph, 'tickets.json');
  const graph = JSON.parse(fs.readFileSync(graphFile));
  graph.tickets[f.idB].pr_base = f.refs.b;
  fs.writeFileSync(graphFile, JSON.stringify(graph));
}

function memberCheckout(f) {
  memberBase(f);
  fs.writeFileSync(path.join(f.bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.slice(-3).join(' ') === 'remote get-url origin') {
  console.log('https://github.com/${f.slug}.git');
} else {
  const result = require('node:child_process').spawnSync(${JSON.stringify(f.gitBin)}, args, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
`, { mode: 0o755 });
}

test('epic repair authorizes the current active member in its exact ticket worktree', t => {
  const f = linkedRepair(t);
  const { selector, env } = memberDuty(f);
  assert.notEqual(f.run(f.id, f.a, f.refs.a, ['--duty', selector], env).status, 0);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), f.initial);
  memberCheckout(f);
  const repaired = f.run(f.idB, f.b, f.refs.b, ['--duty', selector, '--expect-pr', '15',
    '--expect-head', f.seed, '--expect-base-oid', f.advancedB], env);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(f.git(f.root, 'rev-parse', 'origin/' + f.refs.b), f.advancedB);
  assert.equal(f.git(f.root, 'rev-parse', 'origin/' + f.refs.a), f.seed);
  const result = JSON.parse(repaired.stdout).head;
  assert.notEqual(result, f.seed);
  const graft = path.join(f.protectedOwner.repository, 'info', 'grafts');
  fs.writeFileSync(graft, result + '\n');
  assert.throws(() => f.git(f.b, 'merge-base', '--is-ancestor', f.seed, result));
  const reconcile = f.run(f.idB, f.b, f.refs.b, ['--duty', selector], env, 'reconcile');
  assert.equal(reconcile.status, 0, reconcile.stderr);
  assert.equal(JSON.parse(reconcile.stdout).head, result);
  const publish = f.run(f.idB, f.b, f.refs.b, ['--duty', selector], env, 'publish');
  assert.equal(publish.status, 0, publish.stderr);
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branchB), result);
});

function trailingDutyMerge(t) {
  const f = linkedRepair(t, { hosted: true });
  const duty = memberDuty(f);
  memberBase(f);
  const tip = f.advance(f.refs.b, 'base-newer.txt');
  const merged = f.run(f.idB, f.b, f.refs.b, ['--duty', duty.selector, '--expect-pr', '15',
    '--expect-head', f.seed, '--expect-base-oid', f.advancedB], duty.env);
  assert.equal(merged.status, 0, merged.stderr);
  const head = JSON.parse(merged.stdout).head;
  assert.equal(head, tip);
  const stage = name => {
    const done = f.run(f.idB, f.b, f.refs.b, ['--duty', duty.selector], duty.env, name);
    assert.equal(done.status, 0, done.stderr);
  };
  const journal = () => journalBaseMerge(f, { ticket: f.idB, pr: 15, base: f.refs.b, head, checkout: f.b,
    flag: '--duty', selector: duty.selector, env: duty.env });
  return { f, duty, tip, head, stage, journal };
}

for (const caughtUp of [false, true]) test(`base-pin: a member duty with a trailing pin publishes and journals ${
  caughtUp ? 'after the report catches up' : 'while the report still trails'}`, t => {
  const { f, tip, head, stage, journal } = trailingDutyMerge(t);
  if (caughtUp) f.report(f.refs.b, tip);
  stage('reconcile');
  stage('publish');
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branchB), head);
  const logged = journal();
  assert.equal(logged.status, 0, logged.stderr);
  assert.equal(journaled(f.graph).length, 1);
});

test('base-pin: the duty journal refuses a live base outside the settled base history', t => {
  const { f, duty, stage, journal } = trailingDutyMerge(t);
  stage('publish');
  f.report(f.refs.b, f.bundleOid);
  const unauthorized = journal();
  assert.notEqual(unauthorized.status, 0);
  assert.match(unauthorized.stderr, /does not authorize this exact target/);
  duty.amend(member => { member.base_oid = f.bundleOid; });
  const unproven = journal();
  assert.notEqual(unproven.status, 0);
  assert.match(unproven.stderr, /requires the authenticated completed push/);
  assert.equal(journaled(f.graph).length, 0);
});

test('base-pin: the duty journal refuses a live base older than the duty was issued for', t => {
  const { f, stage, journal } = trailingDutyMerge(t);
  stage('publish');
  f.report(f.refs.b, f.seed);
  const rewound = journal();
  assert.notEqual(rewound.status, 0);
  assert.match(rewound.stderr, /does not authorize this exact target/);
  assert.equal(journaled(f.graph).length, 0);
});

test('base-pin: a conflicted duty repair resumes after the report catches up', t => {
  const f = linkedRepair(t, { hosted: true, ownedB: true });
  const duty = memberDuty(f, 'registered');
  memberBase(f);
  const tip = f.advance(f.refs.b, 'owned.txt');
  // @contract: stands in for the admission publication; only verifyDuty's member base comparison is modelled.
  const preload = path.join(f.temp, 'verify-duty.cjs');
  fs.writeFileSync(preload, `if (!String(process.argv[1]).endsWith('base-merge.cjs')) return;
const file = require.resolve(${JSON.stringify(path.join(path.dirname(script), 'epic-admission.cjs'))});
const real = require(file);
require.cache[file].exports = { ...real, verifyDuty(input, options = {}) {
  const read = options.observePr || (() => JSON.parse(require('node:child_process').execFileSync('gh',
    ['pr', 'view', '15', '--repo', ${JSON.stringify(f.slug)}], { encoding: 'utf8' })));
  if (read(${JSON.stringify(f.slug)}, 15, input.graphDir).baseRefOid !== ${JSON.stringify(f.advancedB)}) {
    throw new Error('GUARD_CHANGED: the duty PR moved after reservation');
  }
} };
`);
  const env = { ...duty.env, NODE_OPTIONS: `${f.env.NODE_OPTIONS} --require=${preload}` };
  const conflicted = f.run(f.idB, f.b, f.refs.b, ['--duty', duty.selector, '--expect-pr', '15',
    '--expect-head', f.initialB, '--expect-base-oid', f.advancedB], env);
  assert.equal(conflicted.status, 1, conflicted.stderr);
  assert.deepEqual(JSON.parse(conflicted.stdout).unresolved, ['owned.txt']);
  f.report(f.refs.b, tip);
  fs.writeFileSync(path.join(f.b, 'owned.txt'), 'resolved\n');
  const resumed = f.run(f.idB, f.b, f.refs.b, ['--duty', duty.selector], env);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(f.git(f.b, 'show', '-s', '--format=%P', 'HEAD'), `${f.initialB} ${tip}`);
});

test('base-pin: the effect journal refuses a live base outside the settled base history', t => {
  const f = linkedRepair(t);
  f.advance(f.refs.a, 'base-newer.txt');
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const published = f.run(f.id, f.a, f.refs.a, [], {}, 'publish');
  assert.equal(published.status, 0, published.stderr);
  f.report(f.refs.a, f.bundleOid);
  const refused = journalBaseMerge(f, { ticket: f.id, pr: 14, base: f.refs.a, head: JSON.parse(merged.stdout).head,
    checkout: f.a, flag: '--effect', selector: JSON.parse(published.stdout).effect });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /does not establish a completed push/);
  assert.equal(journaled(f.graph).length, 0);
});

test('base-pin: the duty journal refuses a rewound base branch and accepts one that moved forward', t => {
  const { f, tip, stage, journal } = trailingDutyMerge(t);
  stage('publish');
  f.git(f.origin, 'update-ref', 'refs/heads/' + f.refs.b, f.advancedB);
  const rewound = journal();
  assert.notEqual(rewound.status, 0);
  assert.match(rewound.stderr, /requires the authenticated completed push/);
  assert.equal(journaled(f.graph).length, 0);
  f.git(f.origin, 'update-ref', 'refs/heads/' + f.refs.b, tip);
  f.advance(f.refs.b, 'base-later.txt');
  const logged = journal();
  assert.equal(logged.status, 0, logged.stderr);
  assert.equal(journaled(f.graph).length, 1);
});

test('base-pin: the effect journal refuses a rewound base branch', t => {
  const f = linkedRepair(t);
  f.advance(f.refs.a, 'base-newer.txt');
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const published = f.run(f.id, f.a, f.refs.a, [], {}, 'publish');
  assert.equal(published.status, 0, published.stderr);
  f.git(f.origin, 'update-ref', 'refs/heads/' + f.refs.a, f.advancedA);
  const refused = journalBaseMerge(f, { ticket: f.id, pr: 14, base: f.refs.a, head: JSON.parse(merged.stdout).head,
    checkout: f.a, flag: '--effect', selector: JSON.parse(published.stdout).effect });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /does not establish a completed push/);
  assert.equal(journaled(f.graph).length, 0);
});

test('protected repair reconciles an unacknowledged push without submitting it again', t => {
  const f = linkedRepair(t);
  const marker = path.join(f.temp, 'push.log');
  const wrapper = path.join(f.bin, 'git');
  fs.writeFileSync(wrapper, `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(f.gitBin)}, args, { stdio: 'inherit' });
if (args.includes('push') && result.status === 0) {
  fs.appendFileSync(${JSON.stringify(marker)}, args.at(-1) + '\\n');
  if (process.env.LOSE_OPEN_PUSH === '1') process.exit(1);
}
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  const merge = f.run(f.id, f.a, f.refs.a);
  assert.equal(merge.status, 0, merge.stderr);
  const result = JSON.parse(merge.stdout).head;
  const uncertain = f.run(f.id, f.a, f.refs.a, [], { LOSE_OPEN_PUSH: '1' }, 'publish');
  assert.notEqual(uncertain.status, 0);
  assert.match(uncertain.stderr, /uncertain result/);
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branch), result);
  const recovered = f.run(f.id, f.a, f.refs.a, [], {}, 'reconcile');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).head, result);
  const repeated = f.run(f.id, f.a, f.refs.a, [], {}, 'publish');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(fs.readFileSync(marker, 'utf8').trim().split('\n'), [`${result}:refs/heads/${f.refs.branch}`]);
  assert.equal(f.git(f.root, 'rev-parse', 'origin/' + f.refs.b), f.seed);
});

function prePrDispatchFixture(t, { legacy = false, rootTicket = false, diamond = false, checked = false, conflict = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-real-publication-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project'), worktree = path.join(temp, 'ticket'), origin = path.join(temp, 'origin.git');
  const graph = path.join(root, '.planning', 'graph'), stateDir = path.join(temp, 'dispatch'), bin = path.join(temp, 'bin');
  const scripts = path.dirname(script);
  const { randomUUID, createHash } = require('node:crypto');
  const { bindEpic, bindEffectTarget, createRunController, effectProcessPresent } = require(path.join(scripts, 'run-controller.cjs'));
  const { createGraphRunStore, digest, epicKey } = require(path.join(scripts, 'run-store.cjs'));
  const gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const git = (cwd, ...args) => execFileSync(gitBin, ['-C', cwd, ...args], { encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const json = (file, value) => write(file, JSON.stringify(value));
  const child = 'T-55-14', parent = 'T-55-13', branch = 'ticket/T-55-14-publish', parentBranch = 'ticket/T-55-13-parent';
  const carrier = 'T-55-12', carrierBranch = 'ticket/T-55-12-carrier', alias = 'ticket/T-55-12-renamed';
  const base = 'epic/55-test', repo = 'acme/demo';
  const plan = '.planning/phases/55-test/55-14-PLAN.md';
  fs.mkdirSync(root);
  fs.mkdirSync(bin);
  git(temp, 'init', '--bare', '-q', origin);
  git(root, 'init', '-qb', 'main');
  for (const [key, value] of Object.entries({ 'user.name': 'Publish Test', 'user.email': 'publish@example.test',
    'commit.gpgsign': 'false' })) git(root, 'config', key, value);
  const check = checked ? checkScript(temp, gitBin, path.join(root, '.git/shipyard-git.lock/owner.json')) : null;
  write(path.join(root, plan), '---\nphase: 55\nplan: 14\nfiles_modified: ["owned.js"]\n---\n\n## Verification commands\n\n'
    + `- \`${check ? check.argv.join(' ') : 'node -e "1"'}\`\n`);
  json(path.join(root, '.planning/config.json'), { delivery_pipeline: { verification_commands: { default: [
    { argv: check ? check.argv : ['node', '-e', '1'], profile: 'host' }] } } });
  json(path.join(root, 'plugins/delivery-pipeline/.claude-plugin/plugin.json'), { name: 'shipyard' });
  write(path.join(root, 'owned.js'), 'module.exports = 1;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'seed');
  const seed = git(root, 'rev-parse', 'HEAD');
  git(root, 'remote', 'add', 'origin', 'git@github.com:acme/demo.git');
  let carrierHead, parentHead = seed;
  if (diamond) {
    git(root, 'switch', '-qc', parentBranch);
    write(path.join(root, 'parent.js'), 'module.exports = 3;\n');
    git(root, 'add', 'parent.js');
    git(root, 'commit', '-qm', 'open primary parent');
    parentHead = git(root, 'rev-parse', 'HEAD');
    git(root, 'switch', '-qc', alias, seed);
    write(path.join(root, 'carrier.js'), 'module.exports = 4;\n');
    git(root, 'add', 'carrier.js');
    git(root, 'commit', '-qm', 'open renamed non-primary parent');
    carrierHead = git(root, 'rev-parse', 'HEAD');
    git(root, 'switch', '-q', 'main');
  }
  git(root, 'worktree', 'add', '-qb', branch, worktree, parentHead);
  if (diamond) git(worktree, 'merge', '-q', '--no-ff', '--no-edit', carrierHead);
  write(path.join(worktree, 'owned.js'), 'module.exports = 2;\n');
  git(worktree, 'add', 'owned.js');
  git(worktree, 'commit', '-qm', 'ticket change');
  const initial = git(worktree, 'rev-parse', 'HEAD');
  git(root, 'switch', '-qc', base);
  write(path.join(root, 'parent.js'), 'module.exports = 3;\n');
  if (conflict) write(path.join(root, 'owned.js'), 'module.exports = 5;\n');
  git(root, 'add', 'parent.js', ...(conflict ? ['owned.js'] : []));
  git(root, 'commit', '-qm', 'parent squash');
  const baseOid = git(root, 'rev-parse', 'HEAD');
  git(root, 'push', origin, base, ...(diamond ? [parentBranch, alias] : []));
  git(root, 'update-ref', 'refs/remotes/origin/' + base, baseOid);
  if (diamond) git(root, 'update-ref', 'refs/remotes/origin/' + parentBranch, parentHead);
  const admittedBase = diamond ? { base: parentBranch, ref: 'refs/remotes/origin/' + parentBranch, oid: parentHead,
    handoff_digest: null, inherited: { [base]: seed, [alias]: carrierHead },
    proof: { kind: 'open-parent', ticket: parent, number: 30, branch: parentBranch } } : null;
  const row = { phase: 55, plan, type: 'implementation', risk: 'low', epic: base, files: ['owned.js'], repo: null };
  const tickets = { [child]: { ...row, branch, title: 'Publish child',
    ...(!rootTicket && { primary_parent: parent, pr_base: parentBranch, depends_on: [parent, ...(diamond ? [carrier] : [])] }) },
    [parent]: { ...row, branch: parentBranch, title: 'Parent', pr_base: base },
    ...(diamond && { [carrier]: { ...row, branch: carrierBranch, title: 'Carrier', pr_base: base, files: ['carrier.js'] } }) };
  json(path.join(graph, 'tickets.json'), { tickets });
  const original = os.userInfo, originalHome = os.homedir;
  const scoped = fn => {
    os.userInfo = () => ({ homedir: temp });
    os.homedir = () => temp;
    try { return fn(); }
    finally { os.userInfo = original; os.homedir = originalHome; }
  };
  const controller = scoped(() => createRunController({ leaseTtlMs: 120000 }));
  const scope = bindEpic({ graphDir: graph, phase: 55 });
  let owner = legacy ? null : scoped(() => controller.beginEpic(scope).binding);
  const claim = 'successor-' + randomUUID(), dispatch = 'dd-' + randomUUID();
  const intent = legacy ? 'legacy-publish-' + digest(child) : 'publish-' + claim;
  const parentPr = { number: 30, title: 'Parent', state: 'closed', draft: false, merged: true, merge_commit_sha: baseOid,
    html_url: 'https://github.com/acme/demo/pull/30', head: { ref: parentBranch, sha: parentHead, repo: { full_name: repo } },
    base: { ref: base, sha: baseOid, repo: { full_name: repo } }, body: 'Ticket: ' + parent };
  const model = path.join(temp, 'github.json');
  json(model, { pulls: [parentPr], labels: [], creates: [], comments: [], requested: [], reviews: [] });

  const handoff = { status: 'verified', outcome: 'external', repository: repo, epic: base, intentId: 'original-merge',
    parent: { ticket: parent, number: 30, branch: parentBranch, headOid: parentHead }, landingOid: baseOid, target: base,
    targetOid: baseOid, targetRef: 'refs/remotes/origin/' + base, children: { [child]: { status: 'absent' } },
    childBases: { [child]: base } };
  const { createDispatchBoundary, createDurableRecorder } = require(path.join(scripts, 'dispatch-boundary.cjs'));
  const artifactApi = require(path.join(scripts, 'role-artifact.cjs'));
  const recorder = createDurableRecorder(path.join(temp, 'receipts'));
  const boundary = createDispatchBoundary({ recorder, adapters: { claude: {
    launch(resolution) {
      const launch_id = 'real-publication-test';
      const verified = { boundary: 'adr-014.dispatch-boundary', status: 'verified', launch_id,
        dispatch_id: resolution.dispatch_id, policy_hash: resolution.policy_hash };
      return { receipt_type: 'adr-014.application', runtime: 'claude', role: 'executor', launch_id,
        dispatch_id: resolution.dispatch_id, policy_hash: resolution.policy_hash, requested_model: resolution.requested_model,
        requested_effort: resolution.requested_effort, applied_model: resolution.model, applied_effort: resolution.effort,
        observed_model: resolution.model, observed_effort: resolution.effort, compliance: 'verified', compliance_proof: verified };
    },
  } } });
  const { receipt } = boundary.dispatch({ runtime: 'claude', role: 'executor', signals: {} }, { ticket: child });
  write(path.join(worktree, artifactApi.PR_BODY_NAME), `Ticket: ${child}\n\nPublish the real repaired head.\n`);
  write(path.join(worktree, artifactApi.EVIDENCE_NAME), 'Verification evidence\n');
  const artifact = scoped(() => artifactApi.seal({ ticket: child, role: 'executor', worktreePath: worktree, base: admittedBase?.base ?? base,
    recorder, dispatchId: receipt.dispatch_id, result: { status: 'committed', id: child, summary: 'Complete', blocking_count: 0 } }));
  const output = path.join(stateDir, dispatch, 'result.jsonl');
  const deadPid = 2147483647;
  json(path.join(stateDir, dispatch, 'record.json'), { dispatch_id: dispatch, role: 'executor', ticket: child,
    attempt: claim, pid: deadPid, graph_dir: graph, boundary_store: recorder.storeDir, result: output });
  write(output, JSON.stringify({ ...artifact, id: child, status: 'committed', dispatch_id: receipt.dispatch_id,
    boundary_store: recorder.storeDir }) + '\n');

  if (!legacy) scoped(() => {
    const predecessor = controller.reserveEffect(owner, { intentId: claim, action: 'create',
      target: bindEffectTarget({ worktree, branch, ticket: child, managedWorktree: worktree }), base: admittedBase?.oid ?? baseOid });
    assert.equal(controller.linkEffect(owner, claim).granted, true);
    controller.updateEpic(owner, checkpoint => {
      checkpoint.handoff[parent] = handoff;
      checkpoint.recovery.admission = { attempts: { [claim]: {
        kind: 'successor', attempt: claim, status: 'native', epoch: owner.epoch, worktree, repository: 'github:' + repo,
        checkout: { root, common: owner.repository, slug: repo }, ticket: child, branch: 'refs/heads/' + branch,
        head: seed, dispatch_id: dispatch, detached_pid: deadPid, dispatched: 'linked', fingerprint: predecessor.claim.fingerprint,
        plan: createHash('sha256').update(fs.readFileSync(path.join(root, plan))).digest('hex'),
        base: admittedBase ?? { base, ref: 'refs/remotes/origin/' + base, oid: baseOid,
          handoff_digest: digest(handoff), inherited: {}, proof: null },
      } } };
    });
  });
  const store = createGraphRunStore(graph);
  const state = {
    [parent]: { status: 'merged', branch: parentBranch, matched_by: 'head', ready: true, base, base_oid: baseOid,
      pr: 30, pr_branch: parentBranch, pr_binding: { number: 30, branch: parentBranch, ticket: parent, repo },
      head_sha: parentHead, merged_into: base, merge_sha: baseOid },
    [child]: { status: 'pending', branch, matched_by: null, ready: true, base, base_oid: baseOid,
      ...(diamond && { cascade_merge: [alias] }) },
    ...(diamond && { [carrier]: { status: 'pr-open', branch: carrierBranch, pr_branch: alias, pr: 31, matched_by: 'recorded',
      base, pr_base: base, head_sha: carrierHead, pr_binding: { number: 31, branch: alias, ticket: carrier, repo } } }),
  };
  const wait = require(path.join(scripts, 'wait-events.cjs'));
  const admission = require(path.join(scripts, 'epic-admission.cjs'));
  const config = require(path.join(scripts, 'pipeline-config.cjs')).loadConfig(root).config;
  const observation = { tickets: Object.fromEntries(Object.entries(state).map(([id, row]) =>
    [id, { head: row.head_sha ?? null, pr: row.pr ?? null, status: row.status, base: row.base }])),
  scheduling: { maxConcurrentAgents: config.max_concurrent_agents, admission_policy: admission.policyFingerprint(config) } };
  observation.admission = wait.candidateRevisions(null, admission.candidateDigests({ graphDir: graph, tickets, state,
    observation, ids: Object.keys(tickets) }));
  publishFixtureBoard(graph, state, observation, store);

  const preload = path.join(temp, 'preload.cjs');
  write(preload, `
require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(temp)} });
require('node:os').homedir = () => ${JSON.stringify(temp)};
const script = require('node:path').basename(process.argv[1] || '');
if (['publish-gate.cjs', 'install-shipyard-git-hook.cjs'].includes(script)) process.exit(0);
if (script === 'reviewers.cjs') process.exit(9);
`);
  const effects = path.join(temp, 'effects.log'), barrier = path.join(temp, 'barrier'), release = path.join(temp, 'release');
  write(effects, '');
  write(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const merge = args.includes('merge') && args.includes('--no-edit');
const op = args.find(arg => ['push', 'fetch', 'ls-remote'].includes(arg));
if (op) for (let i = args.indexOf(op) + 1; i < args.length; i++) {
  if (args[i] === 'origin') args[i] = ${JSON.stringify(origin)};
}
const interrupt = () => {
  const lock = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, '.git/shipyard-git.lock/owner.json'))}, 'utf8'));
  process.kill(lock.pid, 'SIGKILL');
  fs.writeFileSync(${JSON.stringify(barrier)}, String(lock.group));
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 500 && !fs.existsSync(${JSON.stringify(release)}); i++) Atomics.wait(wait, 0, 0, 20);
};
if (merge && process.env.FIXTURE_INTERRUPT === 'before') {
  interrupt();
  process.exit(1);
}
const result = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
if (merge && result.status === 0) {
  fs.appendFileSync(${JSON.stringify(effects)}, 'merge\\n');
  if (process.env.FIXTURE_INTERRUPT === 'after') interrupt();
}
if (op === 'push' && result.status === 0) {
  const [head, ref] = args.at(-1).split(':');
  if (ref !== ${JSON.stringify('refs/heads/' + branch)}) process.exit(9);
  spawnSync(${JSON.stringify(gitBin)}, ['update-ref', ${JSON.stringify('refs/remotes/origin/' + branch)}, head], { stdio: 'inherit' });
  fs.appendFileSync(${JSON.stringify(effects)}, 'push\\n');
  if (process.env.FIXTURE_LOST === 'push') process.exit(65);
}
process.exit(result.status ?? 1);
`);
  write(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const model = ${JSON.stringify(model)};
const data = JSON.parse(fs.readFileSync(model, 'utf8'));
const value = key => args[args.indexOf(key) + 1];
const endpoint = args.find(arg => arg.startsWith('repos/')) || '';
const reply = value => console.log(JSON.stringify(value));
const record = effect => {
  fs.writeFileSync(model, JSON.stringify(data));
  fs.appendFileSync(${JSON.stringify(effects)}, effect + '\\n');
  if (process.env.FIXTURE_LOST === effect) process.exit(65);
};
const history = () => process.env.FIXTURE_LARGE_HISTORY ? [{ number: 1, state: 'closed', title: 'earlier work',
  body: 'x'.repeat(17 * 1024 * 1024), head: { ref: 'earlier' }, base: { ref: 'main', repo: { full_name: 'acme/demo' } } }] : [];
if (endpoint === 'repos/acme/demo/pulls') reply(process.env.FIXTURE_UNREADABLE_PULLS ? null
  : args.includes('--slurp') ? [[...data.pulls, ...history()]] : data.pulls);
else if (endpoint === 'repos/acme/demo/pulls/77/files') reply([[{ filename: 'owned.js' }]]);
else if (endpoint === 'repos/acme/demo/issues/77/comments') reply(process.env.FIXTURE_UNREADABLE_COMMENTS ? null : [data.comments]);
else if (endpoint === 'repos/acme/demo/pulls/77/reviews') reply([data.reviews]);
else if (endpoint.startsWith('repos/acme/demo/pulls/')) reply(data.pulls.find(row => endpoint.endsWith('/' + row.number)));
else if (endpoint === 'repos/acme/demo/labels') reply([data.labels]);
else if (args[0] === 'label') {
  data.labels.push({ name: args[2] });
  fs.writeFileSync(model, JSON.stringify(data));
} else if (args[0] === 'pr' && args[1] === 'create') {
  const ref = name => ({ ref: name, sha: execFileSync(${JSON.stringify(gitBin)}, ['-C', ${JSON.stringify(origin)},
    'rev-parse', 'refs/heads/' + name], { encoding: 'utf8' }).trim(), repo: { full_name: 'acme/demo' } });
  const row = { number: 77, title: value('--title'), draft: true, state: 'open', html_url: 'https://github.com/acme/demo/pull/77',
    head: ref(value('--head')), base: ref(value('--base')), body: fs.readFileSync(value('--body-file'), 'utf8') };
  data.pulls.push(row);
  data.creates.push(row);
  record('create');
} else process.exit(8);
`);
  for (const executable of ['gh', 'git']) fs.chmodSync(path.join(bin, executable), 0o755);
  const program = `require(${JSON.stringify(path.join(scripts, 'deliver-dispatch.cjs'))}).main(process.argv.slice(2), process.stdout,
    { stateDir: process.argv[1] }).catch(error => { console.error(error.message); process.exitCode = 1; });`;
  const flags = [child, '--graph-dir', graph, ...(!legacy ? ['--claim', claim] : [])];
  const args = ['-e', program, stateDir, 'publish', ...flags, '--boundary-store', recorder.storeDir,
    '--dispatch-id', receipt.dispatch_id, '--artifact', artifact.artifact_ref, '--artifact-digest', artifact.artifact_digest];
  const launch = (argv, extra = {}) => ({ args: argv, options: { cwd: worktree, env: { ...process.env,
    PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload, SHIPYARD_EPIC_BINDING: owner ? JSON.stringify(owner) : '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra }, encoding: 'utf8', timeout: 90000 } });
  const reconcile = extra => {
    const invocation = launch(['-e', program, stateDir, 'publish-reconcile', ...flags], extra);
    if (legacy) invocation.options.cwd = root;
    return invocation;
  };
  const takeover = () => scoped(() => {
    store.transact(state => {
      const old = state.epics[epicKey(owner)].owner;
      old.expires_at = Date.now() - 1;
      old.acquired_at = old.heartbeat_at = old.expires_at - 1;
    });
    owner = createRunController({ leaseTtlMs: 120000, reconcileEpic: ({ owner }) => ({
      lease_id: owner.lease_id, epoch: owner.epoch, owner_quiescent: true, local_effects_accounted: true,
      evidence: { fixture: 'prior dispatcher exited' },
    }) }).beginEpic(scope).binding;
  });
  const settlePreUpgrade = () => scoped(() => controller.stagedEffect(scope, intent, 'legacy-publish', (claim, authority) => {
    const { pr, head, ledger } = claim.progress;
    assert.equal(ledger, true);
    authority.settle({ pr, head, ledger });
  }));
  const recovery = () => scoped(() => Object.values(require(path.join(scripts, 'run-store.cjs')).createRepositoryEffectStore()
    .read().intents).find(entry => entry.operation.action === 'legacy-publish-review'));
  const reserveReview = () => scoped(() => {
    const original = controller.readEffect(scope, intent).claim;
    const { pr, head } = original.progress;
    const reviewId = 'legacy-publish-review-' + digest([intent, pr, head, original.operation.details.base_oid]);
    controller.reserveEffect(scope, { intentId: reviewId, action: 'legacy-publish-review', head, base: original.operation.details.base_oid,
      details: { ...original.operation.details, publication: intent, pr, head },
      target: bindEffectTarget({ worktree, ticket: child, branch, pr, managedWorktree: worktree }) });
    return reviewId;
  });
  const stage = (id, action, callback) => scoped(() => controller.stagedEffect(scope, id, action, callback));
  const review = id => scoped(() => controller.readEffect(scope, id).claim);
  return { git, worktree, origin, branch, initial, baseOid, effects, barrier, release, model, takeover, reconcile, effectProcessPresent, check,
    carrierHead, settlePreUpgrade, recovery, reserveReview, review, stage, publish: extra => launch(args, extra),
    claim: () => scoped(() => controller.readEffect(scope, intent).claim) };
}

test('pre-PR fallback publishes when the full pull request history exceeds 16 MiB', t => {
  const f = prePrDispatchFixture(t, { diamond: true });
  const { spawnSync } = require('node:child_process');
  const invocation = f.publish({ FIXTURE_LARGE_HISTORY: '1' });
  const publication = spawnSync(process.execPath, invocation.args, invocation.options);
  assert.equal(publication.status, 0, publication.stderr);
});

test('protected pre-PR fallback publishes a child retaining its renamed carrier', t => {
  const f = prePrDispatchFixture(t, { diamond: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  const publication = call(f.publish());
  assert.equal(publication.status, 0, publication.stderr);
  const actual = f.git(f.worktree, 'rev-parse', 'HEAD');
  assert.equal(f.git(f.worktree, 'show', '-s', '--format=%P', actual), `${f.initial} ${f.baseOid}`);
  f.git(f.worktree, 'merge-base', '--is-ancestor', f.carrierHead, actual);
  assert.deepEqual(f.git(f.worktree, 'diff', '--name-only', f.baseOid, actual).split('\n'), ['carrier.js', 'owned.js']);
  assert.equal(f.claim().progress.repair.result.head, actual);
  assert.equal(call(f.reconcile()).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['merge', 'push', 'create']);
});

for (const interruption of ['none', 'before', 'after']) test(`protected repair publishes one draft through the real dispatcher after ${interruption}`, async t => {
  const f = prePrDispatchFixture(t);
  const { spawn, spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  const until = async predicate => {
    const end = Date.now() + 30000;
    while (!predicate()) {
      if (Date.now() >= end) throw new Error('publication barrier did not settle');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  if (interruption !== 'none') {
    const first = f.publish({ FIXTURE_INTERRUPT: interruption });
    const child = spawn(process.execPath, first.args, { ...first.options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.resume();
    const exit = new Promise(resolve => child.once('close', resolve));
    try {
      await until(() => {
        if (child.exitCode !== null && !fs.existsSync(f.barrier)) assert.fail(stderr);
        return fs.existsSync(f.barrier);
      });
      assert.equal(f.claim().progress.repair.progress.mutation_started, true);
      assert.equal(f.claim().progress.repair.result, undefined);
      assert.equal(f.git(f.worktree, 'rev-parse', 'HEAD') === f.initial, interruption === 'before');
      assert.notEqual(call(f.reconcile()).status, 0);
    } finally { fs.writeFileSync(f.release, ''); }
    assert.notEqual(await exit, 0);
    const group = Number(fs.readFileSync(f.barrier, 'utf8'));
    await until(() => !f.effectProcessPresent(-group));
    f.takeover();
  }
  if (interruption !== 'none') {
    const reconciled = call(f.reconcile());
    assert.equal(reconciled.status, 0, reconciled.stderr);
  }
  const published = call(f.publish());
  assert.equal(published.status, 0, published.stderr);
  const actual = f.git(f.worktree, 'rev-parse', 'HEAD');
  assert.equal(f.git(f.worktree, 'show', '-s', '--format=%P', actual), `${f.initial} ${f.baseOid}`);
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.branch), actual);
  const { creates } = JSON.parse(fs.readFileSync(f.model, 'utf8'));
  assert.equal(creates.length, 1);
  assert.equal(creates[0].head.sha, actual);
  assert.equal(creates[0].draft, true);
  assert.equal(f.claim().progress.repair.result.head, actual);
  assert.equal(call(f.reconcile()).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['merge', 'push', 'create']);
});

test('legacy fallback records repair and publishes through the original reservation', t => {
  const f = prePrDispatchFixture(t, { legacy: true });
  const invocation = f.publish();
  const { spawnSync } = require('node:child_process');
  const published = spawnSync(process.execPath, invocation.args, invocation.options);
  assert.equal(published.status, 0, published.stderr);
  const actual = f.git(f.worktree, 'rev-parse', 'HEAD');
  assert.equal(f.git(f.worktree, 'show', '-s', '--format=%P', actual), `${f.initial} ${f.baseOid}`);
  assert.equal(f.claim().operation.details.initial_head, f.initial);
  assert.equal(f.claim().progress.repair.result.head, actual);
  assert.equal(f.claim().settlement.evidence.head, actual);
  assert.deepEqual(f.claim().settlement.evidence, { pr: 77, head: actual, ledger: true });
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['merge', 'push', 'create']);
});

for (const [stage, observeFirst] of [['push', true], ['create', true], ['create', false]]) test(
  `legacy root publication recovers an interrupted ${stage} through ${observeFirst ? 'reconcile then publish' : 'publish'}`, t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  const interrupted = call(f.publish({ FIXTURE_LOST: stage }));
  assert.notEqual(interrupted.status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), stage === 'push' ? ['push'] : ['push', 'create']);
  const reserved = f.claim();
  assert.equal(reserved.status, 'linked');
  assert.equal(reserved.operation.details.initial_head, f.initial);
  const unavailable = call(f.publish({ FIXTURE_UNREADABLE_PULLS: '1' }));
  assert.notEqual(unavailable.status, 0);
  assert.match(unavailable.stderr, /complete repository pull request listing/);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), stage === 'push' ? ['push'] : ['push', 'create']);
  if (observeFirst) {
    const observation = call(f.reconcile());
    assert.equal(observation.status, 0, observation.stderr);
    assert.notEqual(JSON.parse(observation.stdout).stage, 'reviewer-reinit');
    assert.equal(f.claim().intent_id, reserved.intent_id);
  }
  const recovered = call(f.publish());
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).pr, 77);
  assert.equal(f.claim().intent_id, reserved.intent_id);
  assert.deepEqual(f.claim().operation, reserved.operation);
  assert.equal(f.claim().status, 'settled');
  assert.equal(f.claim().progress.ledger, true);
  assert.equal(f.claim().progress.pr, 77);
  assert.equal('reinit' in f.claim().progress, false);
  assert.deepEqual(f.claim().settlement.evidence, { pr: 77, head: f.claim().progress.head, ledger: true });
  assert.equal(call(f.publish()).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create']);
});


for (const reviewed of [true, false]) test(`legacy publication keeps a pre-upgrade settlement settled and reserves no review claim with ${reviewed ? 'existing' : 'missing'} reviewer effects`, t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  assert.notEqual(call(f.publish({ FIXTURE_LOST: 'create' })).status, 0);
  const observed = call(f.reconcile());
  assert.equal(observed.status, 0, observed.stderr);
  assert.notEqual(JSON.parse(observed.stdout).stage, 'reviewer-reinit');
  if (f.claim().status !== 'settled') f.settlePreUpgrade();
  const original = f.claim();
  if (reviewed) {
    const model = JSON.parse(fs.readFileSync(f.model, 'utf8'));
    model.comments.push({ id: 5, body: '@coderabbitai full review', created_at: '2026-01-01T00:00:00Z' });
    model.requested.push({ login: 'copilot-pull-request-reviewer[bot]' });
    fs.writeFileSync(f.model, JSON.stringify(model));
  }
  const reconciled = call(f.reconcile());
  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.equal(f.recovery(), undefined);
  const published = call(f.publish());
  assert.equal(published.status, 0, published.stderr);
  assert.equal(JSON.parse(published.stdout).intent, original.intent_id);
  assert.deepEqual(f.claim(), original);
  assert.equal(f.recovery(), undefined);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create']);
});

test('legacy publication settles an unsettled pre-upgrade review claim as retired without a reviewer call', t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  assert.notEqual(call(f.publish({ FIXTURE_LOST: 'create' })).status, 0);
  const observed = call(f.reconcile());
  assert.equal(observed.status, 0, observed.stderr);
  if (f.claim().status !== 'settled') f.settlePreUpgrade();
  const id = f.reserveReview();
  assert.notEqual(f.review(id).status, 'settled');
  const refusal = { code: 'EFFECT_HELD', message: /only a retired legacy review request/ };
  assert.throws(() => f.stage(id, 'legacy-publish-review', (_claim, authority) => authority.settle({ retired: true }, 'not_applied')), refusal);
  assert.throws(() => f.stage(id, 'legacy-publish-review', (_claim, authority) =>
    authority.settle('{"observed":false,"retired":true}', 'not_applied')), refusal);
  assert.equal(f.review(id).status === 'settled', false);
  assert.throws(() => f.stage(id, 'legacy-publish-review', (_claim, authority) =>
    authority.settle({ retired: true, observed: false }, 'applied-elsewhere')), refusal);
  assert.throws(() => f.stage(f.claim().intent_id, 'legacy-publish', (claim, authority) =>
    authority.settle(claim.settlement.evidence, 'not_applied')), refusal);
  const retired = call(f.reconcile());
  assert.equal(retired.status, 0, retired.stderr);
  assert.deepEqual(f.review(id).settlement, { disposition: 'not_applied', evidence: { retired: true, observed: false } });
  assert.equal(call(f.publish()).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create']);
});

function conflictFixture(prep) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'base-merge-extension-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'owned.txt'), 'owned');
  fs.writeFileSync(path.join(root, 'extended.txt'), 'seed\n');
  git('add', '.'); git('commit', '-qm', 'seed');
  git('branch', 'ticket/T-47-01'); git('switch', '-q', '-c', 'develop');
  fs.writeFileSync(path.join(root, 'extended.txt'), 'base edition\n'); git('commit', '-qam', 'base change');
  git('switch', '-q', 'ticket/T-47-01');
  fs.writeFileSync(path.join(root, 'extended.txt'), 'ticket edition\n'); git('commit', '-qam', 'ticket change');
  const graph = path.join(root, '.planning/graph'); fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning/config.json'), JSON.stringify({ git: { base_branch: 'develop' } }));
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: { 'T-47-01': { phase: 47, files: ['owned.txt'], branch: 'ticket/T-47-01' } } }));
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ 'T-47-01': { pr: 9 } }));
  prep(graph);
  const r = require('node:child_process').spawnSync(process.execPath,
    [script, 'T-47-01', '--worktree', root, '--base', 'develop', '--graph', graph, '--no-fetch'], { encoding: 'utf8' });
  return { root, r, text: fs.readFileSync(path.join(root, 'extended.txt'), 'utf8') };
}

test('a recorded scope extension keeps the ticket edition of a conflicting file', () => {
  const { addScopeExtension } = require('../../plugins/delivery-pipeline/scripts/graph-dir.cjs');
  const none = conflictFixture(() => {});
  const ext = conflictFixture((graph) => addScopeExtension(graph, 'T-47-01', ['extended.txt']));
  try {
    assert.equal(none.r.status, 0, none.r.stdout + none.r.stderr);
    assert.equal(none.text, 'base edition\n');
    assert.equal(ext.r.status, 1, ext.r.stdout + ext.r.stderr);
    assert.ok(fs.existsSync(path.join(ext.root, '.git', 'MERGE_HEAD')));
  } finally {
    fs.rmSync(none.root, { recursive: true, force: true }); fs.rmSync(ext.root, { recursive: true, force: true });
  }
});

test('a corrupt scope extension record refuses the merge naming the file', () => {
  const bad = conflictFixture((graph) => fs.writeFileSync(path.join(graph, 'scope-extensions.json'), '{not json'));
  try {
    assert.notEqual(bad.r.status, 0);
    assert.match(bad.r.stderr, /scope-extensions\.json/);
    assert.ok(!fs.existsSync(path.join(bad.root, '.git', 'MERGE_HEAD')));
  } finally { fs.rmSync(bad.root, { recursive: true, force: true }); }
});

const scripts = path.dirname(script);

function repairIntents(f) {
  return asRepairHost(f, () => Object.values(require(path.join(scripts, 'run-store.cjs'))
    .createRepositoryEffectStore().read().intents));
}

const baseRepairs = f => repairIntents(f).filter(item => item.operation.action === 'base-repair');
const outcomes = claims => claims.map(claim => [claim.status, claim.settlement?.disposition ?? null]);
const NOT_APPLIED = ['settled', 'not_applied'];
const lockOwner = f => path.join(f.root, '.git', 'shipyard-git.lock', 'owner.json');
const unpublished = id => 'refs/shipyard/unpublished/' + id;
const mergePending = (f, checkout) => fs.existsSync(f.git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'));

function injectingGit(f) {
  const wrapper = path.join(f.bin, 'git');
  const next = fs.existsSync(wrapper) ? path.join(f.bin, 'git-next') : f.gitBin;
  if (next !== f.gitBin) fs.renameSync(wrapper, next);
  fs.writeFileSync(wrapper, `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('fetch') && process.env.FAIL_FETCH === '1') {
  process.stderr.write('injected fetch failure\\n');
  process.exit(1);
}
if (args.includes('fetch') && process.env.KILL_RUN === '1') {
  process.kill(JSON.parse(fs.readFileSync(${JSON.stringify(lockOwner(f))})).pid, 'SIGKILL');
  process.exit(1);
}
if (args.includes('push') && process.env.FAIL_PUSH === '1') process.exit(1);
if (args.includes('commit-tree') && process.env.FAIL_KEEP === '1') process.exit(1);
const result = spawnSync(${JSON.stringify(next)}, args, { stdio: 'inherit' });
if (args.includes('fetch') && process.env.MOVE_BASE) {
  spawnSync(${JSON.stringify(f.gitBin)}, ['-C', ${JSON.stringify(path.join(f.temp, 'writer'))}, 'push', '-q', 'origin',
    process.env.MOVE_BASE], { stdio: 'ignore' });
}
process.exit(result.status ?? 1);
`, { mode: 0o755 });
}

function killedRun(f) {
  const killed = f.run(f.id, f.a, f.refs.a, [], { KILL_RUN: '1' });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const { group } = JSON.parse(fs.readFileSync(lockOwner(f)));
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 500; attempt++) {
    try { process.kill(-group, 0); } catch { break; }
    Atomics.wait(wait, 0, 0, 20);
  }
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
}

function repairModule(f, body, env = {}) {
  const code = `const repair = require(${JSON.stringify(script)});
(async () => { ${body} })().then(value => process.stdout.write(JSON.stringify(value ?? null)),
  error => { console.error(error.message); process.exitCode = 1; });`;
  return require('node:child_process').spawnSync(process.execPath, ['-e', code],
    { cwd: f.root, env: { ...f.env, ...env }, encoding: 'utf8', timeout: 60000 });
}

function moduleResult(f, body, env) {
  const done = repairModule(f, body, env);
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout);
}

const settleCall = (f, name, id) => `return repair.${name}(${JSON.stringify({ graphDir: f.graph, id })});`;

function publishDutyBoard(f) {
  const wait = require(path.join(scripts, 'wait-events.cjs'));
  const admission = require(path.join(scripts, 'epic-admission.cjs'));
  const { createGraphRunStore } = require(path.join(scripts, 'run-store.cjs'));
  const { dependencyDigest } = require(path.join(scripts, 'front.cjs'));
  const { projectPhaseDependencies } = require(path.join(scripts, 'phase-dependencies.cjs'));
  const config = require(path.join(scripts, 'pipeline-config.cjs')).loadConfig(f.root).config;
  asRepairHost(f, () => {
    const store = createGraphRunStore(f.graph);
    const declared = JSON.parse(fs.readFileSync(path.join(f.graph, 'tickets.json'))).tickets;
    const tickets = projectPhaseDependencies(declared,
      new Set(Object.values(store.read().epics).filter(epic => epic.mode === 'active'))).tickets;
    const state = JSON.parse(fs.readFileSync(path.join(f.graph, 'delivery-state.json')));
    Object.assign(state[f.idB], { head_sha: f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branchB),
      checks: { failing: 1 }, dependency_mode: 'independent', dependency_epoch: f.protectedOwner.epoch,
      dependency_digest: dependencyDigest(tickets[f.idB]) });
    const observation = { tickets: Object.fromEntries(Object.entries(state).map(([id, row]) =>
      [id, { status: row.status, pr: row.pr ?? null, head: row.head_sha ?? null }])),
    scheduling: { maxConcurrentAgents: config.max_concurrent_agents, admission_policy: admission.policyFingerprint(config) } };
    observation.admission = wait.candidateRevisions(null, admission.candidateDigests({
      graphDir: f.graph, tickets, state, observation, ids: [f.idB] }));
    const board = JSON.stringify(state), front = JSON.stringify({ actionable: {}, waiting: {} });
    const now = new Date().toISOString();
    const previous = store.read().publication_head;
    fs.writeFileSync(path.join(f.graph, 'delivery-state.json'), board);
    fs.writeFileSync(path.join(f.graph, 'delivery-front.json'), front);
    fs.writeFileSync(path.join(f.graph, 'delivery-state-meta.json'), JSON.stringify({ schema_version: 1, generation: 2,
      observation_generation: 2, generated_at: now, observed_at: now,
      generation_identity: require('node:crypto').randomUUID(), previous_generation_identity: null,
      observation_projection: observation,
      binding: { schema_version: 1, observation_generation: 2, state_digest: wait.digest(board),
        front_digest: wait.digest(front), observation_digest: wait.digest(observation) } }));
    assert.equal(store.compareAndSetPublicationHead(previous, wait.publicationHead(f.graph)), true);
  });
}

function admittedDuty(f) {
  publishDutyBoard(f);
  const env = { SHIPYARD_EPIC_BINDING: JSON.stringify(f.protectedOwner) };
  const { duty } = asRepairHost(f, () => require(path.join(scripts, 'epic-admission.cjs'))
    .guardAdmit({ graphDir: f.graph, ticket: f.idB, action: 'ci-fix' }, { env: { ...f.env, ...env } }));
  return { duty, env };
}

function epicRecord(f, change) {
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  return asRepairHost(f, () => {
    const controller = createRunController();
    if (change) controller.updateEpic(controller.attachEpic(f.graph, f.protectedOwner), change);
    return controller.readEpic(bindEpic({ graphDir: f.graph, phase: 56 }));
  });
}

function dutyState(f, duty) {
  const entry = epicRecord(f).checkpoint.recovery.admission.attempts[duty];
  const claim = repairIntents(f).find(item => item.intent_id === duty);
  return [entry.status, claim.status, claim.settlement?.disposition ?? null];
}

const SETTLED_DUTY = ['settled', 'settled', 'not_applied'];

test('claim-settle: a failed base fetch settles the claim and the next run merges and publishes', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const failed = f.run(f.id, f.a, f.refs.a, [], { FAIL_FETCH: '1' });
  assert.equal(failed.status, 2, failed.stderr);
  assert.match(failed.stderr, /^base-merge: git fetch failed/m);
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED]);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const published = f.run(f.id, f.a, f.refs.a, [], {}, 'publish');
  assert.equal(published.status, 0, published.stderr);
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branch), JSON.parse(merged.stdout).head);
});

test('claim-settle: identical inputs reserve a new claim after each settlement', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(f.run(f.id, f.a, f.refs.a, [], { FAIL_FETCH: '1' }).status, 2);
  }
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const claims = baseRepairs(f);
  assert.deepEqual(outcomes(claims), [NOT_APPLIED, NOT_APPLIED, ['linked', null]]);
  assert.equal(new Set(claims.map(claim => claim.intent_id)).size, 3);
  for (const claim of claims) assert.match(claim.intent_id, /^base-repair-[0-9a-f]{64}$/);
  assert.equal(JSON.parse(merged.stdout).effect, claims[2].intent_id);
});

test('claim-settle: a base that moves after the reservation settles the claim and the next run uses the new tip', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const writer = path.join(f.temp, 'writer');
  f.git(writer, 'switch', '-q', f.refs.a);
  fs.writeFileSync(path.join(writer, 'base-late.txt'), 'late update\n');
  f.git(writer, 'add', 'base-late.txt');
  f.git(writer, 'commit', '-qm', 'late base');
  const tip = f.git(writer, 'rev-parse', 'HEAD');
  const refused = f.run(f.id, f.a, f.refs.a, [], { MOVE_BASE: `${tip}:refs/heads/${f.refs.a}` });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /^base-merge: the remote base moved before repair/m);
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED]);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(f.git(f.a, 'show', '-s', '--format=%P', 'HEAD'), `${f.initial} ${tip}`);
});

test('claim-settle: a failed fetch under a never-dispatched duty settles the claim and the admission entry', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const { duty, env } = admittedDuty(f);
  assert.notEqual(f.run(f.id, f.a, f.refs.a, ['--duty', duty], env).status, 0);
  assert.deepEqual(dutyState(f, duty), ['registered', 'linked', null]);
  const failed = f.run(f.idB, f.b, f.refs.b, ['--duty', duty], { ...env, FAIL_FETCH: '1' });
  assert.equal(failed.status, 2, failed.stderr);
  assert.match(failed.stderr, /^base-merge: git fetch failed/m);
  assert.deepEqual(dutyState(f, duty), SETTLED_DUTY);
});

test('claim-settle: a trailing report is judged like any other and probe refusals keep the claim', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  f.advance(f.refs.a, 'base-newer.txt');
  fs.appendFileSync(path.join(f.a, 'owned.txt'), 'local edit\n');
  const dirty = f.run(f.id, f.a, f.refs.a);
  assert.equal(dirty.status, 2, dirty.stderr);
  assert.match(dirty.stderr, /uncommitted changes to tracked files/);
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  const probe = f.run(f.id, f.a, f.refs.a, [], {}, 'reconcile');
  assert.match(probe.stderr, /requires a durable repair result/);
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  f.git(f.a, 'checkout', '-q', '--', 'owned.txt');
  const failed = f.run(f.id, f.a, f.refs.a, [], { FAIL_FETCH: '1' });
  assert.equal(failed.status, 2, failed.stderr);
  assert.match(failed.stderr, /^base-merge: git fetch failed/m);
  assert.ok(baseRepairs(f).every(claim => claim.settlement?.disposition === 'not_applied'));
});

for (const moved of [false, true]) test(`older-claim: a killed run is settled before the next merge reserves${
  moved ? ', also after the base moved' : ''}`, t => {
  const f = linkedRepair(t);
  injectingGit(f);
  killedRun(f);
  const tip = moved ? f.advance(f.refs.a, 'base-newer.txt') : f.advancedA;
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(f.git(f.a, 'show', '-s', '--format=%P', 'HEAD'), `${f.initial} ${tip}`);
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED, ['linked', null]]);
});

test('older-claim: reconcile with a repair that did not apply settles the claim', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  killedRun(f);
  const reconciled = f.run(f.id, f.a, f.refs.a, [], {}, 'reconcile');
  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.equal(JSON.parse(reconciled.stdout).disposition, 'not_applied');
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED]);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
});

function reservedCascade(f) {
  const { bindEffectTarget, createRunController, digest } = require(path.join(scripts, 'run-controller.cjs'));
  const { repositoryAndRoot } = require(path.join(scripts, 'epic-admission.cjs'));
  return asRepairHost(f, () => {
    const controller = createRunController();
    const owner = controller.attachEpic(f.graph, f.protectedOwner);
    controller.updateEpic(owner, checkpoint => {
      checkpoint.handoff['T-56-00'] = { status: 'verified', outcome: 'external', repository: f.slug, epic: f.refs.b,
        intentId: 'parent-merge', parent: { ticket: 'T-56-00', number: 30, branch: 'ticket/T-56-00-parent', headOid: f.seed },
        landingOid: f.advancedB, target: f.refs.b, targetOid: f.advancedB, targetRef: 'refs/remotes/origin/' + f.refs.b,
        children: { [f.idB]: { status: 'verified', number: 15, branch: f.refs.branchB, headOid: f.seed,
          observedBase: f.refs.b, intentId: 'child-retarget' } }, childBases: { [f.idB]: f.refs.b } };
    });
    const repository = repositoryAndRoot(f.b, f.env);
    const selector = 'base-repair-' + digest([f.idB, repository.repository, f.b, 15, f.refs.branchB, f.seed,
      f.refs.b, f.advancedB]);
    controller.reserveEffect(owner, { intentId: selector, action: 'base-repair', head: f.seed, base: f.advancedB,
      target: bindEffectTarget({ worktree: f.b, ticket: f.idB, branch: f.refs.branchB, canonicalBranch: f.refs.branchB,
        pr: 15, managedWorktree: f.b, relatedBranches: [f.refs.b] }),
      details: { ticket: f.idB, repo: f.slug, common: repository.common, worktree: f.b, branch: f.refs.branchB, pr: 15,
        base: f.refs.b, parent: 'T-56-00' } });
    return selector;
  });
}

test('older-claim: a reserved, unlinked cascade claim is settled and no longer requires reconciliation', t => {
  const f = linkedRepair(t, { hosted: true, cascade: true });
  const selector = reservedCascade(f);
  assert.deepEqual(outcomes(baseRepairs(f)), [['reserved', null]]);
  const env = { SHIPYARD_EPIC_BINDING: JSON.stringify(f.protectedOwner) };
  const reconciled = f.run(f.idB, f.b, f.refs.b, ['--parent', 'T-56-00'], env, 'reconcile');
  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.equal(JSON.parse(reconciled.stdout).effect, selector);
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED]);
  const merged = f.run(f.idB, f.b, f.refs.b, ['--parent', 'T-56-00'], env);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(f.git(f.b, 'rev-parse', 'HEAD'), f.advancedB);
});

test('older-claim: a claim after a lost push result stays outstanding', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const lost = f.run(f.id, f.a, f.refs.a, [], { FAIL_PUSH: '1' }, 'publish');
  assert.match(lost.stderr, /uncertain result/);
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branch), f.initial);
  f.advance(f.refs.a, 'base-newer.txt');
  assert.notEqual(f.run(f.id, f.a, f.refs.a).status, 0);
  const [claim] = baseRepairs(f);
  for (const name of ['settleIdleRepair', 'settleUnpublishedRepair']) {
    assert.equal(moduleResult(f, settleCall(f, name, claim.intent_id)).settled, false);
  }
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), JSON.parse(merged.stdout).head);
});

test('older-claim: a claim whose origin head differs stays outstanding', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  killedRun(f);
  f.git(f.origin, 'update-ref', 'refs/heads/' + f.refs.branch, f.seed);
  f.advance(f.refs.a, 'base-newer.txt');
  assert.notEqual(f.run(f.id, f.a, f.refs.a).status, 0);
  const [claim] = baseRepairs(f);
  for (const name of ['settleIdleRepair', 'settleUnpublishedRepair']) {
    assert.equal(moduleResult(f, settleCall(f, name, claim.intent_id)).settled, false);
  }
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
});

test('older-claim: a local commit that is not the repair merge stays on the branch while its claim is settled', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  killedRun(f);
  fs.writeFileSync(path.join(f.a, 'owned.txt'), 'local work\n');
  f.git(f.a, 'commit', '-qam', 'local work');
  const local = f.git(f.a, 'rev-parse', 'HEAD');
  f.advance(f.refs.a, 'base-newer.txt');
  const refused = f.run(f.id, f.a, f.refs.a);
  assert.match(refused.stderr, /no verified merge reservation/);
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED]);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), local);
  assert.equal(f.git(f.root, 'for-each-ref', 'refs/shipyard/unpublished'), '');
});

function conflictedRepair(f) {
  const tip = f.advance(f.refs.a, 'owned.txt');
  const conflict = f.run(f.id, f.a, f.refs.a);
  assert.equal(conflict.status, 1, conflict.stderr);
  fs.writeFileSync(path.join(f.a, 'owned.txt'), 'resolved edit\n');
  return { tip, id: baseRepairs(f)[0].intent_id };
}

test('older-claim: a merge in progress of a claim that cannot authorize moves to its unpublished ref', t => {
  const f = linkedRepair(t);
  const { tip, id } = conflictedRepair(f);
  assert.equal(moduleResult(f, settleCall(f, 'settleUnpublishedRepair', id)).settled, false);
  assert.ok(mergePending(f, f.a));
  f.advance(f.refs.a, 'base-newer.txt');
  const moved = repairModule(f, settleCall(f, 'settleUnpublishedRepair', id));
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(JSON.parse(moved.stdout).settled, true);
  assert.ok(moved.stderr.includes(unpublished(id)), moved.stderr);
  assert.ok(!mergePending(f, f.a));
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(f.git(f.a, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(f.git(f.a, 'show', unpublished(id) + ':owned.txt'), 'resolved edit');
  assert.equal(f.git(f.a, 'show', '-s', '--format=%P', unpublished(id)), `${f.initial} ${tip}`);
  const [claim] = baseRepairs(f);
  assert.deepEqual(outcomes([claim]), [NOT_APPLIED]);
  assert.equal(claim.settlement.evidence.unpublished, unpublished(id));
});

test('older-claim: an unpublished merge commit is kept until its claim cannot authorize, then moves aside', t => {
  const f = linkedRepair(t);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const head = JSON.parse(merged.stdout).head;
  const again = f.run(f.id, f.a, f.refs.a);
  assert.match(again.stderr, /must be reconciled before merging again/);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  const [{ intent_id: id }] = baseRepairs(f);
  const tip = f.advance(f.refs.a, 'base-newer.txt');
  const next = f.run(f.id, f.a, f.refs.a);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(f.git(f.a, 'show', '-s', '--format=%P', 'HEAD'), `${f.initial} ${tip}`);
  assert.equal(f.git(f.a, 'rev-parse', unpublished(id)), head);
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED, ['linked', null]]);
});

test('older-claim: settleIdleRepair settles a claim with nothing to keep without any Git write', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  killedRun(f);
  const [{ intent_id: id }] = baseRepairs(f);
  const owner = fs.readFileSync(lockOwner(f), 'utf8');
  fs.writeFileSync(lockOwner(f), JSON.stringify({ ...JSON.parse(owner), pid: process.pid }));
  assert.equal(moduleResult(f, settleCall(f, 'settleIdleRepair', id)).settled, false);
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  const child = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  fs.writeFileSync(lockOwner(f), JSON.stringify({ ...JSON.parse(owner), group: child.pid }));
  assert.equal(moduleResult(f, settleCall(f, 'settleIdleRepair', id)).settled, false);
  fs.writeFileSync(lockOwner(f), owner);
  const latch = path.join(f.root, '.git', 'shipyard-git.control.owner-v1');
  fs.writeFileSync(latch, 'busy');
  assert.equal(moduleResult(f, settleCall(f, 'settleIdleRepair', id)).settled, false);
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  fs.rmSync(latch);
  fs.writeFileSync(f.trace, '');
  const outcome = moduleResult(f, `const result = repair.settleIdleRepair(${JSON.stringify({ graphDir: f.graph, id })});
    return { synchronous: typeof result.then !== 'function', settled: result.settled };`);
  assert.deepEqual(outcome, { synchronous: true, settled: true });
  const commands = fs.readFileSync(f.trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.event === 'cmd_name').map(row => row.name);
  assert.ok(commands.includes('ls-remote'));
  for (const name of ['add', 'write-tree', 'commit-tree', 'update-ref', 'reset', 'commit', 'merge', 'fetch', 'push']) {
    assert.ok(!commands.includes(name), name);
  }
  assert.deepEqual(outcomes(baseRepairs(f)), [NOT_APPLIED]);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
});

test('older-claim: settleIdleRepair leaves a claim and its files while a merge is in progress', t => {
  const f = linkedRepair(t);
  const { id } = conflictedRepair(f);
  f.advance(f.refs.a, 'base-newer.txt');
  assert.equal(moduleResult(f, settleCall(f, 'settleIdleRepair', id)).settled, false);
  assert.ok(mergePending(f, f.a));
  assert.equal(fs.readFileSync(path.join(f.a, 'owned.txt'), 'utf8'), 'resolved edit\n');
  assert.equal(f.git(f.root, 'for-each-ref', 'refs/shipyard/unpublished'), '');
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
});

function claimDuty(f, env, input) {
  const admissionScript = path.join(scripts, 'epic-admission.cjs');
  return repairModule(f, `const admission = require(${JSON.stringify(admissionScript)});
    let admitted = 0;
    const result = await repair.claimRepairDuty(${JSON.stringify({ graphDir: f.graph, ticket: f.idB, action: 'base-merge', ...input })},
      () => { admitted++; return admission.guardAdmit(${JSON.stringify({ graphDir: f.graph, ticket: f.idB, action: 'ci-fix' })}); });
    return { duty: result.duty, admitted };`, env);
}

function claimedDuty(f, env, input) {
  const done = claimDuty(f, env, input);
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout);
}

function repairsAndPublishes(f, duty, env) {
  for (const stage of ['merge', 'publish']) {
    const done = f.run(f.idB, f.b, f.refs.b, ['--duty', duty], env, stage);
    assert.equal(done.status, 0, done.stderr);
  }
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branchB), f.git(f.b, 'rev-parse', 'HEAD'));
}

test('duty-reuse: a registered duty without a recorded process is returned and its merge publishes', t => {
  const f = linkedRepair(t);
  const { duty, env } = admittedDuty(f);
  assert.deepEqual(claimedDuty(f, env), { duty, admitted: 0 });
  repairsAndPublishes(f, duty, env);
});

test('duty-reuse: after a refusal settled the duty the next call admits a new one', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const { duty, env } = admittedDuty(f);
  assert.equal(f.run(f.idB, f.b, f.refs.b, ['--duty', duty], { ...env, FAIL_FETCH: '1' }).status, 2);
  const next = claimedDuty(f, env);
  assert.equal(next.admitted, 1);
  assert.notEqual(next.duty, duty);
  repairsAndPublishes(f, next.duty, env);
});

test('duty-reuse: a kept merge stays while its base is unchanged and moves aside when the base moves', t => {
  const f = linkedRepair(t);
  fs.writeFileSync(path.join(f.b, 'owned.txt'), 'member version\n');
  f.git(f.b, 'commit', '-qam', 'member change');
  f.git(f.b, 'push', '-q', 'origin', f.refs.branchB);
  const head = f.git(f.b, 'rev-parse', 'HEAD');
  const tip = f.advance(f.refs.b, 'owned.txt');
  const { duty, env } = admittedDuty(f);
  const conflict = f.run(f.idB, f.b, f.refs.b, ['--duty', duty], env);
  assert.equal(conflict.status, 1, conflict.stderr);
  fs.writeFileSync(path.join(f.b, 'owned.txt'), 'resolved edit\n');
  assert.deepEqual(claimedDuty(f, env), { duty, admitted: 0 });
  assert.ok(mergePending(f, f.b));
  f.advance(f.refs.b, 'base-moved.txt');
  const moved = claimDuty(f, env);
  assert.equal(moved.status, 0, moved.stderr);
  assert.ok(moved.stderr.includes(unpublished(duty)), moved.stderr);
  const next = JSON.parse(moved.stdout);
  assert.equal(next.admitted, 1);
  assert.equal(epicRecord(f).checkpoint.recovery.unpublished_repairs[duty], unpublished(duty));
  assert.notEqual(next.duty, duty);
  assert.ok(!mergePending(f, f.b));
  assert.equal(f.git(f.b, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(f.b, 'show', unpublished(duty) + ':owned.txt'), 'resolved edit');
  assert.equal(f.git(f.b, 'show', '-s', '--format=%P', unpublished(duty)), `${head} ${tip}`);
  assert.deepEqual(dutyState(f, duty), SETTLED_DUTY);
});

test('duty-reuse: a live recorded process refuses and a settled supplied duty counts as not supplied', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const { duty, env } = admittedDuty(f);
  const recorded = pid => epicRecord(f, checkpoint => {
    checkpoint.recovery.sentinel_actions = { [duty]: { pid, epoch: f.protectedOwner.epoch } };
  });
  recorded(process.pid);
  const running = claimDuty(f, env);
  assert.notEqual(running.status, 0);
  assert.match(running.stderr, /still running/);
  recorded(2147483646);
  assert.deepEqual(claimedDuty(f, env), { duty, admitted: 0 });
  assert.equal(f.run(f.idB, f.b, f.refs.b, ['--duty', duty], { ...env, FAIL_FETCH: '1' }).status, 2);
  assert.deepEqual(claimedDuty(f, env, { duty, action: 'push' }), { duty, admitted: 0 });
  const next = claimedDuty(f, env, { duty });
  assert.equal(next.admitted, 1);
  assert.notEqual(next.duty, duty);
});

test('older-claim: a claim settled as unable to authorize reconciles as not applied and repairs again', t => {
  const f = linkedRepair(t);
  const merged = f.run(f.id, f.a, f.refs.a);
  assert.equal(merged.status, 0, merged.stderr);
  const [{ intent_id: id }] = baseRepairs(f);
  const call = input => moduleResult(f,
    `return repair.settleUnpublishedRepair(${JSON.stringify({ graphDir: f.graph, id, unable: true, ...input })});`);
  const observed = call({ observe: true });
  assert.equal(observed.settled, false);
  assert.equal(observed.observation.disposition, 'not_applied');
  assert.equal(observed.observation.evidence.unpublished, unpublished(id));
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(f.git(f.a, 'rev-parse', unpublished(id)), JSON.parse(merged.stdout).head);
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  assert.equal(call({}).settled, true);
  const reconciled = f.run(f.id, f.a, f.refs.a, [], {}, 'reconcile');
  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.equal(JSON.parse(reconciled.stdout).disposition, 'not_applied');
  for (const stage of ['merge', 'publish']) {
    const done = f.run(f.id, f.a, f.refs.a, [], {}, stage);
    assert.equal(done.status, 0, done.stderr);
  }
});

test('older-claim: a failed save of unpublished work leaves the conflict index as it was', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  const { id } = conflictedRepair(f);
  f.advance(f.refs.a, 'base-newer.txt');
  const stages = f.git(f.a, 'ls-files', '--stage');
  assert.notEqual(f.git(f.a, 'ls-files', '--unmerged'), '');
  const failed = repairModule(f, settleCall(f, 'settleUnpublishedRepair', id), { FAIL_KEEP: '1' });
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.match(failed.stderr, /could not keep the unpublished repair/);
  assert.equal(f.git(f.a, 'ls-files', '--stage'), stages);
  assert.equal(fs.readFileSync(path.join(f.a, 'owned.txt'), 'utf8'), 'resolved edit\n');
  assert.deepEqual(outcomes(baseRepairs(f)), [['linked', null]]);
  assert.equal(moduleResult(f, settleCall(f, 'settleUnpublishedRepair', id)).settled, true);
  assert.equal(f.git(f.a, 'show', unpublished(id) + ':owned.txt'), 'resolved edit');
});

test('older-claim: a settlement after an interrupted move-aside names the ref that already exists', t => {
  const f = linkedRepair(t);
  injectingGit(f);
  killedRun(f);
  const [{ intent_id: id }] = baseRepairs(f);
  f.git(f.a, 'update-ref', unpublished(id), f.initial);
  const settled = repairModule(f, settleCall(f, 'settleIdleRepair', id));
  assert.equal(settled.status, 0, settled.stderr);
  assert.ok(settled.stderr.includes(unpublished(id)), settled.stderr);
  assert.equal(baseRepairs(f)[0].settlement.evidence.unpublished, unpublished(id));
});

function takeover(f) {
  const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { createGraphRunStore, epicKey } = require(path.join(scripts, 'run-store.cjs'));
  return asRepairHost(f, () => {
    createGraphRunStore(f.graph).transact(state => {
      const owner = state.epics[epicKey(f.protectedOwner)].owner;
      owner.expires_at = Date.now() - 1;
      owner.acquired_at = owner.heartbeat_at = owner.expires_at - 1;
    });
    return createRunController({ reconcileEpic: ({ owner }) => ({ lease_id: owner.lease_id, epoch: owner.epoch,
      owner_quiescent: true, local_effects_accounted: true, evidence: { fixture: 'prior dispatcher exited' } }),
    }).beginEpic(bindEpic({ graphDir: f.graph, phase: 56 })).binding;
  });
}

function failingPullRead(f) {
  const stub = path.join(f.bin, 'gh');
  fs.renameSync(stub, path.join(f.bin, 'gh-next'));
  fs.writeFileSync(stub, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAIL_PULL_READ && args.includes('repos/${f.slug}/pulls/15')) {
  const count = ${JSON.stringify(path.join(f.temp, 'pull-reads'))};
  fs.appendFileSync(count, '.');
  if (fs.statSync(count).size === Number(process.env.FAIL_PULL_READ)) process.exit(1);
}
const result = require('node:child_process').spawnSync(${JSON.stringify(path.join(f.bin, 'gh-next'))}, args,
  { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
}

test('claim-settle: a passing refusal in a new epoch keeps the repair that reconcile can still adopt', t => {
  const f = linkedRepair(t, { ownedB: true });
  failingPullRead(f);
  const { duty, env } = admittedDuty(f);
  const merged = f.run(f.idB, f.b, f.refs.b, ['--duty', duty], env);
  assert.equal(merged.status, 0, merged.stderr);
  const head = JSON.parse(merged.stdout).head;
  const next = { SHIPYARD_EPIC_BINDING: JSON.stringify(takeover(f)) };
  const refused = f.run(f.idB, f.b, f.refs.b, ['--duty', duty], { ...next, FAIL_PULL_READ: '2' }, 'reconcile');
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /GitHub evidence unavailable/);
  assert.equal(f.git(f.b, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(f.root, 'for-each-ref', 'refs/shipyard/unpublished'), '');
  assert.equal(repairIntents(f).find(item => item.intent_id === duty).status, 'linked');
  repairsAndPublishesAfter(f, duty, next);
});

function repairsAndPublishesAfter(f, duty, env) {
  for (const stage of ['reconcile', 'publish']) {
    const done = f.run(f.idB, f.b, f.refs.b, ['--duty', duty], env, stage);
    assert.equal(done.status, 0, done.stderr);
  }
  assert.equal(f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branchB), f.git(f.b, 'rev-parse', 'HEAD'));
}

const CHECK_PLAN = '.planning/phases/55-verify/55-01-PLAN.md';

function checkScript(dir, gitBin, lock) {
  const log = path.join(dir, 'verify.jsonl'), mode = path.join(dir, 'verify-mode'), file = path.join(dir, 'check.cjs');
  fs.writeFileSync(file, `const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const git = (...args) => execFileSync(${JSON.stringify(gitBin)}, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ head: git('rev-parse', 'HEAD'), locked: fs.existsSync(${JSON.stringify(lock)}) }) + '\\n');
const mode = fs.existsSync(${JSON.stringify(mode)}) ? fs.readFileSync(${JSON.stringify(mode)}, 'utf8') : '';
if (mode === 'fail') {
  console.log('password=hunter2-not-for-output');
  console.error('verification broke');
  process.exit(1);
}
if (mode) git(...JSON.parse(mode));
`);
  return {
    argv: ['node', file],
    runs: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    set: value => fs.writeFileSync(mode, typeof value === 'string' ? value : JSON.stringify(value)),
    clear: () => fs.rmSync(mode, { force: true }),
  };
}

function writeCheckPlan(root, argv) {
  fs.mkdirSync(path.dirname(path.join(root, CHECK_PLAN)), { recursive: true });
  fs.writeFileSync(path.join(root, CHECK_PLAN), `## Verification commands\n\n- \`${argv.join(' ')}\`\n`);
  fs.writeFileSync(path.join(root, '.planning/config.json'), JSON.stringify({ delivery_pipeline: {
    verification_commands: { default: [{ argv, profile: 'host' }] } } }));
}

function verifying(t, options) {
  const f = linkedRepair(t, options);
  const check = checkScript(f.temp, f.gitBin, lockOwner(f));
  writeCheckPlan(f.root, check.argv);
  const file = path.join(f.graph, 'tickets.json');
  const graph = JSON.parse(fs.readFileSync(file));
  for (const id of [f.id, f.idB]) graph.tickets[id].plan = CHECK_PLAN;
  fs.writeFileSync(file, JSON.stringify(graph));
  const home = path.join(f.temp, 'home.cjs');
  fs.writeFileSync(home, `require('node:os').homedir = () => ${JSON.stringify(f.temp)};`);
  const step = (stage, env = {}) => f.run(f.id, f.a, f.refs.a, [],
    { NODE_OPTIONS: `${f.env.NODE_OPTIONS} --require=${home}`, ...env }, stage);
  const claim = () => baseRepairs(f)[0];
  const receiptFile = () => path.resolve(f.a, f.git(f.a, 'rev-parse', '--git-path', `shipyard-${claim().intent_id}.json`));
  const receipt = () => JSON.parse(fs.readFileSync(receiptFile(), 'utf8'));
  const amend = change => {
    const next = receipt();
    change(next);
    fs.writeFileSync(receiptFile(), JSON.stringify(next));
  };
  const remoteHead = () => f.git(f.origin, 'rev-parse', 'refs/heads/' + f.refs.branch);
  const headOf = () => f.git(f.a, 'rev-parse', 'HEAD');
  const treeOf = commit => f.git(f.a, 'rev-parse', commit + '^{tree}');
  return { f, check, step, claim, receipt, amend, remoteHead, headOf, treeOf };
}

function passed(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function hostEvidence(f) {
  const stateRoot = path.join(f.temp, '.local', 'state', 'shipyard', 'delivery-effects');
  return { stateRoot, ...require(path.join(scripts, 'host-verification.cjs')) };
}

test('verification: a merge that takes an undeclared path runs the PLAN on the merged commit and publishes only then', t => {
  const v = verifying(t, { conflict: true });
  const merged = passed(v.step('merge'));
  assert.equal(merged.result, 'resolved mechanically');
  assert.deepEqual(v.check.runs(), [{ head: merged.head, locked: false }]);
  assert.equal(v.remoteHead(), v.f.initial);
  const { verification_evidence: evidence, merged_tree: tree } = v.receipt();
  assert.match(evidence, /^[0-9a-f]{64}$/);
  assert.equal(tree, v.treeOf(merged.head));
  passed(v.step('publish'));
  assert.equal(v.check.runs().length, 1);
  assert.equal(v.remoteHead(), merged.head);
  const { settlement } = v.claim();
  assert.equal(settlement.disposition, 'applied');
  assert.equal(settlement.evidence.verification_evidence, evidence);
  assert.equal(settlement.evidence.merged_tree, tree);
});

test('verification: the journal copies the evidence of a verified merge from its settled claim', t => {
  const v = verifying(t, { conflict: true });
  const merged = passed(v.step('merge'));
  const published = passed(v.step('publish'));
  const journal = extra => require('node:child_process').spawnSync(process.execPath, [path.join(scripts, 'log-event.cjs'),
    'base_merge', `ticket=${v.f.id}`, 'pr=14', `base=${v.f.refs.a}`, `head=${merged.head}`, `repo=${v.f.slug}`, ...extra,
    '--graph', v.f.graph, '--effect', published.effect], { cwd: v.f.a, env: v.f.env, encoding: 'utf8', timeout: 60000 });
  const supplied = journal([`merged_tree=${v.treeOf(merged.head)}`]);
  assert.notEqual(supplied.status, 0);
  assert.match(supplied.stderr, /from the settled claim, not from the caller/);
  assert.deepEqual(journaled(v.f.graph), []);
  const logged = journal([]);
  assert.equal(logged.status, 0, logged.stderr);
  const { evidence } = v.claim().settlement;
  assert.deepEqual(journaled(v.f.graph).map(row => [row.verification_evidence, row.merged_tree]),
    [[evidence.verification_evidence, v.treeOf(merged.head)]]);
});

test('verification: a failing command keeps the local merge, pushes nothing and prints redacted output', t => {
  const v = verifying(t, { conflict: true });
  v.check.set('fail');
  const refused = v.step('merge');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /check\.cjs: failed/);
  assert.match(refused.stderr, /verification broke/);
  assert.doesNotMatch(refused.stdout + refused.stderr, /hunter2/);
  assert.equal(refused.stdout, '');
  const local = v.headOf();
  assert.notEqual(local, v.f.initial);
  assert.equal(v.remoteHead(), v.f.initial);
  assert.deepEqual(outcomes(baseRepairs(v.f)), [['linked', null]]);
  assert.equal(v.receipt().result, undefined);
  assert.equal(v.receipt().verification_evidence, undefined);
  assert.notEqual(v.step('publish').status, 0);
  assert.notEqual(v.step('reconcile').status, 0);
  assert.equal(v.remoteHead(), v.f.initial);
  assert.equal(v.headOf(), local);
  v.check.clear();
  passed(v.step('reconcile'));
  passed(v.step('publish'));
  assert.equal(v.remoteHead(), local);
  assert.equal(v.check.runs().length, 3);
});

test('verification: a clean merge onto the published head runs no command', t => {
  const v = verifying(t);
  v.check.set('fail');
  const merged = passed(v.step('merge'));
  assert.equal(merged.result, 'merged cleanly');
  passed(v.step('publish'));
  assert.deepEqual(v.check.runs(), []);
  assert.equal(v.remoteHead(), merged.head);
  assert.equal(v.receipt().verification_evidence, undefined);
  assert.equal(v.claim().settlement.evidence.merged_tree, undefined);
});

for (const [name, arrange] of [
  ['the head', v => ['-C', v.f.a, 'commit', '-q', '--allow-empty', '-m', 'moved during verification']],
  ['the tracking ref', v => ['-C', v.f.a, 'update-ref', 'refs/remotes/origin/' + v.f.refs.a, v.f.seed]],
  ['the remote base', v => {
    const writer = path.join(v.f.temp, 'writer');
    v.f.git(writer, 'switch', '-q', v.f.refs.a);
    v.f.git(writer, 'commit', '-q', '--allow-empty', '-m', 'later base');
    return ['-C', writer, 'push', '-q', 'origin', v.f.refs.a];
  }],
  ['the live head', v => ['-C', v.f.a, 'push', '-q', '--force', v.f.origin, `${v.f.seed}:refs/heads/${v.f.refs.branch}`]],
]) test(`verification: a move of ${name} during the command records and pushes nothing`, t => {
  const v = verifying(t, { conflict: true });
  v.check.set(arrange(v));
  const refused = v.step('merge');
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.equal(refused.stdout, '');
  assert.equal(v.check.runs().length, 1);
  assert.equal(v.receipt().result, undefined);
  assert.equal(v.receipt().verification_evidence, undefined);
  assert.equal(v.remoteHead(), name === 'the live head' ? v.f.seed : v.f.initial);
});

test('verification: a forged or foreign digest in the receipt does not count', t => {
  const v = verifying(t, { conflict: true });
  const merged = passed(v.step('merge'));
  const genuine = v.receipt().verification_evidence;
  const { stateRoot, readEvidence, evidence } = hostEvidence(v.f);
  const record = readEvidence(path.join(stateRoot, 'verification', genuine + '.json'), genuine);
  const foreign = evidence(record.results, { stateRoot, ticket: 'T-99-99', plan_sha256: record.plan_sha256 }).digest;
  const writer = path.join(v.f.temp, 'writer');
  v.f.git(writer, 'switch', '-q', v.f.refs.a);
  v.f.git(writer, 'commit', '-q', '--allow-empty', '-m', 'later base');
  v.amend(receipt => { receipt.verification_evidence = foreign; });
  v.check.set(['-C', writer, 'push', '-q', 'origin', v.f.refs.a]);
  assert.notEqual(v.step('publish').status, 0);
  assert.equal(v.check.runs().length, 2);
  assert.equal(v.remoteHead(), v.f.initial);
  assert.equal(v.receipt().verification_evidence, foreign);
  v.f.git(v.f.origin, 'update-ref', 'refs/heads/' + v.f.refs.a, v.f.advancedA);
  v.check.clear();
  v.amend(receipt => { receipt.verification_evidence = 'f'.repeat(64); });
  passed(v.step('publish'));
  assert.equal(v.check.runs().length, 3);
  assert.equal(v.remoteHead(), merged.head);
  const replaced = v.claim().settlement.evidence.verification_evidence;
  assert.match(replaced, /^[0-9a-f]{64}$/);
  assert.notEqual(replaced, 'f'.repeat(64));
  assert.equal(v.receipt().verification_evidence, replaced);
});

for (const passes of [true, false]) test(`verification: a result origin already holds settles ${
  passes ? 'with the evidence of a passing run' : 'without evidence after a failing run'}`, t => {
  const v = verifying(t, { conflict: true });
  const merged = passed(v.step('merge'));
  v.amend(receipt => {
    delete receipt.verification_evidence;
    delete receipt.merged_tree;
    receipt.push_started = true;
  });
  v.f.git(v.f.a, 'push', '-q', v.f.origin, `${merged.head}:refs/heads/${v.f.refs.branch}`);
  if (!passes) v.check.set('fail');
  passed(v.step('reconcile'));
  const { settlement } = v.claim();
  assert.equal(settlement.disposition, 'applied');
  assert.equal(settlement.evidence.merged_tree, passes ? v.treeOf(merged.head) : undefined);
  assert.equal(v.check.runs().length, 2);
});

for (const holder of ['briefly', 'for good']) test(`verification: a Git lock held ${holder} after the command ${
  holder === 'briefly' ? 'is retried' : 'refuses with nothing recorded'}`, t => {
  const v = verifying(t, { conflict: true });
  const lock = path.dirname(lockOwner(v.f));
  const take = path.join(v.f.temp, 'take-lock.cjs');
  fs.writeFileSync(take, `const fs = require('node:fs');
fs.mkdirSync(${JSON.stringify(lock)});
fs.writeFileSync(${JSON.stringify(path.join(lock, 'owner.json'))}, JSON.stringify({ token: 'other', pid: process.pid,
  operation: 'other-repair', group: null, repair_supervisor: true, repair_protocol: 'other', quiescent: false }));
${holder === 'briefly' ? `require('node:child_process').spawn(process.execPath, ['-e',
  'setTimeout(() => require("node:fs").rmSync(process.argv[1], { recursive: true, force: true }), 2000)', ${JSON.stringify(lock)}],
  { detached: true, stdio: 'ignore' }).unref();` : ''}
`);
  const file = path.join(v.f.temp, 'check.cjs');
  fs.appendFileSync(file, `require(${JSON.stringify(take)});\n`);
  const result = v.step('merge');
  if (holder === 'briefly') {
    passed(result);
    assert.match(v.receipt().verification_evidence, /^[0-9a-f]{64}$/);
  } else {
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(v.receipt().result, undefined);
    assert.equal(v.remoteHead(), v.f.initial);
  }
});

function formFixture(t, { origin = true } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'base-form-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project'), remote = path.join(temp, 'origin.git');
  const gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const git = (...args) => execFileSync(gitBin, ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  const ticket = 'T-49-02', branch = 'ticket/T-49-02', base = 'epic/49-policy';
  fs.mkdirSync(root);
  git('init', '-q', '-b', 'main');
  for (const [key, value] of Object.entries({ 'user.name': 'Test', 'user.email': 'test@example.test',
    'commit.gpgsign': 'false' })) git('config', key, value);
  const commit = (file, value) => {
    fs.writeFileSync(path.join(root, file), value);
    git('add', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  commit('seed.txt', 'seed\n');
  git('branch', base);
  git('switch', '-qc', branch);
  const published = commit('owned.txt', 'ticket\n');
  git('switch', '-q', base);
  commit('base.txt', 'base\n');
  if (origin) {
    execFileSync(gitBin, ['init', '--bare', '-q', remote]);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', base, branch);
  }
  git('switch', '-q', branch);
  fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '.planning/\n');
  const check = checkScript(temp, gitBin, path.join(root, '.git', 'shipyard-git.lock', 'owner.json'));
  writeCheckPlan(root, check.argv);
  const graph = path.join(root, '.planning', 'graph');
  fs.mkdirSync(graph);
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
    [ticket]: { phase: 49, files: ['owned.txt'], branch, epic: base, plan: CHECK_PLAN } } }));
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ [ticket]: { pr: 9, branch } }));
  const preload = path.join(temp, 'home.cjs');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(temp)} });
require('node:os').homedir = () => ${JSON.stringify(temp)};`);
  const run = () => require('node:child_process').spawnSync(process.execPath, [script, ticket, '--worktree', root,
    '--base', base, '--graph', graph, ...(origin ? [] : ['--no-fetch']), '--json'],
  { encoding: 'utf8', timeout: 60000, env: { ...process.env, NODE_OPTIONS: '--require=' + preload,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  return { git, commit, check, run, published };
}

test('verification: the form without a stage on the published head runs no command', t => {
  const f = formFixture(t);
  f.check.set('fail');
  assert.equal(passed(f.run()).result, 'merged cleanly');
  assert.deepEqual(f.check.runs(), []);
});

for (const origin of [true, false]) test(`verification: the form without a stage ${
  origin ? 'on an unpushed commit' : 'without an origin'} reports success only after the command passes`, t => {
  const f = formFixture(t, { origin });
  if (origin) f.commit('owned.txt', 'unpushed\n');
  const before = f.git('rev-parse', 'HEAD');
  f.check.set('fail');
  const refused = f.run();
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /verification broke/);
  assert.notEqual(f.git('rev-parse', 'HEAD'), before);
  assert.equal(f.check.runs().length, 1);
  f.check.clear();
  f.git('reset', '-q', '--hard', before);
  const merged = passed(f.run());
  assert.equal(merged.result, 'merged cleanly');
  assert.deepEqual(f.check.runs().at(-1), { head: f.git('rev-parse', 'HEAD'), locked: false });
});

test('verification: a PLAN that cannot be read refuses and a PLAN without commands merges as before', t => {
  const v = verifying(t, { conflict: true });
  fs.rmSync(path.join(v.f.root, CHECK_PLAN));
  const refused = v.step('merge');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /PLAN .* cannot be read/);
  assert.equal(v.receipt().result, undefined);
  fs.writeFileSync(path.join(v.f.root, CHECK_PLAN), '# nothing to run\n');
  passed(v.step('reconcile'));
  assert.equal(v.receipt().verification_evidence, undefined);
  passed(v.step('publish'));
  assert.deepEqual(v.check.runs(), []);
});

test('verification: a coordinator-bound publication runs no command', t => {
  const f = prePrDispatchFixture(t, { checked: true });
  f.check.set('fail');
  const invocation = f.publish();
  const published = require('node:child_process').spawnSync(process.execPath, invocation.args, invocation.options);
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(f.check.runs(), []);
  assert.equal(f.claim().progress.repair.result.merged_tree, undefined);
});

test('verification: an unowned pre-publication merge pushes only after the command passes and records its evidence', t => {
  const f = prePrDispatchFixture(t, { legacy: true, checked: true });
  const call = invocation => require('node:child_process').spawnSync(process.execPath, invocation.args, invocation.options);
  const effects = () => fs.readFileSync(f.effects, 'utf8').trim().split('\n');
  f.check.set('fail');
  const refused = call(f.publish());
  assert.notEqual(refused.status, 0);
  assert.equal(f.check.runs().length, 1);
  assert.deepEqual(effects(), ['merge']);
  assert.equal(f.claim().progress.repair.result, undefined);
  f.check.clear();
  const reconciled = call(f.reconcile());
  assert.equal(reconciled.status, 0, reconciled.stderr);
  const published = call(f.publish());
  assert.equal(published.status, 0, published.stderr);
  const actual = f.git(f.worktree, 'rev-parse', 'HEAD');
  const { result } = f.claim().progress.repair;
  assert.equal(result.head, actual);
  assert.match(result.verification_evidence, /^[0-9a-f]{64}$/);
  assert.equal(result.merged_tree, f.git(f.worktree, 'rev-parse', actual + '^{tree}'));
  assert.deepEqual(f.check.runs().at(-1), { head: actual, locked: false });
  assert.deepEqual(effects(), ['merge', 'push', 'create']);
});

const repairText = (f, json, env = {}, ticket = f.id, checkout = f.a, base = f.refs.a, extra = []) =>
  require('node:child_process').spawnSync(process.execPath, [script, ticket, '--worktree', checkout, '--base', base,
    '--graph', f.graph, '--stage', 'merge', ...extra, ...(json ? ['--json'] : [])],
  { cwd: checkout, env: { ...f.env, ...env }, encoding: 'utf8', timeout: 60000 });

for (const json of [true, false]) test(`conflict message: a repair merge names the route that continues it, ${
  json ? 'beside its JSON' : 'in its text'}`, t => {
  const f = linkedRepair(t);
  f.advance(f.refs.a, 'owned.txt');
  const refused = repairText(f, json);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /`git add` them, then commit the merge or leave it uncommitted, and run `sentinel\.cjs act T-55-01 --action base-merge --graph [^`]+` again\. The plan verification runs before anything is pushed\./);
});

for (const json of [true, false]) test(`conflict message: a coordinator-bound repair ${
  json ? 'adds nothing beside its JSON' : 'keeps its text'} and still refuses an uncommitted resolution`, t => {
  const f = linkedRepair(t, { hosted: true, ownedB: true });
  const duty = memberDuty(f);
  memberBase(f);
  f.advance(f.refs.b, 'owned.txt');
  const flags = ['--duty', duty.selector];
  const refused = repairText(f, json, duty.env, f.idB, f.b, f.refs.b, flags);
  assert.equal(refused.status, 1, refused.stderr);
  assert.doesNotMatch(refused.stderr, /sentinel\.cjs|uncommitted|recorded no conflict/);
  if (json) assert.equal(refused.stderr, '');
  else assert.match(refused.stderr, /resolve them on their merits, then `git add` and commit the merge\./);
  fs.writeFileSync(path.join(f.b, 'owned.txt'), 'resolved\n');
  const reconciled = f.run(f.idB, f.b, f.refs.b, flags, duty.env, 'reconcile');
  assert.notEqual(reconciled.status, 0, reconciled.stdout);
  assert.match(reconciled.stderr, /tracked repair worktree is dirty/);
  assert.equal(f.git(f.b, 'rev-parse', 'HEAD'), f.initialB);
});

test('conflict message: the form without a stage records no conflict and names the verified route', t => {
  const f = formFixture(t);
  f.git('switch', '-q', 'epic/49-policy');
  f.commit('owned.txt', 'base\n');
  f.git('push', '-q', 'origin', 'epic/49-policy');
  f.git('switch', '-q', 'ticket/T-49-02');
  const refused = f.run();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /This run recorded no conflict: to have the resolution verified, run `git merge --abort` and use `sentinel\.cjs act T-49-02 --action base-merge --graph [^`]+`\./);
  assert.doesNotMatch(refused.stderr, /uncommitted/);
});

test('conflict message: a pre-publication merge asks for a commit and does not continue an uncommitted resolution', t => {
  const f = prePrDispatchFixture(t, { legacy: true, conflict: true });
  const call = invocation => require('node:child_process').spawnSync(process.execPath, invocation.args, invocation.options);
  const refused = call(f.publish());
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /`git add` and commit the merge\. An uncommitted resolution is not continued before publication\./);
  assert.doesNotMatch(refused.stderr, /sentinel\.cjs|leave it uncommitted/);
  const head = f.git(f.worktree, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.worktree, 'owned.js'), 'module.exports = 6;\n');
  const again = call(f.reconcile());
  assert.notEqual(again.status, 0, again.stdout);
  assert.match(again.stderr, /tracked repair worktree is dirty/);
  assert.equal(f.git(f.worktree, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(f.effects, 'utf8'), '');
});

test('resume: an untouched or marked conflict and an edit outside it are refused before anything is staged', t => {
  const v = verifying(t);
  v.f.advance(v.f.refs.a, 'owned.txt');
  assert.equal(v.step('merge').status, 1);
  const stages = () => v.f.git(v.f.a, 'ls-files', '--stage');
  const resolve = (file, value) => fs.writeFileSync(path.join(v.f.a, file), value);
  const before = stages();
  const refused = pattern => {
    const done = v.step('merge');
    assert.notEqual(done.status, 0, done.stdout);
    assert.match(done.stderr, pattern);
    assert.equal(stages(), before);
    assert.ok(mergePending(v.f, v.f.a));
    assert.equal(v.remoteHead(), v.f.initial);
  };
  refused(/conflict markers remain, so nothing was staged: owned\.txt/);
  resolve('owned.txt', 'resolved\n>>>>>>> leftover\n');
  refused(/conflict markers remain, so nothing was staged: owned\.txt/);
  resolve('owned.txt', 'resolved\n');
  const incoming = fs.readFileSync(path.join(v.f.a, 'base-a.txt'), 'utf8');
  resolve('base-a.txt', 'edited beside the conflict\n');
  refused(/edits paths outside the authorized conflict/);
  resolve('base-a.txt', incoming);
  assert.deepEqual(v.check.runs(), []);
  assert.equal(passed(v.step('reconcile')).disposition, 'resolution_pending');
  assert.equal(stages(), before);
  passed(v.step('merge'));
  passed(v.step('publish'));
  assert.equal(v.remoteHead(), v.headOf());
  assert.equal(v.check.runs().length, 1);
});
