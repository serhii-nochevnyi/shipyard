'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { migrationCandidates } = require('../../scripts/bootstrap-shipyard-plugin.cjs');
const { build, packageFreshnessRequired } = require('../../scripts/package-shipyard-codex.cjs');
const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-marketplace-'));
try {
  // @contract: Both CLIs use their native installation and enable commands.
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  const fake = `#!${process.execPath}\n` + `
const fs=require('fs'); const file=process.env.TEST_STATE;
const s=JSON.parse(fs.readFileSync(file)); const a=process.argv.slice(2);
s.calls.push(a);
const codex=process.argv[1].endsWith('codex');
if(a[0]==='plugin' && a[1]==='marketplace') {
  if(a[2]==='list') console.log(JSON.stringify(codex?{marketplaces:s.marketplaces}:s.marketplaces));
  if(a[2]==='add') s.marketplaces.push({name:'gsd-core',root:codex?a[3]:s.addRoot,source:a[3]});
  if(a[2]==='remove') s.marketplaces=s.marketplaces.filter(m=>m.name!==a[3]);
} else if(a[1]==='list') console.log(JSON.stringify(codex?{installed:s.plugins}:s.plugins));
else {
  if(s.fail) process.exit(7);
  s.plugins=[{id:'gsd-core@gsd-core',pluginId:'gsd-core@gsd-core',scope:'user',version:'1.14.0',enabled:true}];
}
fs.writeFileSync(file,JSON.stringify(s));
`;
  // @contract: the Codex wrapper is built from a git fixture of GSD's plugin ref, never from the network.
  const upstream = path.join(tmp, 'gsd-upstream');
  const git = (...args) => spawnSync('git', args, { cwd: upstream, encoding: 'utf8' });
  fs.mkdirSync(path.join(upstream, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(upstream, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsd-core', version: '1.22.0' }));
  fs.writeFileSync(path.join(upstream, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'gsd-core', owner: { name: 'open-gsd' },
    plugins: [{ name: 'gsd-core', version: '1.22.0', source: { source: 'github', repo: 'open-gsd/gsd-core', ref: 'plugin' } }] }));
  for (const args of [['init', '-q', '-b', 'plugin'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'prebuilt']])
    assert.equal(git(...args).status, 0);
  const upstreamHead = git('rev-parse', 'HEAD').stdout.trim();
  const codexHome = path.join(tmp, 'codex-home');
  const wrapper = path.join(codexHome, 'shipyard-gsd-marketplace');
  for (const runtime of ['claude', 'codex']) {
    fs.writeFileSync(path.join(bin, runtime), fake, { mode: 0o755 });
    const state = path.join(tmp, runtime + '.json');
    const invoke = () => spawnSync(process.execPath, [path.join(root, 'scripts/ensure-gsd-plugin.cjs'), runtime],
      { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, TEST_STATE: state,
        CODEX_HOME: codexHome, SHIPYARD_GSD_PLUGIN_SOURCE: upstream }, encoding: 'utf8' });
    fs.writeFileSync(state, JSON.stringify({ marketplaces: [], plugins: [], calls: [] }));
    assert.equal(invoke().status, 0);
    let s = JSON.parse(fs.readFileSync(state));
    assert.equal(s.plugins[0].enabled, true);
    assert(s.calls.some(a => a.join(' ') === `plugin ${runtime === 'codex' ? 'add' : 'install'} gsd-core@gsd-core`));
    assert.equal(s.marketplaces[0].source, runtime === 'codex' ? wrapper : 'open-gsd/gsd-core',
      'Codex adds the Shipyard-owned local marketplace, Claude the GSD repository');
    if (runtime === 'codex') {
      const manifest = JSON.parse(fs.readFileSync(path.join(wrapper, '.claude-plugin', 'marketplace.json')));
      assert.deepEqual(manifest.plugins.map(p => [p.name, p.version, p.source]), [['gsd-core', '1.22.0', './gsd-core']]);
      assert.equal(manifest.owner.name, 'open-gsd');
      assert(fs.existsSync(path.join(wrapper, 'gsd-core', '.claude-plugin', 'plugin.json')), 'the plugin ref tree is the local entry');
      assert.equal(fs.existsSync(path.join(wrapper, 'gsd-core', '.git')), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(wrapper, 'shipyard-source.json'))),
        { repo: 'open-gsd/gsd-core', ref: 'plugin', commit: upstreamHead, version: '1.22.0' });
    }
    s.calls=[];fs.writeFileSync(state,JSON.stringify(s));
    assert.equal(invoke().status,0);
    s=JSON.parse(fs.readFileSync(state));
    assert(s.calls.every(a=>a.includes('list')), 'idempotent check must not reinstall');
    s.plugins[0].enabled=false;s.calls=[];fs.writeFileSync(state,JSON.stringify(s));
    assert.equal(invoke().status,0);
    s=JSON.parse(fs.readFileSync(state));assert.equal(s.plugins[0].enabled,true);
    s.plugins=[];s.fail=true;fs.writeFileSync(state,JSON.stringify(s));
    assert.notEqual(invoke().status,0, 'missing dependency must fail installation');
    for (const [source, migrated] of [[{ source: 'github', repo: 'open-gsd/gsd-core', ref: 'plugin' }, runtime === 'codex'], ['./', false]]) {
      const snapshot = path.join(tmp, runtime + '-snapshot', '.claude-plugin');
      fs.mkdirSync(snapshot, { recursive: true });
      fs.writeFileSync(path.join(snapshot, 'marketplace.json'), JSON.stringify({ name: 'gsd-core', plugins: [{ name: 'gsd-core', source }] }));
      fs.writeFileSync(state, JSON.stringify({ marketplaces: [{ name: 'gsd-core', root: path.dirname(snapshot) }], plugins: [], calls: [] }));
      assert.equal(invoke().status, 0);
      s = JSON.parse(fs.readFileSync(state));
      assert.equal(s.calls.some(a => a.join(' ') === 'plugin marketplace remove gsd-core'), migrated,
        'only a Codex snapshot whose gsd-core entry is not local is replaced by the local marketplace');
      if (migrated) assert.equal(s.marketplaces[0].source, wrapper);
    }
  }
  const skills = path.join(tmp, 'skills'); const owned = path.join(skills, 'shipyard-route');
  fs.mkdirSync(owned,{recursive:true});fs.writeFileSync(path.join(owned,'SKILL.md'),'original');
  const previous={skills:['shipyard-route'],skill_digests:{'shipyard-route':crypto.createHash('sha256').update('original').digest('hex')}};
  assert.deepEqual(migrationCandidates(skills,previous),[owned]);
  fs.writeFileSync(path.join(owned,'SKILL.md'),'user edit');
  assert.throws(()=>migrationCandidates(skills,previous),/Local modifications/);
  assert.equal(fs.readFileSync(path.join(owned,'SKILL.md'),'utf8'),'user edit');
  fs.writeFileSync(path.join(owned,'SKILL.md'),'original');fs.writeFileSync(path.join(owned,'notes'),'keep');
  assert.throws(()=>migrationCandidates(skills,previous),/Local modifications/);
  assert.throws(()=>migrationCandidates(skills,{skills:['../escape']}),/Unsafe/);
  const out=build(path.join(tmp,'package'));
  const first=JSON.parse(fs.readFileSync(path.join(out,'package-build.json')));
  build(out);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out,'package-build.json'))),first);
  function snapshot(dir) {
    return fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).flatMap(e=>{
      const p=path.join(dir,e.name);
      if(e.isDirectory()) { const children=snapshot(p); return children.length ? [[e.name,children]] : []; }
      return [[e.name,crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')]];
    });
  }
  assert.equal(packageFreshnessRequired(''),true);
  assert.equal(packageFreshnessRequired('main'),true);
  assert.equal(packageFreshnessRequired('epic/43-target-project-delivery-at-scale'),false);
  assert.equal(packageFreshnessRequired('ticket/T-40-17-add-the-publish-time-pr-hygiene-gate-and'),false);
  const currentPolicy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
  assert.equal(currentPolicy.POLICY_VERSION, 'adr-014.v10');
  function assertCurrentPackage(dir) {
    assert.deepEqual(snapshot(dir), snapshot(out),
      'Marketplace package is stale: run make package-shipyard-codex');
    const packagedPolicy = require(path.join(dir, 'host/plugins/delivery-pipeline/scripts/model-policy.cjs'));
    assert.equal(packagedPolicy.POLICY_VERSION, currentPolicy.POLICY_VERSION);
    assert.equal(packagedPolicy.POLICY_HASH, currentPolicy.POLICY_HASH);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.codex-plugin/plugin.json')));
    const identity = JSON.parse(fs.readFileSync(path.join(dir, 'package-build.json')));
    assert.deepEqual(identity, first);
    assert.equal(manifest.version, first.version);
    assert.match(identity.digest, /^[a-f0-9]{64}$/);
    assert.match(manifest.version, /\+codex\.[a-f0-9]{16}$/);
  }
  const branch = spawnSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' });
  assert.equal(branch.status, 0, 'must resolve the checkout branch');
  const rawBaseRef = process.env.COMMENT_POLICY_BASE ?? branch.stdout.trim();
  const baseRef = rawBaseRef.startsWith('origin/') ? rawBaseRef.slice(7) : rawBaseRef;
  function assertPackageForBase(dir, ref) {
    if (packageFreshnessRequired(ref)) assertCurrentPackage(dir);
  }
  assertCurrentPackage(out);
  assertPackageForBase(path.join(root, 'plugins/shipyard'), baseRef);
  const staleMirror = path.join(tmp, 'stale-package');
  fs.cpSync(out, staleMirror, { recursive: true });
  const stalePolicy = path.join(staleMirror, 'host/plugins/delivery-pipeline/scripts/model-policy-internal.cjs');
  fs.writeFileSync(stalePolicy, fs.readFileSync(stalePolicy, 'utf8').replace('adr-014.v10', 'adr-014.v6'));
  for (const ref of ['', 'main']) {
    assert.throws(() => assertPackageForBase(staleMirror, ref), /Marketplace package is stale/);
  }
  for (const ref of ['epic/47-complete-deferred-decomposition-wait-attribution', 'ticket/T-47-15']) {
    assert.doesNotThrow(() => assertPackageForBase(staleMirror, ref));
  }
  assert.equal(first.skills.length,6);
  assert(fs.existsSync(path.join(out,'host/scripts/ensure-gsd-plugin.cjs')));
  assert(fs.existsSync(path.join(out,'host/plugins/delivery-pipeline/scripts/model-policy.cjs')));
  const hooks=JSON.parse(fs.readFileSync(path.join(out,'hooks/hooks.json')));
  assert(hooks.hooks.SessionStart[0].hooks[0].command.includes('${PLUGIN_ROOT}'));
  assert.equal(hooks.hooks.SessionStart[0].hooks[0].timeout, 600);
  assert.equal(require('../../scripts/ensure-gsd-plugin.cjs').CODEX_PLUGIN_LIST_TIMEOUT_MS, 300000);
  const spy = `const cp=require('node:child_process'),path=require('node:path'),calls=[];
cp.spawnSync=(command,args,options)=>{calls.push([[path.basename(command),...args.map(a=>path.basename(a))].join(' '),options.timeout]);
if(process.env.TEST_BREAK_ISOLATION&&args.some(a=>a.endsWith('install-shipyard-codex.sh')))process.env.CODEX_HOME='relative';
return {status:0,stdout:JSON.stringify({marketplaces:[{name:'gsd-core'}],installed:[{pluginId:'gsd-core@gsd-core',enabled:true,version:'1.14.0'}]})};};
console.log=()=>{};
require(process.env.TEST_BOOTSTRAP).bootstrap({packageRoot:process.env.TEST_PACKAGE});
process.stdout.write(JSON.stringify(calls));`;
  const spyHome = path.join(tmp, 'spy-home');
  const spyBootstrap = extra => spawnSync(process.execPath, ['-e', spy], { encoding: 'utf8', env: { PATH: process.env.PATH, ...extra,
    HOME: spyHome, SHIPYARD_CODEX_CAPABILITIES_FILE: path.join(tmp, 'capabilities.json'), TEST_PACKAGE: out,
    TEST_BOOTSTRAP: path.join(root, 'scripts/bootstrap-shipyard-plugin.cjs') } });
  const spied = spyBootstrap();
  assert.equal(spied.status, 0, spied.stderr);
  const calls = JSON.parse(spied.stdout);
  const limits = line => calls.filter(call => call[0] === line).map(call => call[1]);
  assert.deepEqual(limits('codex plugin list --json'), [300000, 300000]);
  assert.deepEqual(limits('codex plugin marketplace list --json'), [180000]);
  assert.deepEqual(limits('bash install-shipyard-codex.sh'), [600000]);
  const lock = path.join(spyHome, '.codex/shipyard-plugin/install.lock');
  const refused = spyBootstrap({ TEST_BREAK_ISOLATION: '1' });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /isolation refusal/);
  assert.equal(fs.existsSync(lock), false, 'a refused isolation check still releases the lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 24 * 3600000);
  fs.utimesSync(lock, old, old);
  const held = spyBootstrap();
  assert.notEqual(held.status, 0, 'an old lock is still refused');
  assert.match(held.stderr, /Shipyard setup already running/);
  assert.equal(Math.round(fs.statSync(lock).mtimeMs), old.getTime(), 'the old lock is left in place');
  const claude=JSON.parse(fs.readFileSync(path.join(root,'plugins/delivery-pipeline/.claude-plugin/plugin.json')));
  assert.deepEqual(claude.dependencies,['gsd-core@gsd-core']);
  const market=JSON.parse(fs.readFileSync(path.join(root,'.claude-plugin/marketplace.json')));
  assert(market.allowCrossMarketplaceDependenciesOn.includes('gsd-core'));
  console.log('marketplace installation tests passed');
} finally { fs.rmSync(tmp,{recursive:true,force:true}); }
