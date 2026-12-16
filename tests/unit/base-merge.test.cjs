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
