'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
const { buildSubject, PHASE_ONLY_ROLES } = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
const { createDispatchBoundary } = require('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
const { createPlanningWriterLease } = require('../../plugins/delivery-pipeline/scripts/planning-writer-lease.cjs');
const { createCodexDispatchAdapter, CODEX_MODEL_IDS, REPAIR, repairFor } = require('../../plugins/delivery-pipeline/scripts/codex-dispatch-adapter.cjs');

const capabilities = {
  supportedModels: Object.values(CODEX_MODEL_IDS), supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  observedModel: false, observedEffort: false,
};
function subjectContext(role) {
  return PHASE_ONLY_ROLES.includes(role) ? {
    subject_kind: 'phase', ticket: buildSubject('architecture-review', {
      phase: '52-adapter-fixture', repository: '/tmp/worktree/.git', tickets: 'a'.repeat(64),
      pr: '91', head: 'b'.repeat(40), base: 'c'.repeat(40),
    }),
  } : {};
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-codex-adapter-'));
  const manifest = { policy_id: policy.POLICY.id, policy_version: policy.POLICY_VERSION,
    policy_hash: policy.POLICY_HASH, agent_files: [], agent_digests: {} };
  for (const role of policy.CODEX_STATIC_ROLES) {
    for (const rung of policy.CODEX_ROLE_RUNG_DEFINITIONS[role]) {
      const file = policy.codexAgentFile(role, rung.name);
      const content = [
        '# shipyard-policy-id = "' + policy.POLICY.id + '"',
        '# shipyard-policy-version = "' + policy.POLICY_VERSION + '"',
        '# shipyard-policy-hash = "' + policy.POLICY_HASH + '"',
        '# shipyard-policy-runtime = "codex"',
        '# shipyard-policy-role = "' + role + '"',
        '# shipyard-policy-rung = "' + rung.name + '"',
        'name = "' + file.replace(/\.toml$/, '') + '"',
        'model = "' + CODEX_MODEL_IDS[rung.model_key] + '"',
        'model_reasoning_effort = "' + rung.effort + '"',
        'sandbox_mode = "' + (['arch-review', 'code-review', 'drift-check'].includes(role) ? 'read-only' : 'workspace-write') + '"',
        "developer_instructions = '''\nRun the exact role.\n'''\n",
      ].join('\n');
      fs.writeFileSync(path.join(root, file), content);
      manifest.agent_files.push(file);
      manifest.agent_digests[file] = crypto.createHash('sha256').update(content).digest('hex');
    }
  }
  fs.writeFileSync(path.join(root, '.shipyard-manifest.json'), JSON.stringify(manifest));
  return { root, manifest };
}
function applied(selection, extra = {}) {
  return {
    launch_id: crypto.randomUUID(), applied_model: selection.model,
    applied_effort: selection.reasoning_effort,
    ...(selection.agent_file ? { agent_file_digest: selection.agent_file_digest } : {}),
    ...extra,
  };
}
function setup(extra = {}) {
  const f = fixture();
  const lease = createPlanningWriterLease({ worktree: f.root, phaseDir: f.root,
    stateRoot: f.root + '-writer' });
  const handle = lease.acquire({ owner: 'adapter-fixture', base_revision: 'fixture-base' });
  const snapshot = lease.snapshotTree();
  const preRecordValidation = () => {
    lease.assertFence({ ...handle, base_revision: 'fixture-base' });
    const changed = lease.changedSince(snapshot).changed;
    if (changed.length) throw Object.assign(new Error(changed.join(', ')), { code: 'FOREIGN_EDIT' });
  };
  const calls = [];
  const host = {
    capabilities,
    launch: (selection) => { calls.push(selection); return applied(selection); },
    launchStatic: (selection) => { calls.push(selection); return applied(selection); },
    ...(extra.host || {}),
  };
  const adapter = createCodexDispatchAdapter({ agentsDir: f.root, ...extra, host });
  const boundary = createDispatchBoundary({ adapters: { codex: adapter }, recorder: () => true });
  return { ...f, calls, adapter, boundary, lease, handle, preRecordValidation };
}
function clean(f) {
  if (f.lease) f.lease.release(f.handle);
  fs.rmSync(f.root, { recursive: true, force: true });
  fs.rmSync(f.root + '-writer', { recursive: true, force: true });
}
function rejected(fn, code) {
  assert.throws(fn, (error) => error.code === code && /codex plugin marketplace upgrade shipyard/.test(error.message));
}
function runtimeEvidence(selection, context, overrides = {}) {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const protectedPaths = ['/Users/tester/.gnupg', '/Users/tester/.ssh'];
  const sandbox = selection.sandbox_mode || 'workspace-write';
  const baseProfile = sandbox === 'read-only' ? ':read-only' : ':workspace';
  const filesystem = '{' + protectedPaths.map((entry) => JSON.stringify(entry) + '=\"deny\"').join(',') + '}';
  const args = [
    'exec', '--json', '--model', selection.model,
    '--config', 'model_reasoning_effort="' + selection.reasoning_effort + '"',
    '--config', 'model_provider="openai"',
    '--config', 'forced_login_method="chatgpt"',
    '--cd', '/tmp/worktree', '--ignore-user-config',
    '--config', 'default_permissions="shipyard-runtime"',
    '--config', 'permissions.shipyard-runtime.extends=' + JSON.stringify(baseProfile),
    '--config', 'permissions.shipyard-runtime.filesystem=' + filesystem, '-',
  ];
  const native = {
    schema: 'shipyard.codex-native-session-evidence.v1', version: 1,
    session_id: sessionId, provider: 'openai',
    models: [selection.model], efforts: [selection.reasoning_effort],
    selections: [{ model: selection.model, effort: selection.reasoning_effort }],
    turn_contexts: 1, records: 2, bytes: 256, sha256: 'a'.repeat(64),
    file: 'rollout-2026-09-23-' + sessionId + '.jsonl',
  };
  return {
    schema: 'shipyard.codex-runtime-evidence.v1', version: 1,
    runtime: 'codex', provider: 'openai', run_id: 'run-codex-test',
    ticket: 'T-38-04', phase: 38, worktree: '/tmp/worktree',
    dispatch_id: context.dispatch_id, session_id: sessionId, process_id: 123,
    command_digest: 'b'.repeat(64), command: { executable: 'codex', args },
    sandbox_evidence: { profile: 'shipyard-runtime', base_profile: baseProfile, protected_paths: protectedPaths },
    selection_source: 'codex-native-session-transcript',
    applied_model: selection.model, applied_effort: selection.reasoning_effort,
    observed_model: selection.model, observed_effort: selection.reasoning_effort,
    native_session_evidence: { ...native, ...overrides.native_session_evidence },
    stream_evidence: { format: 'jsonl', records: 3, turns: 1, usage_records: 1 },
  };
}

suite('strict Codex adapter — canonical launches and application evidence');

test('all base roles receive explicit ADR-014 selections', () => {
  const f = setup();
  const expected = {
    research: ['gpt-6.1-sol', 'high'], decomposition: ['gpt-6.1-sol', 'high'],
    executor: ['gpt-6.1-sol', 'low'], 'pr-sentinel': ['gpt-6-luna', 'medium'],
    integrator: ['gpt-6.1-sol', 'high'], 'drift-check': ['gpt-6.1-sol', 'low'],
    'arch-review': ['gpt-6.1-sol', 'high'], 'code-review': ['gpt-6.1-sol', 'high'],
    'ci-fix': ['gpt-6.1-sol', 'low'], 'review-fix': ['gpt-6.1-sol', 'low'],
  };
  try {
    for (const [role, [model, effort]] of Object.entries(expected)) {
      const result = f.boundary.dispatch({ runtime: 'codex', role }, subjectContext(role));
      const launch = f.calls.at(-1);
      assert.equal(launch.model, model);
      assert.equal(launch.reasoning_effort, effort);
      assert.equal(result.applied_model, model);
      assert.equal(result.applied_effort, effort);
      assert.equal(result.observed_model, 'unknown');
      assert.equal(result.receipt.compliance, 'verified');
      assert.ok(Object.isFrozen(launch));
      if (policy.DYNAMIC_ROLES.includes(role)) {
        assert.deepEqual(Object.keys(launch).sort(), ['model', 'reasoning_effort']);
      } else {
        assert.ok(launch.agent_file_content.includes('Run the exact role.'));
        assert.equal(result.receipt.agent_file_digest, f.manifest.agent_digests[launch.agent_file]);
      }
    }
  } finally { clean(f); }
});

test('research, dynamic and judgement escalation use exact canonical files/arguments', () => {
  const f = setup();
  try {
    for (const [role, signals, model, effort, suffix] of [
      ['research', { type: 'alternatives' }, 'gpt-6.1-sol', 'high', '.toml'],
      ['research', { complexity: 'very-complex' }, 'gpt-6.1-sol', 'xhigh', '-critical.toml'],
      ['executor', { critical: true }, 'gpt-6.1-sol', 'high', null],
      ['decomposition', { checkpoint: true }, 'gpt-6.1-sol', 'xhigh', null],
      ['integrator', { contested: true }, 'gpt-6.1-sol', 'xhigh', '-critical.toml'],
      ['arch-review', { inputTokens: 250001 }, 'gpt-6.1-sol', 'xhigh', '-critical.toml'],
    ]) {
      const result = f.boundary.dispatch({ runtime: 'codex', role, signals });
      assert.equal(result.applied_model, model);
      assert.equal(result.applied_effort, effort);
      if (suffix) assert.ok(f.calls.at(-1).agent_file.endsWith(suffix));
    }
  } finally { clean(f); }
});

test('repair escalation consumes boundary-verified predecessor receipts through all three rungs', () => {
  const f = setup();
  try {
    for (const role of ['ci-fix', 'review-fix']) {
      const base = f.boundary.dispatch({ runtime: 'codex', role });
      const repeat = f.boundary.dispatch({ runtime: 'codex', role, previous_dispatch_id: base.dispatch_id, signals: { signatureState: 'repeat', priorApplied: base.receipt } });
      const deep = f.boundary.dispatch({ runtime: 'codex', role, previous_dispatch_id: repeat.dispatch_id, signals: { signatureState: 'repeat_exhausted', priorApplied: repeat.receipt } });
      assert.equal(repeat.applied_model, 'gpt-6.1-sol');
      assert.equal(repeat.applied_effort, 'high');
      assert.equal(deep.applied_model, 'gpt-6.1-sol');
      assert.equal(deep.applied_effort, 'xhigh');
    }
  } finally { clean(f); }
});

for (const [name, mutate] of [
  ['missing variant', (f, file) => fs.unlinkSync(path.join(f.root, file))],
  ['missing manifest', (f) => fs.unlinkSync(path.join(f.root, '.shipyard-manifest.json'))],
  ['legacy manifest', (f) => { delete f.manifest.policy_hash; }],
  ['stale manifest', (f) => { f.manifest.policy_version = 'old'; }],
  ['missing digest', (f) => { delete f.manifest.agent_digests; }],
  ['unregistered file', (f, file) => { f.manifest.agent_files = f.manifest.agent_files.filter((entry) => entry !== file); }],
  ['tampered body', (f, file) => fs.appendFileSync(path.join(f.root, file), '# tampered\n')],
  ['wrong file identity', (f, file) => fs.writeFileSync(path.join(f.root, file), fs.readFileSync(path.join(f.root, file), 'utf8').replace('shipyard-arch-review-critical"', 'shipyard-arch-review"'))],
]) {
  test(name + ' refuses before launching, even with an ordinary file present', () => {
    const f = setup();
    try {
      const file = 'shipyard-arch-review-critical.toml';
      mutate(f, file);
      if (!['missing manifest', 'tampered body', 'wrong file identity', 'missing variant'].includes(name)) {
        fs.writeFileSync(path.join(f.root, '.shipyard-manifest.json'), JSON.stringify(f.manifest));
      }
      rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'arch-review', signals: { critical: true } }), 'STALE_GENERATED_AGENT');
      assert.equal(f.calls.length, 0);
    } finally { clean(f); }
  });
}

for (const [name, change] of [
  ['duplicate model', (text) => text.replace('developer_instructions', 'model = "gpt-6-luna"\ndeveloper_instructions')],
  ['nested model table', (text) => text.replace('model = ', '[other]\nmodel = ')],
  ['model only inside instructions', (text) => text.replace('model = "gpt-6.1-sol"\n', '').replace('Run the exact role.', 'model = "gpt-6-luna"')],
  ['policy only inside instructions', (text) => text.replace('# shipyard-policy-role = "arch-review"\n', '').replace('Run the exact role.', '# shipyard-policy-role = "arch-review"')],
  ['duplicate policy comment', (text) => '# shipyard-policy-role = "arch-review"\n' + text],
  ['configuration after instructions', (text) => text + 'model = "gpt-6-luna"\n'],
]) {
  test(name + ' cannot spoof static identity even with an updated digest', () => {
    const f = setup();
    try {
      const file = 'shipyard-arch-review.toml';
      const text = change(fs.readFileSync(path.join(f.root, file), 'utf8'));
      fs.writeFileSync(path.join(f.root, file), text);
      f.manifest.agent_digests[file] = crypto.createHash('sha256').update(text).digest('hex');
      fs.writeFileSync(path.join(f.root, '.shipyard-manifest.json'), JSON.stringify(f.manifest));
      rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'arch-review' }), 'STALE_GENERATED_AGENT');
      assert.equal(f.calls.length, 0);
    } finally { clean(f); }
  });
}

test('unavailable model, effort or pair never selects a lower tuple', () => {
  for (const advertised of [
    {}, { ...capabilities, supportedModels: ['gpt-6-astra'] },
    { ...capabilities, supportedEfforts: ['high'] },
    { ...capabilities, supportedSelections: [{ model: 'gpt-6-luna', effort: 'medium' }] },
  ]) {
    const f = setup({ capabilities: advertised });
    try {
      rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }), 'UNSUPPORTED_SELECTION');
      assert.equal(f.calls.length, 0);
    } finally { clean(f); }
  }
});

test('a dynamic launch and receipt use the resolver canonical concrete model', () => {
  const f = setup();
  try {
    const resolution = f.boundary.resolve({ runtime: 'codex', role: 'decomposition' });
    const result = f.adapter.launch(resolution);
    assert.equal(f.calls.at(-1).model, resolution.model);
    assert.equal(f.calls.at(-1).reasoning_effort, 'high');
    assert.equal(result.requested_model, resolution.requested_model);
    assert.equal(result.requested_effort, resolution.requested_effort);
    assert.equal(result.applied_model, resolution.model);
    assert.equal(result.applied_effort, 'high');
  } finally { clean(f); }
});

test('runtime receipt requires matching model and effort from the bound native transcript', () => {
  for (const mismatch of [null, 'gpt-6-sol', 'high']) {
    const f = setup({
      host: {
        requireRuntimeEvidence: true,
        launch: (selection, context) => ({
          ...applied(selection),
          observed_model: selection.model,
          observed_effort: selection.reasoning_effort,
          runtime_evidence: runtimeEvidence(selection, context, mismatch === null ? {} : mismatch === 'gpt-6-sol' ? {
            native_session_evidence: { selections: [{ model: mismatch, effort: selection.reasoning_effort }] },
          } : {
            native_session_evidence: { selections: [{ model: selection.model, effort: mismatch }] },
          }),
        }),
      },
    });
    try {
      if (mismatch === null) {
        const result = f.boundary.dispatch({ runtime: 'codex', role: 'executor' });
        assert.equal(result.receipt.runtime_evidence.selection_source, 'codex-native-session-transcript');
      } else {
        assert.throws(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }),
          (error) => error.code === 'MISSING_RECEIPT');
      }
    } finally { clean(f); }
  }
});

test('default sandbox per role: researchers write, the plan-checker stays read-only, explicit selection wins', () => {
  const cases = [
    [{ role: 'research' }, ':workspace', true],
    [{ role: 'research' }, ':read-only', false],
    [{ role: 'research', gsd_role: 'gsd-phase-researcher' }, ':workspace', true],
    [{ role: 'research', gsd_role: 'gsd-phase-researcher' }, ':read-only', false],
    [{ role: 'decomposition', gsd_role: 'gsd-plan-checker' }, ':read-only', true],
    [{ role: 'decomposition', gsd_role: 'gsd-plan-checker' }, ':workspace', false],
    [{ role: 'arch-review' }, ':read-only', true],
    [{ role: 'arch-review' }, ':workspace', false],
    [{ role: 'code-review' }, ':read-only', true],
    [{ role: 'code-review' }, ':workspace', false],
  ];
  for (const [request, baseProfile, accepted] of cases) {
    const launch = (selection, context) => {
      const evidence = runtimeEvidence(selection, context);
      evidence.sandbox_evidence.base_profile = baseProfile;
      evidence.command.args = evidence.command.args.map((arg) => arg.startsWith('permissions.shipyard-runtime.extends=')
        ? 'permissions.shipyard-runtime.extends=' + JSON.stringify(baseProfile) : arg);
      return { ...applied(selection), observed_model: selection.model, observed_effort: selection.reasoning_effort,
        gsd_role: context.gsd_role, gsd_launch_mechanism: 'typed-gsd-callback', runtime_evidence: evidence };
    };
    const f = setup({ host: { requireRuntimeEvidence: true, launch, launchStatic: launch,
      launchTypedGsd: launch } });
    try {
      const run = () => f.boundary.dispatch({ runtime: 'codex', ...request },
        { ...subjectContext(request.role), preRecordValidation: f.preRecordValidation });
      if (accepted) assert.equal(run().receipt.compliance, 'verified');
      else assert.throws(run, (error) => error.code === 'MISSING_RECEIPT');
    } finally { clean(f); }
  }
});

test('only drift-check keeps an evidence write grant; the review roles accept none', () => {
  for (const [role, grant, accepted] of [
    ['drift-check', '.shipyard-drift-evidence.md', true], ['drift-check', 'unrelated.md', false],
    ['arch-review', null, true], ['arch-review', '.shipyard-arch-review-evidence.md', false], ['arch-review', 'unrelated.md', false],
    ['code-review', null, true], ['code-review', '.shipyard-code-review-evidence.md', false], ['code-review', 'unrelated.md', false],
  ]) {
    const f = setup({ host: {
      requireRuntimeEvidence: true,
      launchStatic: (selection, context) => {
        const evidence = runtimeEvidence(selection, context);
        if (grant) {
          const file = path.join(evidence.worktree, grant);
          evidence.sandbox_evidence.evidence_write_path = file;
          const index = evidence.command.args.findIndex((arg) => arg.startsWith('permissions.shipyard-runtime.filesystem='));
          evidence.command.args[index] = evidence.command.args[index].replace(/}$/, ',' + JSON.stringify(file) + '=\"write\"}');
        }
        return { ...applied(selection), observed_model: selection.model,
          observed_effort: selection.reasoning_effort, runtime_evidence: evidence };
      },
    } });
    try {
      const run = () => f.boundary.dispatch({ runtime: 'codex', role }, subjectContext(role));
      if (accepted) assert.equal(run().receipt.compliance, 'verified');
      else assert.throws(run, (error) => error.code === 'MISSING_RECEIPT');
    } finally { clean(f); }
  }
});

test('runtime receipt refuses when the signer-deny profile is absent or altered', () => {
  for (const tamper of [
    (evidence) => { evidence.sandbox_evidence.protected_paths.pop(); },
    (evidence) => {
      const index = evidence.command.args.findIndex((value) => value.startsWith('permissions.shipyard-runtime.filesystem='));
      evidence.command.args[index] = 'permissions.shipyard-runtime.filesystem={"/tmp/unrelated"=\"deny\"}';
    },
    (evidence) => { evidence.command.args.push('--sandbox', 'workspace-write'); },
  ]) {
    const f = setup({
      host: {
        requireRuntimeEvidence: true,
        launch: (selection, context) => {
          const evidence = runtimeEvidence(selection, context);
          tamper(evidence);
          return {
            ...applied(selection),
            observed_model: selection.model,
            observed_effort: selection.reasoning_effort,
            runtime_evidence: evidence,
          };
        },
      },
    });
    try {
      assert.throws(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }),
        (error) => error.code === 'MISSING_RECEIPT');
    } finally { clean(f); }
  }
});

const DENIED = '"/Users/tester/.gnupg"="deny","/Users/tester/.ssh"="deny"';
const NETWORK = '{enabled=true,allow_local_binding=true,unix_sockets={"/tmp/worktree"="allow","/tmp/run"="allow"}}';
const EXTENSION = Object.freeze({ writePaths: ['/tmp/extension'], readPaths: [], socketPaths: [], loopback: false, proxy: false });
const GRANTED = Object.freeze({ writePaths: ['/tmp/run'], readPaths: ['/tmp/cache'],
  socketPaths: ['/tmp/worktree', '/tmp/run'], loopback: true, proxy: true });

function permittedEvidence(selection, context, { writes, reads = [], network, proxy, record }) {
  const evidence = runtimeEvidence(selection, context);
  const rules = [DENIED, ...writes.map((entry) => `"${entry}"="write"`), ...reads.map((entry) => `"${entry}"="read"`)];
  const index = evidence.command.args.findIndex((value) => value.startsWith('permissions.shipyard-runtime.filesystem='));
  evidence.command.args[index] = `permissions.shipyard-runtime.filesystem={${rules.join(',')}}`;
  evidence.command.args.splice(-1, 0, ...(network ? ['--config', `permissions.shipyard-runtime.network=${network}`] : []),
    ...(proxy ? ['--config', 'features.network_proxy.enabled=true'] : []));
  if (proxy) evidence.command.args.splice(evidence.command.args.indexOf('--ignore-user-config') + 1, 0, '--ignore-rules');
  Object.assign(evidence.sandbox_evidence, record);
  return evidence;
}

const extensionLaunch = () => ({ writes: ['/tmp/extension'], record: { write_paths: ['/tmp/extension'] } });
const grantedLaunch = () => ({ writes: ['/tmp/run'], reads: ['/tmp/cache'], network: NETWORK, proxy: true,
  record: { write_paths: ['/tmp/run'], grant: { read_paths: ['/tmp/cache'],
    socket_paths: ['/tmp/worktree', '/tmp/run'], loopback: true } } });

function dispatchPermitted(shape, authorization, tamper = (evidence) => evidence) {
  const f = setup({
    host: {
      requireRuntimeEvidence: true,
      ...(authorization ? { sandboxAuthorization: () => authorization } : {}),
      launch: (selection, context) => ({ ...applied(selection), observed_model: selection.model,
        observed_effort: selection.reasoning_effort,
        runtime_evidence: tamper(permittedEvidence(selection, context, shape)) }),
    },
  });
  try { return f.boundary.dispatch({ runtime: 'codex', role: 'executor' }); }
  finally { clean(f); }
}

test('runtime receipt verifies exactly the grant and write extensions the host authorized', () => {
  assert.equal(dispatchPermitted(extensionLaunch(), EXTENSION).receipt.compliance, 'verified');
  assert.equal(dispatchPermitted(grantedLaunch(), GRANTED).receipt.compliance, 'verified');
});

test('runtime receipt refuses permissions the host never authorized, whatever the evidence records', () => {
  const extra = grantedLaunch();
  extra.writes.push('/tmp/extra');
  extra.record.write_paths.push('/tmp/extra');
  const unrecorded = grantedLaunch();
  delete unrecorded.record.grant;
  const domains = grantedLaunch();
  domains.network = NETWORK.replace(/}$/, ',domains={"example.com"="allow"}}');
  for (const [shape, authorization] of [[extensionLaunch(), null], [grantedLaunch(), null],
    [grantedLaunch(), EXTENSION], [extra, GRANTED], [unrecorded, GRANTED], [domains, GRANTED],
    [{ writes: [], network: '{enabled=true}', record: {} }, null],
    [{ writes: [], proxy: true, record: {} }, null]]) {
    assert.throws(() => dispatchPermitted(shape, authorization), (error) => error.code === 'MISSING_RECEIPT');
  }
});

const cloudPolicy = (value) => (evidence) => {
  evidence.sandbox_evidence.cloud_policy = value;
  return evidence;
};

test('runtime receipt accepts a granted launch with or without the cloud policy record', () => {
  for (const tamper of [undefined, cloudPolicy('not-detectable')]) {
    assert.equal(dispatchPermitted(grantedLaunch(), GRANTED, tamper).receipt.compliance, 'verified');
  }
});

test('runtime receipt refuses another cloud policy value, or the record without a grant', () => {
  for (const [shape, authorization, value] of [
    ...['detected', 'absent', 'none', '', null, true, undefined].map((value) => [grantedLaunch(), GRANTED, value]),
    [extensionLaunch(), EXTENSION, 'not-detectable'], [{ writes: [], record: {} }, null, 'not-detectable'],
  ]) {
    assert.throws(() => dispatchPermitted(shape, authorization, cloudPolicy(value)),
      (error) => error.code === 'MISSING_RECEIPT', String(value));
  }
});

test('runtime receipt requires ignored execpolicy rules exactly when the launch carries a grant', () => {
  const ruled = (evidence) => {
    evidence.command.args = evidence.command.args.filter((value) => value !== '--ignore-rules');
    return evidence;
  };
  const unruled = (evidence) => {
    evidence.command.args.splice(-1, 0, '--ignore-rules');
    return evidence;
  };
  for (const [shape, authorization, tamper] of [[grantedLaunch(), GRANTED, ruled], [extensionLaunch(), EXTENSION, unruled]]) {
    assert.throws(() => dispatchPermitted(shape, authorization, tamper), (error) => error.code === 'MISSING_RECEIPT');
  }
});

test('native Codex transcript evidence accepts its exact session-id filename', () => {
  const f = setup({
    host: {
      requireRuntimeEvidence: true,
      launch: (selection, context) => {
        const evidence = runtimeEvidence(selection, context);
        evidence.native_session_evidence.file = evidence.session_id + '.jsonl';
        return {
          ...applied(selection),
          observed_model: selection.model,
          observed_effort: selection.reasoning_effort,
          runtime_evidence: evidence,
        };
      },
    },
  });
  try {
    const result = f.boundary.dispatch({ runtime: 'codex', role: 'executor' });
    assert.equal(result.receipt.runtime_evidence.native_session_evidence.file,
      result.receipt.runtime_evidence.session_id + '.jsonl');
  } finally { clean(f); }
});

test('the boundary rejects a Codex adapter effective-model substitution', () => {
  const f = setup();
  try {
    const substituted = Object.freeze({
      ...f.adapter,
      effectiveResolution: (resolution) => ({ canonical: resolution, effective_model: 'gpt-6-astra' }),
    });
    const boundary = createDispatchBoundary({ adapters: { codex: substituted }, recorder: () => true });
    assert.throws(() => boundary.dispatch({ runtime: 'codex', role: 'decomposition' }),
      (error) => error.code === 'INVALID_RESOLUTION' && /canonical concrete model/.test(error.message));
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('the adapter exposes immutable static-artifact configuration to the boundary', () => {
  const f = fixture();
  const customManifest = path.join(f.root, 'custom-manifest.json');
  fs.renameSync(path.join(f.root, '.shipyard-manifest.json'), customManifest);
  const host = {
    capabilities,
    launch: (selection) => applied(selection),
    launchStatic: (selection) => applied(selection),
  };
  const adapter = createCodexDispatchAdapter({
    agentsDir: f.root,
    agentManifest: customManifest,
    capabilities,
    host,
  });
  try {
    assert.equal(adapter.agentsDir, f.root);
    assert.equal(adapter.agentManifest, customManifest);
    const boundary = createDispatchBoundary({ adapters: { codex: adapter }, recorder: () => true });
    assert.equal(boundary.dispatch({ runtime: 'codex', role: 'research' }).receipt.agent_file, 'shipyard-inv-research.toml');
  } finally { clean(f); }
});

test('a forged outer model cannot borrow a canonical resolution without an explicit remap', () => {
  const f = setup();
  try {
    const resolution = f.boundary.resolve({ runtime: 'codex', role: 'executor' });
    const forged = { ...resolution, model: 'gpt-6-astra' };
    Object.defineProperty(forged, 'canonical_resolution', { value: resolution });
    rejected(() => f.adapter.launch(forged), 'CONFLICTING_OVERRIDE');
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('effective-model provenance is rejected before the host is called', () => {
  const f = setup();
  try {
    const resolution = f.boundary.resolve({ runtime: 'codex', role: 'decomposition' });
    const remapped = { ...resolution, model: 'gpt-6-astra', effective_model: 'gpt-6-astra' };
    rejected(() => f.adapter.launch(remapped), 'CONFLICTING_OVERRIDE');
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('caller-constructed canonical and remap provenance cannot authorize an effective model', () => {
  const model = 'vendor/forged-sol';
  const f = setup({
    capabilities: { ...capabilities, supportedModels: [...capabilities.supportedModels, model] },
  });
  try {
    const resolution = f.boundary.resolve({ runtime: 'codex', role: 'decomposition' });
    const forged = {
      ...resolution,
      model,
      canonical_model: resolution.model,
      effective_model: model,
      model_source: 'gsd-remap',
      remap_key: 'sonnet',
    };
    Object.defineProperty(forged, 'canonical_resolution', { value: resolution });
    rejected(() => f.adapter.launch(forged), 'CONFLICTING_OVERRIDE');
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('static generated evidence cannot be bypassed by effective-model provenance', () => {
  const f = setup();
  try {
    const resolution = f.boundary.resolve({ runtime: 'codex', role: 'research' });
    const selected = { ...resolution, effective_model: 'gpt-6-astra' };
    assert.throws(() => f.adapter.validate(selected),
      (error) => error.code === 'CONFLICTING_OVERRIDE' && /cannot use model remap provenance/.test(error.message));
  } finally { clean(f); }
});

test('missing native launch method refuses without any ordinary-agent fallback', () => {
  const f = setup({ host: { launch: undefined } });
  try {
    rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }), 'MISSING_ADAPTER');
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('launch context cannot override explicit selection or request inheritance', () => {
  const f = setup();
  try {
    for (const context of [
      { model: 'gpt-6-astra' }, { reasoning_effort: 'medium' },
      { launch_arguments: { model: 'gpt-6-astra' } }, { session: { inherit: true } },
    ]) {
      assert.throws(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }, context),
        /launch context.*codex plugin marketplace upgrade shipyard/);
    }
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('forged or stale resolutions are rejected before the host is called', () => {
  const f = setup();
  try {
    const r = f.boundary.resolve({ runtime: 'codex', role: 'executor' });
    for (const change of [
      { policy_hash: 'old' }, { model: 'gpt-6-astra' },
      { launch_arguments: { model: 'gpt-6-luna' } },
    ]) assert.throws(() => f.adapter.launch({ ...r, ...change }));
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('a successful exit or requested values alone cannot produce application evidence', () => {
  for (const response of [{ status: 0 }, { launch_id: 'ok', requested_model: 'gpt-6-luna', requested_effort: 'max' }]) {
    const f = setup({ host: { launch: () => response } });
    try {
      rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }), 'MISSING_RECEIPT');
    } finally { clean(f); }
  }
});

test('host downgrade and effort mismatch are refused instead of copying requested values', () => {
  for (const extra of [{ applied_model: 'gpt-6-astra' }, { applied_effort: 'medium' }]) {
    const f = setup({ host: { launch: (selection) => applied(selection, extra) } });
    try {
      rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }), 'NONCOMPLIANT_RECEIPT');
    } finally { clean(f); }
  }
});

test('static application must attest the exact content digest', () => {
  const f = setup({ host: { launchStatic: (selection) => applied(selection, { agent_file_digest: '0'.repeat(64) }) } });
  try {
    rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'research' }), 'NONCOMPLIANT_RECEIPT');
  } finally { clean(f); }
});

test('static handoff is mandatory and revalidated immediately before launch', () => {
  const f = setup();
  try {
    const resolution = f.boundary.resolve({ runtime: 'codex', role: 'research' });
    const evidence = f.adapter.validateGeneratedAgent(resolution);
    const selected = { ...resolution, agent_file_digest: evidence.agent_file_digest };
    rejected(() => f.adapter.launchStatic(selected, {}), 'STALE_GENERATED_AGENT');
    fs.appendFileSync(path.join(f.root, resolution.agent_file), '# changed\n');
    rejected(() => f.adapter.launchStatic(selected, {}, evidence), 'STALE_GENERATED_AGENT');
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

test('host receives validated immutable content even if it replaces the on-disk file', () => {
  const f = setup({ host: { launchStatic: (selection) => {
    assert.ok(Object.isFrozen(selection));
    fs.writeFileSync(path.join(f.root, selection.agent_file), 'changed after handoff');
    return applied(selection);
  } } });
  try {
    const result = f.boundary.dispatch({ runtime: 'codex', role: 'research' });
    assert.equal(result.receipt.agent_file_digest, f.manifest.agent_digests['shipyard-inv-research.toml']);
  } finally { clean(f); }
});

test('observations cannot be unknown unless the host explicitly declares them unavailable', () => {
  const f = setup({ capabilities: { ...capabilities, observedModel: true } });
  try {
    rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'executor' }), 'NONCOMPLIANT_RECEIPT');
  } finally { clean(f); }
});

test('asynchronous native application evidence is verified and recorded', async () => {
  const f = setup({ host: { launch: async (selection) => applied(selection) } });
  try {
    const result = await f.boundary.dispatch({ runtime: 'codex', role: 'executor' });
    assert.equal(result.receipt.compliance, 'verified');
    assert.equal(result.applied_effort, 'low');
  } finally { clean(f); }
});

test('an adapter-level config refusal carries the config remedy, not a reinstall', () => {
  const message = repairFor('CONFLICTING_OVERRIDE', { key: 'model_profile_overrides.codex.luna' });
  assert.match(message, /model_profile_overrides\.codex\.luna/);
  assert.match(message, /\.planning\/config\.json/);
  assert.match(message, /gsd-tune\.cjs --runtime codex/);
  assert.doesNotMatch(message, /install-shipyard-codex/);
});

test('an adapter-level refusal without an identified config key keeps the historical reinstall remedy', () => {
  assert.equal(repairFor('CONFLICTING_OVERRIDE', {}), REPAIR);
  assert.equal(repairFor('STALE_GENERATED_AGENT', { key: 'anything' }), REPAIR);
});

for (const [signals, file] of [[{}, 'shipyard-code-review.toml'], [{ critical: true }, 'shipyard-code-review-critical.toml'],
  [{ checkpoint: true }, 'shipyard-code-review-critical.toml'], [{ contested: true, inputTokens: 1000000 }, 'shipyard-code-review.toml']])
test('code review adapter selects its static read-only file: ' + JSON.stringify(signals), () => {
  const f = setup();
  try {
    const result = f.boundary.dispatch({ runtime: 'codex', role: 'code-review', signals }, subjectContext('code-review'));
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].agent_file, file);
    assert.equal(f.calls[0].sandbox_mode, 'read-only');
    assert.equal(result.receipt.agent_file, file);
  } finally { clean(f); }
});

test('code review adapter refuses a changed static agent with the installed upgrade remedy', () => {
  const f = setup();
  try {
    fs.appendFileSync(path.join(f.root, 'shipyard-code-review.toml'), '\nchanged');
    rejected(() => f.boundary.dispatch({ runtime: 'codex', role: 'code-review' }, subjectContext('code-review')), 'STALE_GENERATED_AGENT');
    assert.equal(f.calls.length, 0);
  } finally { clean(f); }
});

done();
