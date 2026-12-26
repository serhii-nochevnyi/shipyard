'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { codexCapabilities } = require('../smoke/installed-launch/lib.cjs');
const { resolveHostEnvironment } = require('../../plugins/delivery-pipeline/scripts/runtime-context.cjs');
const { digestInstalledBundle, readRegular } = require('../../plugins/delivery-pipeline/scripts/epic-runtime.cjs');

const ROOT = fs.realpathSync(path.resolve(__dirname, '../..'));
const PACKAGE = 'plugins/shipyard';
const HOST_PLUGIN = 'host/plugins/delivery-pipeline';
const SOURCE_PATHS = ['scripts', 'plugins/delivery-pipeline', 'capabilities/delivery-pipeline'];
const MIRRORS = [
  `${HOST_PLUGIN}/scripts/epic-runner.cjs`, `${HOST_PLUGIN}/scripts/epic-coordinator.cjs`,
  `${HOST_PLUGIN}/scripts/epic-runtime.cjs`, `${HOST_PLUGIN}/commands/deliver.md`,
  `${HOST_PLUGIN}/scripts/role-artifact.cjs`,
  '.codex-plugin/plugin.json', 'package-build.json',
];
const DELIVERY_SKILL = 'shipyard-deliver/SKILL.md';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const real = file => fs.realpathSync(file);
const fileMode = file => fs.lstatSync(file).mode & 0o111;

function run(file, args, { cwd, env, ...options } = {}) {
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 15_000,
    maxBuffer: 512 * 1024, ...options });
  assert.ifError(result.error);
  return result;
}

function checked(file, args, options) {
  const result = run(file, args, options);
  assert.equal(result.status, 0, `${file} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
  return result.stdout.trimEnd();
}

function git(cwd, env, ...args) {
  return checked('git', ['--no-replace-objects', '-c', 'core.fileMode=true', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { env });
}

function scratch(prefix) {
  return real(fs.mkdtempSync(path.join(os.tmpdir(), `phase57-${prefix}-`)));
}

function write(file, value, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode });
}

function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  write(temporary, JSON.stringify(value) + '\n', 0o600);
  fs.renameSync(temporary, file);
}

function inventory(dir, accept = () => true) {
  assert.equal(real(dir), dir, `redirected directory ${dir}`);
  const entries = [];
  function walk(relative) {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (!accept(name)) continue;
      if (entry.isDirectory()) {
        entries.push(name + '/');
        walk(name);
      } else {
        assert.ok(entry.isFile(), `non-regular entry ${path.join(dir, name)}`);
        entries.push(name);
      }
    }
  }
  walk('');
  return entries.sort();
}

function compareFile(expected, actual, mode = fileMode(expected)) {
  assert.ok(fs.existsSync(actual), `missing file ${actual}`);
  const stat = fs.lstatSync(actual);
  assert.ok(stat.isFile() && stat.nlink === 1 && real(actual) === actual, `redirected or non-regular file ${actual}`);
  assert.equal(fileMode(actual), mode, `executable mode differs for ${actual}`);
  const expectedHash = sha256(fs.readFileSync(expected));
  const actualHash = sha256(fs.readFileSync(actual));
  assert.equal(actualHash, expectedHash, `bytes differ for ${actual}`);
}

function compareTree(expected, actual, { accept, installShells = false } = {}) {
  const files = inventory(expected);
  const observed = inventory(actual, accept);
  const expectedSet = new Set(files);
  const actualSet = new Set(observed);
  assert.deepEqual({ missing: files.filter(file => !actualSet.has(file)), extra: observed.filter(file => !expectedSet.has(file)) },
    { missing: [], extra: [] }, `inventory differs for ${actual}`);
  for (const file of files.filter(name => !name.endsWith('/'))) {
    const source = path.join(expected, file);
    compareFile(source, path.join(actual, file), installShells && file.endsWith('.sh') ? 0o111 : fileMode(source));
  }
}

function packageIdentity(directory) {
  const metadata = json(path.join(directory, 'package-build.json'));
  const manifest = json(path.join(directory, '.codex-plugin/plugin.json'));
  assert.match(metadata.digest, /^[a-f0-9]{64}$/);
  assert.match(metadata.version, /\+codex\.[a-f0-9]{16}$/);
  assert.equal(manifest.name, 'shipyard');
  assert.equal(manifest.version, metadata.version, 'package manifest version');
  return { package_sha256: metadata.digest, version: metadata.version };
}

function build(source, destination, env) {
  checked(process.execPath, [path.join(source, 'scripts/package-shipyard-codex.cjs'), destination], { cwd: source, env });
  return destination;
}

function checkClean(source, env, expectedOid) {
  assert.equal(real(git(source, env, 'rev-parse', '--show-toplevel')), source, 'candidate checkout root');
  const oid = git(source, env, 'rev-parse', 'HEAD^{commit}');
  assert.match(oid, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  if (expectedOid !== undefined) assert.equal(oid, expectedOid, 'candidate source OID');
  assert.equal(git(source, { ...env, GIT_OPTIONAL_LOCKS: '0' }, 'status', '--porcelain', '--untracked-files=all',
    '--ignore-submodules=none'), '', 'candidate must be clean');
  return oid;
}

function verifyAggregate({ source = ROOT, packageDir, installedRoot, expectedOid, env = process.env } = {}) {
  env = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  const oid = checkClean(source, env, expectedOid);
  const temporary = scratch('aggregate');
  try {
    const archive = path.join(temporary, 'candidate.tar');
    checked('git', ['--no-replace-objects', '-C', source, 'archive', '--format=tar', `--output=${archive}`, oid,
      '--', ...SOURCE_PATHS, PACKAGE], { env });
    checked('tar', ['-xf', archive, '-C', temporary], { env });
    const fresh = build(temporary, path.join(temporary, 'package'), env);
    const tracked = path.join(source, PACKAGE);
    const files = inventory(fresh).filter(file => !file.endsWith('/')).map(file => `${PACKAGE}/${file}`);
    assert.deepEqual(git(source, env, 'ls-tree', '-r', '-z', '--name-only', oid, '--', PACKAGE).split('\0').filter(Boolean).sort(),
      files.sort(), 'tracked package membership differs from clean generation');
    compareTree(fresh, path.join(temporary, PACKAGE));
    compareTree(fresh, tracked);
    const supplied = packageDir ? path.resolve(packageDir) : tracked;
    if (supplied !== tracked) compareTree(fresh, supplied);
    const identity = { source_oid: oid, ...packageIdentity(fresh) };
    if (!installedRoot) {
      const installed = verifyOfflineInstallation(temporary, fresh, identity);
      checkClean(source, env, oid);
      return { ...identity, ...installed };
    }
    const installed = verifyInstallation({ packageDir: fresh, project: source, installedRoot, env, temporary, identity });
    checkClean(source, env, oid);
    return { ...identity, ...installed };
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function resolveInstallation(installedRoot, env, packageDir) {
  const home = path.resolve(installedRoot);
  const effective = path.resolve(env.CODEX_HOME ?? path.join(env.HOME || os.homedir(), '.codex'));
  assert.ok(env.CODEX_HOME !== '', 'empty CODEX_HOME');
  assert.equal(real(home), home, 'approved installed root is redirected');
  assert.equal(real(effective), home, 'effective CODEX_HOME differs from approved installed root');
  const bundleRoot = path.join(home, 'shipyard');
  const scripts = path.join(bundleRoot, 'scripts');
  if (env.SHIPYARD_SCRIPTS !== undefined) assert.equal(real(env.SHIPYARD_SCRIPTS), scripts, 'effective delivery scripts differ');
  assert.equal(real(scripts), scripts, 'installed scripts are redirected');
  const resolved = resolveHostEnvironment({ scriptDir: scripts, runtime: 'codex', env });
  assert.equal(resolved.mode, 'installed');
  assert.equal(resolved.home, home);
  assert.equal(resolved.bundleRoot, bundleRoot);

  const native = path.join(home, 'shipyard-native-skills');
  const direct = path.join(home, '.agents/skills');
  const candidates = new Set([native, direct, path.join(home, 'skills'), path.join(env.HOME || os.homedir(), '.agents/skills')]);
  if (env.AGENTS_SKILLS_DIR) candidates.add(path.resolve(env.AGENTS_SKILLS_DIR));
  const names = json(path.join(packageDir, 'package-build.json')).skills;
  const roots = [...candidates].filter(dir => names.some(name => fs.existsSync(path.join(dir, name, 'SKILL.md'))));
  assert.equal(roots.length, 1, 'expected a single installed Shipyard skill root');
  const [skillRoot] = roots;
  assert.ok([native, direct].includes(skillRoot) && real(skillRoot) === skillRoot, 'skill root outside approved installation');
  const marketplace = skillRoot === native;
  if (env.SHIPYARD_CODEX_MARKETPLACE !== undefined) {
    assert.equal(env.SHIPYARD_CODEX_MARKETPLACE, marketplace ? '1' : '0', 'effective skill root disagrees with marketplace selector');
  }
  return { ...resolved, scripts, skillRoot, marketplace };
}

function readJsonRegular(file) {
  assert.ok(fs.lstatSync(file).isFile() && real(file) === file, `redirected or non-regular file ${file}`);
  return json(file);
}

function verifyInstallation({ packageDir, project, installedRoot, env, temporary, identity }) {
  const resolved = resolveInstallation(installedRoot, env, packageDir);
  const { home, bundleRoot, scripts, agentsDir, skillRoot, marketplace, capabilitiesFile, manifestFile } = resolved;
  const host = path.join(packageDir, 'host');
  const plugin = path.join(packageDir, HOST_PLUGIN);
  const staged = path.join(temporary, 'runtime');
  const converter = path.join(home, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs');
  assert.ok(fs.lstatSync(converter).isFile() && real(converter) === converter, 'redirected GSD converter');
  checked(process.execPath, [path.join(host, 'scripts/gen-codex-shipyard.cjs'),
    '--plugin', plugin, '--out', staged, '--codex-home', home, '--bundle-root', bundleRoot, '--phase', '2',
    '--project-dir', project, '--capabilities', capabilitiesFile, '--gsd-lib', converter],
  { cwd: project, env: { ...env, GSD_RUNTIME: 'codex', SHIPYARD_RUNTIME: 'codex', SHIPYARD_CODEX_MARKETPLACE: marketplace ? '1' : '0' } });
  compareTree(path.join(staged, 'bundle'), bundleRoot, { installShells: true });
  compareTree(path.join(staged, 'skills'), skillRoot, { accept: name => name.split('/')[0].startsWith('shipyard-') });
  compareTree(path.join(staged, 'agents'), agentsDir, { accept: name => /^shipyard-.*\.toml$/.test(name) });
  compareFile(path.join(staged, 'manifest.json'), manifestFile);

  const config = path.join(home, 'config.toml');
  assert.ok(fs.lstatSync(config).isFile() && real(config) === config, 'redirected Codex configuration');
  const registrations = fs.readFileSync(config, 'utf8').match(/^# shipyard-agents:begin[^\n]*\n[\s\S]*?^# shipyard-agents:end$/gm);
  assert.deepEqual(registrations, [fs.readFileSync(path.join(staged, 'config.fragment.toml'), 'utf8').trimEnd()],
    'installed role registrations differ');
  const provenanceFile = path.join(agentsDir, '.shipyard-provenance.json');
  const provenance = readJsonRegular(provenanceFile);
  const sourceVersion = json(path.join(plugin, '.claude-plugin/plugin.json')).version;
  assert.equal(provenance.schema, 'shipyard.host-provenance.v1');
  assert.equal(provenance.dirty, false, 'installer provenance is dirty');
  assert.equal(provenance.version, marketplace ? identity.version : sourceVersion, 'installed provenance version');
  assert.ok(provenance.source_sha === null || provenance.source_sha === identity.source_oid, 'installer source OID differs');
  const marker = path.join(home, 'shipyard-plugin/installed.json');
  if (fs.existsSync(marker)) assert.equal(readJsonRegular(marker).build, identity.package_sha256, 'installed package digest differs');

  const skill = path.join(skillRoot, DELIVERY_SKILL);
  const launcher = deliveryRoutes(fs.readFileSync(skill, 'utf8')).probe[1];
  assert.equal(launcher, path.join(scripts, 'epic-coordinator.cjs'), 'generated skill selects a different launcher');
  const installedDigest = digestInstalledBundle({ ...resolved, scriptDir: scripts });
  const installedIdentity = JSON.parse(checked(process.execPath, ['-e',
    'console.log(JSON.stringify(require(process.argv[1]).installedIdentity()))', path.join(scripts, 'epic-runtime.cjs')],
  { cwd: project, env }));
  assert.deepEqual(installedIdentity, { installed_bundle_sha256: installedDigest, source_oid: provenance.source_sha,
    package_sha256: fs.existsSync(marker) ? identity.package_sha256 : null }, 'installed runtime identity differs from verified files');
  const codex = checked('/bin/sh', ['-c', 'command -v codex'], { env, cwd: project });
  assert.ok(path.isAbsolute(codex), 'Codex launcher must resolve to an absolute path');
  fs.accessSync(codex, fs.constants.X_OK);
  return {
    installed_bundle_sha256: installedDigest,
    paths: { codex: real(codex), codex_home: home, bundle: bundleRoot, scripts, launcher, skill,
      host: path.join(scripts, 'codex-delivery-host.cjs'), runtime_host: path.join(scripts, 'codex-runtime-host.cjs'),
      dispatcher: path.join(scripts, 'deliver-dispatch.cjs'), manifest: manifestFile, provenance: provenanceFile, converter,
      roles: resolved.manifest.agent_files.map(file => path.join(agentsDir, file)) },
  };
}

function deliveryRoutes(skill) {
  const boundary = skill.indexOf('### Explicit Codex epic enrollment');
  const tracker = skill.indexOf('### Tracker eligibility read', boundary);
  assert.ok(skill.indexOf('## Step 1 — Scope selection') < boundary && boundary > 0 && tracker > boundary);
  const ingress = skill.slice(boundary, tracker);
  assert.match(ingress, /An ordinary Codex call without `--epic-enrollment` continues to the\s+tracker read and Step 2/);
  assert.match(ingress, /Keep the invocation in this route when held/);
  const commands = [...ingress.matchAll(/^node "([^"\n]+\/epic-coordinator\.cjs)" (probe|start) --graph-dir "\$GRAPH" --phase "\$PHASE" --enrollment-id "\$ENROLLMENT"$/gm)];
  assert.deepEqual(commands.map(match => match[2]), ['probe', 'start']);
  return Object.fromEntries(commands.map(([, script, verb]) => [verb, ['node', script, verb]]));
}

function fixtureEnv(directory) {
  const home = path.join(directory, 'home');
  const bin = path.join(directory, 'bin');
  const tmp = path.join(directory, 'tmp');
  for (const dir of [home, bin, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const cli of ['npm', 'npx', 'curl', 'wget', 'gh', 'ssh']) {
    write(path.join(bin, cli), '#!/bin/sh\necho unexpected external command >&2\nexit 99\n', 0o755);
  }
  write(path.join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = --version ]; then echo codex-cli 0.169.1; exit 0; fi\nexit 99\n', 0o755);
  return { PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter), HOME: home, TMPDIR: tmp,
    LANG: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

function install(packageDir, directory, project, baseEnv) {
  const home = path.join(directory, 'codex');
  const capabilities = path.join(directory, 'capabilities.json');
  writeJson(capabilities, codexCapabilities());
  write(path.join(home, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs'),
    'module.exports = { convertClaudeCommandToCodexSkill: x => x, convertClaudeToCodexMarkdown: x => x };\n');
  write(path.join(home, 'gsd-core/bin/gsd-tools.cjs'), `
const fs = require('node:fs'), path = require('node:path');
if (process.argv[2] !== 'capability' || process.argv[3] !== 'install') process.exit(99);
fs.cpSync(process.argv[4], path.join(process.env.GSD_CAPABILITIES_DIR, 'delivery-pipeline'), { recursive: true });
`);
  const env = { ...baseEnv, CODEX_HOME: home, AGENTS_SKILLS_DIR: path.join(home, 'shipyard-native-skills'),
    TMPDIR: path.join(home, '.shipyard-tmp'), SHIPYARD_CODEX_MARKETPLACE: '1', SHIPYARD_GSD_AUTO_INSTALL: '0',
    SHIPYARD_CODEX_CAPABILITIES_FILE: capabilities };
  checked('/bin/bash', [path.join(packageDir, 'host/scripts/install-shipyard-codex.sh'), '--phase', '2', '--project-dir', project],
    { cwd: project, env });
  return { env, home, scripts: path.join(home, 'shipyard/scripts'), skill: path.join(env.AGENTS_SKILLS_DIR, DELIVERY_SKILL) };
}

function verifyOfflineInstallation(temporary, packageDir, identity) {
  const project = path.join(temporary, 'offline-project');
  fs.mkdirSync(project);
  const installed = install(packageDir, temporary, project, fixtureEnv(temporary));
  return { ...verifyInstallation({ packageDir, project, env: installed.env, installedRoot: installed.home, temporary, identity }),
    installation: 'disposable' };
}

function strictArgs(args) {
  const keys = new Map([['--package-dir', 'packageDir'], ['--installed-root', 'installedRoot'], ['--expected-source-oid', 'expectedOid']]);
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = keys.get(args[index]);
    const value = args[index + 1];
    assert.ok(key && value && !value.startsWith('--') && !Object.hasOwn(options, key), `invalid aggregate selector ${args[index]}`);
    options[key] = value;
  }
  if (options.installedRoot) assert.ok(options.packageDir && options.expectedOid, 'pilot verification requires all three selectors');
  return options;
}

function initRepository(root, env) {
  fs.mkdirSync(root, { recursive: true });
  git(root, env, 'init', '-q', '-b', 'main');
  git(root, env, 'config', 'user.name', 'Phase 57 fixture');
  git(root, env, 'config', 'user.email', 'phase57@example.invalid');
  git(root, env, 'config', 'commit.gpgsign', 'false');
}

function commit(root, env, message) {
  git(root, env, 'add', '--all');
  git(root, env, 'commit', '-qm', message);
  return git(root, env, 'rev-parse', 'HEAD');
}

function projectFixture(directory, env, layout = 'tracked', { shipyard = false } = {}) {
  const root = path.join(directory, 'project');
  const remote = path.join(directory, 'origin.git');
  const graph = path.join(root, '.planning/graph');
  const config = path.join(root, '.planning/config.json');
  const rows = {};
  initRepository(root, env);
  git(root, env, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, env, 'remote', 'add', 'origin', 'https://github.com/example/phase57.git');
  if (layout === 'ignored') write(path.join(root, '.gitignore'), '.planning/graph/\n');
  for (const phase of [57, 58]) {
    const first = `T-${phase}-01`;
    const second = `T-${phase}-02`;
    const plan = `.planning/phases/${phase}-fixture/${phase}-01-PLAN.md`;
    write(path.join(root, plan), `---\nphase: "${phase}"\nplan: "01"\nfiles_modified: [part-${phase}.txt]\n---\n`);
    rows[first] = { phase, plan, depends_on: [], files: [`part-${phase}.txt`], branch: `ticket/${first}`, epic: `epic/${phase}` };
    rows[second] = { phase, depends_on: [first], files: [`successor-${phase}.txt`], branch: `ticket/${second}`, epic: `epic/${phase}` };
  }
  writeJson(path.join(graph, 'tickets.json'), { tickets: rows,
    epics: Object.fromEntries([57, 58].map(phase => [phase, { branch: `epic/${phase}`, repos: [null], base: null }])) });
  writeJson(config, { git: { base_branch: 'main' } });
  if (shipyard) writeJson(path.join(root, 'plugins/delivery-pipeline/.claude-plugin/plugin.json'), { name: 'shipyard' });
  write(path.join(root, 'part-57.txt'), '0\n');
  write(path.join(root, 'part-58.txt'), '0\n');
  const base = commit(root, env, 'fixture base');
  git(root, env, 'push', '-q', remote, 'main', `${base}:refs/heads/epic/57`, `${base}:refs/heads/epic/58`);
  assert.equal(git(root, env, 'ls-files', '.planning/graph/tickets.json') !== '', layout === 'tracked');
  return { root, remote, graph, config, rows, base };
}

function enroll(f, env, scripts, identity, entries = { pilot: 57 }, limits = {}) {
  const runtime = require(path.join(scripts, 'epic-runtime.cjs'));
  const grants = Object.fromEntries(Object.entries(entries).map(([id, phase]) => {
    const scope = JSON.parse(checked(process.execPath, ['-e',
      'console.log(JSON.stringify(require(process.argv[1]).resolveScope(process.argv[2], Number(process.argv[3]))))',
      path.join(scripts, 'epic-coordinator.cjs'), f.graph, String(phase)], { cwd: f.root, env }));
    return [id, { ...scope.scope, repository: scope.repository, members: scope.members, members_sha256: scope.members_sha256,
      ...runtime.policyIdentity(), ...identity, runtime: 'codex', operator: 'fixture-operator', abort_authority: 'fixture-abort',
      expires_at: Date.now() + 120_000, startup_timeout_ms: 6000, poll_ms: 100, retry_timeout_ms: 4000, grace_ms: 2000, ...limits }];
  }));
  writeJson(f.config, { git: { base_branch: 'main' }, ship: { epic_enrollments: grants } });
  const head = commit(f.root, env, 'fixture protected approvals');
  git(f.root, env, 'push', '-q', f.remote, 'main');
  return head;
}

function installedRoute(installed, f, verb, phase = 57, enrollment = 'pilot') {
  const routes = deliveryRoutes(fs.readFileSync(installed.skill, 'utf8'));
  const [node, launcher, command] = routes[verb] ?? [...routes.probe.slice(0, 2), verb];
  const args = [launcher, command, '--graph-dir', f.graph, '--phase', String(phase)];
  if (verb !== 'status') args.push('--enrollment-id', enrollment);
  const runResult = run(node, args, { cwd: f.root, env: installed.env });
  return { code: runResult.status, result: JSON.parse(runResult.stdout) };
}

function effectFile(directory, phase) { return path.join(directory, `effects-${phase}.json`); }
function ownerFile(directory, phase) { return path.join(directory, `owner-${phase}.json`); }
function signalFile(directory, phase, signal) { return path.join(directory, `${phase}-${signal}`); }

function absent(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

function readOptional(file) {
  try { return json(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function testAuthority(directory, scripts, options, info) {
  const phase = info.scope.phase;
  const file = ownerFile(directory, phase);
  const identity = { repository: info.common, graph_dir: info.scope.graph_dir, phase };
  const store = require(path.join(scripts, 'run-store.cjs')).createRunStore({ storeDir: path.join(directory, `locks-${phase}`) });
  const read = () => readOptional(file) || { identity, mode: 'legacy', owner: null, checkpoint: null };
  const transact = fn => store.transact(() => {
    const row = read();
    const result = fn(row);
    writeJson(file, row);
    return result || row;
  });
  const assertCurrent = (row, binding) => {
    assert.deepEqual({ ...identity, epoch: row.owner.epoch, lease_id: row.owner.lease_id }, binding);
    assert.equal(row.owner.pid, process.pid);
    assert.ok(row.owner.expires_at > Date.now());
  };
  return {
    read, assertCurrent,
    begin({ mode }) {
      return transact(row => {
        const previous = row.owner;
        if (previous?.expires_at > Date.now()) throw Object.assign(new Error('held'), { code: 'EPIC_LEASE_HELD' });
        const takeover = previous && options.reconcileEpic({ ...row, reason: 'takeover' });
        if (previous) assert.ok(takeover?.owner_quiescent);
        row.membership = info.members;
        row.checkpoint ??= { recovery: {}, intents: {}, handoff: {} };
        row.mode = previous ? row.mode : mode;
        row.owner = { pid: process.pid, owner_id: options.ownerId, epoch: previous ? previous.epoch + 1 : 0,
          lease_id: randomUUID(), expires_at: Date.now() + 2200, ...(takeover && { reconciliation: takeover.evidence }) };
        return { ...row, binding: { ...identity, epoch: row.owner.epoch, lease_id: row.owner.lease_id } };
      });
    },
    update(binding, fn) {
      return transact(row => {
        assertCurrent(row, binding);
        fn(row.checkpoint);
        row.owner.expires_at = Date.now() + 2200;
      });
    },
    setMode(binding, mode) {
      const updated = transact(row => {
        assertCurrent(row, binding);
        assert.equal(mode, { legacy: 'draining', draining: 'active', active: 'rollback', rollback: 'legacy' }[row.mode]);
        const reason = { active: 'activate', legacy: 'rollback-complete' }[mode];
        if (reason) {
          const proof = options.reconcileEpic({ ...row, reason });
          assert.ok(proof?.owner_quiescent);
          (row.cutover ??= {})[reason] = proof.evidence;
        }
        row.mode = mode;
      });
      if (mode === 'rollback' && readOptional(signalFile(directory, phase, 'interrupt-rollback'))) {
        process.kill(process.pid, 'SIGKILL');
      }
      return updated;
    },
  };
}

const REQUIRED_PROOFS = {
  launch_successor: ['owner', 'current_target', 'prerequisites', 'capacity', 'admission_fence'],
  publish: ['owner', 'current_target', 'authenticated_receipt', 'artifact', 'publication_fence'],
  observe_ci: ['publication', 'current_target', 'ci_window', 'ci_observation'],
  merge: ['owner', 'current_target', 'ci_observation', 'current_review', 'merge_policy', 'branch_protection', 'merge_fence'],
  aggregate_handoff: ['owner', 'current_target', 'integration_review', 'architecture_review', 'handoff_fence'],
  integration_landing: ['integration_landing', 'target_reachability'],
};

function fixtureRuntime(f, directory, scripts, info, controller) {
  const runtime = require(path.join(scripts, 'epic-runtime.cjs'));
  const { scope } = info;
  const { phase } = scope;
  const [ticket, successor] = info.members;
  const epic = `epic/${phase}`;
  const ticketBranch = `ticket/${ticket}`;
  const worktree = path.join(directory, ticket);
  const file = effectFile(directory, phase);
  const rootEnv = process.env;
  const ref = name => git(f.remote, rootEnv, 'rev-parse', `refs/heads/${name}`);
  const signal = name => readOptional(signalFile(directory, phase, name));
  const read = () => readOptional(file) || { events: [], submissions: 0, admissions: [], receipts: [] };
  const mutate = (context, apply) => {
    controller.assertCurrent(controller.read(), context.binding);
    const row = read();
    apply(row);
    writeJson(file, row);
  };
  let published;
  const attempt = (kind, member, lineage = {}) => ({ intent_id: `${kind}-${member}`, attempt_id: `${kind}-${member}`,
    dispatch_id: null, run_id: null, native_dispatch_id: null, receipt_id: null, process_group: null, ...lineage });
  function action(kind, epoch, head, base, extra = {}) {
    const native = ['publish', 'launch_successor'].includes(kind);
    return { scope, epoch, kind, ticket, pr: native ? null : phase, head, base, base_ref: epic, issue: null,
      runtime: native ? 'codex' : null, target: null, target_ref: null, attempt: null, ...extra };
  }
  const evidence = (keys, locator) => Object.fromEntries(keys.map(key => [key, locator]));
  const linked = member => attempt('launch', member, { dispatch_id: `dd-${randomUUID()}`, run_id: `run-${member}`,
    native_dispatch_id: `native-${member}` });
  const ready = action => ({ eligible: [{ kind: 'action', action }] });
  let selectedLaunch;
  return runtime.driveRuntime(info, {
    owner: controller.read,
    probe: () => ({ cutover: { capability: 'cutover', state: 'proven' } }),
    inventory({ view, reason }) {
      const prior = view.owner;
      const ownerQuiescent = reason !== 'takeover' || (absent(prior.pid) && absent(-prior.pid));
      const processPid = read().pending?.pid;
      if (reason === 'takeover' && processPid && !signal('receipt')) {
        throw runtime.refusal('cutover', 'fixture_executor_unsettled', 'finish_fixture_executor');
      }
      return { complete: true, reason, scope, checkpoint_sha256: runtime.digest(view.checkpoint),
        owner_epoch: prior?.epoch ?? null, lease_id: prior?.lease_id ?? null,
        owner_quiescent: ownerQuiescent, local_effects_accounted: true, shared_effects_accounted: true,
        previous_writers_quiescent: true, targets_verified: true, targets: [], evidence: { fixture: 'local-inventory' } };
    },
    refresh({ binding }) {
      controller.assertCurrent(controller.read(), binding);
      published = { ok: true, epoch: binding.epoch, anchor: `scope-${phase}-${binding.epoch}-${randomUUID()}`,
        observed_at: Date.now(), head: git(worktree, rootEnv, 'rev-parse', 'HEAD'), base: ref(epic), integrationBase: ref('main') };
      return { ok: true, publication: 'committed', quiescent: true };
    },
    view({ binding }) {
      const row = read();
      const { epoch, head, base, integrationBase } = published;
      assert.equal(epoch, binding.epoch);
      const front = { ...published, tracker: { kind: 'disabled' } };
      if (row.pending) return { ...front, unresolved: [{ action: row.pending.action, stage: row.pending.stage }] };
      if (!row.receipts.length) {
        selectedLaunch ??= linked(ticket);
        return { ...front, ...ready(action('launch_successor', epoch, head, base, { attempt: selectedLaunch })) };
      }
      if (!row.publication) return { ...front, ...ready(action('publish', epoch, head, base,
        { attempt: { ...row.receipts[0], intent_id: `publish-${ticket}`, attempt_id: `publish-${ticket}` } })) };
      if (!row.ci?.green) return { ...front, ...ready(action('observe_ci', epoch, head, base)) };
      if (!row.landing) return { ...front, ...ready(action('merge', epoch, head, base, { attempt: attempt('merge', ticket) })) };
      if (row.admissions.length === 1) {
        if (selectedLaunch?.run_id !== `run-${successor}`) selectedLaunch = linked(successor);
        return { ...front, ...ready(action('launch_successor', epoch, head, base, { ticket: successor, attempt: selectedLaunch })) };
      }
      const settled = `settled-${phase}`;
      const subject = { ticket: null, pr: phase + 100, base_ref: 'main' };
      const landing = signal('landing');
      if (landing && row.handoff) {
        return { ...front, settled, integration: { kind: 'check_landing',
          action: action('integration_landing', epoch, row.handoff.head, row.handoff.base, subject) } };
      }
      if (!row.handoff || row.handoff.head !== base || row.handoff.base !== integrationBase) {
        return { ...front, settled, ...ready(action('aggregate_handoff', epoch, base, integrationBase,
          { ...subject, attempt: attempt('aggregate', `${phase}-${base}-${integrationBase}`) })) };
      }
      const integration = action('integration_landing', epoch, row.handoff.head, row.handoff.base, subject);
      return { ...front, settled, integration: { kind: 'human_action', reason: 'integration_merge_approval_required', action: integration } };
    },
    verify(action, context) {
      controller.assertCurrent(controller.read(), context.binding);
      const row = read();
      const locator = `fixture:${phase}:${action.head}:${action.base}`;
      const checked = { kind: 'ready', evidence: evidence(REQUIRED_PROOFS[action.kind], locator) };
      if (action.base_ref === epic) {
        assert.equal(action.base, ref(epic));
        assert.equal(action.head, git(worktree, rootEnv, 'rev-parse', 'HEAD'));
      } else {
        assert.equal(action.head, ref(epic));
      }
      if (action.kind === 'observe_ci') {
        assert.equal(row.publication.head, action.head);
        const green = signal('ci')?.head === action.head;
        if (row.ci?.green !== green) mutate(context, current => {
          current.ci = { id: `ci-${phase}-${action.head}`, head: action.head, green };
          current.events.push(green ? 'ci-green' : 'ci-pending');
        });
        checked.facts = { ci: green ? 'green' : 'pending' };
      }
      if (action.kind === 'merge') {
        assert.equal(row.ci.head, action.head);
        assert.equal(row.publication.head, action.head);
        checked.facts = { ci: row.ci.green ? 'green' : 'pending',
          review: signal('ci')?.head === action.head ? 'approved' : 'pending', destination: 'stack' };
      }
      if (action.kind === 'aggregate_handoff') {
        assert.equal(action.base, ref('main'));
        const reviewed = signal('review');
        if (reviewed?.head !== action.head || reviewed.base !== action.base) {
          return { kind: 'human_action', reason: 'current_combined_review_required', evidence: { observation: locator } };
        }
      }
      if (action.kind === 'integration_landing') {
        const landing = signal('landing');
        assert.deepEqual(landing, { head: action.head, base: action.base, oid: action.head });
        git(f.remote, rootEnv, 'merge-base', '--is-ancestor', landing.oid, ref('main'));
        checked.facts = { integration: 'landed', landing_oid: landing.oid };
      }
      return checked;
    },
    request(action, context) {
      assert.equal(action.scope.phase, phase);
      assert.equal(action.epoch, context.binding.epoch);
      assert.ok(action.ticket === null || info.members.includes(action.ticket));
      const row = read();
      assert.equal(row.pending, undefined);
      if (action.kind === 'launch_successor') {
        const first = action.ticket === ticket;
        assert.ok(first ? !row.admissions.length : row.landing?.head === action.head);
        const target = signalFile(directory, phase, first ? 'receipt' : 'successor-receipt');
        const release = signalFile(directory, phase, first ? 'executor' : 'successor-release');
        if (!first) writeJson(release, { approved: true });
        const child = spawn(process.execPath, [__filename, '--fixture-executor', release, target,
          JSON.stringify({ ...action.attempt, head: action.head, base: action.base })],
        { detached: true, stdio: 'ignore', env: rootEnv });
        child.unref();
        mutate(context, current => {
          current.pending = { action, stage: 'spawned', pid: child.pid, target, capacity: action.attempt.dispatch_id };
          current.admissions.push({ ticket: action.ticket, head: action.head, base: action.base, epoch: action.epoch,
            dispatch: action.attempt.dispatch_id });
          current.events.push(first ? 'executor-linked' : 'successor-linked');
        });
        return action.attempt.intent_id;
      }
      assert.equal(action.base, ref(action.base_ref));
      if (action.kind === 'publish' || action.kind === 'merge') {
        const destination = action.kind === 'publish' ? ticketBranch : epic;
        assert.equal(git(worktree, rootEnv, 'rev-parse', 'HEAD'), action.head);
        if (action.kind === 'merge') {
          assert.equal(ref(ticketBranch), action.head);
          assert.ok(row.ci.green && row.ci.head === action.head);
        }
        checked(process.execPath, [path.join(scripts, 'publish-gate.cjs'), '--worktree', worktree, '--base', action.base,
          '--head', action.head, '--ticket', ticket, '--project-root', f.root], { cwd: worktree, env: rootEnv });
        git(worktree, rootEnv, 'push', '-q', f.remote, `${action.head}:refs/heads/${destination}`);
      }
      mutate(context, current => {
        current.pending = { action, stage: 'remote_requested' };
        if (action.kind === 'merge') current.submissions++;
        current.events.push(`${action.kind}-requested`);
      });
      return action.attempt.intent_id;
    },
    async reconcile({ action: original }, context) {
      const row = read();
      const { pending } = row;
      assert.deepEqual(pending.action, original);
      const lineage = { ...original.attempt };
      let result;
      let proof;
      if (original.kind === 'launch_successor') {
        assert.equal(pending.capacity, lineage.dispatch_id, 'original admission must retain its capacity through settlement');
        const receipt = readOptional(pending.target);
        if (!receipt || !absent(-pending.pid)) throw runtime.refusal('linked_receipt', 'fixture_executor_pending', 'observe_fixture_receipt');
        const linkedResult = await runtime.reconcileLinked(original, `successor-${lineage.dispatch_id.slice(3)}`, {
          boundary: { reconcileEpicNative() {
            assert.deepEqual(receipt, { ...lineage, head: original.head, base: original.base, pid: pending.pid });
          } },
          settlementAllowed: true, graphDir: f.graph,
          readSettlement: () => ({ settled: true, receipt_verified: true, local_quiescent: true, guard_duties_settled: true,
            shared_settled: true, remote_disposition: true, lineage: { ...lineage, receipt_id: `receipt-${receipt.pid}`,
              process_group: `group-${receipt.pid}` } }),
        });
        Object.assign(lineage, linkedResult.lineage);
        result = {};
        proof = 'authenticated_receipt';
      } else if (original.kind === 'publish') {
        assert.equal(ref(ticketBranch), original.head);
        result = { pr: phase, head: original.head, base: original.base };
        proof = 'publication_readback';
      } else if (original.kind === 'merge') {
        assert.equal(ref(epic), original.head);
        git(f.remote, rootEnv, 'merge-base', '--is-ancestor', original.base, original.head);
        result = { landing_oid: original.head, head: original.head, base: original.base };
        proof = 'landing_reachability';
      } else {
        assert.equal(ref(epic), original.head);
        assert.equal(ref('main'), original.base);
        result = { head: original.head, base: original.base, pr: original.pr };
        proof = 'handoff_readback';
      }
      mutate(context, current => {
        if (original.kind === 'launch_successor') current.receipts.push(lineage);
        if (original.kind === 'publish') current.publication = result;
        if (original.kind === 'merge') current.landing = result;
        if (original.kind === 'aggregate_handoff') current.handoff = result;
        current.events.push(`${original.kind}-settled`);
        delete current.pending;
      });
      return { kind: 'applied', prior_owner_quiescent: true, local_effects_quiescent: true, lineage, result,
        evidence: evidence(['owner_quiescence', 'local_quiescence', 'disposition', proof], `fixture:${original.attempt.intent_id}`) };
    },
  });
}

function fixtureEntry(directory, scripts, f, mode) {
  const entry = path.join(directory, `entry-${mode}.cjs`);
  write(entry, `require(${JSON.stringify(__filename)}).fixtureMain(${JSON.stringify({ directory, scripts, f, mode })});`);
  return entry;
}

function fixtureMain({ directory, scripts, f, mode }) {
  const coordinator = require(path.join(scripts, 'epic-coordinator.cjs'));
  let protectedRead;
  const github = (endpoint, { deadline }) => {
    const prefix = 'repos/example/phase57';
    if (endpoint === prefix) return { full_name: 'example/phase57', default_branch: 'main' };
    if (endpoint === `${prefix}/rules/branches/main`) return [{ type: 'pull_request' }];
    assert.equal(endpoint, `${prefix}/branches/main`);
    if (protectedRead?.deadline !== deadline) {
      protectedRead = { deadline, sha: git(f.remote, process.env, 'rev-parse', 'refs/heads/main') };
    }
    return { name: 'main', protected: true, commit: { sha: protectedRead.sha } };
  };
  const args = process.argv.slice(2);
  const identityFile = pid => path.join(directory, `process-${pid}.json`);
  if (args[0] === '_worker') {
    assert.equal(absent(-process.pid), false, 'fixture worker must own a detached process group');
    writeJson(identityFile(process.pid), { pid: process.pid, group: process.pid, started: randomUUID() });
  }
  const identifyProcess = pid => absent(pid) || absent(-pid) ? null : readOptional(identityFile(pid));
  const { runtime, controller } = mode === 'digest-only'
    ? { runtime() { assert.fail('mismatched installation reached runtime inspection'); }, controller() { return {}; } }
    : { runtime: (info, controller) => fixtureRuntime(f, directory, scripts, info, controller),
      controller: (info, options) => testAuthority(directory, scripts, options, info) };
  if (args.at(-1) === '--fixture-client') {
    args.pop();
    setInterval(() => {}, 1000);
  }
  return coordinator.cli(args, { entry: process.argv[1], github, controller, runtime, identifyProcess });
}

function fixtureExecutor(release, receipt, input) {
  const deadline = Date.now() + 30_000;
  const timer = setInterval(() => {
    if (Date.now() >= deadline) { clearInterval(timer); process.exitCode = 1; }
    if (!readOptional(release)?.approved) return;
    writeJson(receipt, { ...JSON.parse(input), pid: process.pid });
    clearInterval(timer);
  }, 30);
}

function fixtureCall(entry, f, env, phase, verb) {
  const args = [entry, verb, '--graph-dir', f.graph, '--phase', String(phase)];
  if (verb !== 'status') args.push('--enrollment-id', `pilot-${phase}`);
  const result = run(process.execPath, args, { cwd: f.root, env });
  return { code: result.status, ...JSON.parse(result.stdout) };
}

async function until(description, read, timeout = 7500) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (value) return value;
    await delay(35);
  } while (Date.now() < deadline);
  assert.fail(`timed out waiting for ${description}`);
}

function kill(pid, signal = 'SIGKILL') {
  try { process.kill(pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function closeClient(child) {
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  return closed;
}

function offlineOrigin(f, installed, directory) {
  const transport = path.join(directory, 'offline-git-ssh');
  fs.writeFileSync(transport, [
    '#!/bin/sh',
    'test "$#" = 2 && test "$1" = git@github.com || exit 75',
    'case "$2" in',
    '  "git-upload-pack "* ) exec git upload-pack "$SHIPYARD_TEST_ORIGIN" ;;',
    '  "git-receive-pack "* )',
    '    if test -n "$SHIPYARD_TEST_RECEIVES"; then printf "receive\\n" >> "$SHIPYARD_TEST_RECEIVES"; fi',
    '    exec git receive-pack "$SHIPYARD_TEST_ORIGIN" ;;',
    '  * ) exit 75 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o700 });
  const env = { ...installed.env, GIT_SSH: transport, GIT_SSH_VARIANT: 'simple', SHIPYARD_TEST_ORIGIN: f.remote };
  git(f.root, env, 'remote', 'set-url', 'origin', 'git@github.com:example/phase57.git');
  return env;
}

function createLifecycle(fixture, layout, installed, directory) {
  const f = projectFixture(directory, installed.env, layout);
  const env = offlineOrigin(f, installed, directory);
  const identity = { ...fixture.identity, installed_bundle_sha256: installed.verified.installed_bundle_sha256 };
  const approved = enroll(f, env, installed.scripts, identity, { 'pilot-57': 57, 'pilot-58': 58 });
  const ref = branch => git(f.remote, env, 'rev-parse', `refs/heads/${branch}`);
  const effects = phase => readOptional(effectFile(directory, phase));
  const signal = (phase, name, value) => writeJson(signalFile(directory, phase, name), value);
  const entry = fixtureEntry(directory, installed.scripts, f, 'lifecycle');
  const clients = [];
  const heads = {};
  for (const phase of [57, 58]) {
    git(f.root, env, 'push', '-q', f.remote, `${approved}:refs/heads/epic/${phase}`);
    const ticket = `T-${phase}-01`;
    const worktree = path.join(directory, ticket);
    git(f.root, env, 'worktree', 'add', '-q', '-b', `ticket/${ticket}`, worktree, approved);
    write(path.join(worktree, `part-${phase}.txt`), `${phase}\n`);
    heads[phase] = commit(worktree, env, `phase ${phase} change`);
  }
  fixture.cleanup.push(() => {
    for (const child of clients) child.kill('SIGKILL');
    for (const phase of [57, 58]) {
      const owner = readOptional(ownerFile(directory, phase))?.owner;
      if (owner?.pid) kill(-owner.pid);
      const pending = effects(phase)?.pending;
      if (pending?.pid) kill(-pending.pid);
    }
  });
  const call = (phase, verb) => fixtureCall(entry, f, env, phase, verb);
  const start = phase => {
    const child = spawn(process.execPath, [entry, 'start', '--graph-dir', f.graph, '--phase', String(phase),
      '--enrollment-id', `pilot-${phase}`, '--fixture-client'], { cwd: f.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    clients.push(child);
    let output = '';
    let error = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { error += chunk; });
    const accepted = until(`phase ${phase} client startup`, () => {
      assert.equal(child.exitCode, null, error);
      return output.endsWith('\n') && JSON.parse(output);
    });
    return { child, accepted };
  };
  const phaseSnapshot = phase => ({ effects: effects(phase), ref: ref(`epic/${phase}`),
    ticket: git(f.root, env, 'rev-parse', `ticket/T-${phase}-01`),
    worktree: git(path.join(directory, `T-${phase}-01`), env, 'status', '--porcelain', '--untracked-files=all'),
    board: sha256(fs.readFileSync(path.join(f.graph, 'tickets.json'))) });
  return { f, env, directory, ref, heads, approved, effects, signal, call, start, phaseSnapshot, scripts: installed.scripts };
}

async function waitOutcome(lifecycle, phase, predicate, description) {
  let last;
  try {
    return await until(description, () => {
      last = lifecycle.call(phase, 'status');
      return predicate(last) && last;
    });
  } catch (error) {
    throw new Error(`${error.message}\nstatus ${JSON.stringify(last)}\neffects ${JSON.stringify(lifecycle.effects(phase))}`, { cause: error });
  }
}

async function handoff(lifecycle, phase, head, base) {
  const { effects, signal } = lifecycle;
  const quiet = await waitOutcome(lifecycle, phase, row => row.outcome?.reason === 'current_combined_review_required'
    && row.outcome.action.head === head && row.outcome.action.base === base, 'current aggregate review hold');
  assert.equal(quiet.outcome.kind, 'human_action');
  signal(phase, 'review', { head, base });
  const hold = await waitOutcome(lifecycle, phase, row => row.outcome?.reason === 'integration_merge_approval_required'
    && row.outcome.action.head === head && row.outcome.action.base === base, 'aggregate integration approval hold');
  assert.equal(hold.outcome.kind, 'human_action');
  assert.deepEqual(effects(phase).handoff, { head, base, pr: phase + 100 });
}

async function externalLanding(lifecycle, phase, head, base) {
  const { f, env, signal, ref } = lifecycle;
  assert.equal(ref('main'), base);
  assert.equal(ref(`epic/${phase}`), head);
  git(f.remote, env, 'merge-base', '--is-ancestor', base, head);
  git(f.remote, env, 'update-ref', 'refs/heads/main', head, base);
  signal(phase, 'landing', { head, base, oid: head });
  const status = await waitOutcome(lifecycle, phase, row => row.outcome?.kind === 'complete', 'authoritative fixture landing');
  assert.equal(status.outcome.landing_oid, head);
}

function laterMerger(lifecycle, phase, firstHead) {
  const { f, env, ref, scripts, heads } = lifecycle;
  const refreshed = JSON.parse(checked('/bin/bash', [path.join(scripts, 'epic-branch.sh'), 'refresh', `epic/${phase}`, 'main'],
    { cwd: f.root, env }));
  assert.equal(refreshed.pushed, true);
  const combined = ref(`epic/${phase}`);
  assert.notEqual(combined, heads[phase]);
  assert.deepEqual(git(f.root, env, 'rev-list', '--parents', '-1', combined).split(' '), [combined, heads[phase], firstHead]);
  const currentChecks = ['part-57.txt', 'part-58.txt'].map(file => Number(git(f.root, env, 'show', `${combined}:${file}`)));
  assert.deepEqual(currentChecks, [57, 58], 'combined verification must run against both contributions at the refreshed head');
  return combined;
}

function withPackage(t) {
  const directory = scratch('installed');
  const cleanup = [];
  t.after(() => {
    try { for (const dispose of cleanup) dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const env = fixtureEnv(directory);
  const packageDir = build(ROOT, path.join(directory, 'package'), env);
  const identity = { source_oid: git(ROOT, env, 'rev-parse', 'HEAD'), ...packageIdentity(packageDir) };
  return { directory, env, packageDir, identity, cleanup };
}

function installAndVerify(fixture, name, project) {
  const temporary = path.join(fixture.directory, name);
  const installed = install(fixture.packageDir, temporary, project, fixture.env);
  const verified = verifyInstallation({ packageDir: fixture.packageDir, project, env: installed.env,
    installedRoot: installed.home, temporary, identity: fixture.identity });
  return { ...installed, verified };
}

function testGeneratedRoute(t) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env);
  const installed = installAndVerify(fixture, 'route', f.root);
  enroll(f, installed.env, installed.scripts,
    { ...fixture.identity, installed_bundle_sha256: installed.verified.installed_bundle_sha256 });
  const wrapper = fs.readFileSync(path.join(fixture.packageDir, 'skills/shipyard-deliver/SKILL.md'), 'utf8');
  assert.match(wrapper, /\$\{CODEX_HOME:-\$HOME\/\.codex\}\/shipyard-native-skills\/shipyard-deliver\/SKILL\.md/);
  assert.equal(real(installed.skill), installed.verified.paths.skill);
  const native = fs.readFileSync(installed.skill, 'utf8');
  const routes = deliveryRoutes(native);
  assert.equal(routes.start[1], installed.verified.paths.launcher);
  const step = /^node (.+\/drift-needed\.cjs) <T> --json\s+#/m.exec(native);
  assert.ok(step, 'ordinary generated Step 2 drift command');
  assert.equal(step[1], path.join(installed.scripts, 'drift-needed.cjs'));
  const drift = JSON.parse(checked(process.execPath, [step[1], 'T-57-01', '--json', '--graph', f.graph],
    { cwd: f.root, env: installed.env }));
  assert.equal(typeof drift.needed, 'boolean');
  assert.equal(typeof drift.reason, 'string');
  assert.equal(fs.existsSync(path.join(f.graph, 'runs')), false, 'ordinary route created an enrolled owner store');
}

function installApprovalFixture(directory, remote, { boardReads = false } = {}) {
  write(path.join(directory, 'bin/gh'), `#!/usr/bin/env node
const assert = require('node:assert/strict'), { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (${boardReads} && args[0] === 'pr' && args[1] === 'list') {
  console.log('[]');
  process.exit(0);
}
if (${boardReads} && args.slice(0, 4).join(' ') === 'api --method GET repos/example/phase57/pulls') {
  assert.ok(args.includes('--paginate'));
  assert.ok(args[args.indexOf('--jq') + 1].endsWith('| @json'));
  console.log('[]');
  process.exit(0);
}
if (${boardReads} && args[0] === 'api' && args[1] === 'repos/{owner}/{repo}/branches') {
  process.stdout.write(execFileSync('git', ['-C', ${JSON.stringify(remote)}, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/']));
  process.exit(0);
}
if (${boardReads} && args[0] === 'repo' && args[1] === 'view') {
  console.log(JSON.stringify({ defaultBranchRef: { name: 'main' }, nameWithOwner: 'example/phase57' }));
  process.exit(0);
}
assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
const prefix = 'repos/example/phase57';
let result;
if (args[3] === prefix) result = { full_name: 'example/phase57', default_branch: 'main' };
else if (args[3] === prefix + '/rules/branches/main') result = [{ type: 'pull_request' }];
else {
  assert.equal(args[3], prefix + '/branches/main');
  const sha = execFileSync('git', ['-C', ${JSON.stringify(remote)}, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
  result = { name: 'main', protected: true, commit: { sha } };
}
console.log(JSON.stringify(result));
`, 0o755);
}

function testProductionRefusal(t) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env);
  const installed = installAndVerify(fixture, 'refusal', f.root);
  installApprovalFixture(fixture.directory, f.remote);
  installProcessObservationFixture(fixture.directory, { preferNative: installed.env });
  const identity = { ...fixture.identity, installed_bundle_sha256: installed.verified.installed_bundle_sha256 };
  enroll(f, installed.env, installed.scripts, identity);
  const fallback = installedRoute(installed, f, 'probe');
  assert.equal(fallback.code, 2);
  assert.equal(fallback.result.reason, 'cutover_inventory_incompatible');
  const approval = enroll(f, installed.env, installed.scripts, identity,
    { pilot: 57 }, { cutover_evidence_path: path.join(fixture.directory, 'absent-native-inventory.json') });
  const file = path.join(f.graph, 'tickets.json');
  const before = fs.readFileSync(file);
  const refs = git(f.root, installed.env, 'show-ref');
  const remoteRefs = git(f.remote, installed.env, 'show-ref');
  const { code, result } = installedRoute(installed, f, 'probe');
  assert.equal(code, 0, JSON.stringify(result));
  assert.equal(result.kind, 'supported');
  assert.equal(result.capabilities.epic_controller.state, 'proven');
  assert.equal(result.capabilities.cutover.state, 'unproven');
  assert.equal(result.capabilities.cutover.reason, 'cutover_requires_native_restart_evidence');
  assert.equal(installedRoute(installed, f, 'start').result.reason, 'native_restart_evidence_unavailable');
  assert.equal(git(f.root, installed.env, 'rev-parse', 'HEAD'), approval);
  assert.equal(git(f.root, installed.env, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(git(f.root, installed.env, 'show-ref'), refs);
  assert.equal(git(f.remote, installed.env, 'show-ref'), remoteRefs);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(path.join(f.graph, 'runs')), false);
}

function isolatedAuthority(directory, env) {
  const preload = path.join(directory, 'isolated-authority.cjs');
  write(preload, `
require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(env.HOME)} });
if (process.send && process.env.MOVE_AGGREGATE) process.env.FIXTURE_AGGREGATE_WORKER = '1';
`);
  return { ...env, NODE_OPTIONS: '--require=' + preload };
}

function testInstalledAggregatePins(t) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env, 'tracked', { shipyard: true });
  const installed = installAndVerify(fixture, 'aggregate-dispatch', f.root);
  const env = isolatedAuthority(fixture.directory, offlineOrigin(f, installed, fixture.directory));
  git(f.root, env, 'checkout', '-qb', 'epic/57');
  write(path.join(f.root, 'part-57.txt'), 'aggregate contribution\n');
  const head = commit(f.root, env, 'aggregate contribution');
  git(f.root, env, 'push', '-q', 'origin', 'epic/57');
  const moved = git(f.root, env, 'commit-tree', 'HEAD^{tree}', '-p', head, '-m', 'moved revision');
  git(f.root, env, 'push', '-q', 'origin', `${moved}:refs/heads/fixture-moved`);
  const binding = JSON.parse(checked(process.execPath, ['-e', `
const { bindEpic, createRunController } = require(process.argv[1]);
console.log(JSON.stringify(createRunController({ leaseTtlMs: 120000 }).beginEpic(bindEpic({ graphDir: process.argv[2], phase: 57 })).binding));
`, path.join(installed.scripts, 'run-controller.cjs'), f.graph], { cwd: f.root, env }));
  const remotePr = path.join(fixture.directory, 'aggregate-pr.json');
  const submits = path.join(fixture.directory, 'aggregate-submissions');
  write(path.join(fixture.directory, 'bin/gh'), `#!/usr/bin/env node
const fs = require('node:fs'), { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const ref = name => 'refs/heads/' + name;
const git = (...args) => execFileSync('git', ['--git-dir=' + ${JSON.stringify(f.remote)}, ...args], { encoding: 'utf8' }).trim();
const subject = name => ({ ref: name, sha: git('rev-parse', ref(name)), repo: { full_name: 'example/phase57' } });
const endpoint = args.find(arg => arg.startsWith('repos/'));
const saved = ${JSON.stringify(remotePr)};
const pr = () => JSON.parse(fs.readFileSync(saved, 'utf8'));
if (endpoint?.endsWith('/pulls')) {
  if (process.env.FIXTURE_AGGREGATE_WORKER === '1') {
    git('update-ref', ref(process.env.MOVE_AGGREGATE), ${JSON.stringify(moved)});
  }
  console.log(JSON.stringify(fs.existsSync(saved) ? [pr()] : []));
} else if (endpoint?.endsWith('/pulls/77')) console.log(JSON.stringify(pr()));
else if (endpoint?.includes('/compare/')) console.log(JSON.stringify({ ahead_by: 1, base_commit: { sha: subject('main').sha } }));
else if (args[0] === 'pr' && args[1] === 'create' && args.includes('--draft')) {
  fs.appendFileSync(${JSON.stringify(submits)}, 'create\\n');
  fs.writeFileSync(saved, JSON.stringify({ number: 77, state: 'open', draft: true,
    title: args[args.indexOf('--title') + 1], body: fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'),
    html_url: 'https://github.com/example/phase57/pull/77', head: subject('epic/57'), base: subject('main') }));
} else process.exit(91);
`, 0o755);
  const call = (expectedHead, expectedBase, move) => run(process.execPath, [path.join(installed.scripts, 'deliver-dispatch.cjs'),
    'aggregate-pr', 'create', 'epic/57', 'main', '--expected-head', expectedHead, '--expected-base', expectedBase,
    '--graph', f.graph, '--phase', '57', '--binding', JSON.stringify(binding), '--repo', 'example/phase57'],
  { cwd: f.root, env: { ...env, ...(move && { MOVE_AGGREGATE: move }) } });
  for (const [expectedHead, expectedBase] of [[moved, f.base], [head, moved]]) {
    const result = call(expectedHead, expectedBase);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /differs from the expected commits/);
    assert.equal(fs.existsSync(submits), false);
  }
  for (const [branch, pinned] of [['epic/57', head], ['main', f.base]]) {
    const result = call(head, f.base, branch);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /changed during verification/);
    assert.equal(git(f.remote, env, 'rev-parse', 'refs/heads/' + branch), moved);
    assert.equal(fs.existsSync(submits), false);
    git(f.remote, env, 'update-ref', 'refs/heads/' + branch, pinned, moved);
  }
  const created = call(head, f.base);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).pr, 77);
  assert.deepEqual([json(remotePr).head.sha, json(remotePr).base.sha, json(remotePr).draft], [head, f.base, true]);
  assert.equal(fs.readFileSync(submits, 'utf8'), 'create\n');
}

function retainInstalledExecutorFixture(scripts, f, worktree, home) {
  const { createHash, createHmac, randomUUID } = require('node:crypto');
  const { bindEpic, bindEffectTarget, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { createGraphRunStore, digest } = require(path.join(scripts, 'run-store.cjs'));
  const { stableStringify } = require(path.join(scripts, 'model-policy.cjs'));
  const boundary = require(path.join(scripts, 'dispatch-boundary.cjs'));
  const artifacts = require(path.join(scripts, 'role-artifact.cjs'));
  const wait = require(path.join(scripts, 'wait-events.cjs'));
  const ticket = 'T-57-01';
  const row = f.rows[ticket];
  const attempt = 'successor-' + randomUUID();
  const dispatch = 'dd-' + randomUUID();
  const native = randomUUID();
  const receiptStore = path.join(home, 'offline-receipts');
  const recorder = boundary.createDurableRecorder(receiptStore);
  let receiptDigest;
  const controller = createRunController({ leaseTtlMs: 120000, observeEffect: () => ({
    owner_quiescent: true, disposition: 'applied', evidence: { receipt_digest: receiptDigest },
  }) });
  const { binding } = controller.beginEpic(bindEpic({ graphDir: f.graph, phase: 57 }));
  const reserved = controller.reserveEffect(binding, { intentId: attempt, action: 'create', base: f.base,
    target: bindEffectTarget({ worktree, ticket, branch: row.branch, managedWorktree: worktree }) });
  assert.equal(controller.linkEffect(binding, attempt).granted, true);

  const epic = { attempt, capacity_id: attempt, graph_dir: f.graph, epoch: binding.epoch, role: 'executor', runtime: 'codex',
    ticket, dispatch_id: native, controller_dispatch_id: dispatch, fingerprint: reserved.claim.fingerprint };
  const proof = { boundary: 'adr-014.dispatch-boundary', status: 'verified', dispatch_id: native,
    launch_id: 'offline-executor', policy_hash: 'a'.repeat(64) };
  const record = { dispatch_id: native, ticket, epic,
    receipt: { ...proof, role: 'executor', runtime: 'codex', compliance: 'verified', compliance_proof: proof } };
  const hash = value => createHash('sha256').update(value).digest('hex');
  const key = fs.readFileSync(path.join(home, '.shipyard-dispatch-authority-' + hash(receiptStore) + '.key'));
  const seal = (kind, payload) => {
    const file = path.join(receiptStore, kind + '-' + hash(native) + '.json');
    fs.writeFileSync(file, JSON.stringify({ format: 'adr-014.durable-boundary.v1', payload,
      integrity: { algorithm: 'hmac-sha256', mac: createHmac('sha256', key).update(stableStringify(payload)).digest('hex') } }));
    return file;
  };
  seal('reservation', { dispatch_id: native, reserved_at: new Date().toISOString(), epic });
  const receiptFile = seal('record', record);
  receiptDigest = digest(recorder.getVerifiedRecord(native));
  assert.equal(receiptDigest, digest(record));

  fs.writeFileSync(path.join(worktree, artifacts.PR_BODY_NAME), `Ticket: ${ticket}\n\nRecovered contribution.\n`);
  fs.writeFileSync(path.join(worktree, artifacts.EVIDENCE_NAME), 'Offline verifier reported a committed result.\n');
  const artifact = artifacts.seal({ role: 'executor', worktreePath: worktree, base: 'origin/' + row.epic, recorder,
    dispatchId: native, ticket, result: { status: 'committed', id: ticket, summary: 'Offline result', blocking_count: 0 } });
  const outer = path.join(home, '.local/state/shipyard/dispatch', dispatch);
  fs.mkdirSync(outer, { recursive: true });
  const result = path.join(outer, 'result.jsonl');
  fs.writeFileSync(result, JSON.stringify({ id: ticket, status: 'committed', artifact, boundary_store: receiptStore,
    dispatch_id: native, run_id: 'offline-run' }) + '\n');
  const pid = 2147483647;
  fs.writeFileSync(path.join(outer, 'record.json'), JSON.stringify({ dispatch_id: dispatch, pid, attempt,
    graph_dir: f.graph, ticket, runtime: 'codex', role: 'executor', boundary_store: receiptStore, result }));
  controller.updateEpic(binding, checkpoint => {
    checkpoint.recovery.admission = { attempts: { [attempt]: { attempt, kind: 'successor', status: 'settled',
      epoch: binding.epoch, ticket, repository: 'github:example/phase57', worktree, checkout: { common: binding.repository },
      branch: 'refs/heads/' + row.branch, head: f.base, plan: hash(fs.readFileSync(path.join(f.root, row.plan))),
      fingerprint: reserved.claim.fingerprint, dispatch_id: dispatch, dispatched: 'linked', detached_pid: pid,
      base: { base: row.epic, ref: 'refs/remotes/origin/' + row.epic, oid: f.base, inherited: {} },
      native_dispatch: { dispatch_id: native, receipt_store: receiptStore, receipt_digest: receiptDigest,
        spawn_started: true, child_pid: pid, quiescent: true, result_digest: digest(artifact) },
    } } };
  });
  controller.settleEffect(binding, attempt);
  const state = { [ticket]: { status: 'branched', branch: row.branch, base: row.epic, base_oid: f.base } };
  const board = JSON.stringify(state), front = JSON.stringify({ actionable: { publish: [ticket] }, waiting: {} });
  const observation = { scheduling: {}, tickets: state };
  const { candidateDigests } = require(path.join(scripts, 'epic-admission.cjs'));
  observation.admission = wait.candidateRevisions(null, candidateDigests({
    graphDir: f.graph, tickets: f.rows, state, observation, ids: [ticket],
  }));
  const at = new Date().toISOString();
  for (const [name, data] of Object.entries({ 'delivery-state': board, 'delivery-front': front,
    'delivery-state-meta': JSON.stringify({ schema_version: 1, generation: 1, observation_generation: 1,
      generated_at: at, observed_at: at, generation_identity: randomUUID(), observation_projection: observation,
      binding: { schema_version: 1, observation_generation: 1, state_digest: wait.digest(board),
        front_digest: wait.digest(front), observation_digest: wait.digest(observation) } }) })) {
    fs.writeFileSync(path.join(f.graph, name + '.json'), data);
  }
  assert.equal(createGraphRunStore(f.graph).compareAndSetPublicationHead(null, wait.publicationHead(f.graph)), true);
  return { binding, attempt, receiptFile, receiptDigest, receiptStore, native, artifact };
}

function testInstalledRecoveredPublication(t) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env, 'tracked', { shipyard: true });
  const installed = installAndVerify(fixture, 'publication-dispatch', f.root);
  const env = isolatedAuthority(fixture.directory, offlineOrigin(f, installed, fixture.directory));
  const ticket = 'T-57-01';
  const row = Object.assign(f.rows[ticket], { pr_base: 'epic/57', title: 'Recovered contribution' });
  const graph = path.join(f.graph, 'tickets.json');
  writeJson(graph, { ...json(graph), tickets: f.rows });
  f.base = commit(f.root, env, 'configure publication fixture');
  git(f.root, env, 'push', '-q', 'origin', 'main', `${f.base}:refs/heads/epic/57`);
  git(f.root, env, 'fetch', '-q', 'origin');
  const worktree = path.join(fixture.directory, 'ticket-worktree');
  git(f.root, env, 'worktree', 'add', '-qb', row.branch, worktree, f.base);
  write(path.join(worktree, 'part-57.txt'), 'recovered contribution\n');
  const head = commit(worktree, env, 'original executor change');
  const old = JSON.parse(checked(process.execPath, ['-e',
    `const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
console.log(JSON.stringify((${retainInstalledExecutorFixture.toString()})(...JSON.parse(process.argv[1]))));`,
    JSON.stringify([installed.scripts, f, worktree, env.HOME])], { cwd: worktree, env }));
  const binding = JSON.parse(checked(process.execPath, ['-e', `
const assert = require('node:assert/strict'), path = require('node:path');
const [scripts, graph, source] = process.argv.slice(1);
const original = JSON.parse(source);
const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
const { createGraphRunStore, epicKey } = require(path.join(scripts, 'run-store.cjs'));
createGraphRunStore(graph).transact(state => {
  const owner = state.epics[epicKey(original)].owner;
  assert.throws(() => process.kill(owner.pid, 0), { code: 'ESRCH' });
  owner.expires_at = Date.now() - 1;
  owner.acquired_at = owner.heartbeat_at = owner.expires_at - 1;
});
const controller = createRunController({ leaseTtlMs: 120000, reconcileEpic: ({ owner }) => ({
  lease_id: owner.lease_id, epoch: owner.epoch, owner_quiescent: true, local_effects_accounted: true,
  evidence: { previous_process_exited: true },
}) });
console.log(JSON.stringify(controller.beginEpic(bindEpic({ graphDir: graph, phase: 57 })).binding));
`, installed.scripts, f.graph, JSON.stringify(old.binding)], { cwd: worktree, env }));
  assert.equal(binding.epoch, 1);
  env.SHIPYARD_EPIC_BINDING = JSON.stringify(binding);
  env.SHIPYARD_TEST_RECEIVES = path.join(fixture.directory, 'ticket-receives');
  const remotePr = path.join(fixture.directory, 'ticket-pr.json');
  write(path.join(fixture.directory, 'bin/gh'), `#!/usr/bin/env node
const fs = require('node:fs'), { execFileSync } = require('node:child_process');
const args = process.argv.slice(2), endpoint = args.find(arg => arg.startsWith('repos/'));
const saved = ${JSON.stringify(remotePr)};
const pr = () => JSON.parse(fs.readFileSync(saved, 'utf8'));
const flag = name => args[args.indexOf(name) + 1];
const ref = name => ({ ref: name, repo: { full_name: 'example/phase57' },
  sha: execFileSync('git', ['--git-dir=' + ${JSON.stringify(f.remote)}, 'rev-parse', 'refs/heads/' + name], { encoding: 'utf8' }).trim() });
if (endpoint?.endsWith('/pulls')) console.log(JSON.stringify(fs.existsSync(saved) ? [pr()] : []));
else if (endpoint?.endsWith('/pulls/77')) console.log(JSON.stringify(pr()));
else if (endpoint?.endsWith('/pulls/77/files')) console.log(JSON.stringify([[{ filename: '.shipyard-evidence.md' }]]));
else if (endpoint?.endsWith('/labels')) console.log(JSON.stringify([[{ name: 'pdf-review:skip' }]]));
else if (args[0] === 'pr' && args[1] === 'list') {
  const rows = fs.existsSync(saved) ? [pr()] : [];
  console.log(JSON.stringify(rows.map(row => ({ number: row.number, headRefName: row.head.ref, baseRefName: row.base.ref }))));
}
else if (args[0] === 'pr' && args[1] === 'create' && args.includes('--draft')) {
  fs.writeFileSync(saved, JSON.stringify({ number: 77, state: 'open', draft: true, title: flag('--title'),
    body: fs.readFileSync(flag('--body-file'), 'utf8'), html_url: 'https://github.com/example/phase57/pull/77',
    head: ref(flag('--head')), base: ref(flag('--base')) }), { flag: 'wx' });
  process.exit(65);
} else process.exit(92);
`, 0o755);
  const dispatch = path.join(installed.scripts, 'deliver-dispatch.cjs');
  const selectors = [ticket, '--graph-dir', f.graph, '--claim', old.attempt];
  const publish = () => run(process.execPath, [dispatch, 'publish', ...selectors,
    '--boundary-store', old.receiptStore, '--dispatch-id', old.native, '--artifact', old.artifact.artifact_ref,
    '--artifact-digest', old.artifact.artifact_digest], { cwd: worktree, env });
  const receipt = fs.readFileSync(old.receiptFile);
  fs.writeFileSync(old.receiptFile, '{}');
  const refused = publish();
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /original executor receipt or process group could not be verified/);
  assert.equal(fs.existsSync(remotePr), false);
  assert.equal(git(f.root, env, 'ls-remote', 'origin', 'refs/heads/' + row.branch), '');
  fs.writeFileSync(old.receiptFile, receipt);
  const interrupted = publish();
  assert.equal(interrupted.status, 1, interrupted.stdout + interrupted.stderr);
  assert.ok(fs.existsSync(remotePr), interrupted.stderr);
  assert.equal(json(remotePr).head.sha, head);
  const observed = run(process.execPath, [dispatch, 'publish-reconcile', ...selectors], { cwd: worktree, env });
  assert.equal(observed.status, 0, observed.stderr);
  assert.notEqual(JSON.parse(observed.stdout).stage, 'reviewer-reinit');
  const recovered = publish();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).pr, 77);
  assert.equal(fs.readFileSync(env.SHIPYARD_TEST_RECEIVES, 'utf8'), 'receive\n');
  const claim = JSON.parse(checked(process.execPath, ['-e', `
const { createRunController } = require(process.argv[1]);
const controller = createRunController();
const owner = controller.attachEpic(process.argv[2], JSON.parse(process.env.SHIPYARD_EPIC_BINDING), { publication: true });
console.log(JSON.stringify(controller.readEffect(owner, process.argv[3]).claim));
`, path.join(installed.scripts, 'run-controller.cjs'), f.graph, 'publish-' + old.attempt], { cwd: worktree, env }));
  assert.equal(claim.epoch, binding.epoch);
  assert.equal(claim.operation.details.predecessor_receipt.receipt_digest, old.receiptDigest);
  assert.equal(claim.operation.details.predecessor_receipt.epoch, old.binding.epoch);
  assert.deepEqual(claim.settlement.evidence, { pr: 77, head, ledger: true });
  assert.equal('reinit' in claim.progress, false);
}

function testInstalledNativeRestartCustody(t) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env);
  const installed = installAndVerify(fixture, 'native-restart', f.root);
  const scriptLink = path.join(fixture.directory, 'plugins', 'delivery-pipeline', 'scripts');
  fs.mkdirSync(path.dirname(scriptLink), { recursive: true });
  fs.symlinkSync(installed.scripts, scriptLink, 'dir');
  const testFile = path.join(fixture.directory, 'tests', 'unit', 'epic-restart.test.cjs');
  write(testFile, fs.readFileSync(path.join(__dirname, 'epic-restart.test.cjs')));
  const result = checked(process.execPath, ['--test',
    '--test-name-pattern=enrolled coordinator (activates|takes over)|cutover resumes after the publication window', testFile],
    { cwd: f.root, env: installed.env, timeout: 45_000 });
  assert.match(result, /pass 4\b/);
}

async function testInstalledNativeCliStart(t) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env);
  const installed = installAndVerify(fixture, 'native-cli', f.root);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const node = path.join(fixture.directory, 'native-node');
  const preload = path.join(fixture.directory, 'native-test-home.cjs');
  write(preload, `process.execPath = ${JSON.stringify(node)};
require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(installed.env.HOME)} });
`);
  write(node, `#!/bin/sh\nexec ${quote(process.execPath)} --require ${quote(preload)} "$@"\n`, 0o700);
  const ssh = path.join(fixture.directory, 'native-ssh');
  write(ssh, `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = git@github.com ] || exit 75
[ "$2" = "git-upload-pack 'example/phase57.git'" ] || exit 75
exec git upload-pack ${quote(f.remote)}
`, 0o700);
  const env = { ...installed.env, GIT_SSH: ssh, GIT_SSH_VARIANT: 'simple' };
  git(f.root, env, 'remote', 'set-url', 'origin', 'git@github.com:example/phase57.git');
  installApprovalFixture(fixture.directory, f.remote, { boardReads: true });
  installProcessObservationFixture(fixture.directory, { preferNative: env });
  const directory = path.join(env.HOME, '.local', 'state', 'shipyard', 'epic-restart');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'phase-57.json');
  const rollbackFile = path.join(directory, 'phase-57-rollback.json');
  const identity = { ...fixture.identity, installed_bundle_sha256: installed.verified.installed_bundle_sha256 };
  const integration = enroll(f, env, installed.scripts, identity, { pilot: 57 },
    { cutover_evidence_path: file, rollback_evidence_path: rollbackFile, startup_timeout_ms: 20_000, grace_ms: 20_000 });
  const { digest } = require(path.join(installed.scripts, 'epic-runtime.cjs'));
  const { ship: { epic_enrollments: { pilot } }, ...policy } = json(f.config);
  const enrollment = { id: 'pilot', digest: digest({ approval: pilot, branch: 'main', policy }), integration_oid: integration };
  const snapshot = () => JSON.parse(checked(node, ['-e', `
const path = require('node:path');
const [scripts, graph, checkout] = process.argv.slice(1);
const restart = require(path.join(scripts, 'epic-restart.cjs')).createRestart({ graphDir: graph, phase: 57 });
let guard;
try { guard = require(path.join(scripts, 'lock.cjs')).gitGuardStatus(checkout); }
catch (error) { if (error.code !== 'GIT_CONTROL_BUSY') throw error; }
process.stdout.write(JSON.stringify({ view: restart.status(), guard }));
`, installed.scripts, f.graph, f.root], { cwd: f.root, env }));
  const initial = snapshot();
  const now = Date.now();
  const proof = { direction: 'activate', fallback_ingress: 'guarded',
    approval: { kind: 'live', identity: initial.view.identity, enrollment, approved_at: now,
      approved_by: pilot.operator, reference: 'disposable offline native CLI', abort_by: pilot.abort_authority },
    pilot: { tracked: 'pass', ignored: 'pass' }, platforms: { macos: 'quiescent', ci: 'quiescent' },
    bounds: Object.fromEntries(['idle_poll', 'gsd_rebuild', 'observer', 'quiescence'].map(key => [key, { measured: 1, accepted: 2 }])),
    deadline_at: now + 30_000, grace_ms: 1000 };
  writeJson(file, proof);
  const [, launcher] = deliveryRoutes(fs.readFileSync(installed.skill, 'utf8')).start;
  const children = [];
  const launch = (verb = 'start') => {
    const child = spawn(node, [launcher, verb, '--graph-dir', f.graph, '--phase', '57', '--enrollment-id', 'pilot'],
      { cwd: f.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  };
  fixture.cleanup.push(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) kill(child.pid);
    const current = snapshot().view;
    const owners = [current.owner?.pid, current.restart?.prior_owner?.pid].filter(Boolean);
    for (const pid of new Set(owners)) if (pid !== process.pid) kill(-pid);
  });
  const requests = [launch(), launch()];
  const followTransition = (evidenceFile, approval) => {
    const holds = new Set();
    return until(`native ${approval.direction}`, () => {
      const { view, guard } = snapshot();
      const transition = view.restart;
      if (transition?.direction !== approval.direction) return false;
      if (transition.stage === 'complete') return view;
      for (const hold of transition.holds) holds.add(`${hold.code}: ${hold.message}`);
      if (!guard) return false;
      const observed = { intake_closed: true, complete: true, observed_at: Date.now(), processes: [] };
      const prior = transition.prior_owner;
      writeJson(evidenceFile, { ...approval, transition: transition.id,
        epic: { ...observed, ...(prior && { prior_lease: prior.lease_id, prior_epoch: prior.epoch }) },
        repositories: [{ ...observed, common: guard.common, checkout: f.root, worktrees: [f.root], generation: guard.generation,
          legacy_lock: guard.lock?.identity ?? null }] });
      return false;
    }, 15_000).catch(error => { throw new Error(`${error.message}: ${[...holds].join('\n')}`, { cause: error }); });
  };
  const response = ({ code, stdout, stderr }) => {
    assert.equal(code, 0, stdout + stderr);
    return JSON.parse(stdout);
  };
  const active = await followTransition(file, proof);
  const clients = (await Promise.all(requests)).map(response);
  assert.deepEqual(clients.map(row => row.kind).sort(), ['attached', 'started']);
  assert.ok(clients.every(row => row.owner.pid === active.owner.pid));

  enroll(f, env, installed.scripts, identity, {});
  const stopped = await until('withdrawn native owner exits with intake closed', () => {
    const { view } = snapshot();
    return view.mode === 'rollback' && absent(-active.owner.pid) && view;
  }, 7000);
  assert.equal(stopped.restart.id, active.restart.id, 'missing evidence left rollback closed before submitting a native transition');
  assert.equal(stopped.checkpoint.recovery.coordinator.intake, false);
  const withdrawal = stopped.checkpoint.recovery.rollback_authority;
  const rollbackProof = { ...proof, direction: 'rollback', deadline_at: withdrawal.deadline };
  writeJson(rollbackFile, rollbackProof);
  const resumed = launch('resume');
  const restored = await followTransition(rollbackFile, rollbackProof);
  assert.equal(restored.mode, 'legacy');
  assert.equal(restored.owner.epoch, active.owner.epoch + 1);
  assert.equal(response(await resumed).kind, 'withdrawn');
  assert.equal(response(await launch('resume')).kind, 'withdrawn');
}

function compatibleCutoverFixture() {
  const digest = value => require('./epic-runtime.cjs').digest(value);
  const directoryFor = graph => path.resolve(graph, '../../..');
  const targets = new WeakMap();
  const bindEpic = ({ graphDir, phase, membership }) => {
    const launcher = path.join(__dirname, 'epic-coordinator.cjs');
    const { resolveScope } = require.main?.filename === launcher ? require.main.exports : require(launcher);
    const info = resolveScope(graphDir, phase);
    if (membership) assert.deepEqual(membership, info.members);
    return info;
  };
  const authority = (info, options) => testAuthority(directoryFor(info.scope.graph_dir), __dirname, options, info);
  const readOwner = (graph, phase) => authority(bindEpic({ graphDir: graph, phase }), {}).read();
  const projection = graph => path.join(directoryFor(graph), 'cutover-fixture-publication.json');
  const createRunController = options => ({
    readEpic: info => authority(info, options).read(),
    beginEpic(info, input) {
      assert.deepEqual(input.targets.map(target => targets.get(target)), info.members);
      return authority(info, options).begin(input);
    },
    updateEpic: (binding, fn) => authority(bindEpic({ graphDir: binding.graph_dir, phase: binding.phase }), options).update(binding, fn),
    setEpicMode: (binding, mode) => authority(bindEpic({ graphDir: binding.graph_dir, phase: binding.phase }), options).setMode(binding, mode),
    attachEpic() { assert.fail('idle cutover fixture attempted to attach an effect'); },
  });
  function inventory({ subject, binding, members, approval }) {
    const { scope, reason } = subject;
    const graph = scope.graph_dir;
    const directory = directoryFor(graph);
    const info = bindEpic({ graphDir: graph, phase: scope.phase });
    const view = authority(info, {}).read();
    assert.deepEqual(scope, info.scope);
    assert.deepEqual(members, info.tickets);
    assert.deepEqual(approval.members, info.members);
    assert.equal(subject.members_sha256, info.members_sha256);
    assert.equal(view.mode, subject.mode);
    assert.equal(digest(view.checkpoint), subject.checkpoint_sha256);
    if (binding) {
      assert.deepEqual(binding, { ...view.identity, epoch: view.owner.epoch, lease_id: view.owner.lease_id });
      assert.equal(view.owner.pid, process.pid);
    }

    const shared = readOptional(signalFile(directory, scope.phase, 'protected-inventory'));
    if (!shared || digest(shared.scope) !== digest(scope)) return null;
    if (reason === 'rollback-complete') {
      const observed = signalFile(directory, scope.phase, 'rollback-observations');
      const history = readOptional(observed) || [];
      writeJson(observed, [...history, { subject, intake: view.checkpoint.recovery.coordinator.intake }]);
      if (!history.length) throw new Error('transient rollback inventory failure');
    }
    const refs = Object.values(members).map(({ epic }) => epic);
    const heads = [...new Set(refs)].map(ref => [ref, git(path.join(directory, 'origin.git'), process.env, 'rev-parse', 'refs/heads/' + ref)]);
    const local = Object.values(view.checkpoint?.intents || {});
    const quiescent = writers => writers.every(pid => absent(pid) && absent(-pid));
    const handles = info.members.map(ticket => {
      const handle = Object.freeze({});
      targets.set(handle, ticket);
      return handle;
    });
    return {
      request_sha256: digest(subject), observed_at: Date.now(), ingress_closed: shared.ingress === 'closed', complete: true,
      scope, reason, owner_epoch: view.owner?.epoch ?? null, lease_id: view.owner?.lease_id ?? null,
      checkpoint_sha256: digest(view.checkpoint), owner_quiescent: binding || !view.owner ? true : quiescent([view.owner.pid]),
      local_effects_accounted: true, shared_effects_accounted: true, previous_writers_quiescent: quiescent(shared.writers),
      targets_verified: digest(heads) === digest(shared.heads), targets: handles,
      effects_settled: [...local, ...shared.effects].every(effect => effect.status === 'settled'),
      evidence: { local_effects_sha256: digest(local), shared_effects_sha256: digest(shared.effects),
        writers_sha256: digest(shared.writers), targets_sha256: digest(heads) },
    };
  }
  return {
    controller: { bindEpic, createRunController },
    restart: { protectedCutover: { schema: 'shipyard.protected-epic-cutover.v1',
      observe: input => { assert.ok(['start', 'takeover'].includes(input.subject.reason)); return inventory(input); },
      drain: input => { assert.ok(input.binding); return inventory(input); } } },
    refresh: {
      runScopedStateSync(graph, args) {
        const binding = JSON.parse(args.at(-1));
        const view = readOwner(graph, binding.phase);
        assert.deepEqual(binding, { ...view.identity, epoch: view.owner.epoch, lease_id: view.owner.lease_id });
        writeJson(projection(graph), { epoch: binding.epoch, members: view.membership, observed_at: Date.now() });
        return { ok: true, quiescent: true, publication: 'committed' };
      },
    },
    store: { createGraphRunStore: graph => ({ read: () => ({ publication_head: readOptional(projection(graph)) }) }) },
    wait: {
      readPublished: ({ graphDir }) => ({ ok: true, ...readOptional(projection(graphDir)) }),
      matchesPublicationHead: (graph, anchor) => digest(readOptional(projection(graph))) === digest(anchor),
    },
    front: {
      readEpicView({ epicBinding, published }) {
        return { ok: published.epoch === epicBinding.epoch, authorizedIds: published.members,
          generatedAt: new Date(published.observed_at).toISOString(), front: { actionable: {} },
          state: Object.fromEntries(published.members.map(id => [id, { dependency_epoch: published.epoch }])) };
      },
    },
  };
}

function buildCompatibleFixture(fixture) {
  const source = path.join(fixture.directory, 'compatible-source');
  for (const relative of SOURCE_PATHS) {
    fs.cpSync(path.join(ROOT, relative), path.join(source, relative), { recursive: true });
  }
  const scripts = path.join(source, 'plugins/delivery-pipeline/scripts');
  const functions = [write, writeJson, readOptional, absent, run, checked, git, ownerFile, signalFile, testAuthority];
  write(path.join(scripts, 'cutover-fixture.cjs'), `
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { spawnSync } = require('node:child_process'), { randomUUID } = require('node:crypto');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
${functions.map(fn => fn.toString()).join('\n')}
module.exports = (${compatibleCutoverFixture.toString()})();
`);
  for (const [file, fixtureExport] of Object.entries({
    'run-controller': 'controller', 'epic-restart': 'restart', 'state-sync': 'refresh',
    'run-store': 'store', 'wait-events': 'wait', front: 'front',
  })) {
    fs.appendFileSync(path.join(scripts, file + '.cjs'), `
module.exports = { ...module.exports, ...require('./cutover-fixture.cjs').${fixtureExport} };
`);
  }
  fixture.packageDir = build(source, path.join(fixture.directory, 'compatible-package'), fixture.env);
  fixture.identity = { ...fixture.identity, ...packageIdentity(fixture.packageDir) };
}

function installProcessObservationFixture(directory, { preferNative } = {}) {
  if (preferNative) {
    const probe = spawnSync('ps', ['-p', String(process.pid), '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart='],
      { env: preferNative, encoding: 'utf8' });
    if (!['EPERM', 'EACCES'].includes(probe.error?.code)) {
      assert.ifError(probe.error);
      assert.equal(probe.status, 0, probe.stderr);
      return;
    }
  }
  write(path.join(directory, 'bin/ps'), `#!/usr/bin/env node
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const pid = Number(args[1]);
assert.ok(Number.isSafeInteger(pid) && pid > 1);
assert.deepEqual(args, ['-p', String(pid), '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart=']);
try {
  process.kill(pid, 0);
  process.kill(-pid, 0);
} catch (error) {
  if (error.code === 'ESRCH') process.exit(1);
  throw error;
}
const identity = path.join(${JSON.stringify(directory)}, 'process-' + pid);
if (process.ppid === pid && !fs.existsSync(identity)) {
  fs.writeFileSync(identity, randomUUID(), { flag: 'wx', mode: 0o600 });
}
if (!fs.existsSync(identity)) process.exit(1);
console.log(pid, pid, fs.readFileSync(identity, 'utf8'));
`, 0o755);
}

async function installedProtectedCutover(t, interrupted) {
  const fixture = withPackage(t);
  const f = projectFixture(fixture.directory, fixture.env);
  buildCompatibleFixture(fixture);
  const installed = installAndVerify(fixture, 'compatible', f.root);
  const approved = enroll(f, installed.env, installed.scripts,
    { ...fixture.identity, installed_bundle_sha256: installed.verified.installed_bundle_sha256 }, { pilot: 57 }, { grace_ms: 8000 });
  installProcessObservationFixture(fixture.directory);
  installApprovalFixture(fixture.directory, f.remote);
  const call = (verb, phase) => installedRoute(installed, f, verb, phase);
  const owner = () => readOptional(ownerFile(fixture.directory, 57));
  fixture.cleanup.push(() => { if (owner()?.owner?.pid) kill(-owner().owner.pid); });

  const probe = call('probe');
  assert.equal(probe.code, 0, JSON.stringify(probe.result));
  assert.equal(probe.result.kind, 'supported');
  assert.equal(probe.result.capabilities.cutover.state, 'unproven');
  assert.equal(owner(), null);
  assert.equal(call('start').result.reason, 'cutover_inventory_unverified');
  assert.equal(owner(), null);
  assert.equal(call('start', 58).result.reason, 'approval_scope_mismatch');

  const scope = probe.result.scope;
  const heads = [['epic/57', git(f.remote, installed.env, 'rev-parse', 'refs/heads/epic/57')]];
  const shared = signalFile(fixture.directory, 57, 'protected-inventory');
  const hostInventory = { scope, ingress: 'closed', writers: [], effects: [], heads };
  writeJson(shared, hostInventory);
  const started = call('start').result;
  assert.equal(started.kind, 'started', JSON.stringify(started));
  assert.equal(started.mode, 'active');
  assert.equal(owner().cutover.activate.subject.integration_oid, approved);
  assert.equal(owner().cutover.activate.subject.owner_epoch, 0);
  assert.equal(call('start').result.kind, 'attached');

  kill(-started.owner.pid);
  await until('previous installed worker group to exit', () => absent(started.owner.pid) && absent(-started.owner.pid));
  await delay(Math.max(0, owner().owner.expires_at - Date.now() + 25));
  assert.equal(call('start').result.reason, 'resume_required');
  writeJson(shared, { ...hostInventory, heads: [['epic/57', '0'.repeat(40)]] });
  assert.equal(call('resume').result.reason, 'cutover_inventory_unverified');
  assert.equal(owner().owner.epoch, 0);
  writeJson(shared, hostInventory);
  const resumed = call('resume').result;
  assert.equal(resumed.kind, 'started', JSON.stringify(resumed));
  assert.equal(resumed.owner.epoch, 1);
  assert.equal(owner().owner.reconciliation.subject.lease_id, owner().cutover.activate.subject.lease_id);
  assert.equal(owner().owner.reconciliation.subject.owner_epoch, 0);

  writeJson(shared, { ...hostInventory, effects: [{ status: 'linked' }] });
  writeJson(f.config, { git: { base_branch: 'main' } });
  commit(f.root, installed.env, 'withdraw protected enrollment');
  git(f.root, installed.env, 'push', '-q', f.remote, 'main');
  await until('withdrawn owner holding a pending shared effect', () =>
    owner()?.checkpoint.recovery.coordinator?.outcome?.reason === 'cutover_inventory_unverified');
  assert.equal(owner().mode, 'active');
  assert.equal(owner().checkpoint.recovery.coordinator.intake, false);
  if (interrupted) writeJson(signalFile(fixture.directory, 57, 'interrupt-rollback'), true);
  writeJson(shared, { ...hostInventory, effects: [{ status: 'settled' }] });
  if (interrupted) {
    const pending = await until('rollback mode persisted before the worker exited', () => {
      const row = owner();
      return row?.mode === 'rollback' && absent(row.owner.pid) && absent(-row.owner.pid) && row;
    });
    assert.equal(pending.checkpoint.recovery.coordinator.intake, false);
    await delay(Math.max(0, pending.owner.expires_at - Date.now() + 25));
    const ownerPath = ownerFile(fixture.directory, 57);
    writeJson(ownerPath, { ...pending, owner: { ...pending.owner, owner_id: 'unknown-owner' },
      checkpoint: { ...pending.checkpoint, recovery: { ...pending.checkpoint.recovery,
        coordinator: { ...pending.checkpoint.recovery.coordinator, process: null } } } });
    assert.equal(call('resume', 57).result.reason, 'rollback_authority_unverified');
    writeJson(ownerPath, { ...pending, membership: [...pending.membership, 'T-58-01'] });
    assert.equal(call('resume', 57).result.reason, 'controller_membership_mismatch');
    writeJson(ownerPath, pending);
    const resumedRollback = call('resume', 57).result;
    assert.equal(resumedRollback.kind, 'withdrawn', JSON.stringify(resumedRollback));
    assert.equal(owner().owner.epoch, pending.owner.epoch + 1);
  }
  await until('protected rollback to legacy', () => owner()?.checkpoint.recovery.coordinator?.outcome?.kind === 'withdrawn');
  const rolledBack = owner();
  assert.equal(rolledBack.mode, 'legacy');
  assert.equal(rolledBack.checkpoint.recovery.coordinator.ready, false);
  assert.equal(rolledBack.cutover['rollback-complete'].subject.lease_id, rolledBack.owner.lease_id);
  assert.equal(rolledBack.cutover['rollback-complete'].subject.integration_oid, approved);
  const observations = readOptional(signalFile(fixture.directory, 57, 'rollback-observations'));
  assert.ok(observations.length >= 2);
  assert.ok(observations.every(({ subject, intake }) => subject.integration_oid === approved && intake === false));
  assert.equal(call('start').result.reason, 'approval_withdrawn');
  assert.equal(readOptional(ownerFile(fixture.directory, 58)), null);
  assert.equal(git(f.remote, installed.env, 'rev-parse', 'refs/heads/epic/57'), heads[0][1]);
  assert.equal(git(f.remote, installed.env, 'rev-parse', 'refs/heads/epic/58'), f.base);
}

const testInstalledProtectedCutover = t => installedProtectedCutover(t, false);
const testInstalledInterruptedRollback = t => installedProtectedCutover(t, true);

async function offlineMergeOrder(t, layout, first) {
  const fixture = withPackage(t);
  const project = path.join(fixture.directory, 'install-project');
  fs.mkdirSync(project);
  const installed = installAndVerify(fixture, 'runtime', project);
  const directory = path.join(fixture.directory, 'epics');
  const lifecycle = createLifecycle(fixture, layout, installed, directory);
  const { effects, heads, approved, signal, start, phaseSnapshot, ref } = lifecycle;
  const after = first === 57 ? 58 : 57;
  const clients = { 57: start(57), 58: start(58) };
  const owners = {};
  for (const phase of [57, 58]) {
    owners[phase] = await clients[phase].accepted;
    assert.equal(owners[phase].kind, 'started', JSON.stringify(owners[phase]));
    await until(`phase ${phase} durable executor dispatch`, () => effects(phase)?.pending?.pid);
  }
  assert.notEqual(owners[57].owner.pid, owners[58].owner.pid);

  const heldCI = phase => waitOutcome(lifecycle, phase, row => row.outcome?.reason === 'ci_pending', `phase ${phase} durable CI wait`);
  const executor = effects(57).pending;
  assert.equal(executor.action.attempt.dispatch_id, effects(57).admissions[0].dispatch);
  assert.equal(absent(-executor.pid), false);
  assert.equal(readOptional(signalFile(directory, 57, 'receipt')), null);
  assert.deepEqual(await closeClient(clients[57].child), [null, 'SIGTERM']);
  assert.equal(lifecycle.call(57, 'status').owner.pid, owners[57].owner.pid);
  signal(57, 'executor', { approved: true });
  signal(58, 'executor', { approved: true });
  const waiting57 = await heldCI(57);
  const waiting58 = await heldCI(58);
  assert.equal(waiting57.owner.epoch, owners[57].owner.epoch);
  assert.equal(waiting58.outcome.action.head, heads[58]);
  assert.deepEqual(effects(58).ci, { id: `ci-58-${heads[58]}`, head: heads[58], green: false });
  assert.deepEqual(await closeClient(clients[58].child), [null, 'SIGTERM']);
  assert.equal(lifecycle.call(58, 'status').owner.pid, owners[58].owner.pid);

  const foreignBefore = phaseSnapshot(after);
  signal(first, 'ci', { head: heads[first] });
  await handoff(lifecycle, first, heads[first], approved);
  assert.deepEqual(phaseSnapshot(after), foreignBefore, 'first epic mutated foreign scope');
  const firstReady = phaseSnapshot(first);
  signal(after, 'ci', { head: heads[after] });
  await handoff(lifecycle, after, heads[after], approved);
  assert.deepEqual(phaseSnapshot(first), firstReady, 'second epic mutated foreign scope');
  assert.equal(ref('main'), approved, 'aggregate must wait for human integration');
  await externalLanding(lifecycle, first, heads[first], approved);

  const landedBefore = phaseSnapshot(first);
  await waitOutcome(lifecycle, after, row => row.outcome?.reason === 'current_combined_review_required'
    && row.outcome.action.head === heads[after] && row.outcome.action.base === heads[first], 'later epic observes moved integration');
  const combined = laterMerger(lifecycle, after, heads[first]);
  assert.equal(ref('main'), heads[first]);
  signal(after, 'review', { head: heads[after], base: approved });
  await waitOutcome(lifecycle, after, row => row.outcome?.reason === 'current_combined_review_required'
    && row.outcome.action.head === combined && row.outcome.action.base === heads[first], 'old head review refused');
  await handoff(lifecycle, after, combined, heads[first]);
  assert.deepEqual(phaseSnapshot(first), landedBefore, 'later epic mutated already-landed foreign scope');
  await externalLanding(lifecycle, after, combined, heads[first]);
  for (const phase of [57, 58]) {
    const row = effects(phase);
    assert.equal(row.submissions, 1);
    assert.equal(row.admissions.length, 2);
    assert.deepEqual(row.admissions.map(item => [item.ticket, item.epoch]), [[`T-${phase}-01`, 0], [`T-${phase}-02`, 0]]);
    assert.equal(row.admissions[1].base, row.landing.landing_oid);
    assert.equal(row.publication.head, heads[phase]);
    assert.equal(row.receipts.length, 2);
    assert.ok(row.events.indexOf('merge-settled') < row.events.indexOf('successor-linked'));
  }
  assert.equal(ref('main'), combined);
}

async function explicitResume(t) {
  const fixture = withPackage(t);
  const project = path.join(fixture.directory, 'install-project');
  fs.mkdirSync(project);
  const installed = installAndVerify(fixture, 'runtime', project);
  const directory = path.join(fixture.directory, 'resume');
  const lifecycle = createLifecycle(fixture, 'ignored', installed, directory);
  const client = lifecycle.start(57);
  const started = await client.accepted;
  assert.equal(started.kind, 'started', JSON.stringify(started));
  const original = await until('original native attempt', () => lifecycle.effects(57)?.pending);
  kill(started.owner.pid);
  const stopped = await waitOutcome(lifecycle, 57, row => row.owner?.state === 'dead', 'prior coordinator and group quiescence');
  assert.equal(lifecycle.call(57, 'start').reason, 'resume_required');
  assert.deepEqual(lifecycle.effects(57).pending, original);
  assert.equal(original.capacity, original.action.attempt.dispatch_id);
  assert.equal(lifecycle.effects(57).admissions.length, 1);
  await delay(Math.max(0, stopped.owner.expires_at - Date.now() + 20));
  assert.equal(lifecycle.call(57, 'resume').reason, 'fixture_executor_unsettled');
  lifecycle.signal(57, 'executor', { approved: true });
  await until('original executor exits and persists a receipt', () => readOptional(original.target) && absent(-original.pid));
  const resumed = lifecycle.call(57, 'resume');
  assert.equal(resumed.kind, 'started', JSON.stringify(resumed));
  assert.equal(resumed.owner.epoch, started.owner.epoch + 1);
  assert.notEqual(resumed.owner.pid, started.owner.pid);
  await closeClient(client.child);
  await waitOutcome(lifecycle, 57, row => row.outcome?.reason === 'ci_pending', 'resumed publication and CI');
  const row = lifecycle.effects(57);
  assert.equal(row.pending, undefined);
  assert.equal(row.receipts[0].dispatch_id, original.action.attempt.dispatch_id);
  assert.equal(row.receipts[0].receipt_id, `receipt-${original.pid}`);
  assert.equal(row.publication.head, original.action.head);
  assert.equal(row.publication.base, original.action.base);
  assert.equal(row.admissions.length, 1);
  assert.equal(row.events.filter(event => event === 'publish-requested').length, 1);
  assert.equal(lifecycle.effects(58), null);
  lifecycle.signal(57, 'ci', { head: original.action.head });
  await handoff(lifecycle, 57, original.action.head, original.action.base);
  assert.deepEqual(lifecycle.effects(57).admissions.map(record => record.epoch), [0, 1]);
}

function aggregateFixture(t) {
  const directory = scratch('candidate');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = fixtureEnv(directory);
  const source = path.join(directory, 'source');
  initRepository(source, env);
  for (const relative of SOURCE_PATHS) {
    fs.cpSync(path.join(ROOT, relative), path.join(source, relative), { recursive: true });
  }
  build(source, path.join(source, PACKAGE), env);
  const oid = commit(source, env, 'clean fixture aggregate');
  const packageDir = build(source, path.join(directory, 'package'), env);
  const identity = { source_oid: oid, ...packageIdentity(packageDir) };
  const project = path.join(directory, 'pilot');
  fs.mkdirSync(project);
  const fixture = { directory, env, source, packageDir, identity };
  const first = installAndVerify(fixture, 'first', project);
  const options = { source, packageDir, installedRoot: first.home, env: first.env, expectedOid: oid };
  return { ...fixture, project, first, options };
}

function testScopedMirrors(t) {
  if (String(process.env.GITHUB_BASE_REF).startsWith('epic/')) return t.diagnostic('package mirror is checked on the integration pull request');
  const fixture = withPackage(t);
  const tracked = path.join(ROOT, PACKAGE);
  for (const mirror of MIRRORS) compareFile(path.join(fixture.packageDir, mirror), path.join(tracked, mirror));
  assert.deepEqual(packageIdentity(tracked), packageIdentity(fixture.packageDir));
  const manifest = json(path.join(fixture.packageDir, 'package-build.json'));
  assert.deepEqual(manifest.skills, ['shipyard-route', 'shipyard-investigate', 'shipyard-decompose', 'shipyard-deliver',
    'shipyard-bench', 'shipyard-delivery-rules']);
}

function testAggregateMatching(t) {
  const f = aggregateFixture(t);
  const result = verifyAggregate(f.options);
  assert.equal(result.source_oid, f.identity.source_oid);
  assert.equal(result.package_sha256, f.identity.package_sha256);
  assert.equal(result.version, f.identity.version);
  assert.equal(result.installed_bundle_sha256, f.first.verified.installed_bundle_sha256);
  assert.equal(result.paths.launcher, path.join(f.first.scripts, 'epic-coordinator.cjs'));
  assert.equal(result.paths.skill, f.first.skill);
  assert.equal(json(result.paths.provenance).source_sha, null);
}

function testAggregatePackageTamper(t) {
  const f = aggregateFixture(t);
  const mirror = path.join(f.source, PACKAGE, MIRRORS[0]);
  fs.appendFileSync(mirror, '\n');
  assert.throws(() => verifyAggregate(f.options), /candidate must be clean/);
  const tamperedOid = commit(f.source, f.env, 'stale tracked mirror');
  assert.throws(() => verifyAggregate({ ...f.options, expectedOid: tamperedOid }), /bytes differ.*epic-runner\.cjs/);
  git(f.source, f.env, 'restore', `--source=${f.identity.source_oid}`, '--', path.relative(f.source, mirror));
  const extra = path.join(f.source, PACKAGE, 'unexpected.cjs');
  write(extra, '0;\n');
  const extraOid = commit(f.source, f.env, 'extra tracked package path');
  assert.throws(() => verifyAggregate({ ...f.options, expectedOid: extraOid }), /tracked package membership/);
  git(f.source, f.env, 'checkout', '--detach', f.identity.source_oid);
  const packageFile = path.join(f.packageDir, MIRRORS[1]);
  const oldMode = fs.statSync(packageFile).mode & 0o777;
  fs.chmodSync(packageFile, oldMode ^ 0o111);
  assert.throws(() => verifyAggregate(f.options), /executable mode differs.*epic-coordinator\.cjs/);
  fs.chmodSync(packageFile, oldMode);
  const manifestPath = path.join(f.packageDir, '.codex-plugin/plugin.json');
  const manifest = json(manifestPath);
  writeJson(manifestPath, { ...manifest, version: '0.0.0' });
  assert.throws(() => verifyAggregate(f.options), /bytes differ.*plugin\.json/);
  fs.copyFileSync(path.join(f.source, PACKAGE, '.codex-plugin/plugin.json'), manifestPath);
  const buildPath = path.join(f.packageDir, 'package-build.json');
  writeJson(buildPath, { ...json(buildPath), digest: '0'.repeat(64) });
  assert.throws(() => verifyAggregate(f.options), /bytes differ.*package-build\.json/);
}

function testAggregateEntrypoints(t) {
  const f = aggregateFixture(t);
  const entry = f.first.verified.paths.launcher;
  const role = f.first.verified.paths.roles[0];
  const previously = fs.readFileSync(entry);
  const oldMode = fs.statSync(entry).mode & 0o777;
  fs.unlinkSync(entry);
  assert.throws(() => verifyAggregate(f.options), /inventory differs.*shipyard/);
  write(entry, 'throw new Error("a replacement must never be executed");\n', oldMode);
  assert.throws(() => verifyAggregate(f.options), /bytes differ.*epic-coordinator\.cjs/);
  fs.unlinkSync(entry);
  const outside = path.join(f.directory, 'outside.cjs');
  write(outside, previously, oldMode);
  fs.symlinkSync(outside, entry);
  assert.throws(() => verifyAggregate(f.options), /non-regular entry.*epic-coordinator\.cjs/);
  fs.unlinkSync(entry);
  write(entry, previously, oldMode);
  const skill = f.first.skill;
  const native = fs.readFileSync(skill);
  fs.unlinkSync(skill);
  assert.throws(() => verifyAggregate(f.options), /inventory differs.*shipyard-native-skills/);
  write(skill, Buffer.from(native.toString().replace(entry, outside)));
  assert.throws(() => verifyAggregate(f.options), /bytes differ.*shipyard-deliver\/SKILL\.md/);
  fs.writeFileSync(skill, native);
  fs.appendFileSync(role, '\n');
  assert.throws(() => verifyAggregate(f.options), /bytes differ.*agents/);
}

function testAggregateProvenance(t) {
  const f = aggregateFixture(t);
  const file = f.first.verified.paths.provenance;
  const provenance = json(file);
  assert.throws(() => verifyAggregate({ ...f.options, expectedOid: '0'.repeat(40) }), /candidate source OID/);
  writeJson(file, { ...provenance, source_sha: 'f'.repeat(40) });
  assert.throws(() => verifyAggregate(f.options), /installer source OID differs/);
  writeJson(file, { ...provenance, version: '0.0.0' });
  assert.throws(() => verifyAggregate(f.options), /installed provenance version/);
  writeJson(file, provenance);
  const marker = path.join(f.first.home, 'shipyard-plugin/installed.json');
  writeJson(marker, { build: '0'.repeat(64) });
  assert.throws(() => verifyAggregate(f.options), /installed package digest differs/);
}

function testDifferentRootGrant(t) {
  const f = aggregateFixture(t);
  const second = installAndVerify(f, 'second', f.project);
  const secondIdentity = verifyAggregate({ ...f.options, installedRoot: second.home, env: second.env });
  assert.equal(secondIdentity.package_sha256, f.identity.package_sha256);
  assert.notEqual(f.first.verified.installed_bundle_sha256, secondIdentity.installed_bundle_sha256);
  assert.throws(() => verifyAggregate({ ...f.options, env: second.env }), /effective CODEX_HOME differs/);
  assert.throws(() => verifyAggregate({ ...f.options, env: { ...f.first.env, SHIPYARD_SCRIPTS: second.scripts } }), /effective delivery scripts differ/);
  const pilot = projectFixture(path.join(f.directory, 'grant-project'), f.env);
  enroll(pilot, f.first.env, f.first.scripts,
    { ...f.identity, installed_bundle_sha256: f.first.verified.installed_bundle_sha256 }, { 'pilot-57': 57 });
  const entry = fixtureEntry(f.directory, second.scripts, pilot, 'digest-only');
  const result = fixtureCall(entry, pilot, second.env, 57, 'probe');
  assert.equal(result.code, 2);
  assert.equal(result.capability, 'installed_bundle');
  assert.equal(result.reason, 'approval_installation_mismatch');
}

function testDifferentCandidate(t) {
  const f = aggregateFixture(t);
  const changed = path.join(f.source, 'plugins/delivery-pipeline/commands/deliver.md');
  fs.appendFileSync(changed, '\nFixture candidate revision.\n');
  build(f.source, path.join(f.source, PACKAGE), f.env);
  const replacementOid = commit(f.source, f.env, 'different candidate with complete generated package');
  const replacementPackage = build(f.source, path.join(f.directory, 'replacement'), f.env);
  assert.equal(json(f.first.verified.paths.provenance).source_sha, null);
  assert.throws(() => verifyAggregate({ ...f.options, expectedOid: replacementOid, packageDir: replacementPackage }),
    /bytes differ.*shipyard-native-skills\/shipyard-deliver\/SKILL\.md/);
  assert.throws(() => verifyAggregate(f.options), /candidate source OID/);
  const replacement = install(replacementPackage, path.dirname(f.first.home), f.project, f.env);
  assert.equal(replacement.home, f.options.installedRoot);
  assert.equal(json(f.first.verified.paths.provenance).source_sha, null);
  git(f.source, f.env, 'checkout', '--detach', f.identity.source_oid);
  assert.throws(() => verifyAggregate(f.options), /bytes differ.*shipyard-native-skills\/shipyard-deliver\/SKILL\.md/);
}

const CASES = [
  ['generated installed skill preserves ordinary delivery with enrollment disabled by default', testGeneratedRoute],
  ['actual installed enrolled route requires private native restart evidence without mutations', testProductionRefusal],
  ['installed native restart grants and recovers the actual scoped owner and rollback lease', testInstalledNativeRestartCustody],
  ['installed production CLI shares the native lease and resumes withdrawal', testInstalledNativeCliStart],
  ['installed protected aggregate dispatcher fences either moved commit and creates one exact draft', testInstalledAggregatePins],
  ['installed protected publication adopts the original receipt and reconciles a lost draft acknowledgement', testInstalledRecoveredPublication],
  ['installed production cutover requires protected evidence and supports takeover and rollback', testInstalledProtectedCutover],
  ['installed production cutover completes an interrupted rollback under its original grant', testInstalledInterruptedRollback],
  ...['tracked', 'ignored'].flatMap(layout => [57, 58].map(first => [
    `offline executor and CI client closure, ${layout} graph, phase ${first} merges first and later merger verifies combined head`,
    t => offlineMergeOrder(t, layout, first),
  ])),
  ['offline explicit resume uses the original native attempt after coordinator death', explicitResume],
  ['generated mirrors match clean membership, bytes, executable modes, manifest and package digest', testScopedMirrors],
  ['strict aggregate verifies exact clean package and resolved installation with absent source stamp', testAggregateMatching],
  ['strict aggregate rejects tracked and supplied package membership, byte, mode, version and digest tampering', testAggregatePackageTamper],
  ['strict aggregate rejects absent, replaced or redirected installed launcher, generated skill and role files', testAggregateEntrypoints],
  ['strict aggregate rejects wrong candidate OID and tampered installer provenance or package digest', testAggregateProvenance],
  ['strict aggregate binds the effective installation and refuses another root’s digest grant', testDifferentRootGrant],
  ['strict aggregate refuses a mismatched candidate at the selected pilot root without installer source SHA', testDifferentCandidate],
];

function verifyTap(log, status) {
  assert.equal(status, '0', 'trusted verification must exit 0');
  const bytes = readRegular(log, 1024 * 1024);
  const tap = bytes.toString('utf8');
  const names = CASES.map(([name]) => name);
  assert.match(tap, /^TAP version 13\r?$/m);
  const results = [...tap.matchAll(/^(not ok|ok) (\d+) - (.*)\r?$/gm)];
  assert.equal(results.length, names.length, 'incomplete or additional TAP results');
  for (const [index, name] of names.entries()) {
    const [, result, ordinal, label] = results[index];
    assert.equal(result, 'ok', name);
    assert.equal(Number(ordinal), index + 1, name);
    assert.equal(label.trimEnd(), name, 'missing, renamed, skipped or todo TAP result');
  }
  function summary(key, expected) {
    const values = [...tap.matchAll(new RegExp(`^# ${key} (\\d+)\\r?$`, 'gm'))];
    assert.equal(values.length, 1, `expected a single TAP ${key} count`);
    assert.equal(Number(values[0][1]), expected, `TAP ${key} count`);
  }
  assert.ok(names.length > 0);
  for (const key of ['tests', 'pass']) summary(key, names.length);
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) summary(key, 0);
  return { names, pass_count: names.length, log_sha256: sha256(bytes) };
}

module.exports.fixtureMain = fixtureMain;

if (require.main === module) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === '--assert-aggregate') {
    try { console.log(JSON.stringify(verifyAggregate(strictArgs(args)), null, 2)); }
    catch (error) { console.error(`Phase 57 aggregate verification refused: ${error.message}`); process.exitCode = 1; }
  } else if (mode === '--assert-tap-evidence') {
    assert.equal(args.length, 2, 'expected TAP log and trusted host exit status');
    console.log(JSON.stringify(verifyTap(...args), null, 2));
  } else if (mode === '--fixture-executor') {
    fixtureExecutor(...args);
  } else {
    assert.equal(mode, undefined, `unknown Phase 57 verification mode ${mode}`);
    for (const [name, check] of CASES) test(name, check);
  }
}
