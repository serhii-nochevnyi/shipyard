'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { codexCapabilities, installFakeClaude } = require('../smoke/installed-launch/lib.cjs');
const { transcriptEvidence } = require('./claude-test-evidence.cjs');
const {
  fixture, write, json, lines, hash, output, description, hold, armStop,
  A, B, NEXT, CARRIER, BRANCH, RENAMED, SOURCE, EPIC_A, EPIC_B, challenge, prepare,
  bindLegacy, scopedLifecycle, expiryTakeover, pushCount, cascadeRecovery, assertPreflightFetch,
} = require('./independent-epic-pilot.test.cjs');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGE = 'plugins/shipyard';
const GENERATOR = 'scripts/package-shipyard-codex.cjs';
const BASE = '7204693e06bb6b1de76421e4b716b1d6c2a23cfc';
const MANIFEST = '.codex-plugin/plugin.json';
const IDENTITY = 'package-build.json';
const MIRROR = 'host/plugins/delivery-pipeline';
const slices = {
  13: [
    'commands/deliver.md', 'commands/investigate.md', 'references/tracker.md', 'skills/delivery-rules/SKILL.md',
    'scripts/epic-branch.sh', 'scripts/ticket-worktree.sh', 'scripts/ci-wait.cjs', 'scripts/command-runner.cjs',
    'scripts/front.cjs', 'scripts/gsd-sync.cjs', 'scripts/state-sync.cjs', 'scripts/stop-gate.cjs',
    'scripts/stop-gate-arm.cjs', 'scripts/wait-events.cjs',
  ].map(file => MIRROR + '/' + file),
  15: [
    'capacity-lease.cjs', 'claude-delivery-host.cjs', 'claude-role-host.cjs', 'codex-delivery-host.cjs',
    'deliver-dispatch.cjs', 'dispatch-boundary.cjs', 'dispatch-record.cjs', 'epic-admission.cjs',
    'epic-restart.cjs', 'phase-dependencies.cjs', 'run-controller.cjs', 'run-store.cjs',
    'sentinel-preflight.cjs', 'validate-graph.cjs',
  ].map(file => MIRROR + '/scripts/' + file),
  16: [
    'references/pr-sentinel.md', 'references/ci-fix.md', 'references/review-fix.md', 'scripts/base-merge.cjs',
    'scripts/gate-trailer.cjs', 'scripts/lock.cjs', 'scripts/log-event.cjs', 'scripts/reviewers.cjs',
    'scripts/sentinel.cjs', 'scripts/ticket-base.cjs', 'scripts/ticket-pr-match.cjs',
  ].map(file => MIRROR + '/' + file).concat(MANIFEST, IDENTITY),
};

function scratch(t, root = ROOT) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase55-package-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { build } = require(path.join(root, GENERATOR));
  return build(path.join(dir, 'package'));
}

function inventory(root, dir = root, files = new Map(), filter = () => true) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (!filter(file)) continue;
    if (entry.isDirectory()) inventory(root, file, files, filter);
    else {
      assert.ok(entry.isFile(), 'Unexpected generated member type: ' + file);
      files.set(path.relative(root, file), { bytes: fs.readFileSync(file), executable: Boolean(fs.statSync(file).mode & 0o100) });
    }
  }
  return files;
}

const gitIn = (cwd, env) => (args, encoding = 'utf8') => execFileSync('git', args, {
  cwd, env, encoding, maxBuffer: 8 * 1024 * 1024,
});
const git = gitIn(ROOT);

function sameMember(a, b) {
  return Boolean(a && b && a.executable === b.executable && a.bytes.equals(b.bytes));
}

function delta(expected, actual) {
  return [...new Set([...expected.keys(), ...actual.keys()])]
    .filter(file => !sameMember(expected.get(file), actual.get(file))).sort();
}

function trackedTree(ref, files, readGit = git) {
  const prefix = PACKAGE + '/';
  const entries = readGit(['ls-tree', '-r', '-z', ref, '--', PACKAGE]).split('\0').filter(Boolean);
  return new Map(entries.flatMap(entry => {
    const tab = entry.indexOf('\t');
    const [mode, type, object] = entry.slice(0, tab).split(' ');
    const relative = entry.slice(tab + 1).slice(prefix.length);
    if (files && !files.has(relative)) return [];
    assert.equal(type, 'blob', relative);
    assert.ok(['100644', '100755'].includes(mode), relative);
    return [[relative, { bytes: readGit(['cat-file', 'blob', object], 'buffer'), executable: mode === '100755' }]];
  }));
}

function assertTrackedPackage(t, root, readGit) {
  const commit = readGit(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const working = scratch(t, root);
  assert.deepEqual(delta(inventory(working), inventory(path.join(root, PACKAGE))), [], 'working package membership, bytes and mode');

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase55-source-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snapshot = path.join(dir, 'source');
  const archive = path.join(dir, 'source.tar');
  fs.mkdirSync(snapshot);
  readGit(['-c', 'tar.umask=0022', 'archive', '--format=tar', '--output=' + archive, commit]);
  execFileSync('tar', ['-xpf', archive, '-C', snapshot]);
  const committed = scratch(t, snapshot);
  assert.deepEqual(delta(inventory(committed), trackedTree(commit, undefined, readGit)), [], 'committed package membership, blob bytes and Git executable bit');
  return working;
}

function assertIdentity(dir) {
  const packageFiles = inventory(dir);
  const manifest = JSON.parse(packageFiles.get(MANIFEST).bytes);
  const identity = JSON.parse(packageFiles.get(IDENTITY).bytes);
  const sourceHash = createHash('sha256');
  for (const [file, { bytes }] of packageFiles) {
    if (file !== MANIFEST && file !== IDENTITY) sourceHash.update(file + '\0').update(bytes);
  }
  const sourceDigest = sourceHash.digest('hex');
  const source = json(path.resolve(SOURCE, '../.claude-plugin/plugin.json'));
  assert.equal(manifest.version, source.version + '+codex.' + sourceDigest.slice(0, 16));
  assert.equal(identity.version, manifest.version);
  assert.equal(identity.digest, createHash('sha256').update(sourceDigest).update('\0')
    .update(packageFiles.get(MANIFEST).bytes).digest('hex'));
  assert.deepEqual(identity.skills, ['route', 'investigate', 'decompose', 'deliver', 'bench', 'delivery-rules'].map(name => 'shipyard-' + name));
  return packageFiles;
}

test('isolated package preserves canonical source bytes, executable modes, manifest version and digest', t => {
  const generated = scratch(t);
  const source = path.dirname(SOURCE);
  const included = file => !/\.(bak|orig|rej|swp)$|(?:^|\/)\.DS_Store$|~$/.test(file);
  const sourceMembers = inventory(source, source, new Map(), included);
  const mirror = path.join(generated, MIRROR);
  assert.deepEqual(delta(sourceMembers, inventory(mirror)), []);
  const capabilities = path.join(ROOT, 'capabilities/delivery-pipeline');
  assert.deepEqual(delta(inventory(capabilities, capabilities, new Map(), included),
    inventory(path.join(generated, 'host/capabilities/delivery-pipeline'))), []);
  assertIdentity(generated);
  const executable = path.join(mirror, 'scripts/ticket-worktree.sh');
  assert.ok(fs.statSync(executable).mode & 0o100);
  const repo = path.join(path.dirname(generated), 'repository');
  const initialized = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8' });
  assert.equal(initialized.status, 0, description(initialized));
  const result = spawnSync(executable, ['root'], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, description(result));
  assert.equal(result.stdout.trim(), path.join(path.dirname(repo), '.wt-repository'));
});

test('tracked Phase 55 package equals the clean generation', {
  skip: process.env.SHIPYARD_PHASE55_ASSERT_TRACKED_PACKAGE !== '1',
}, t => {
  assertIdentity(assertTrackedPackage(t, ROOT, git));
});

test('committed package must match the pinned source even when dirty source matches the working package', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase55-committed-package-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const fixtureGit = gitIn(repo, {
    PATH: process.env.PATH, HOME: repo,
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Package fixture', GIT_AUTHOR_EMAIL: 'package@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Package fixture', GIT_COMMITTER_EMAIL: 'package@example.invalid', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  });
  fixtureGit(['init', '-q', '--template=']);
  fixtureGit(['config', 'core.filemode', 'true']);

  const generator = path.join(repo, GENERATOR);
  write(generator, `
const fs = require('node:fs');
const path = require('node:path');
exports.build = destination => {
  fs.cpSync(path.join(__dirname, '../canonical'), destination, { recursive: true });
  return destination;
};
`);
  const canonical = path.join(repo, 'canonical');
  const packaged = path.join(repo, PACKAGE);
  write(path.join(canonical, 'package.txt'), 'current package\n');
  write(path.join(canonical, 'run.sh'), '#!/bin/sh\n', 0o755);
  write(path.join(packaged, 'package.txt'), 'stale package\n');
  write(path.join(packaged, 'run.sh'), '#!/bin/sh\n', 0o644);
  fixtureGit(['add', '--', GENERATOR, 'canonical', PACKAGE]);
  fixtureGit(['commit', '-qm', 'Current source and stale package']);

  assert.throws(() => assertTrackedPackage(t, repo, fixtureGit), {
    code: 'ERR_ASSERTION',
    message: /^working package membership, bytes and mode/,
    actual: ['package.txt', 'run.sh'],
    expected: [],
  });
  fs.cpSync(packaged, canonical, { recursive: true });
  assert.throws(() => assertTrackedPackage(t, repo, fixtureGit), {
    code: 'ERR_ASSERTION',
    message: /^committed package membership, blob bytes and Git executable bit/,
    actual: ['package.txt', 'run.sh'],
    expected: [],
  });

  fixtureGit(['restore', '--', 'canonical']);
  require(generator).build(packaged);
  fixtureGit(['add', '--', PACKAGE]);
  fixtureGit(['commit', '-qm', 'Current package']);
  assertTrackedPackage(t, repo, fixtureGit);
});

for (const stage of [13, 15]) {
  test('package slice ' + stage, { skip: process.env.SHIPYARD_PHASE55_PACKAGE_SLICE !== String(stage) }, t => {
    git(['merge-base', '--is-ancestor', BASE, 'HEAD']);
    const expected = assertIdentity(scratch(t));
    const actual = inventory(path.join(ROOT, PACKAGE));
    const declared = Object.values(slices).flat();
    assert.equal(declared.length, 41);
    assert.equal(new Set(declared).size, declared.length);
    for (const number of [13, 15].filter(number => number <= stage)) {
      for (const file of slices[number]) assert.ok(sameMember(expected.get(file), actual.get(file)), 'Stale slice ' + number + ': ' + file);
    }
    const later = [15, 16].filter(number => number > stage).flatMap(number => slices[number]);
    const baseline = trackedTree(BASE, new Set(later));
    for (const file of later) assert.ok(expected.has(file), 'Declared package member is missing from the build: ' + file);
    const residual = later.filter(file => !sameMember(expected.get(file), baseline.get(file))).sort();
    assert.deepEqual(delta(expected, actual), residual, 'Complete residual stale set after the declared slice');
  });
}

function installPrivate(packageDir, runtime) {
  const root = path.dirname(packageDir);
  const home = path.join(root, 'home');
  const bin = path.join(root, 'native-bin');
  const mirror = path.join(packageDir, MIRROR);
  const codexHome = path.join(home, '.codex');
  const pluginRoot = runtime === 'claude' ? path.join(home, '.claude/plugins/shipyard') : path.join(codexHome, 'shipyard');
  fs.mkdirSync(bin, { recursive: true });
  const tmpDir = path.join(root, 'tmp');
  fs.mkdirSync(tmpDir, { mode: 0o700 });
  fs.mkdirSync(path.dirname(pluginRoot), { recursive: true });
  const fixture = { workRoot: root, home, bin, project: root, codexHome };
  const nativeLog = path.join(root, 'codex-calls.log');
  const codex = `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write('codex-cli 0.125.0\\n'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(nativeLog)}, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
`;
  write(path.join(bin, 'codex'), codex, 0o755);
  const claude = runtime === 'claude' ? installFakeClaude(fixture) : null;
  const capabilities = path.join(root, 'codex-capabilities.json');
  write(capabilities, codexCapabilities());
  let agentDir;
  if (runtime === 'codex') {
    const generated = path.join(root, 'generated');
    write(path.join(codexHome, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs'),
      'module.exports = { convertClaudeCommandToCodexSkill: value => value, convertClaudeToCodexMarkdown: value => value };\n');
    const result = spawnSync(process.execPath, [path.join(packageDir, 'host/scripts/gen-codex-shipyard.cjs'),
      '--plugin', mirror, '--out', generated, '--codex-home', codexHome, '--phase', '2', '--project-dir', root,
      '--capabilities', capabilities], { cwd: root, encoding: 'utf8', timeout: 45_000, env: {
      PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
      HOME: home, CODEX_HOME: codexHome, TMPDIR: tmpDir, SHIPYARD_GSD_AUTO_INSTALL: '0',
    } });
    assert.equal(result.status, 0, description(result));
    fs.cpSync(path.join(generated, 'bundle'), pluginRoot, { recursive: true });
    agentDir = path.join(codexHome, 'agents');
    fs.cpSync(path.join(generated, 'agents'), agentDir, { recursive: true });
    fs.copyFileSync(path.join(generated, 'manifest.json'), path.join(agentDir, '.shipyard-manifest.json'));
  } else fs.cpSync(mirror, pluginRoot, { recursive: true });
  const scripts = path.join(pluginRoot, 'scripts');
  assert.deepEqual(delta(inventory(path.join(mirror, 'scripts')), inventory(scripts)), []);
  return {
    scripts, pluginRoot, home, bin, tmpDir, capabilities, agentDir,
    native: path.join(bin, runtime), logs: () => claude ? claude.readLog() : lines(nativeLog),
  };
}

function nativeHarness(t, f, installed, runtime, ticket, worktree) {
  const recorder = f.mod('dispatch-boundary').createDurableRecorder(path.join(f.area, 'receipts'));
  const storageRoot = path.join(f.area, 'installed-host');
  const env = {
    ...f.boundEnv(), HOME: installed.home, TMPDIR: installed.tmpDir,
    CODEX_HOME: path.join(installed.home, '.codex'),
    SHIPYARD_CODEX_CAPABILITIES_FILE: runtime === 'codex' ? path.join(installed.pluginRoot, 'codex-capabilities.json') : undefined,
    CODEX_SANDBOX: undefined, CODEX_SANDBOX_NETWORK_DISABLED: undefined,
    CLAUDE_PLUGIN_ROOT: runtime === 'claude' ? installed.pluginRoot : undefined,
    CLAUDE_CODE_ENTRYPOINT: undefined, GSD_RUNTIME: runtime,
    SHIPYARD_GSD_TOOLS: undefined, GSD_TOOLS: undefined, GSD_CORE_HOME: undefined,
    PATH: installed.bin + path.delimiter + f.env.PATH,
  };
  const options = { env, graphDir: f.foreignGraph, storageRoot, recorder, probe: { status: 'available' },
    verificationAllowList: [{ argv: ['node', '--version'], profile: 'host' }],
  };
  const boundary = f.mod('dispatch-boundary');
  const nativeArgs = runtime === 'codex'
    ? ['-c', 'default_permissions="shipyard-runtime"', '-c', 'permissions.shipyard-runtime.filesystem={}', '--ignore-user-config']
    : ['--strict-mcp-config', '--settings', JSON.stringify({
      sandbox: { enabled: true, failIfUnavailable: true, filesystem: { denyRead: [], denyWrite: [] } }, permissions: { deny: [] },
    }), '--tools', 'Read', '--allowedTools', 'Read'];
  const execute = boundary.epicNativeSpawn(runtime, (file, argv, child) => {
    const result = spawnSync(file, argv, { ...child, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, description(result));
    return result;
  });
  const callNative = () => execute(installed.native, nativeArgs, {
    cwd: worktree, env: { PATH: env.PATH, HOME: installed.home }, input: '',
  });
  const scope = (runId, cwd = worktree) => ({
    run_id: runId, ticket, worktree: cwd, phase: 55, runtime, ...(runtime === 'codex' ? { provider: 'openai' } : {}),
  });
  const codexHost = (runId, response, cwd) => {
    const launch = (selection, context) => {
      callNative();
      const launch_id = 'codex-fixture-' + randomUUID();
      context.onCompleted({ launch_id, last_agent_message: JSON.stringify(response) });
      return { launch_id, applied_model: selection.model, observed_model: selection.model,
        applied_effort: selection.reasoning_effort, observed_effort: selection.reasoning_effort,
        ...(selection.agent_file_digest ? { agent_file_digest: selection.agent_file_digest } : {}) };
    };
    return { scope: scope(runId, cwd), recorder, capabilities: codexCapabilities(), launch, launchStatic: launch };
  };
  const claudeHost = (runtimeOptions, response, wrap = false) => {
    const evidence = new WeakMap();
    return { ...runtimeOptions, ...(wrap ? { scope: { ...runtimeOptions.scope, worktree } } : {}), recorder, capabilities: {
      supportedModels: Object.values(f.mod('claude-dispatch-adapter').CLAUDE_MODEL_ALIASES),
      supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], observedModel: true, observedEffort: true,
    }, agent(_prompt, applied) {
      callNative();
      const result = wrap ? { output: response } : { ...response };
      evidence.set(result, transcriptEvidence({ launch_id: 'claude-fixture-' + randomUUID(),
        applied_model: applied.model, observed_model: applied.model, applied_effort: applied.effort, observed_effort: applied.effort }));
      return result;
    }, applicationEvidence: ({ result }) => evidence.get(result) };
  };
  t.mock.method(f.mod('commit-signer'), 'signerFingerprint', () => 'A'.repeat(40));
  return { env, options, recorder, codexHost, claudeHost, callNative, agentDir: installed.agentDir };
}

function useNativeEnvironment(t, env) {
  const original = process.env;
  const privateEnv = { ...env };
  delete privateEnv.SHIPYARD_EPIC_BINDING;
  process.env = Object.fromEntries(Object.entries(privateEnv).filter(([, value]) => value !== undefined));
  t.after(() => { process.env = original; });
}

function launchRequest(f, runtime, prepared, harness, argv) {
  const status = { id: NEXT, status: 'blocked', summary: 'Offline executor result', blocking_count: 1 };
  const stdout = { write() {} };
  if (runtime === 'codex') {
    const host = harness.codexHost(prepared.claim, status);
    return () => f.mod('codex-delivery-host').runCli(argv, stdout, { ...harness.options, host });
  }
  return () => f.mod('claude-delivery-host').runClaudeDeliveryCli(argv, stdout, {
    ...harness.options, preflightEnv: harness.env,
    createRuntimeHost: options => harness.claudeHost(options, status),
  });
}

async function linkDispatch(f, installed, runtime, prepared, env) {
  let host;
  let diagnostics = '';
  const start = () => f.mod('deliver-dispatch').launch(['--ticket', NEXT, '--runtime', runtime, '--role', 'executor',
    '--claim', prepared.claim, '--graph-dir', f.graph], {
    cwd: prepared.worktree, env, hostScriptDir: installed.scripts,
    stateDir: path.join(f.area, 'executor-dispatch'), preflightStderr: { write: value => { diagnostics += value; } },
    spawn(_exe, argv, options) {
      assert.equal(host, undefined);
      host = { argv, env: options.env, cwd: options.cwd };
      return { pid: process.pid, on() {}, unref() {} };
    },
  });
  const results = await Promise.allSettled([start(), start()]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1,
    diagnostics + results.map(result => result.reason?.stack).join('\n'));
  const [winner] = results.filter(result => result.status === 'fulfilled');
  assert.equal(winner.value.attempt, prepared.claim);
  assert.equal(host.cwd, prepared.worktree);
  assert.equal(host.env.SHIPYARD_EPIC_ATTEMPT, prepared.claim);
  assert.equal(host.env.SHIPYARD_GRAPH_DIR, f.graph);
  assert.equal(host.argv[0], path.join(installed.scripts, runtime + '-delivery-host.cjs'));
  return { ...host, dispatchId: winner.value.dispatch_id };
}

function foundAttempt(f, claim, binding = f.bindings.a) {
  return f.owner(binding).checkpoint.recovery.admission.attempts[claim];
}

function assertInstalledProjection(f, installed) {
  const trace = f.projection();
  assert.ok(trace.some(row => row.entry === path.join(installed.scripts, 'state-sync.cjs') && row.cwd === f.competing));
  assert.ok(trace.some(row => row.entry === path.join(installed.scripts, 'gsd-sync.cjs') && row.cwd === f.board));
  for (const row of trace) assert.equal(row.argv[row.argv.indexOf('--graph') + 1], f.graph, JSON.stringify(row));
  assert.equal(fs.existsSync(path.join(f.foreignGraph, 'delivery-state.json')), false);
  assert.ok(fs.existsSync(path.join(f.board, '.planning', 'STATE.md')));
  assert.equal(fs.existsSync(path.join(f.competing, '.planning', 'STATE.md')), false);
}

for (const runtime of ['codex', 'claude']) {
  for (const tracked of [true, false]) {
    for (const landing of [false, true]) {
      const expected = landing ? 'squash into open carrier' : 'renamed open parent';
      const layout = tracked ? 'tracked' : 'ignored';
      test('installed ' + runtime + ' ' + layout + ' | ' + expected, { timeout: 90_000 }, async t => {
        const packageDir = scratch(t);
        const installed = installPrivate(packageDir, runtime);
        const f = fixture(t, tracked, {
          scripts: installed.scripts, runtime, parent: true, carrier: landing, diamond: true,
          historical: true, jira: false, gsd: true, foreign: tracked,
        });
        f.sync();
        assert.equal(f.snapshot().state[A].pr, f.beforeRename.pr);
        assert.equal(f.snapshot().state[A].pr_binding.branch, RENAMED);
        let handoffDigest = null;
        if (landing) {
          f.land();
          const response = output(f.sentinel(['merge', A])).results[0];
          assert.equal(response.merged, true, JSON.stringify(response));
          assert.equal(response.handoff.parent.number, 9);
          assert.equal(response.handoff.parent.headOid, f.source);
          assert.equal(response.handoff.landingOid, f.landing);
          assert.equal(response.handoff.carrier.number, 8);
          f.track(BRANCH[CARRIER]);
          f.sync();
          const published = f.snapshot();
          const parent = published.state[A];
          assert.equal(parent.pr, f.beforeRename.pr);
          assert.equal(parent.pr_binding.branch, RENAMED);
          assert.equal(parent.head_sha, f.source);
          assert.equal(parent.merge_sha, f.landing);
          handoffDigest = f.mod('run-store').digest(response.handoff);
          assert.equal(published.observation.scheduling.admission_eligibility[NEXT].handoff, handoffDigest);
        }
        assertInstalledProjection(f, installed);
        const claim = challenge(f, NEXT, 'claim');
        const prepared = output(prepare(f, NEXT, claim.claim, runtime));
        const base = landing ? BRANCH[CARRIER] : RENAMED;
        const oid = landing ? f.landing : f.source;
        assert.equal(prepared.graph_dir, f.graph);
        assert.equal(prepared.claim, claim.claim);
        assert.equal(prepared.base.base, base);
        assert.equal(prepared.base.ref, 'refs/remotes/origin/' + base);
        assert.equal(prepared.base.oid, oid);
        assert.equal(prepared.base.handoff_digest, handoffDigest);
        assert.equal(prepared.base.proof.kind, landing ? 'stack-landing' : 'open-parent');
        assert.equal(prepared.base.proof.number ?? prepared.base.proof.parent.number, 9);
        if (landing) assert.equal(prepared.base.proof.carrier.number, 8);
        assert.equal(prepared.base.inherited['ticket/other-parent'], f.diamondOid);
        assert.equal(f.gitAt(prepared.worktree, 'branch', '--show-current'), BRANCH[NEXT]);
        assert.equal(fs.existsSync(path.join(prepared.worktree, '.planning')), false);
        assert.equal(f.mod('architecture-target').repositoryIdentity(prepared.worktree),
          f.mod('architecture-target').repositoryIdentity(f.execution));
        if (tracked) assert.equal(fs.existsSync(path.join(f.execution, '.planning')), false);
        f.gitAt(prepared.worktree, 'merge-base', '--is-ancestor', oid, 'HEAD');
        f.gitAt(prepared.worktree, 'merge-base', '--is-ancestor', f.diamondOid, 'HEAD');
        assert.equal(f.gitAt(prepared.worktree, 'show', 'HEAD:other-parent.txt'), 'other parent');
        const linked = foundAttempt(f, claim.claim);
        assert.equal(linked.plan, hash(fs.readFileSync(f.plan(NEXT))));
        assert.equal(linked.head, f.gitAt(prepared.worktree, 'rev-parse', 'HEAD'));
        challenge(f, NEXT, 'setup', claim.claim);
        assert.equal(output(f.dispatch(['confirm-setup', NEXT, '--claim', claim.claim])).status, 'prepared');
        const nativeStage = challenge(f, NEXT, 'native', claim.claim);
        const native = nativeHarness(t, f, installed, runtime, NEXT, prepared.worktree);
        useNativeEnvironment(t, native.env);
        const host = await linkDispatch(f, installed, runtime, prepared, native.env);
        const run = launchRequest(f, runtime, prepared, native, host.argv.slice(1));
        delete native.env.SHIPYARD_EPIC_BINDING;
        await assert.rejects(run, { code: 'NATIVE_ADMISSION_REQUIRED' });
        native.env.SHIPYARD_EPIC_ATTEMPT = claim.claim;
        native.options.now = () => nativeStage.expires_at + 1;
        await assert.rejects(run, { code: 'TRACKER_REQUIRED' });
        delete native.options.now;
        f.remoteGit('update-ref', 'refs/heads/' + base, f.diamondOid);
        await assert.rejects(run, error => ['BASE_MOVED', 'BASE_PROOF_REQUIRED'].includes(error.code));
        f.remoteGit('update-ref', 'refs/heads/' + base, oid);
        assert.equal(installed.logs().length, 0);
        const results = await Promise.allSettled([run(), run()]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, results.map(result => result.reason?.stack).join('\n'));
        assert.equal(installed.logs().length, 1);
        const receiptId = 'dispatch-' + claim.claim.slice('successor-'.length);
        const receipt = native.recorder.getVerifiedRecord(receiptId);
        assert.equal(receipt.epic.attempt, claim.claim);
        assert.equal(receipt.epic.capacity_id, claim.claim);
        assert.equal(receipt.epic.graph_dir, f.graph);
        assert.equal(receipt.epic.ticket, NEXT);
        assert.deepEqual(native.recorder.getReservation(receiptId).epic, receipt.epic);
        const settled = foundAttempt(f, claim.claim);
        assert.equal(settled.dispatch_id, host.dispatchId);
        assert.equal(settled.status, 'native');
        assert.equal(settled.base.oid, oid);
        assert.equal(settled.base.ref, prepared.base.ref);
        assert.equal(settled.base.handoff_digest, handoffDigest);
        assert.deepEqual(f.events().filter(row => row.kind !== 'unexpected'), []);
      });
    }
  }
}

function capacityFor(f) {
  return f.mod('capacity-lease').createCapacityCoordinator({
    storeDir: f.env.SHIPYARD_CAPACITY_STORE, projectId: f.graph,
    provider: f.env.SHIPYARD_CAPACITY_PROVIDER, accountScope: f.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE, max: 1,
  });
}

function linkExistingPr(f, consumed, runtime) {
  if (!consumed) {
    const worktree = path.join(f.env.SHIPYARD_WORKTREE_ROOT, A);
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    f.git('worktree', 'add', '-q', worktree, BRANCH[A]);
    return worktree;
  }
  const claim = challenge(f, A, 'claim');
  const prepared = output(prepare(f, A, claim.claim));
  challenge(f, A, 'setup', claim.claim);
  assert.equal(output(f.dispatch(['confirm-setup', A, '--claim', claim.claim])).status, 'prepared');
  challenge(f, A, 'native', claim.claim);
  const admission = f.mod('epic-admission');
  const linked = { graphDir: f.graph, ticket: A, runtime, claim: claim.claim, dispatchId: 'dd-' + randomUUID() };
  admission.advanceDispatch(linked, f.opt());
  admission.advanceDispatch({ ...linked, pid: process.pid }, f.opt());
  admission.consumeNative({ ...linked, worktree: prepared.worktree }, f.opt(f.bindings.a, {
    env: f.boundEnv(f.bindings.a, { SHIPYARD_EPIC_ATTEMPT: claim.claim }),
  }));
  assert.equal(foundAttempt(f, claim.claim).tracker.state, 'consumed');
  assert.equal(admission.reconcileAttempt({ graphDir: f.graph, claim: claim.claim }, { ...f.opt(),
    observeReceipt: () => ({ attempt: claim.claim, quiescent: true, disposition: 'applied', receipt_digest: hash(claim.claim) }),
  }).status, 'settled');
  f.adopt(A, 9);
  return prepared.worktree;
}

function dutyLaunch(f, native, runtime, ticket, worktree, duty, action, env) {
  const request = { graphDir: f.graph, ticket, worktree, runtime, role: action, duty };
  const boundary = f.mod('dispatch-boundary');
  const admitted = boundary.consumeEpicAdmission(request, { ...native.options, env, graphDir: f.graph });
  const launch = selection => {
    native.callNative();
    const launch_id = runtime + '-' + action + '-' + randomUUID();
    return { receipt_type: 'adr-014.application', runtime, role: action, launch_id,
      dispatch_id: selection.dispatch_id, policy_hash: selection.policy_hash,
      ...(selection.agent_file ? { agent_file: selection.agent_file, agent_file_digest: selection.agent_file_digest } : {}),
      requested_model: selection.requested_model, requested_effort: selection.requested_effort,
      applied_model: selection.model, observed_model: selection.model, applied_effort: selection.effort,
      observed_effort: selection.effort, compliance: 'verified', compliance_proof: {
        boundary: 'adr-014.dispatch-boundary', status: 'verified', launch_id,
        dispatch_id: selection.dispatch_id, policy_hash: selection.policy_hash,
      } };
  };
  const dispatcher = boundary.createDispatchBoundary({ recorder: native.recorder, adapters: { [runtime]: {
    agentsDir: native.agentDir, launch, launchStatic: launch,
  } } });
  return boundary.withEpicAdmission(admitted, async () => {
    const result = await dispatcher.dispatch({ runtime, role: action, signals: { signatureState: 'first' } },
      { ticket, worktreePath: worktree });
    admitted.complete({ status: 'no-op' });
    return result;
  });
}

for (const runtime of ['codex', 'claude']) {
  for (const tracked of [true, false]) {
    const layout = tracked ? 'tracked' : 'ignored';
    test('installed ' + runtime + ' ' + layout + ' | scoped legacy startup, cleanup and Stop',
      { timeout: 100_000 }, async t => {
        const installed = installPrivate(scratch(t), runtime);
        const f = fixture(t, tracked, {
          scripts: installed.scripts, runtime, parent: true, final: true, legacy: true, neighbor: true, jira: false,
        });
        await scopedLifecycle(f);
      });

    test('installed ' + runtime + ' ' + layout + ' | restart after the base-repair push',
      { timeout: 110_000 }, async t => {
        const installed = installPrivate(scratch(t), runtime);
        const f = fixture(t, tracked, {
          scripts: installed.scripts, runtime, parent: true, child: true, neighbor: true, jira: false,
        });
        await cascadeRecovery(f);
      });

    test('installed ' + runtime + ' ' + layout + ' | Step 4 and fallback on ' + (tracked ? 'consumed' : 'adopted') + ' PR',
      { timeout: 110_000 }, async t => {
        const installed = installPrivate(scratch(t), runtime);
        const f = fixture(t, tracked, {
          scripts: installed.scripts, runtime, parent: !tracked, final: true, legacy: true, neighbor: true, jira: false, max: 1,
        });
        f.sync();
        const worktree = linkExistingPr(f, tracked, runtime);
        const worktreeB = path.join(f.env.SHIPYARD_WORKTREE_ROOT, B);
        f.git('worktree', 'add', '-q', worktreeB, BRANCH[B]);
        f.modify(remote => { remote.prs[9].checkFailed = true; remote.prs[19].checkFailed = true; });
        f.sync();
        const legacy = await bindLegacy(f);
        const old = f.bindings.a;
        f.bindings.a = expiryTakeover(f);
        f.sync();
        const neighbor = structuredClone(f.owner(legacy));
        const neighborPr = structuredClone(f.remote().prs[19]);
        const neighborRef = f.git('rev-parse', 'refs/remotes/origin/' + EPIC_B);
        const common = f.guard.common;
        const trace = path.join(f.area, 'guard-git.jsonl');
        const native = nativeHarness(t, f, installed, runtime, A, f.board);
        useNativeEnvironment(t, native.env);
        const env = { ...native.env, GIT_TRACE2_EVENT: trace };
        const beforePush = pushCount(f);
        const fallback = ['guard-admit', A, '--action', 'ci-fix'];
        hold(f.dispatch(fallback, { binding: legacy }), /EPIC_MEMBERSHIP_MISMATCH|SESSION_FENCED|EPIC_OWNER_REQUIRED/);
        hold(f.dispatch(fallback, { binding: old }), /SESSION_FENCED|EPIC_OWNER_REQUIRED/);
        const direct = f.cli('sentinel-preflight', ['--worktree', f.board, '--base', EPIC_A,
          '--graph-dir', f.graph, '--ticket', A, '--json'], { binding: legacy, env: { SHIPYARD_EPIC_BINDING: undefined } });
        hold(direct, /PREFLIGHT_REFUSED|protected|authenticated/i);
        const launchArgs = ['--ticket', A, '--runtime', runtime, '--role', 'pr-sentinel', '--graph-dir', f.graph];
        const dispatch = f.mod('deliver-dispatch');
        let child;
        const launchOptions = { cwd: f.board, env, hostScriptDir: installed.scripts,
          stateDir: path.join(f.area, 'guard-dispatch'), preflightStderr: { write() {} },
          spawn(_exe, args, options) {
            assert.equal(child, undefined);
            child = { args, env: options.env };
            return { pid: process.pid, on() {}, unref() {} };
          },
        };
        const lock = path.join(common, 'shipyard-git.lock');
        const priorAttempts = new Set(Object.keys(f.owner().checkpoint.recovery.admission?.attempts || {}));
        fs.mkdirSync(lock);
        try {
          await assert.rejects(() => dispatch.launch(launchArgs, launchOptions), { code: 'GIT_GUARD_HELD' });
          assert.equal(child, undefined);
        } finally { fs.rmdirSync(lock); }
        const refusedGuards = Object.values(f.owner().checkpoint.recovery.admission.attempts)
          .filter(row => row.kind === 'guard' && !priorAttempts.has(row.attempt));
        assert.equal(refusedGuards.length, 1);
        const [refused] = refusedGuards;
        assert.equal(refused.status, 'settled');
        assert.equal(refused.dispatched, undefined);
        const { intentKey, createRepositoryEffectStore } = f.mod('run-store');
        const refusedKey = intentKey(f.bindings.a, refused.attempt);
        const refusedIntent = f.owner().checkpoint.intents[refusedKey];
        assert.equal(refusedIntent.status, 'settled');
        assert.deepEqual(refusedIntent.settlement, { disposition: 'not_applied', evidence: { no_dispatch_journal: true } });
        assert.deepEqual(createRepositoryEffectStore().read().intents[refusedKey], refusedIntent);
        assert.equal(capacityFor(f).snapshot().in_flight, 0);
        const launched = await dispatch.launch(launchArgs, launchOptions);
        const guard = launched.attempt;
        assert.notEqual(guard, refused.attempt);
        await assert.rejects(() => dispatch.launch(launchArgs, launchOptions), { code: 'RECONCILE_REQUIRED' });
        assert.deepEqual(foundAttempt(f, refused.attempt), refused);
        assert.equal(child.env.SHIPYARD_EPIC_ATTEMPT, guard);
        assert.equal(child.env.SHIPYARD_EPIC_BINDING, undefined);
        assert.equal(child.args[0], path.join(installed.scripts, runtime === 'codex' ? 'codex-delivery-host.cjs' : 'claude-role-host.cjs'));
        const allowed = foundAttempt(f, guard);
        assert.deepEqual(allowed.members.map(member => [member.ticket, member.pr, member.base]), [[A, 9, EPIC_A]]);
        assert.equal(allowed.member_digest, f.mod('run-store').digest(allowed.members));
        assertPreflightFetch(f, trace, guard);
        const status = { requested_duties: [{ ticket: A, duty: 'ci-fix' }] };
        const options = { ...native.options, env: child.env, graphDir: f.graph };
        const stdout = { write() {} };
        const run = runtime === 'codex'
          ? () => f.mod('codex-delivery-host').runCli(child.args.slice(1), stdout,
            { ...options, host: native.codexHost(guard, status, f.board), agentDir: installed.agentDir })
          : () => f.mod('claude-role-host').runClaudeRoleCli(child.args.slice(1), stdout, {
            ...options, preflightEnv: options.env, defaultBranch: 'main',
            getPullRequest: ({ pr }) => output(spawnSync('gh', ['pr', 'view', String(pr)], {
              cwd: f.board, env, encoding: 'utf8', timeout: 15_000,
            })),
            preflightRound() { assert.fail('The installed guard already has a verified round'); },
            listPullRequests() { assert.fail('The installed guard already has verified members'); },
            createRuntimeHost: settings => native.claudeHost(settings, status, true),
          });
        const report = await run();
        const receiptId = 'dispatch-' + guard.slice('guard-'.length);
        const receipt = native.recorder.getVerifiedRecord(receiptId);
        assert.equal(receipt.epic.attempt, guard);
        assert.equal(receipt.epic.graph_dir, f.graph);
        assert.deepEqual(native.recorder.getReservation(receiptId).epic, receipt.epic);
        assert.equal(installed.logs().length, 1);
        const [duty] = report.result.pending_duties;
        assert.equal(duty.ticket, A);
        assert.equal(duty.action, 'ci-fix');
        assert.equal(foundAttempt(f, duty.duty).parent, guard);
        const fixer = nativeHarness(t, f, installed, runtime, A, worktree);
        const subject = { ...f.boundEnv(), SHIPYARD_GRAPH_DIR: f.graph };
        const denied = f.mod('dispatch-boundary');
        assert.throws(() => denied.consumeEpicAdmission({ graphDir: f.graph, ticket: A, runtime, role: 'ci-fix',
          worktree, duty: duty.duty }, { env: f.boundEnv(legacy) }), { code: 'SESSION_FENCED' });
        const fixed = await dutyLaunch(f, fixer, runtime, A, worktree, duty.duty, 'ci-fix', subject);
        assert.equal(fixed.epic.capacity_id, duty.duty);
        assert.equal(capacityFor(f).snapshot().in_flight, 0);
        const review = output(f.dispatch(['guard-admit', A, '--action', 'review-fix']));
        const reviewed = await dutyLaunch(f, fixer, runtime, A, worktree, review.duty, 'review-fix', subject);
        assert.equal(reviewed.epic.capacity_id, review.duty);
        assert.equal(installed.logs().length, 3);
        assert.equal(capacityFor(f).snapshot().in_flight, 0);
        assert.equal(f.git('rev-parse', 'refs/remotes/origin/' + EPIC_B), neighborRef);
        assert.deepEqual(f.remote().prs[19], neighborPr);
        assert.deepEqual(f.owner(legacy), neighbor);
        const finishedA = structuredClone(f.owner());
        const prA = structuredClone(f.remote().prs[9]);
        const refA = f.git('rev-parse', 'refs/remotes/origin/' + EPIC_A);
        const neighborDuty = output(f.dispatch(['guard-admit', B, '--action', 'ci-fix'], { binding: legacy }));
        const neighborNative = nativeHarness(t, f, installed, runtime, B, worktreeB);
        const fixedB = await dutyLaunch(f, neighborNative, runtime, B, worktreeB, neighborDuty.duty, 'ci-fix',
          f.boundEnv(legacy, { SHIPYARD_GRAPH_DIR: f.graph }));
        assert.equal(fixedB.epic.capacity_id, neighborDuty.duty);
        assert.equal(installed.logs().length, 4);
        assert.equal(capacityFor(f).snapshot().in_flight, 0);
        assert.equal(f.git('rev-parse', 'refs/remotes/origin/' + EPIC_A), refA);
        assert.deepEqual(f.remote().prs[9], prA);
        assert.deepEqual(f.owner(), finishedA);
        assert.equal(pushCount(f), beforePush);
        assert.deepEqual(f.events(), []);
        assert.equal(armStop(f, f.bindings.a, 'phase55-step4-a')?.decision, 'block');
        assert.equal(armStop(f, legacy, 'phase55-step4-b')?.decision, 'block');
      });
  }
}
