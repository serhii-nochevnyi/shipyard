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
  assert.match(refresh(head, original, { FIXTURE_LIVE_BASE_OID: original }).stderr, /fetched base changed/);
  assert.equal(git('rev-parse', 'refs/remotes/origin/' + base), original);
  assert.deepEqual(fs.readFileSync(fetchHead), previousFetch);
  assert.equal(git('for-each-ref', 'refs/shipyard/ci-base-refresh'), '');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.match(refresh(original, current).stderr, /head or fetched base changed/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  git('-c', 'tag.gpgSign=false', 'tag', 'origin/' + base, original);
  git('branch', 'origin/' + base, original);
  assert.match(refresh(head, original, { FIXTURE_LIVE_BASE_OID: original }).stderr, /fetched base changed/);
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

for (const ref of ['MERGE_HEAD', 'AUTO_MERGE']) test(`preexisting ${ref} refuses before merge`, () => {
  const f = squashFixture();
  try {
    if (ref === 'MERGE_HEAD') {
      const pending = require('node:child_process').spawnSync('git',
        ['-C', f.root, 'merge', '--no-edit', f.base], { encoding: 'utf8' });
      assert.notEqual(pending.status, 0, pending.stdout + pending.stderr);
      assert.equal(f.git(['rev-parse', '--verify', 'MERGE_HEAD']), f.base);
      assert.equal(f.git(['diff', '--name-only', '--diff-filter=U', '-z']), '');
      assert.equal(f.git(['write-tree']), f.tree);
      assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
      f.git(['update-ref', '-d', 'AUTO_MERGE']);
    } else {
      f.git(['update-ref', ref, f.tree]);
    }
    const r = f.run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /absent/);
    assert.equal(f.git(['rev-parse', 'HEAD']), f.head);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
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

function linkedRepair(t, { conflict = false } = {}) {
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
    [idB]: { phase: 56, branch: refs.branchB, epic: refs.b, files: ['owned.txt'] } };
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: declarations }));
  const prs = [[id, 14, refs.branch, initial, refs.a, advancedA], [idB, 15, refs.branchB, seed, refs.b, advancedB]]
    .map(([ticket, number, branch, head, base, baseOid]) => ({ number, state: 'open', draft: false,
      title: ticket + ': Repair', body: 'Ticket: ' + ticket, html_url: `https://github.com/${slug}/pull/${number}`,
      head: { ref: branch, sha: head, repo: { full_name: slug } }, base: { ref: base, sha: baseOid, repo: { full_name: slug } },
    }));
  const board = Object.fromEntries(prs.map(pr => {
    const ticket = pr.title.split(':')[0];
    return [ticket, { status: 'pr-open', matched_by: 'head', branch: pr.head.ref, pr: pr.number, base: pr.base.ref,
      head_sha: pr.head.sha, pr_base: pr.base.ref, pr_binding: { ticket, number: pr.number, branch: pr.head.ref, repo: slug } }];
  }));
  const preload = path.join(temp, 'authority.cjs');
  fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(temp)} });`);
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const prs = ${JSON.stringify(prs)};
const { execFileSync } = require('node:child_process');
for (const pr of prs) pr.head.sha = execFileSync(${JSON.stringify(gitBin)}, ['-C', ${JSON.stringify(origin)},
  'rev-parse', 'refs/heads/' + pr.head.ref], { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
if (args.slice(0, 2).join(' ') === 'pr view') {
  const pr = prs.find(row => row.number === Number(args[2]));
  if (!pr) process.exit(1);
  console.log(JSON.stringify({ number: pr.number, state: 'OPEN', headRefName: pr.head.ref,
    headRefOid: pr.head.sha, baseRefName: pr.base.ref, baseRefOid: pr.base.sha, isCrossRepository: false }));
  process.exit(0);
}
const endpoint = args.find(arg => arg.startsWith('repos/'));
if (endpoint === 'repos/${slug}/pulls') console.log(JSON.stringify(args.includes('--slurp') ? [prs] : prs));
else {
  const row = prs.find(row => endpoint === 'repos/${slug}/pulls/' + row.number);
  if (!row) process.exit(1);
  console.log(JSON.stringify(row));
}
`, { mode: 0o755 });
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
  return { root, origin, a, b, git, graph, refs, seed, initial, advancedA, advancedB, bundle, bundleOid, fetchHead, trace,
    id, idB, protectedOwner, run, gitBin, temp, slug, bin };
}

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

test('epic repair authorizes the current active member in its exact ticket worktree', t => {
  const f = linkedRepair(t);
  const scripts = path.dirname(script);
  const { bindEffectTarget, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const epoch = f.protectedOwner.epoch;
  const selector = 'duty-00000000-0000-0000-0000-000000000003';
  const original = os.userInfo;
  try {
    os.userInfo = () => ({ homedir: f.temp });
    const controller = createRunController();
    const owner = controller.attachEpic(f.graph, f.protectedOwner);
    const target = bindEffectTarget({ worktree: f.b, ticket: f.idB, branch: f.refs.branchB, managedWorktree: f.b, pr: 15 });
    const { claim } = controller.reserveEffect(owner, { intentId: selector, target, action: 'ci-fix', head: f.seed, base: f.refs.b });
    assert.equal(controller.linkEffect(owner, selector).granted, true);
    controller.updateEpic(owner, checkpoint => {
      checkpoint.recovery.admission = { attempts: { [selector]: {
        attempt: selector, status: 'native', kind: 'duty', epoch, action: 'ci-fix', ticket: f.idB,
        fingerprint: claim.fingerprint, worktree: f.b,
        member: { repository: claim.resources[0].repository, slug: f.slug, head: f.refs.branchB, pr: 15, head_oid: f.seed,
          base: f.refs.b, base_oid: f.advancedB, common: f.protectedOwner.repository, ticket: f.idB },
      } } };
    });
  } finally { os.userInfo = original; }
  const env = { SHIPYARD_EPIC_BINDING: JSON.stringify(f.protectedOwner) };
  assert.notEqual(f.run(f.id, f.a, f.refs.a, ['--duty', selector], env).status, 0);
  assert.equal(f.git(f.a, 'rev-parse', 'HEAD'), f.initial);
  const graphFile = path.join(f.graph, 'tickets.json');
  const graph = JSON.parse(fs.readFileSync(graphFile));
  graph.tickets[f.idB].pr_base = f.refs.b;
  fs.writeFileSync(graphFile, JSON.stringify(graph));
  fs.writeFileSync(path.join(f.bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.slice(-3).join(' ') === 'remote get-url origin') {
  console.log('https://github.com/${f.slug}.git');
} else {
  const result = require('node:child_process').spawnSync(${JSON.stringify(f.gitBin)}, args, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
`, { mode: 0o755 });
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

function prePrDispatchFixture(t, { legacy = false, rootTicket = false, diamond = false } = {}) {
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
  write(path.join(root, plan), '---\nphase: 55\nplan: 14\nfiles_modified: ["owned.js"]\n---\n\n## Verification commands\n\n- `node -e "1"`\n');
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
  git(root, 'add', 'parent.js');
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
if (script === 'reviewers.cjs' && process.env.SHIPYARD_EPIC_BINDING) {
  const value = flag => process.argv[process.argv.indexOf(flag) + 1];
  const controller = require(${JSON.stringify(path.join(scripts, 'run-controller.cjs'))}).createRunController();
  const owner = controller.attachEpic(${JSON.stringify(graph)}, process.env.SHIPYARD_EPIC_BINDING, { publication: true });
  controller.stagedEffect(owner, value('--effect'), 'ticket-publish', effect => {
    if (!effect.progress.ledger || effect.progress.pr !== 77) process.exit(1);
    effect.progress.review = { complete: true };
  });
  process.exit(0);
}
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
else if (endpoint === 'repos/acme/demo/pulls/77/requested_reviewers') {
  if (args.includes('POST')) {
    const login = value('-f').split('=')[1];
    if (login !== 'copilot-pull-request-reviewer[bot]') process.exit(9);
    if (process.env.FIXTURE_OPTIONAL_UNAVAILABLE) {
      process.stderr.write('gh: Review cannot be requested (HTTP 422)');
      process.exit(1);
    }
    if (process.env.FIXTURE_REFUSE_REQUEST) process.exit(65);
    if (process.env.FIXTURE_REVIEWER_POST) {
      const mode = process.env.FIXTURE_REVIEWER_POST;
      let response = { ...data.pulls.at(-1), requested_reviewers: [] };
      if (mode === 'missing') delete response.requested_reviewers;
      if (mode === 'wrong-head') response = { ...response, head: { ...response.head, sha: 'a'.repeat(40) } };
      if (mode === 'wrong-base') response = { ...response, base: { ...response.base, sha: 'a'.repeat(40) } };
      if (mode === 'wrong-repository') response = { ...response, base: { ...response.base, repo: { full_name: 'other/repo' } } };
      if (mode === 'assigned') response.requested_reviewers.push({ login });
      if (mode === 'malformed') response.requested_reviewers.push({});
      data.denialPost = mode;
      record('optional-request');
      return reply(response);
    }
    if (process.env.FIXTURE_REVIEWED) data.reviews.push({ id: 21, user: { login }, commit_id: data.pulls.at(-1).head.sha });
    else data.requested.push({ login });
    record('request');
  } else if (data.denialPost === 'unreadable-readback') {
    reply(null);
  } else if (process.env.FIXTURE_UNREADABLE_REQUEST && data.requested.length) {
    if (!data.unreadableRequest) {
      data.unreadableRequest = true;
      fs.writeFileSync(model, JSON.stringify(data));
      process.stderr.write('gh: Request readback unavailable (HTTP 422)');
      process.exit(1);
    }
    reply({ users: [] });
  } else reply({ users: data.requested });
} else if (args[0] === 'pr' && args[1] === 'comment' && args[2] === '77') {
  data.comments.push({ id: data.comments.length + 1, body: value('--body'), created_at: '2026-01-01T00:00:00Z' });
  record('comment');
} else if (endpoint.startsWith('repos/acme/demo/pulls/')) reply(data.pulls.find(row => endpoint.endsWith('/' + row.number)));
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
  return { git, worktree, origin, branch, initial, baseOid, effects, barrier, release, model, takeover, reconcile, effectProcessPresent,
    carrierHead, settlePreUpgrade, recovery, publish: extra => launch(args, extra),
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
  assert.equal(f.claim().settlement.evidence.reviewers, true);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['merge', 'push', 'create', 'comment', 'request']);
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
    assert.equal(JSON.parse(observation.stdout).stage, stage === 'push' ? 'create' : 'reviewer-reinit');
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
  assert.equal(f.claim().progress.review.complete, true);
  assert.equal(f.claim().settlement.evidence.reviewers, true);
  assert.equal(call(f.publish()).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create', 'comment', 'request']);
});

test('legacy publication keeps an accepted request pending after unreadable readback', t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  const unreadable = call(f.publish({ FIXTURE_UNREADABLE_REQUEST: '1' }));
  assert.notEqual(unreadable.status, 0);
  assert.match(unreadable.stderr, /Request readback unavailable/);
  const pending = f.claim();
  assert.equal(pending.status, 'linked');
  assert.equal(pending.progress.review.steps.request.submitted, true);
  assert.equal(pending.progress.review.steps.request.done, undefined);
  const resumed = call(f.publish());
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(f.claim().progress.review.steps.request.result, true);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create', 'comment', 'request']);
});

test('legacy publication settles after a definitive optional reviewer refusal', t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const submit = f.publish({ FIXTURE_OPTIONAL_UNAVAILABLE: '1' });
  const published = spawnSync(process.execPath, submit.args, submit.options);
  assert.equal(published.status, 0, published.stderr);
  assert.equal(JSON.parse(published.stdout).pr, 77);
  const claim = f.claim();
  assert.equal(claim.status, 'settled');
  assert.equal(claim.progress.review.steps.coderabbit.observation.comment_id, 1);
  assert.equal(claim.progress.review.steps.request.done, true);
  assert.equal(claim.progress.review.steps.request.result, false);
  assert.match(claim.progress.review.steps.request.error, /HTTP 422/);
  const replay = f.reconcile();
  assert.equal(spawnSync(process.execPath, replay.args, replay.options).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create', 'comment']);
});

for (const mode of ['exact', 'missing', 'wrong-head', 'wrong-base', 'wrong-repository', 'assigned', 'malformed', 'unreadable-readback']) {
  test(`legacy publication accepts only exact optional reviewer non-acceptance (${mode})`, t => {
    const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
    const { spawnSync } = require('node:child_process');
    const submit = f.publish({ FIXTURE_REVIEWER_POST: mode });
    const result = spawnSync(process.execPath, submit.args, submit.options);
    const claim = f.claim();
    assert.equal(claim.progress.review.steps.coderabbit.observation.comment_id, 1);
    assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create', 'comment', 'optional-request']);
    const request = claim.progress.review.steps.request;
    if (mode !== 'exact') {
      assert.notEqual(result.status, 0);
      assert.equal(claim.status, 'linked');
      assert.equal(request.done, undefined);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).pr, 77);
    assert.equal(claim.status, 'settled');
    assert.equal(request.done, true);
    assert.equal(request.result, false);
    assert.equal(request.observation.source, 'exact-post-and-readback');
    const replay = f.reconcile();
    assert.equal(spawnSync(process.execPath, replay.args, replay.options).status, 0);
    assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create', 'comment', 'optional-request']);
  });
}

for (const observeFirst of [true, false]) test(`legacy publication recovers a lost first reviewer acknowledgement with ${observeFirst ? 'reconcile first' : 'publish first'}`, t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  const effects = () => fs.readFileSync(f.effects, 'utf8').trim().split('\n');
  assert.notEqual(call(f.publish({ FIXTURE_LOST: 'comment' })).status, 0);
  const reserved = f.claim();
  assert.equal(reserved.status, 'linked');
  assert.equal(reserved.progress.review.steps.coderabbit.submitted, true);
  assert.equal(reserved.progress.review.steps.request, undefined);
  assert.deepEqual(effects(), ['push', 'create', 'comment']);

  const { options } = f.publish();
  const unbound = spawnSync(process.execPath, [path.join(path.dirname(script), 'reviewers.cjs'),
    'reinit', '77', '--repo', 'acme/demo'], options);
  assert.notEqual(unbound.status, 0);
  assert.match(unbound.stderr, /no unambiguous protected PR owner/);
  assert.deepEqual(effects(), ['push', 'create', 'comment']);

  const unavailable = call(f.publish({ FIXTURE_UNREADABLE_COMMENTS: '1' }));
  assert.notEqual(unavailable.status, 0);
  assert.match(unavailable.stderr, /complete reviewer feedback is unreadable/);
  assert.deepEqual(effects(), ['push', 'create', 'comment']);
  if (observeFirst) {
    const observation = call(f.reconcile());
    assert.equal(observation.status, 0, observation.stderr);
    assert.equal(JSON.parse(observation.stdout).stage, 'reviewer-reinit');
    assert.deepEqual(f.claim().progress.review.steps.coderabbit.observation, { comment_id: 1 });
    assert.equal(f.claim().progress.review.steps.request, undefined);
    assert.deepEqual(effects(), ['push', 'create', 'comment']);
  }

  if (observeFirst) {
    assert.notEqual(call(f.publish({ FIXTURE_REFUSE_REQUEST: '1' })).status, 0);
    assert.equal(f.claim().progress.review.steps.request.submitted, true);
    const observation = call(f.reconcile());
    assert.equal(observation.status, 0, observation.stderr);
    assert.equal(JSON.parse(observation.stdout).stage, 'reviewer-reinit');
    assert.deepEqual(effects(), ['push', 'create', 'comment']);
  } else {
    assert.notEqual(call(f.publish({ FIXTURE_LOST: 'request', FIXTURE_REVIEWED: '1' })).status, 0);
    assert.deepEqual(effects(), ['push', 'create', 'comment', 'request']);
  }
  const completed = call(observeFirst ? f.publish() : f.reconcile());
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(JSON.parse(completed.stdout).pr, 77);
  assert.equal(JSON.parse(completed.stdout).stage, undefined);
  const claim = f.claim();
  assert.equal(claim.intent_id, reserved.intent_id);
  assert.deepEqual(claim.operation, reserved.operation);
  assert.deepEqual(claim.progress.review.steps.coderabbit.observation, { comment_id: 1 });
  assert.deepEqual(claim.progress.review.steps.request.observation,
    observeFirst ? { requested: 'copilot-pull-request-reviewer[bot]' } : { review_id: 21 });
  assert.equal(claim.settlement.evidence.reviewers, true);
  assert.equal(call(f.reconcile()).status, 0);
  assert.equal(call(f.publish()).status, 0);
  assert.deepEqual(effects(), ['push', 'create', 'comment', 'request']);
});

for (const reviewed of [true, false]) test(`legacy publication preserves a pre-upgrade settlement with ${reviewed ? 'existing' : 'missing'} reviewer effects`, t => {
  const f = prePrDispatchFixture(t, { legacy: true, rootTicket: true });
  const { spawnSync } = require('node:child_process');
  const call = invocation => spawnSync(process.execPath, invocation.args, invocation.options);
  assert.notEqual(call(f.publish({ FIXTURE_LOST: 'create' })).status, 0);
  assert.equal(JSON.parse(call(f.reconcile()).stdout).stage, 'reviewer-reinit');
  f.settlePreUpgrade();
  const original = f.claim();
  if (reviewed) {
    const model = JSON.parse(fs.readFileSync(f.model, 'utf8'));
    model.comments.push({ id: 5, body: '@coderabbitai full review', created_at: '2026-01-01T00:00:00Z' });
    model.requested.push({ login: 'copilot-pull-request-reviewer[bot]' });
    fs.writeFileSync(f.model, JSON.stringify(model));
  }
  assert.equal(JSON.parse(call(f.reconcile()).stdout).stage, 'reviewer-reinit');
  assert.equal(f.recovery(), undefined);
  if (!reviewed) {
    assert.notEqual(call(f.publish({ FIXTURE_LOST: 'comment' })).status, 0);
    assert.deepEqual(f.claim(), original);
    assert.equal(f.recovery().status, 'linked');
    const observation = call(f.reconcile());
    assert.equal(observation.status, 0, observation.stderr);
    assert.equal(JSON.parse(observation.stdout).stage, 'reviewer-reinit');
    assert.deepEqual(f.recovery().progress.review.steps.coderabbit.observation, { comment_id: 1 });
    assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'), ['push', 'create', 'comment']);
  }
  const published = call(f.publish());
  assert.equal(published.status, 0, published.stderr);
  assert.equal(JSON.parse(published.stdout).intent, original.intent_id);
  assert.deepEqual(f.claim(), original);
  const recovery = f.recovery();
  assert.equal(recovery.operation.details.publication, original.intent_id);
  assert.equal(recovery.operation.details.pr, 77);
  assert.equal(recovery.operation.head, original.progress.head);
  assert.equal(recovery.operation.base, f.baseOid);
  assert.deepEqual(recovery.progress.review.steps.coderabbit.observation, { comment_id: reviewed ? 5 : 1 });
  assert.deepEqual(recovery.progress.review.steps.request.observation, { requested: 'copilot-pull-request-reviewer[bot]' });
  assert.equal(recovery.settlement.evidence.reviewers, true);
  assert.equal(call(f.reconcile()).status, 0);
  assert.equal(call(f.publish()).status, 0);
  assert.deepEqual(fs.readFileSync(f.effects, 'utf8').trim().split('\n'),
    reviewed ? ['push', 'create'] : ['push', 'create', 'comment', 'request']);
});
