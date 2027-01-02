'use strict';

// Exercise the generator and installer as processes against a throwaway home.
// Only GSD's converter and capability installer are stubbed; policy resolution,
// bundle validation, config merging and Shipyard installation are real. The
// separate smoke covers integration with the official GSD converter.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');

const ROOT = path.join(__dirname, '..', '..');
const GEN = path.join(ROOT, 'scripts', 'gen-codex-shipyard.cjs');
const PLUGIN = path.join(ROOT, 'plugins', 'delivery-pipeline');
const gen = require(GEN);
const pc = require(path.join(PLUGIN, 'scripts', 'pipeline-config.cjs'));
const policy = require(path.join(PLUGIN, 'scripts', 'model-policy.cjs'));
const { validateCodexCapabilities, CODEX_CAPABILITIES_BUNDLE_FILE } = require(path.join(PLUGIN, 'scripts', 'gsd-tune.cjs'));
const selections = Object.values(policy.CODEX_ROLE_RUNG_DEFINITIONS).flat().map((rung) => ({
  model: policy.CODEX_MODEL_IDS[rung.model_key], effort: rung.effort,
}));
const CAPABILITIES = {
  supportedModels: [...new Set(selections.map((s) => s.model))],
  supportedEfforts: [...new Set(selections.map((s) => s.effort))],
  supportedSelections: selections,
};
const STUB_CONVERTER = 'module.exports = { convertClaudeCommandToCodexSkill: x => x, convertClaudeToCodexMarkdown: x => x };\n';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const read = (file) => fs.readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function writeJson(file, value) { write(file, JSON.stringify(value, null, 2) + '\n'); }

// Exact bytes, including names, detect overwrites that a length-only snapshot
// misses. Used for both refusal atomicity and foreign ownership assertions.
function snapshot(dir, skip) {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).filter((name) => name !== skip).sort().map((name) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return [name, stat.isSymbolicLink() ? ['symlink', fs.readlinkSync(file)]
      : stat.isDirectory() ? snapshot(file) : fs.readFileSync(file).toString('base64')];
  });
}

function withFixture(opts, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codexgen-'));
  let pending;
  try {
    const home = path.join(dir, 'home');
    const codexHome = path.join(home, '.codex');
    const sharedDefaultsPath = path.join(home, '.gsd/defaults.json');
    const isolatedDefaultsPath = path.join(home, '.local/state/shipyard/dogfood/codex/defaults.json');
    const sharedDefaultsBytes = opts.defaults === undefined
      ? '{"runtime":"claude","operator_owned":"preserve exactly"}\n'
      : JSON.stringify(opts.defaults, null, 2) + '\n';
    const proj = path.join(dir, 'proj');
    const out = path.join(dir, 'out');
    const bin = path.join(dir, 'bin');
    const catalogFile = path.join(dir, 'models.json');
    const codexFile = path.join(bin, 'codex');
    const converter = path.join(codexHome, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    const capabilitiesFile = path.join(dir, 'capabilities.json');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(bin);
    write(sharedDefaultsPath, sharedDefaultsBytes);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    // No ambient CLI or package manager is allowed to influence these tests.
    write(codexFile, '#!/bin/sh\necho "unexpected CLI probe" >&2\nexit 99\n');
    fs.chmodSync(codexFile, 0o755);
    write(path.join(bin, 'npx'), '#!/bin/sh\necho "unexpected CLI probe" >&2\nexit 99\n');
    fs.chmodSync(path.join(bin, 'npx'), 0o755);
    write(converter, STUB_CONVERTER);
    writeJson(capabilitiesFile, CAPABILITIES);
    if (opts.projectRaw !== undefined) write(path.join(proj, '.planning/config.json'), opts.projectRaw);
    else if (opts.project) writeJson(path.join(proj, '.planning/config.json'), opts.project);
    const env = {
      HOME: home, GSD_HOME: home, CODEX_HOME: codexHome,
      PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
      TMPDIR: dir, LANG: 'C', SHIPYARD_GSD_AUTO_INSTALL: '0',
      AGENTS_SKILLS_DIR: path.join(home, '.agents/skills'),
      GSD_CAPABILITIES_DIR: path.join(home, '.gsd/capabilities'),
      GSD_DEFAULTS_PATH: isolatedDefaultsPath,
      CODEX_AGENTS_MD: path.join(codexHome, 'AGENTS.md'),
    };
    const phase = opts.phase === undefined ? 2 : opts.phase;
    const args = [GEN, '--plugin', PLUGIN, '--out', out, '--codex-home', codexHome,
      '--phase', String(phase), '--project-dir', proj];
    const run = (extra = ['--capabilities', capabilitiesFile], overrides = {}) =>
      spawnSync(process.execPath, [...args, ...extra], {
        cwd: dir, encoding: 'utf8', env: { ...env, ...overrides },
      });
    const options = { codexHome, phase, capabilities: CAPABILITIES };
    pending = check({ dir, home, codexHome, sharedDefaultsPath, sharedDefaultsBytes, isolatedDefaultsPath,
      proj, out, converter, capabilitiesFile, catalogFile, codexFile, env, run, options });
    if (pending) return pending.finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  } finally {
    if (!pending) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function generated(f) {
  const result = f.run();
  assert.strictEqual(result.status, 0, result.stderr || String(result.error));
  return gen.validateCodexBundle(f.out, f.options);
}

// Expected membership comes directly from canonical policy, independently of
// the generator's codexStaticVariants helper and its returned manifest.
function expectedVariants(phase) {
  return policy.CODEX_STATIC_ROLES.filter((role) => phase === 2 || role === 'research')
    .flatMap((role) => policy.CODEX_ROLE_RUNG_DEFINITIONS[role].map((rung) => ({
      role, rung: rung.name, file: policy.codexAgentFile(role, rung.name),
      model: policy.CODEX_MODEL_IDS[rung.model_key], effort: rung.effort,
      sandbox: ['arch-review', 'code-review', 'drift-check', 'integrator'].includes(role) ? 'read-only' : 'workspace-write',
    })));
}

function assertCanonical(f) {
  const manifest = gen.validateCodexBundle(f.out, f.options);
  const variants = expectedVariants(f.options.phase);
  assert.strictEqual(manifest.capabilities_file, CODEX_CAPABILITIES_BUNDLE_FILE);
  assert.strictEqual(manifest.capabilities_digest, hash(read(path.join(f.out, 'bundle', CODEX_CAPABILITIES_BUNDLE_FILE))));
  assert.strictEqual(read(path.join(f.out, 'bundle', CODEX_CAPABILITIES_BUNDLE_FILE)), read(f.capabilitiesFile));
  assert.ok(variants.length > 0);
  assert.deepStrictEqual(fs.readdirSync(path.join(f.out, 'agents')).sort(), variants.map((v) => v.file).sort());
  assert.deepStrictEqual(manifest.agent_files.slice().sort(), variants.map((v) => v.file).sort());
  for (const v of variants) {
    const text = read(path.join(f.out, 'agents', v.file));
    for (const [key, value] of Object.entries({
      model: v.model, model_reasoning_effort: v.effort, sandbox_mode: v.sandbox,
      '# shipyard-policy-id': policy.POLICY.id,
      '# shipyard-policy-version': policy.POLICY_VERSION,
      '# shipyard-policy-hash': policy.POLICY_HASH,
      '# shipyard-policy-runtime': 'codex',
      '# shipyard-policy-role': v.role, '# shipyard-policy-rung': v.rung,
    })) assert.ok(text.split('\n').includes(key + ' = ' + JSON.stringify(value)), v.file + ': ' + key);
    assert.strictEqual(manifest.agent_digests[v.file], hash(text));
  }
  return manifest;
}

test('isolated pilot generation stamps every role with the staged policy', () => withFixture({}, f => {
  const pilot = path.join(fs.realpathSync(f.dir), 'pilot');
  fs.mkdirSync(pilot);
  const capabilities = structuredClone(CAPABILITIES);
  capabilities.supportedModels.push('gpt-6.3-astra');
  capabilities.supportedSelections.push({ model: 'gpt-6.3-astra', effort: 'high' });
  writeJson(f.capabilitiesFile, capabilities);
  const args = ['--capabilities', f.capabilitiesFile, '--gsd-lib', f.converter,
    '--codex-home', pilot, '--dogfood-root', pilot, '--ci-fix-astra-pilot'];
  const result = f.run(args);
  assert.strictEqual(result.status, 0, result.stderr);
  const manifest = json(path.join(f.out, 'manifest.json'));
  assert.strictEqual(manifest.profile, 'ci-fix-astra-pilot');
  assert.notStrictEqual(manifest.policy_hash, policy.POLICY_HASH);
  const marker = 'scripts/ci-fix-astra-pilot.json';
  assert.strictEqual(manifest.bundle_digests[marker], hash(read(path.join(f.out, 'bundle', marker))));
  for (const agent of manifest.agent_files) {
    assert.ok(read(path.join(f.out, 'agents', agent)).includes('# shipyard-policy-hash = "' + manifest.policy_hash + '"'));
  }
  assert.match(read(path.join(f.out, 'agents/shipyard-ci-fix-repeat.toml')), /model = "gpt-6.3-astra"/);
  const before = snapshot(f.out);
  const inherited = path.join(f.dir, 'inherited-profile');
  fs.cpSync(PLUGIN, inherited, { recursive: true });
  write(path.join(inherited, marker), read(path.join(f.out, 'bundle', marker)));
  const rejectedSource = f.run([...args, '--plugin', inherited]);
  assert.notStrictEqual(rejectedSource.status, 0);
  assert.match(rejectedSource.stderr, /inherited pilot marker/);
  assert.deepStrictEqual(snapshot(f.out), before);
  capabilities.supportedSelections.at(-1).effort = 'xhigh';
  writeJson(f.capabilitiesFile, capabilities);
  const refused = f.run(args);
  assert.notStrictEqual(refused.status, 0);
  assert.match(refused.stderr, /ci-fix\/repeat|gpt-6.3-astra\/high/);
  assert.deepStrictEqual(snapshot(f.out), before);
}));

test('checked-in marketplace package matches a fresh build', () => withFixture({}, f => {
  if (String(process.env.GITHUB_BASE_REF).startsWith('epic/')) return;
  const fresh = path.join(f.dir, 'package');
  require('../../scripts/package-shipyard-codex.cjs').build(fresh);
  assert.deepStrictEqual(snapshot(fresh), snapshot(path.join(ROOT, 'plugins/shipyard')));
}));

test('CI observation joins one current provider job to the live PR check', () => withFixture({}, async f => {
  const worktree = fs.realpathSync(f.proj);
  const globalConfig = path.join(f.dir, 'fixture-global.gitconfig');
  write(globalConfig, '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = nonexistent-fixture-signer\n');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig,
    GIT_AUTHOR_NAME: 'Provider Fixture', GIT_AUTHOR_EMAIL: 'provider@example.test',
    GIT_COMMITTER_NAME: 'Fixture Committer', GIT_COMMITTER_EMAIL: 'committer@example.test' };
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: worktree, encoding: 'utf8', env: gitEnv });
    assert.strictEqual(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/example/project.git');
  git('commit', '-qm', 'Fixture', '--allow-empty', '--no-gpg-sign');
  const head = git('rev-parse', 'HEAD');
  assert.strictEqual(git('show', '-s', '--format=%an <%ae>%n%cn <%ce>%n%G?', head),
    'Provider Fixture <provider@example.test>\nFixture Committer <committer@example.test>\nN');
  const branch = 'ticket/T-01-01';
  git('checkout', '-qb', branch);
  const plan = '.planning/PLAN.md';
  write(path.join(worktree, plan), '# Fixture PLAN\n\n## Verification commands\n\n- `node --version`\n');
  const graphDir = path.join(worktree, '.planning', 'graph');
  writeJson(path.join(graphDir, 'tickets.json'), {
    tickets: { 'T-01-01': { branch, plan, repo: 'example/project', phase: '01', pr_base: 'main', files: [plan] } },
  });
  writeJson(path.join(graphDir, 'delivery-state.json'), { 'T-01-01': {
    pr: 7, base: 'main', branch, repo_resolution: { repository_root: worktree },
  } });
  const file = path.join(worktree, 'locator.json');
  write(path.join(worktree, '.git/info/exclude'), '\n.planning/\nlocator.json\n');
  const prefix = 'repos/example/project';
  const diagnostics = Buffer.from('TypeError: selected failure at src/chosen.js:12:8\n');
  const { prepareCodex } = require(path.join(PLUGIN, 'scripts', 'ci-fix-context.cjs'));
  const { computeSignature } = require(path.join(PLUGIN, 'scripts', 'failure-signature.cjs'));
  const checkLink = job => 'https://github.com/example/project/actions/runs/50/job/' + job;
  const checks = [41, 42].map((check, index) => ({ id: check, head_sha: head, status: 'completed', conclusion: 'failure',
    details_url: checkLink(check + 20), name: ['selected', 'sibling'][index], app: { slug: 'github-actions' },
    check_suite: { id: 8 }, started_at: '2026-01-01T10:00:00Z' }));
  const jobs = [61, 62].map(job => ({ id: job, run_id: 50, head_sha: head, status: 'completed',
    conclusion: 'failure', check_run_url: 'https://api.github.com/' + prefix + '/check-runs/' + (job - 20) }));
  const downloads = [];
  let metadata = jobs;
  const options = { execFileSync(program, argv, request) {
    assert.strictEqual(program, 'gh');
    if (argv[0] === 'pr' && argv[1] === 'view') return JSON.stringify({ number: 7, state: 'OPEN',
      headRefName: branch, headRefOid: head, baseRefName: 'main', baseRefOid: head, isCrossRepository: false,
      url: 'https://github.com/example/project/pull/7' });
    if (argv[0] === 'pr' && argv[1] === 'checks') return JSON.stringify(checks.map(check => ({
      name: check.name, link: check.details_url, bucket: 'fail', state: 'FAILURE',
    })));
    assert.strictEqual(argv.at(-1), 'github.com');
    const endpoint = argv[1].split('?')[0];
    if (endpoint === prefix + '/commits/' + head + '/check-runs')
      return JSON.stringify({ total_count: 2, check_runs: checks });
    if (endpoint === prefix + '/actions/runs/50') return JSON.stringify({
      id: 50, head_sha: head, run_attempt: 2, check_suite_id: 8, repository: { full_name: 'example/project' },
    });
    if (endpoint === prefix + '/actions/runs/50/attempts/2/jobs')
      return JSON.stringify({ total_count: metadata.length, jobs: metadata });
    assert.strictEqual(request.timeout > 0 && request.maxBuffer > 0, true);
    downloads.push(endpoint);
    return diagnostics;
  } };
  const observe = input => {
    writeJson(file, input);
    return prepareCodex({ graphDir, ticket: 'T-01-01', worktree, pr: 7, expected_head: head,
      plan_sha256: hash(read(path.join(worktree, plan))), evidence_path: file, evidence_sha256: hash(read(file)) }, options);
  };
  const observed = observe({ check_run_id: 41, job_id: 61 });
  assert.strictEqual(observed.failure.signature, computeSignature(diagnostics, 'selected').signature);
  assert.strictEqual(observed.failure.log_sha256, hash(diagnostics));
  assert.deepStrictEqual(downloads, [prefix + '/actions/jobs/61/logs']);
  for (const locator of [{ check_run_id: 41, job_id: 62 }, { check_run_id: 42, job_id: 61 },
    { check_run_id: 41, job_id: 61, log_sha256: hash(diagnostics) }])
    assert.throws(() => observe(locator), { code: 'CI_FIX_SUBJECT_CHANGED' });
  checks[1].name = 'selected';
  assert.throws(() => observe({ check_run_id: 41, job_id: 61 }), /ambiguous/);
  checks[1].name = 'sibling';
  metadata = [jobs[1]];
  assert.throws(() => observe({ check_run_id: 41, job_id: 61 }), /superseded/);
  assert.strictEqual(downloads.length, 1);

  git('config', 'gpg.format', 'ssh');
  git('config', 'user.signingkey', 'key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINdamAGCsQq31Uv+08lkBzoO4XLz2qYjJa8CGmj3B1Ea');
  const { build } = require(path.join(PLUGIN, 'scripts', 'deliver-dispatch.cjs'));
  const { createCodexDeliveryHost } = require(path.join(PLUGIN, 'scripts', 'codex-delivery-host.cjs'));
  const { createDurableRecorder } = require(path.join(PLUGIN, 'scripts', 'dispatch-boundary.cjs'));
  metadata = jobs;
  const { scope, graph_dir, ...request } = build(['ci-fix', 'T-01-01', '--runtime', 'codex', '--pr', '7',
    '--failure-file', file, '--graph', graphDir], { cwd: worktree });
  generated(f);
  let launches = 0;
  const host = createCodexDeliveryHost({ ...options, scope, graphDir: graph_dir, storageRoot: path.join(f.dir, 'host-state'),
    agentDir: path.join(f.out, 'agents'), agentManifest: path.join(f.out, 'manifest.json'),
    verificationAllowList: [{ argv: ['node', '--version'], profile: 'host' }],
    host: { scope, capabilities: CAPABILITIES, recorder: createDurableRecorder(path.join(f.dir, 'receipts')),
      launchStatic(selection, context) {
        launches++;
        assert.deepStrictEqual([selection.model, selection.reasoning_effort], ['gpt-6.1-sol', 'low']);
        assert.match(context.prompt, /TypeError: selected failure/);
        throw Object.assign(new Error('Fixture reached native launch'), { code: 'FIXTURE_NATIVE_STOP' });
      } },
  });
  await assert.rejects(() => host.run({ ...request, context: { ...request.context, prompt: 'Caller prompt' } }),
    { code: 'INVALID_INPUT' });
  assert.strictEqual(launches, 0);
  await assert.rejects(() => host.run(request), { code: 'FIXTURE_NATIVE_STOP' });
  assert.strictEqual(launches, 1);
}));

suite('the shipped palette');

test('the capability declares the same palette the reader defaults to', () => {
  // Two homes for one default, so they must be checked against each other: the
  // capability is what GSD can SET (its config vocabulary is
  // boolean|string|number|enum, so the declared form is a string), the reader is
  // what applies when nothing is set.
  const cap = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'capabilities', 'delivery-pipeline', 'capability.json'), 'utf8'));
  const declared = cap.config['delivery_pipeline.codex_models'];
  assert.ok(declared, 'capability.json must declare delivery_pipeline.codex_models');
  assert.strictEqual(declared.type, 'string', 'GSD accepts no array-typed config slice');
  assert.deepStrictEqual(pc.DEFAULT_CODEX_MODELS, [
    { model: 'gpt-6.1-sol', effort: 'high', min_cli: '0.169.1' },
    { model: 'gpt-6.1-sol', effort: 'xhigh', min_cli: '0.169.1' },
  ]);
  const warnings = [];
  assert.deepStrictEqual(
    pc.normalizeCodexModels(declared.default, warnings),
    pc.DEFAULT_CODEX_MODELS,
  );
  assert.deepStrictEqual(warnings, []);
});

test('the README example is labeled compatibility input, not canonical bundle policy', () => {
  // The compatibility example may quote the DEFAULT, but the surrounding text
  // must keep that input distinct from the ADR-014 static bundle contract.
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const quoted = readme.match(/"codex_models":\s*"([^"]+)"/);
  assert.ok(quoted, 'README should show a codex_models example');
  assert.deepStrictEqual(pc.normalizeCodexModels(quoted[1], []), pc.DEFAULT_CODEX_MODELS);
  assert.match(readme, /compatibility input[\s\S]*canonical Codex bundle/i);
  assert.match(readme, /routed Codex projects should omit that legacy palette/i);
});

test('a model id is DATA — the palette default, or a comment that quotes a measurement', () => {
  // The palette is the one place a model id belongs as a VALUE. Anywhere else it
  // is a copy that goes stale the next time the operator's palette changes,
  // which is the defect this ticket removes. Comments are the exception the
  // criterion names, and only because they record something that was measured on
  // a given day; prose that instructs an agent is not a comment and gets no
  // exception (markdown has no comment form, so it is held to that here).
  const palette = new Set(pc.DEFAULT_CODEX_MODELS.map((e) => e.model));
  const PALETTE_FILE = path.join(PLUGIN, 'scripts', 'pipeline-config.cjs');
  const RUNTIME_ADAPTER_FILE = path.join(PLUGIN, 'scripts', 'runtime-adapters.cjs');
  const ACTIVE_POLICY_GUIDANCE = new Set([
    path.join(PLUGIN, 'commands', 'deliver.md'),
    path.join(PLUGIN, 'scripts', 'auto-route.cjs'),
  ]);
  const adapters = require(RUNTIME_ADAPTER_FILE);
  const runtimeAdapterModels = new Set([...Object.values(adapters.CODEX_MODEL_IDS), adapters.CI_FIX_ASTRA_MODEL]);
  const ID = /gpt-[0-9][A-Za-z0-9._-]*/;
  const COMMENT = /^\s*(\/\/|#|\*|\/\*|>)/;
  const walk = (dir, acc = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, acc);
      else if (ent.isFile()) acc.push(p);
    }
    return acc;
  };
  const offenders = [];
  for (const file of [...walk(PLUGIN), ...walk(path.join(ROOT, 'scripts'))]) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const hit = line.match(ID);
      if (!hit) return;
      if (COMMENT.test(line)) return;
      if (file === PALETTE_FILE && palette.has(hit[0])) return;
      if (file === RUNTIME_ADAPTER_FILE && runtimeAdapterModels.has(hit[0])) return;
      if (ACTIVE_POLICY_GUIDANCE.has(file) && runtimeAdapterModels.has(hit[0])) return;
      offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${hit[0]}`);
    });
  }
  assert.deepStrictEqual(offenders, []);
});

suite('ADR-014 complete static bundles');

for (const phase of [1, 2]) {
  test('phase ' + phase + ' emits every canonical static role/rung and exact registrations', () => {
    withFixture({ phase }, (f) => {
      generated(f);
      const manifest = assertCanonical(f);
      const names = expectedVariants(phase).map((v) => v.file.replace(/\.toml$/, ''));
      const skills = ['route', 'investigate', 'decompose', ...(phase === 2 ? ['deliver'] : []), 'bench', 'delivery-rules']
        .map((name) => 'shipyard-' + name);
      assert.deepStrictEqual(manifest.agents.slice().sort(), names.slice().sort());
      assert.deepStrictEqual(manifest.registrations.slice().sort(), names.map((n) => 'agents.' + n).sort());
      assert.deepStrictEqual(manifest.skills.slice().sort(), skills.slice().sort());
      assert.deepStrictEqual(manifest.dynamic_roles, policy.DYNAMIC_ROLES);
      assert.strictEqual(manifest.policy_id, policy.POLICY.id);
      assert.strictEqual(manifest.policy_version, policy.POLICY_VERSION);
      assert.strictEqual(manifest.policy_hash, policy.POLICY_HASH);
      const fragment = read(path.join(f.out, 'config.fragment.toml'));
      assert.strictEqual(manifest.config_digest, hash(fragment));
      assert.deepStrictEqual([...fragment.matchAll(/^\[agents\.([^\]]+)\]$/gm)].map((m) => m[1]).sort(), names.slice().sort());
      for (const name of names) {
        assert.ok(fragment.includes('config_file = ' + JSON.stringify(path.join(f.codexHome, 'agents', name + '.toml'))));
      }
      for (const skill of skills) {
        assert.strictEqual(manifest.skill_digests[skill], hash(read(path.join(f.out, 'skills', skill, 'SKILL.md'))));
      }
      assert.ok(manifest.skill_files.length >= skills.length);
      assert.strictEqual(new Set(manifest.skill_files).size, manifest.skill_files.length);
      for (const file of manifest.skill_files) {
        assert.strictEqual(manifest.skill_file_digests[file], hash(read(path.join(f.out, 'skills', file))));
      }
      for (const file of manifest.bundle_files) {
        assert.strictEqual(manifest.bundle_digests[file], hash(read(path.join(f.out, 'bundle', file))));
      }
      assert.strictEqual(manifest.gsd_lib, f.converter);
      assert.strictEqual(manifest.gsd_lib_digest, hash(read(f.converter)));
      for (const role of policy.DYNAMIC_ROLES) {
        for (const rung of policy.CODEX_ROLE_RUNG_DEFINITIONS[role]) {
          assert.ok(!fs.existsSync(path.join(f.out, 'agents', policy.codexAgentFile(role, rung.name))));
        }
      }
      // The canonical repeat_exhausted repair rung retains its -deep filename;
      // judgement and fixed roles no longer get palette-derived -deep agents.
      assert.deepStrictEqual(names.filter((name) => name.endsWith('-deep')).sort(),
        phase === 2 ? ['shipyard-ci-fix-deep', 'shipyard-review-fix-deep'] : []);
    });
  });
}

test('the exported variant helper agrees with every canonical selection', () => {
  for (const phase of [1, 2]) {
    assert.deepStrictEqual(gen.codexStaticVariants(phase), expectedVariants(phase).map((v) => ({
      ...v, reference: v.role === 'research' ? 'inv-research' : v.role,
    })));
  }
  assert.throws(() => gen.codexStaticVariants(3), /phase must be 1 or 2/);
});

test('the generator writes nothing outside --out and preserves a valid stage on failure', () => {
  withFixture({ project: { agent_skills: { 'gsd-executor': ['foreign'] } } }, (f) => {
    const beforeHome = snapshot(f.home);
    const beforeProject = snapshot(f.proj);
    generated(f);
    const beforeStage = snapshot(f.out);
    generated(f);
    assert.deepStrictEqual(snapshot(f.out), beforeStage);

    const brokenPlugin = path.join(f.dir, 'broken-plugin');
    fs.cpSync(PLUGIN, brokenPlugin, { recursive: true });
    fs.rmSync(path.join(brokenPlugin, 'commands', 'deliver.md'));
    const refused = f.run(['--plugin', brokenPlugin, '--capabilities', f.capabilitiesFile]);
    assert.strictEqual(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /command not found/);
    assert.deepStrictEqual(snapshot(f.out), beforeStage, 'failed conversion must not erase the prior stage');
    assert.deepStrictEqual(snapshot(f.home), beforeHome);
    assert.deepStrictEqual(snapshot(f.proj), beforeProject);
  });
});

test('the manifest records the Codex CLI version, or null when unreadable', () => {
  withFixture({}, (f) => {
    assert.strictEqual(generated(f).codex_cli_version, null);
  });
  withFixture({}, (f) => {
    write(f.codexFile, '#!/bin/sh\necho "codex-cli 0.147.0"\n');
    fs.chmodSync(f.codexFile, 0o755);
    const r = f.run();
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(json(path.join(f.out, 'manifest.json')).codex_cli_version, '0.147.0');
    assert.strictEqual(gen.validateCodexBundle(f.out, f.options).codex_cli_version, '0.147.0');
  });
});

test('the Codex CLI version probe leaves no helper links in the configured Codex home', () => {
  withFixture({}, (f) => {
    write(f.codexFile, '#!/bin/sh\nfor d in arg0 arg0-macos; do mkdir -p "$CODEX_HOME/tmp/$d/codex-arg0probe"\nln -s /bin/sh "$CODEX_HOME/tmp/$d/codex-arg0probe/apply_patch"; done\necho "codex-cli 0.147.0"\n');
    fs.chmodSync(f.codexFile, 0o755);
    const r = f.run();
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(json(path.join(f.out, 'manifest.json')).codex_cli_version, '0.147.0');
    assert.strictEqual(fs.existsSync(path.join(f.codexHome, 'tmp')), false);
  });
});

test('the bundle carries canonical payloads and rewrites installed Shipyard references', () => {
  withFixture({}, (f) => {
    const manifest = generated(f);
    for (const file of [
      'model-policy.cjs',
      'model-policy-internal.cjs',
      'runtime-adapters.cjs',
      'dispatch-boundary.cjs',
      'role-artifact.cjs',
      'claude-dispatch-adapter.cjs',
      'claude-workflow-host.cjs',
      'session-handoff.cjs',
      'runtime-context.cjs',
      'comment-policy.cjs',
    ]) {
      assert.strictEqual(read(path.join(f.out, 'bundle/scripts', file)), read(path.join(PLUGIN, 'scripts', file)));
    }
    const generatedDeliver = read(path.join(f.out, 'skills/shipyard-deliver/SKILL.md'));
    assert.match(generatedDeliver, /role-artifact\.cjs seal/);
    assert.match(generatedDeliver, /role-artifact\.cjs validate/);
    assert.match(generatedDeliver, /role-artifact\.cjs read/);
    assert.match(generatedDeliver, /comment-policy\.cjs check/);
    assert.ok(!generatedDeliver.includes('${CLAUDE_PLUGIN_ROOT}'));
    assert.ok(manifest.bundle_files.includes('scripts/role-artifact.cjs'));
    assert.equal(
      read(path.join(f.out, 'bundle/workflows/executors.mjs')),
      read(path.join(PLUGIN, 'workflows/executors.mjs')),
    );
    assert.strictEqual(read(path.join(f.out, 'bundle/skills/delivery-rules/SKILL.md')),
      read(path.join(PLUGIN, 'skills/delivery-rules/SKILL.md')));
    const texts = [
      ...manifest.skills.map((name) => read(path.join(f.out, 'skills', name, 'SKILL.md'))),
      ...manifest.agent_files.map((name) => read(path.join(f.out, 'agents', name))),
    ];
    for (const text of texts) assert.ok(!/\$\{CLAUDE_PLUGIN_ROOT\}|\/shipyard:/.test(text));
    for (const text of texts.filter((text) => text.includes('codex-agent.cjs select'))) {
      assert.ok(text.includes(CODEX_CAPABILITIES_BUNDLE_FILE), 'Codex selector must receive durable host evidence');
    }
    assert.ok(texts.some((text) => text.includes(path.join(f.codexHome, 'shipyard'))));
    assert.ok(texts.some((text) => text.includes('$shipyard-')));
  });
});

test('the generated bundle keeps checkpoint and capability refusals executable', () => {
  withFixture({}, (f) => {
    const manifest = generated(f);
    const generatedDeliver = read(path.join(f.out, 'skills/shipyard-deliver/SKILL.md'));
    assert.ok(manifest.bundle_files.includes('scripts/session-handoff.cjs'));
    assert.ok(manifest.bundle_files.includes('scripts/runtime-context.cjs'));
    assert.ok(manifest.bundle_files.includes('scripts/comment-policy.cjs'));
    assert.match(generatedDeliver, /automatic_transfer\.allowed/);
    const handoff = require(path.join(f.out, 'bundle/scripts/session-handoff.cjs'));
    const runtime = require(path.join(f.out, 'bundle/scripts/runtime-context.cjs'));
    assert.equal(typeof handoff.createSessionHandoff, 'function');
    assert.equal(typeof runtime.reportTransferCapability, 'function');
    assert.equal(runtime.TRANSFER_PROOF_CATEGORIES.length, 6);
  });
});

test('the generated bundle covers all ten canonical roles and planning references', () => {
  withFixture({}, (f) => {
    const manifest = generated(f);
    const bundle = path.join(f.out, 'bundle');
    assert.ok(manifest.bundle_files.includes('scripts/codex-decompose-host.cjs'));
    assert.strictEqual(read(path.join(bundle, 'scripts/codex-decompose-host.cjs')),
      read(path.join(PLUGIN, 'scripts/codex-decompose-host.cjs')));
    const staticReferences = new Set(policy.CODEX_STATIC_ROLES.map((role) =>
      role === 'research' ? 'inv-research' : role));
    for (const reference of staticReferences) {
      const file = `references/${reference}.md`;
      assert.ok(manifest.bundle_files.includes(file), `missing canonical reference ${file}`);
      assert.ok(fs.existsSync(path.join(bundle, file)), `missing generated payload ${file}`);
    }

    // Dynamic roles have no static agent file, but they must still be present
    // in the generated executable surface that owns their callback contract.
    const generatedSkills = new Map([
      ['research', 'skills/shipyard-investigate/SKILL.md'],
      ['decomposition', 'skills/shipyard-decompose/SKILL.md'],
      ['executor', 'bundle/workflows/executors.mjs'],
    ]);
    for (const [role, relative] of generatedSkills) {
      assert.ok(fs.existsSync(path.join(f.out, relative)), `missing generated role surface for ${role}`);
      assert.ok(read(path.join(f.out, relative)).length > 0, `empty generated role surface for ${role}`);
    }
    assert.deepStrictEqual(new Set(policy.ROLES), new Set([
      'research', 'decomposition', 'executor', 'pr-sentinel', 'integrator',
      'drift-check', 'arch-review', 'code-review', 'ci-fix', 'review-fix',
    ]));
    for (const file of ['shipyard-code-review.toml', 'shipyard-code-review-critical.toml']) {
      const agent = read(path.join(f.out, 'agents', file));
      assert.ok(agent.includes('# code-review agent'), `${file} must be generated from references/code-review.md`);
      assert.ok(agent.includes('sandbox_mode = "read-only"'), `${file} must be read-only`);
    }
    assert.ok(read(path.join(f.out, 'skills/shipyard-investigate/SKILL.md')).includes('shipyard.research-result.v1'));
    assert.ok(read(path.join(f.out, 'skills/shipyard-decompose/SKILL.md')).includes('artifact_index'));
  });
});

test('the generated manifest refuses a stale planning consumer payload', () => {
  withFixture({}, (f) => {
    const manifest = generated(f);
    const payload = path.join(f.out, 'bundle/scripts/claude-dispatch-adapter.cjs');
    fs.appendFileSync(payload, '\n// stale planning payload\n');
    assert.throws(
      () => gen.validateCodexBundle(f.out, f.options),
      /digest|payload|manifest/i,
    );
    // Keep the fixture mutation explicit: a caller cannot repair a stale
    // generated payload by changing only the manifest digest.
    const after = json(path.join(f.out, 'manifest.json'));
    assert.equal(after.bundle_digests['scripts/claude-dispatch-adapter.cjs'], manifest.bundle_digests['scripts/claude-dispatch-adapter.cjs']);
  });
});

suite('compatibility settings cannot tune the ADR-014 grid');

const compatibilityConfigs = {
  'empty palette': { pipeline: { codex_models: [] } },
  'one-entry palette': { pipeline: { codex_models: [{ model: 'foreign-model', effort: 'low' }] } },
  'GSD string palette': { delivery_pipeline: { codex_models: 'foreign-floor:low, foreign-ceiling:high' } },
  'malformed palette entries': { pipeline: { codex_models: [{ effort: 'high' }, { model: 42 }] } },
  'adaptive ladder': { delivery_pipeline: { model_ladder: 'adaptive' } },
  'role override': { delivery_pipeline: { models: { 'arch-review': 'sonnet' } } },
  'runtime tier remap': { model_policy: { runtime_tiers: { codex: { sonnet: 'foreign-model' } } } },
  'profile remap': { model_profile_overrides: { codex: { sonnet: 'foreign-model' } } },
};
for (const [name, project] of Object.entries(compatibilityConfigs)) {
  test(name + ' cannot remove, promote or downgrade canonical files', () => {
    withFixture({ project }, (f) => { generated(f); assertCanonical(f); });
  });
}

test('global GSD remaps cannot override the static policy either', () => {
  withFixture({ defaults: {
    model_policy: { runtime_tiers: { codex: { sonnet: 'foreign-model' } } },
    model_profile_overrides: { codex: { sonnet: 'another-model' } },
  } }, (f) => { generated(f); assertCanonical(f); });
});

test('CLI version hints do not substitute for explicit or CLI catalog evidence', () => {
  withFixture({}, (f) => {
    for (const version of ['0.0.1', '999.0.0', 'invalid-local']) {
      const result = f.run(['--capabilities', f.capabilitiesFile], { SHIPYARD_CODEX_CLI_VERSION: version });
      assert.strictEqual(result.status, 0, result.stderr);
      assertCanonical(f);
    }
    const before = snapshot(f.out);
    const refused = f.run([], { SHIPYARD_CODEX_CLI_VERSION: '999.0.0' });
    assert.strictEqual(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /Codex CLI model catalog/);
    assert.deepStrictEqual(snapshot(f.out), before);
  });
});

suite('fail-closed inputs');

for (const [name, raw] of Object.entries({
  truncated: '{ "pipeline": {',
  multiline: 'TODO\nfix this later\n',
})) {
  test(name + ' project config refuses fresh generation without a model-less bundle', () => {
    withFixture({ projectRaw: raw }, (f) => {
      const result = f.run();
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /cannot read project config/);
      assert.match(result.stderr, /not valid JSON/);
      assert.ok(!fs.existsSync(f.out));
    });
  });
}

test('a foreign caller cwd cannot hide the explicitly selected invalid project', () => {
  withFixture({}, (f) => {
    generated(f);
    const before = snapshot(f.out);
    write(path.join(f.proj, '.planning/config.json'), '{');
    const result = f.run();
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /cannot read project config/);
    assert.deepStrictEqual(snapshot(f.out), before, 'refusal must preserve the complete prior stage');
  });
});

test('an unreadable config refuses generation before replacing a previous stage', () => {
  withFixture({}, (f) => {
    generated(f);
    const before = snapshot(f.out);
    fs.mkdirSync(path.join(f.proj, '.planning/config.json'), { recursive: true });
    const result = f.run();
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /cannot read project config/);
    assert.deepStrictEqual(snapshot(f.out), before);
  });
});

test('no project config is valid and still produces a complete model-bearing bundle', () => {
  withFixture({}, (f) => { generated(f); assertCanonical(f); });
});

for (const phase of ['2foo', '0', '3', '1.5', 'NaN']) {
  test('phase validation rejects ' + phase, () => {
    withFixture({ phase }, (f) => {
      const result = f.run();
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /--phase must be 1 or 2/);
      assert.ok(!fs.existsSync(f.out));
    });
  });
}

test('an unusable plugin refuses generation instead of inheriting the CLI model', () => {
  withFixture({}, (f) => {
    const result = f.run(['--plugin', path.join(f.dir, 'absent')]);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /plugin dir not found/);
    assert.ok(!fs.existsSync(f.out));
  });
});

test('an incompatible GSD converter refuses generation', () => {
  withFixture({}, (f) => {
    write(f.converter, 'module.exports = {};');
    const result = f.run();
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /gsd-core lib missing export/);
    assert.ok(!fs.existsSync(f.out));
  });
});

test('capabilities can be supplied by the installer environment', () => {
  withFixture({}, (f) => {
    const result = f.run([], { SHIPYARD_CODEX_CAPABILITIES_FILE: f.capabilitiesFile });
    assert.strictEqual(result.status, 0, result.stderr);
    assertCanonical(f);
  });
});

function useCatalogCli(f) {
  const selectionsByModel = CAPABILITIES.supportedSelections.reduce((grouped, selection) => {
    const levels = grouped.get(selection.model) || [];
    levels.push(selection);
    grouped.set(selection.model, levels);
    return grouped;
  }, new Map());
  const entries = [...selectionsByModel]
    .map(([slug, levels]) => ({
      slug, visibility: 'list', supported_in_api: true,
      supported_reasoning_levels: levels.map(({ effort }) => ({ effort })),
    }));
  entries.push(
    { slug: 'private-model', visibility: 'list', supported_in_api: false,
      supported_reasoning_levels: [{ effort: 'max' }] },
    { slug: 'hidden-model', visibility: 'hide', supported_in_api: true,
      supported_reasoning_levels: [{ effort: 'max' }] },
  );
  writeJson(f.catalogFile, { models: entries });
  write(f.codexFile, `#!/bin/sh\n[ "$*" = "debug models" ] || exit 98\nmkdir -p "$CODEX_HOME/tmp/arg0"\ncat "${f.catalogFile}"\n`);
  fs.chmodSync(f.codexFile, 0o755);
}

test('the local CLI catalog supplies listed API models and declared efforts', () => {
  withFixture({}, (f) => {
    useCatalogCli(f);
    const result = f.run([]);
    assert.strictEqual(result.status, 0, result.stderr);
    const emitted = json(path.join(f.out, 'bundle', CODEX_CAPABILITIES_BUNDLE_FILE));
    assert.deepStrictEqual(emitted.supportedModels, [...CAPABILITIES.supportedModels].sort());
    assert.deepStrictEqual(emitted.supportedEfforts, [...CAPABILITIES.supportedEfforts].sort());
    assert.deepStrictEqual(new Set(emitted.supportedSelections.map((selection) => JSON.stringify(selection))),
      new Set(CAPABILITIES.supportedSelections.map((selection) => JSON.stringify(selection))));
    assert.ok(!emitted.supportedModels.includes('private-model'));
    assert.ok(!emitted.supportedModels.includes('hidden-model'));
    gen.validateCodexBundle(f.out, { ...f.options, capabilities: emitted });
  });
});

test('an unavailable or malformed local CLI catalog refuses without replacing a valid stage', () => {
  withFixture({}, (f) => {
    generated(f);
    const before = snapshot(f.out);
    write(f.codexFile, '#!/bin/sh\nexit 3\n');
    fs.chmodSync(f.codexFile, 0o755);
    const unavailable = f.run([]);
    assert.strictEqual(unavailable.status, 1, unavailable.stderr);
    assert.match(unavailable.stderr, /read Codex CLI model catalog.*exit 3/);
    assert.deepStrictEqual(snapshot(f.out), before);
    write(f.codexFile, '#!/bin/sh\nprintf "not-json"\n');
    fs.chmodSync(f.codexFile, 0o755);
    const result = f.run([]);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, /parse Codex CLI model catalog/);
    assert.deepStrictEqual(snapshot(f.out), before);
  });
});

const badCapabilities = {
  missing: null,
  malformed: '{',
  'non-object': 'null',
  empty: '{}',
  'missing models': JSON.stringify({ ...CAPABILITIES, supportedModels: [] }),
  'missing efforts': JSON.stringify({ ...CAPABILITIES, supportedEfforts: [] }),
  'missing pairs': JSON.stringify({ ...CAPABILITIES, supportedSelections: [] }),
  'invalid pairs': JSON.stringify({ ...CAPABILITIES, supportedSelections: {} }),
};
for (const [name, raw] of Object.entries(badCapabilities)) {
  test(name + ' capability evidence refuses generation without clearing a good stage', () => {
    withFixture({}, (f) => {
      generated(f);
      const before = snapshot(f.out);
      if (raw === null) fs.unlinkSync(f.capabilitiesFile);
      else write(f.capabilitiesFile, raw);
      const result = f.run();
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /capabilities|required/);
      assert.deepStrictEqual(snapshot(f.out), before);
    });
  });
}

test('capability validation includes the dynamic executor, with phase-specific requirements', () => {
  const research = policy.CODEX_ROLE_RUNG_DEFINITIONS.research;
  const capabilities = {
    ...CAPABILITIES,
    supportedSelections: research.map((rung) => ({
      model: policy.CODEX_MODEL_IDS[rung.model_key], effort: rung.effort,
    })),
  };
  // Phase 1's research/decomposition pairs are sufficient for that bundle,
  // but cannot authorize phase 2's dynamic executor at Luna/max.
  validateCodexCapabilities(capabilities, 1);
  assert.throws(() => validateCodexCapabilities(capabilities, 2), /required executor\/base/);
  validateCodexCapabilities(CAPABILITIES, 1);
  validateCodexCapabilities(CAPABILITIES, 2);
  const { supportedSelections, ...modelAndEffortEvidence } = CAPABILITIES;
  validateCodexCapabilities(modelAndEffortEvidence);
  assert.ok(supportedSelections.length > 0);
});

test('losing any single required model, effort or pair refuses the complete bundle', () => {
  for (const field of ['supportedModels', 'supportedEfforts', 'supportedSelections']) {
    const values = [...new Set(CAPABILITIES[field].map((value) => JSON.stringify(value)))];
    for (const removed of values) {
      const capabilities = {
        ...CAPABILITIES,
        [field]: CAPABILITIES[field].filter((value) => JSON.stringify(value) !== removed),
      };
      assert.throws(() => validateCodexCapabilities(capabilities), /cannot apply required/,
        field + ' missing ' + removed);
    }
  }
});

suite('manifest and artifact validation');

const manifestMutations = {
  'policy id': (m) => { m.policy_id = 'foreign'; },
  'policy version': (m) => { m.policy_version = 'obsolete'; },
  'policy fingerprint': (m) => { m.policy_hash = '0'.repeat(64); },
  destination: (m) => { m.codexHome += '-foreign'; },
  phase: (m) => { m.phase = 1; },
  'invalid config marker': (m) => { m.config_invalid = 'invalid'; },
  'omitted file': (m) => { m.agent_files.pop(); },
  'duplicate file': (m) => { m.agent_files.push(m.agent_files[0]); },
  'missing agent': (m) => { m.agents.pop(); },
  'missing registration': (m) => { m.registrations.pop(); },
  'dynamic role declaration': (m) => { m.dynamic_roles = []; },
  'agent digest': (m) => { m.agent_digests[m.agent_files[0]] = '0'.repeat(64); },
  'missing digests': (m) => { delete m.agent_digests; },
  'skill digest': (m) => { m.skill_digests[m.skills[0]] = '0'.repeat(64); },
  'skill payload digest': (m) => { m.skill_file_digests[m.skill_files[0]] = '0'.repeat(64); },
  'bundle payload digest': (m) => { m.bundle_digests[m.bundle_files[0]] = '0'.repeat(64); },
  'missing payload manifest': (m) => { delete m.bundle_files; },
  'converter path binding': (m) => { m.gsdLib += '-foreign'; },
  'converter digest binding': (m) => { m.gsd_lib_digest = '0'.repeat(64); },
  'config digest': (m) => { m.config_digest = '0'.repeat(64); },
};
for (const [name, mutate] of Object.entries(manifestMutations)) {
  test('rejects manifest with ' + name, () => {
    withFixture({}, (f) => {
      const manifest = generated(f);
      mutate(manifest);
      writeJson(path.join(f.out, 'manifest.json'), manifest);
      assert.throws(() => gen.validateCodexBundle(f.out, f.options), /Codex|GSD converter/);
    });
  });
}

const artifactMutations = {
  'missing agent': (f, m) => fs.unlinkSync(path.join(f.out, 'agents', m.agent_files[0])),
  'dynamic agent': (f) => write(path.join(f.out, 'agents', policy.codexAgentFile('executor', 'base')), 'foreign'),
  'foreign GSD skill': (f) => write(path.join(f.out, 'skills/gsd-executor/SKILL.md'), 'foreign'),
  'tampered skill': (f, m) => write(path.join(f.out, 'skills', m.skills[0], 'SKILL.md'), 'tampered'),
  'missing skill': (f, m) => fs.unlinkSync(path.join(f.out, 'skills', m.skills[0], 'SKILL.md')),
  'stale policy payload': (f) => fs.appendFileSync(path.join(f.out, 'bundle/scripts/model-policy.cjs'), '// stale'),
  'tampered nested payload': (f, m) => fs.appendFileSync(
    path.join(f.out, 'bundle', m.bundle_files.find((file) => file.startsWith('references/'))), '// stale'),
  'extra nested payload': (f) => write(path.join(f.out, 'bundle/references/foreign-review.md'), 'foreign'),
  'extra nested skill payload': (f, m) => write(
    path.join(f.out, 'skills', m.skills[0], 'references/foreign.md'), 'foreign'),
  'unregistered agents': (f, m) => {
    write(path.join(f.out, 'config.fragment.toml'), '');
    m.config_digest = hash('');
  },
  'misdirected registration': (f, m) => {
    const file = path.join(f.out, 'config.fragment.toml');
    const text = read(file).replace(f.codexHome, f.codexHome + '-foreign');
    write(file, text);
    m.config_digest = hash(text);
  },
  'symlinked agent': (f, m) => {
    const file = path.join(f.out, 'agents', m.agent_files[0]);
    const target = path.join(f.dir, 'foreign.toml');
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
  },
};
for (const [name, mutate] of Object.entries(artifactMutations)) {
  test('rejects ' + name + ' even with an otherwise valid manifest', () => {
    withFixture({}, (f) => {
      const manifest = generated(f);
      mutate(f, manifest);
      writeJson(path.join(f.out, 'manifest.json'), manifest);
      assert.throws(() => gen.validateCodexBundle(f.out, f.options), /Codex|ENOENT/);
    });
  });
}

test('a converter swap after generation invalidates the staged bundle', () => {
  withFixture({}, (f) => {
    generated(f);
    fs.appendFileSync(f.converter, '// converter changed after validation\n');
    assert.throws(() => gen.validateCodexBundle(f.out, f.options), /converter/);
  });
});

const agentMutations = {
  'model-less file': (s) => s.replace(/^model = .*\n/m, ''),
  'foreign model': (s) => s.replace(/^model = .*$/m, 'model = "foreign-model"'),
  'altered effort': (s) => s.replace(/^model_reasoning_effort = .*$/m, 'model_reasoning_effort = "xhigh"'),
  'wrong role': (s) => s.replace(/^# shipyard-policy-role = .*$/m, '# shipyard-policy-role = "executor"'),
  'wrong rung': (s) => s.replace(/^# shipyard-policy-rung = .*$/m, '# shipyard-policy-rung = "unknown"'),
  'wrong sandbox': (s) => s.replace(/^sandbox_mode = .*$/m, 'sandbox_mode = "danger-full-access"'),
  'duplicate model': (s) => s.replace(/^model = .*$/m, (line) => line + '\n' + line),
  'trailing configuration': (s) => s + '\nmodel = "foreign-model"\n',
  'unterminated instructions': (s) => s.replace(/'''\n$/, ''),
};
for (const [name, mutate] of Object.entries(agentMutations)) {
  test('a recomputed digest cannot authorize: ' + name, () => {
    withFixture({}, (f) => {
      const manifest = generated(f);
      const name = manifest.agent_files[0];
      const file = path.join(f.out, 'agents', name);
      const before = read(file);
      const after = mutate(before);
      assert.notStrictEqual(after, before, 'mutation must actually change the fixture');
      write(file, after);
      manifest.agent_digests[name] = hash(after);
      writeJson(path.join(f.out, 'manifest.json'), manifest);
      let refusal;
      try { gen.validateCodexBundle(f.out, f.options); } catch (error) { refusal = error; }
      assert.ok(refusal, name + ' must refuse validation');
      assert.match(refusal.message, /Codex/, name + ': ' + refusal.message);
    });
  });
}

suite('offline installation preserves foreign ownership');

function install(f, phase = 2, { capabilities = true, pilotRoot } = {}) {
  // GSD's capability boundary is the only external installer dependency.
  const destination = pilotRoot || f.codexHome;
  if (pilotRoot) write(path.join(pilotRoot, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs'),
    `module.exports = {
      convertClaudeCommandToCodexSkill: (text, name) =>
        '---\\nname: ' + name + '\\ndescription: Offline Shipyard fixture.\\n---\\n\\n' + text.split('---').slice(2).join('---'),
      convertClaudeToCodexMarkdown: text => text,
    };\n`);
  write(path.join(destination, 'gsd-core/bin/gsd-tools.cjs'), [
    "const fs = require('fs'); const path = require('path');",
    "const args = process.argv.slice(2);",
    "if (args[0] !== 'capability' || args[1] !== 'install') process.exit(99);",
    "fs.cpSync(args[2], path.join(process.env.GSD_CAPABILITIES_DIR, 'delivery-pipeline'), { recursive: true });",
  ].join('\n'));
  const env = { ...f.env };
  if (pilotRoot) for (const key of ['AGENTS_SKILLS_DIR', 'GSD_HOME', 'GSD_CAPABILITIES_DIR', 'CODEX_AGENTS_MD',
    'GSD_DEFAULTS_PATH', 'TMPDIR']) delete env[key];
  if (capabilities) env.SHIPYARD_CODEX_CAPABILITIES_FILE = f.capabilitiesFile;
  return spawnSync('/bin/bash', [path.join(ROOT, 'scripts/install-shipyard-codex.sh'),
    '--phase', String(phase), '--project-dir', f.proj,
    ...(pilotRoot ? ['--dogfood-root', pilotRoot, '--ci-fix-astra-pilot'] : [])], {
    cwd: f.dir, encoding: 'utf8',
    env,
  });
}

function discoverThroughAppServer() {
  const { spawn } = require('node:child_process');
  const cwd = process.cwd();
  const child = spawn(process.argv[1], ['app-server', '--listen', 'stdio://']);
  let buffer = '', response;
  const quit = setTimeout(() => child.kill(), 10000);
  const send = row => child.stdin.write(JSON.stringify(row) + '\n');
  child.stdin.on('error', () => {});
  child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const row = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (row.id === 1 && row.result) {
        send({ method: 'initialized' });
        send({ id: 25, method: 'skills/list', params: { cwds: [cwd], forceReload: true } });
      } else if (row.id === 25) {
        response = row;
        child.stdin.end();
        child.kill();
      }
    }
  });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('close', () => {
    clearTimeout(quit);
    if (!response?.result) { console.error('Codex did not return skills/list'); process.exitCode = 1; }
    else console.log(JSON.stringify(response));
  });
  send({ id: 1, method: 'initialize', params: {
    clientInfo: { name: 'shipyard-discovery-fixture', title: 'Shipyard discovery fixture', version: '1' },
  } });
}

test('direct pilot and packaged control agree on their own policy across fresh startup and rollback', () => withFixture({}, f => {
  if (String(process.env.GITHUB_BASE_REF).startsWith('epic/')) return;
  const temp = fs.realpathSync(f.dir);
  const project = fs.realpathSync(f.proj);
  const pilot = path.join(temp, 'astra');
  const profile = 'ci-fix-astra-pilot';
  const launcher = path.join(ROOT, 'plugins/shipyard/host/scripts/ensure-gsd-core.sh');
  const invocations = path.join(temp, 'cli-invocations');
  write(f.codexFile, `#!/bin/sh
printf '%s\n' "$*" >> "${invocations}"
case "$*" in
  --version) echo 'codex-cli 0.169.1' ;;
  'exec --help') echo '--json --model --config --cd --ignore-user-config' ;;
  'plugin marketplace list --json') echo '{"marketplaces":[{"name":"gsd-core"}]}' ;;
  'plugin list --json') echo '{"installed":[{"pluginId":"gsd-core@gsd-core","version":"1.13.0","enabled":true}]}' ;;
  *) exit 99 ;;
esac
`);
  const native = (exe, argv, env, cwd = temp) => spawnSync(exe, argv, { cwd, env, encoding: 'utf8', timeout: 90000 });
  const controlInstall = install(f);
  assert.strictEqual(controlInstall.status, 0, controlInstall.stderr + controlInstall.stdout);
  write(path.join(f.codexHome, 'gsd-core/VERSION'), '1.13.0\n');
  const controlStart = native('/bin/bash', [launcher, '--launch-bootstrap'],
    { ...f.env, SHIPYARD_CODEX_CAPABILITIES_FILE: f.capabilitiesFile }, project);
  assert.strictEqual(controlStart.status, 0, controlStart.stderr + controlStart.stdout);
  assert.match(read(invocations), /plugin list --json/);

  const caps = structuredClone(CAPABILITIES);
  caps.supportedModels.push('gpt-6.3-astra');
  caps.supportedSelections.push({ model: 'gpt-6.3-astra', effort: 'high' });
  writeJson(f.capabilitiesFile, caps);
  const direct = install(f, 2, { pilotRoot: pilot });
  assert.strictEqual(direct.status, 0, direct.stderr + direct.stdout);
  const pilotHome = path.join(pilot, '.shipyard-home');
  const pilotSkills = path.join(pilotHome, '.agents', 'skills');
  assert.ok(direct.stdout.includes('installing skills → ' + pilotSkills));
  const pilotEnv = { PATH: f.env.PATH, HOME: pilotHome, CODEX_HOME: pilot, AGENTS_SKILLS_DIR: pilotSkills };
  const controlEnv = { PATH: f.env.PATH, HOME: fs.realpathSync(f.home), CODEX_HOME: fs.realpathSync(f.codexHome) };
  const manifestPath = home => path.join(home, 'agents/.shipyard-manifest.json');
  const scriptsPath = home => path.join(home, 'shipyard/scripts');
  const start = (home, env) => ({
    preflight: native(process.execPath, [path.join(scriptsPath(home), 'codex-delivery-host.cjs'), '--preflight'], env),
    drift: native(process.execPath, [path.join(scriptsPath(home), 'codex-agent.cjs'),
      'select', 'drift-check', '--json', '--project-dir', project], env),
  });
  const manifest = json(manifestPath(pilot));
  assert.strictEqual(manifest.profile, profile);
  assert.strictEqual(manifest.capabilities_digest, hash(read(f.capabilitiesFile)));
  for (const [home, env] of [[controlEnv.CODEX_HOME, controlEnv], [pilot, pilotEnv]]) {
    const installed = json(manifestPath(home));
    const { preflight, drift } = start(home, env);
    assert.strictEqual(preflight.status, 0, preflight.stderr);
    assert.strictEqual(drift.status, 0, drift.stderr);
    const selection = JSON.parse(drift.stdout);
    assert.deepStrictEqual([selection.model, selection.effort], ['gpt-6.1-sol', 'low']);
    assert.strictEqual(selection.policy_hash, installed.policy_hash);
    const exported = native(process.execPath, ['-e', 'console.log(require(process.argv[1]).POLICY_HASH)',
      path.join(scriptsPath(home), 'model-policy.cjs')], env);
    assert.strictEqual(exported.stdout.trim(), installed.policy_hash);
    for (const name of installed.agent_files) {
      const bytes = read(path.join(home, 'agents', name));
      assert.ok(bytes.includes('# shipyard-policy-hash = "' + installed.policy_hash + '"'));
      assert.strictEqual(installed.agent_digests[name], hash(bytes));
    }
  }
  assert.notStrictEqual(manifest.policy_hash, json(manifestPath(f.codexHome)).policy_hash);

  const appServer = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'codex'))
    .find(file => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } });
  const discover = env => appServer
    ? native(process.execPath, ['-e', '(' + discoverThroughAppServer.toString() + ')()', appServer], env, project)
    : native(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const cwd = process.cwd();
    const skills = [path.join(cwd, '.agents/skills'), path.join(process.env.HOME, '.agents/skills')]
      .map(root => path.join(root, 'shipyard-deliver/SKILL.md')).filter(file => fs.existsSync(file))
      .map(file => ({name:'shipyard-deliver', enabled:true, path:fs.realpathSync(file)}));
    console.log(JSON.stringify({id: 25, result: {data: [{cwd, errors: [], skills}]}}));
  `], env, project);
  const activation = path.join(temp, 'discovery.json');
  const activate = (from, env) => {
    const found = discover(from);
    assert.strictEqual(found.status, 0, found.stderr);
    write(activation, found.stdout);
    return native(process.execPath, [path.join(scriptsPath(pilot), 'runtime-context.cjs'),
      '--verify-ci-pilot-skill', activation], env, project);
  };
  const discovery = activate(pilotEnv, pilotEnv);
  assert.strictEqual(discovery.status, 0, discovery.stderr);
  const selectedSkill = JSON.parse(discovery.stdout);
  assert.strictEqual(selectedSkill.sha256, manifest.skill_digests['shipyard-deliver']);
  assert.strictEqual(selectedSkill.policy_hash, manifest.policy_hash);
  const route = read(selectedSkill.path).split('\n').find(line => line.includes('/pipeline-config.cjs resolve --json'));
  assert.ok(route?.includes(selectedSkill.scripts + '/pipeline-config.cjs'));
  const runtime = native(process.execPath, [path.join(selectedSkill.scripts, 'pipeline-config.cjs'), 'resolve', '--json'], pilotEnv, project);
  assert.strictEqual(runtime.status, 0, runtime.stderr);
  assert.strictEqual(JSON.parse(runtime.stdout).config.gsd.runtime, 'codex');

  const ambientSkill = path.join(controlEnv.HOME, '.agents/skills/shipyard-deliver/SKILL.md');
  write(ambientSkill, '---\nname: shipyard-deliver\ndescription: Ambient fixture.\n---\n\nAmbient copy.\n');
  const ambient = { ...pilotEnv, HOME: controlEnv.HOME };
  const ambientResult = JSON.parse(discover(ambient).stdout);
  assert.ok(ambientResult.result.data[0].skills.some(skill => skill.name === 'shipyard-deliver' && skill.path === ambientSkill));
  assert.notStrictEqual(activate(ambient, ambient).status, 0);
  assert.notStrictEqual(activate(ambient, pilotEnv).status, 0);
  assert.notStrictEqual(activate({ ...pilotEnv, HOME: temp }, pilotEnv).status, 0);
  const competingSkill = path.join(project, '.agents/skills/shipyard-deliver/SKILL.md');
  write(competingSkill, '---\nname: shipyard-deliver\ndescription: Competing fixture.\n---\n\nCompeting copy.\n');
  assert.notStrictEqual(activate(pilotEnv, pilotEnv).status, 0);
  fs.rmSync(competingSkill);

  const checks = [
    [null, null],
    [manifestPath(pilot), JSON.stringify({ ...json(manifestPath(f.codexHome)), codexHome: pilot, scriptsRoot: path.join(pilot, 'shipyard') })],
    [path.join(scriptsPath(pilot), profile + '.json'), null],
    [path.join(scriptsPath(pilot), profile + '.json'), '{}\n'],
    [path.join(pilot, 'agents/shipyard-drift-check.toml'), 'model = "drifted"\n'],
  ];
  for (const [file, changed] of checks) {
    const original = file && read(file);
    if (file && changed === null) fs.rmSync(file);
    else if (file) write(file, changed);
    // @invariant: a real Codex app-server keeps cloning into .tmp after discovery returns.
    const before = snapshot(pilot, '.tmp');
    const invocationLog = read(invocations);
    const bootstrap = native('/bin/bash', [launcher, '--launch-bootstrap'], pilotEnv, project);
    assert.notStrictEqual(bootstrap.status, 0);
    assert.match(bootstrap.stderr, /Marketplace SessionStart.*isolated Astra CI pilot/);
    assert.deepStrictEqual(snapshot(pilot, '.tmp'), before);
    assert.strictEqual(read(invocations), invocationLog);
    if (file) {
      const { preflight, drift } = start(pilot, pilotEnv);
      assert.notStrictEqual(preflight.status, 0, file);
      assert.notStrictEqual(drift.status, 0, file);
      write(file, original);
    }
  }
  const installedBefore = snapshot(pilot, '.tmp');
  caps.supportedSelections.at(-1).effort = 'xhigh';
  writeJson(f.capabilitiesFile, caps);
  const refused = install(f, 2, { pilotRoot: pilot });
  assert.notStrictEqual(refused.status, 0);
  assert.match(refused.stderr, /ci-fix\/repeat|gpt-6.3-astra\/high/);
  assert.deepStrictEqual(snapshot(pilot, '.tmp'), installedBefore);
  assert.strictEqual(start(pilot, pilotEnv).drift.status, 0);
  const rollback = start(controlEnv.CODEX_HOME, controlEnv);
  assert.strictEqual(rollback.preflight.status, 0, rollback.preflight.stderr);
  assert.strictEqual(JSON.parse(rollback.drift.stdout).policy_hash, policy.POLICY_HASH);
}));

function seedForeign(f) {
  for (const role of ['gsd-planner', 'gsd-executor']) {
    write(path.join(f.env.AGENTS_SKILLS_DIR, role, 'SKILL.md'), '# Foreign ' + role + '\n');
    write(path.join(f.env.AGENTS_SKILLS_DIR, role, 'references/context.md'), 'foreign context\n');
    write(path.join(f.codexHome, 'agents', role + '.toml'), 'name = "' + role + '"\n');
  }
  write(path.join(f.codexHome, 'agents/shipyard-operators-own.toml'), 'name = "operator"\n');
  write(path.join(f.codexHome, 'config.toml'), [
    'model = "operators-model"', '[agents.gsd-planner]',
    'description = "foreign planner"', 'config_file = "agents/gsd-planner.toml"', '',
  ].join('\n'));
}

test('install and reinstall preserve foreign GSD skills, agents and registrations', () => {
  withFixture({}, (f) => {
    seedForeign(f);
    const foreignSkills = snapshot(f.env.AGENTS_SKILLS_DIR);
    const planner = read(path.join(f.codexHome, 'agents/gsd-planner.toml'));
    for (let iteration = 0; iteration < 2; iteration++) {
      const result = install(f);
      assert.strictEqual(result.status, 0, result.stderr + result.stdout);
      const manifest = json(path.join(f.codexHome, 'agents/.shipyard-manifest.json'));
      assert.strictEqual(manifest.policy_hash, policy.POLICY_HASH);
      assert.deepStrictEqual(manifest.agent_files.slice().sort(), expectedVariants(2).map((v) => v.file).sort());
      for (const [name, contents] of foreignSkills) {
        assert.deepStrictEqual(snapshot(path.join(f.env.AGENTS_SKILLS_DIR, name)), contents);
      }
      assert.strictEqual(read(path.join(f.codexHome, 'agents/gsd-planner.toml')), planner);
      assert.strictEqual(read(path.join(f.codexHome, 'agents/gsd-executor.toml')), 'name = "gsd-executor"\n');
      assert.strictEqual(read(path.join(f.codexHome, 'agents/shipyard-operators-own.toml')), 'name = "operator"\n');
      const config = read(path.join(f.codexHome, 'config.toml'));
      assert.ok(config.includes('model = "operators-model"'));
      assert.ok(config.includes('[agents.gsd-planner]\ndescription = "foreign planner"\nconfig_file = "agents/gsd-planner.toml"'));
      assert.strictEqual((config.match(/^# shipyard-agents:begin/gm) || []).length, 1);
      for (const name of manifest.agent_files) {
        assert.strictEqual(hash(read(path.join(f.codexHome, 'agents', name))), manifest.agent_digests[name]);
      }
      for (const name of manifest.skills) {
        assert.strictEqual(hash(read(path.join(f.env.AGENTS_SKILLS_DIR, name, 'SKILL.md'))), manifest.skill_digests[name]);
      }
      for (const role of policy.DYNAMIC_ROLES) {
        assert.ok(!fs.existsSync(path.join(f.codexHome, 'agents', policy.codexAgentFile(role, 'base'))));
      }
    }
  });
});

test('the installer refuses a bare install when the Codex CLI cannot supply capability evidence', () => {
  withFixture({}, (f) => {
    const result = install(f, 2, { capabilities: false });
    assert.strictEqual(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /install the Codex CLI.*SHIPYARD_CODEX_CAPABILITIES_FILE/);
    assert.ok(!fs.existsSync(path.join(f.codexHome, 'agents/.shipyard-manifest.json')));
    assert.ok(!fs.existsSync(path.join(f.codexHome, 'shipyard')));
    assert.ok(!fs.existsSync(f.env.AGENTS_SKILLS_DIR));
  });
});

test('a bare install reads the Codex CLI catalog and leaves no temporary evidence behind', () => {
  withFixture({}, (f) => {
    useCatalogCli(f);
    const result = install(f, 2, { capabilities: false });
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
    const installed = json(path.join(f.codexHome, 'shipyard', CODEX_CAPABILITIES_BUNDLE_FILE));
    assert.deepStrictEqual(installed.supportedModels, [...CAPABILITIES.supportedModels].sort());
    assert.ok(!installed.supportedModels.includes('private-model'));
    assert.deepStrictEqual(fs.readdirSync(f.dir).filter((name) => name.startsWith('shipyard-capabilities.')), []);
    assert.ok(!fs.existsSync(path.join(f.codexHome, 'tmp')), 'the probe leaves no helper links in the install root');
  });
});

test('an explicit capability file takes priority over the Codex CLI', () => {
  withFixture({}, (f) => {
    write(f.codexFile, '#!/bin/sh\n[ "$*" = "debug models" ] && touch "' + path.join(f.dir, 'cli-probed') + '"\necho "codex-cli 0.147.0"\n');
    fs.chmodSync(f.codexFile, 0o755);
    const result = install(f);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
    assert.ok(!fs.existsSync(path.join(f.dir, 'cli-probed')), 'the model catalog is not consulted');
    assert.strictEqual(read(path.join(f.codexHome, 'shipyard', CODEX_CAPABILITIES_BUNDLE_FILE)), read(f.capabilitiesFile));
  });
});

test('a phase downgrade removes only previously owned phase-specific skills', () => {
  withFixture({}, (f) => {
    const full = install(f, 2);
    assert.strictEqual(full.status, 0, full.stderr + full.stdout);
    write(path.join(f.env.AGENTS_SKILLS_DIR, 'shipyard-operator/SKILL.md'), 'foreign\n');
    assert.ok(fs.existsSync(path.join(f.env.AGENTS_SKILLS_DIR, 'shipyard-deliver/SKILL.md')));

    const reduced = install(f, 1);
    assert.strictEqual(reduced.status, 0, reduced.stderr + reduced.stdout);
    assert.ok(!fs.existsSync(path.join(f.env.AGENTS_SKILLS_DIR, 'shipyard-deliver')));
    assert.ok(fs.existsSync(path.join(f.env.AGENTS_SKILLS_DIR, 'shipyard-route/SKILL.md')));
    assert.strictEqual(read(path.join(f.env.AGENTS_SKILLS_DIR, 'shipyard-operator/SKILL.md')), 'foreign\n');
    assert.deepStrictEqual(json(path.join(f.codexHome, 'agents/.shipyard-manifest.json')).skills,
      ['shipyard-route', 'shipyard-investigate', 'shipyard-decompose', 'shipyard-bench', 'shipyard-delivery-rules']);
  });
});

test('the installer bootstraps GSD before rejecting a missing converter/tools install', () => {
  withFixture({}, (f) => {
    write(f.codexFile, '#!/bin/sh\ncase "$*" in\n' +
      '"plugin marketplace list --json") echo \'{"marketplaces":[{"name":"gsd-core"}]}\' ;;\n' +
      '"plugin list --json") echo \'{"installed":[{"pluginId":"gsd-core@gsd-core","version":"1.13.0","enabled":true}]}\' ;;\n' +
      '*) exit 99 ;;\nesac\n');
    fs.rmSync(f.converter);
    const bootstrap = path.join(f.dir, 'bootstrap-gsd.cjs');
    write(bootstrap, [
      "const fs = require('fs'); const path = require('path');",
      `fs.mkdirSync(${JSON.stringify(path.dirname(f.converter))}, { recursive: true });`,
      `fs.writeFileSync(${JSON.stringify(f.converter)}, ${JSON.stringify(STUB_CONVERTER)});`,
      `fs.writeFileSync(${JSON.stringify(path.join(f.codexHome, 'gsd-core/bin/gsd-tools.cjs'))}, ${JSON.stringify([
        "const fs = require('fs'); const path = require('path');",
        "const args = process.argv.slice(2);",
        "if (args[0] !== 'capability' || args[1] !== 'install') process.exit(99);",
        "fs.cpSync(args[2], path.join(process.env.GSD_CAPABILITIES_DIR, 'delivery-pipeline'), { recursive: true });",
      ].join('\n'))});`,
    ].join('\n'));
    write(path.join(f.dir, 'bin/npm'), '#!/bin/sh\nprintf "1.13.0\\n"\n');
    write(path.join(f.dir, 'bin/npx'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bootstrap)}\n`);
    fs.chmodSync(path.join(f.dir, 'bin/npm'), 0o755);
    fs.chmodSync(path.join(f.dir, 'bin/npx'), 0o755);
    const result = spawnSync('/bin/bash', [path.join(ROOT, 'scripts/install-shipyard-codex.sh'),
      '--phase', '2', '--project-dir', f.proj], {
      cwd: f.dir, encoding: 'utf8', env: {
        ...f.env, SHIPYARD_GSD_AUTO_INSTALL: '1',
        SHIPYARD_CODEX_CAPABILITIES_FILE: f.capabilitiesFile,
      },
    });
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
    assert.ok(fs.existsSync(path.join(f.codexHome, 'agents/.shipyard-manifest.json')));
  });
});

test('installer global tuning reads policy from the selected project directory', () => {
  withFixture({ project: { pipeline: { model_policy: 'premium' } } }, (f) => {
    const result = install(f);
    assert.strictEqual(result.status, 0, result.stderr + result.stdout);
    assert.strictEqual(json(f.env.GSD_DEFAULTS_PATH).model_profile, 'quality');
    assert.strictEqual(read(f.sharedDefaultsPath), f.sharedDefaultsBytes,
      'the selected dogfood defaults target changes while ambient HOME defaults stay byte-identical');
  });
});

test('refused installation leaves existing skills and runtime bytes untouched', () => {
  withFixture({}, (f) => {
    seedForeign(f);
    const first = install(f);
    assert.strictEqual(first.status, 0, first.stderr + first.stdout);
    const before = snapshot(f.home);
    writeJson(f.capabilitiesFile, {});
    const refused = install(f);
    assert.strictEqual(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /cannot apply required/);
    assert.deepStrictEqual(snapshot(f.home), before);
  });
});

done();
