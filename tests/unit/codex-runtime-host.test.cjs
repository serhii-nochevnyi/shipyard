'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { suite, test: harnessTest, done, assert } = require('./assert-harness.cjs');
const originalRuntimeCases = [];
function test(name, callback) {
  harnessTest(name, () => {
    const result = callback();
    if (result && typeof result.then === 'function') originalRuntimeCases.push(result.catch(() => {}));
    return result;
  });
}
const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
const {
  EFFORTS,
  createCodexCliLauncher,
  createCodexRuntimeHost,
  isNativeSpawnFailure,
  observedSelection,
  parseNativeCodexTranscript,
  parseNativeParentSpawn,
  parseNativeChildTranscript,
  installedGsdAgent,
  signerProtectionPaths,
  signerPermissionProfileArgs,
  parseCodexStream,
  probeCodexRuntime,
  outboundChecks,
} = require('../../plugins/delivery-pipeline/scripts/codex-runtime-host.cjs');
const { launchAgent } = require('../../plugins/delivery-pipeline/scripts/codex-agent.cjs');
const { createCodexDispatchAdapter } = require('../../plugins/delivery-pipeline/scripts/codex-dispatch-adapter.cjs');

const SCOPE = {
  run_id: 'run-37-04',
  ticket: 'T-37-04',
  phase: 37,
  worktree: '/tmp/shipyard-t3704',
  runtime: 'codex',
  provider: 'openai',
};

const capabilities = {
  supportedModels: ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra'],
  supportedEfforts: EFFORTS,
  observedModel: true,
  observedEffort: true,
};

const EXEC_FIXTURE = 'tests/fixtures/captured/codex-agent-stream-exec.jsonl';
const PARENT_FIXTURE = 'tests/fixtures/captured/codex-agent-stream-parent.jsonl';
const CHILD_FIXTURE = 'tests/fixtures/captured/codex-agent-stream-child.jsonl';
const PARENT_ID = '01a0e224-6642-7f20-b2a3-68b283d429b9';
const CHILD_ID = '01a0e224-80bb-7d33-b57d-8c44061ac85d';
const CAPTURED_TASK = 'Reply with the single word OK and take no other action.';
const CAPTURED_SHA256 = 'de94a486861cedd3587db16ba051e5c5bf80e0ab05fa44ed50ad48688e6f8b4c';

function captured(rel, values = {}) {
  return fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').split('\n')
    .filter((line) => line && !line.startsWith('{"shipyard_fixture"'))
    .map((line) => line.replace(/<SESSION-\d+>|<TMP>/g,
      (token) => (values[token] === undefined ? token : JSON.stringify(values[token]).slice(1, -1))))
    .join('\n') + '\n';
}

function stream(session = '11111111-1111-4111-8111-111111111111') {
  return captured(EXEC_FIXTURE, { '<SESSION-1>': session });
}

function sessionTranscript(session, model = 'gpt-6-luna', effort = 'max', provider = 'openai') {
  return transformJsonl(captured(PARENT_FIXTURE, { '<SESSION-2>': session }), (record) => {
    if (record.type === 'session_meta') record.payload.model_provider = provider;
    if (record.type === 'turn_context') Object.assign(record.payload, { model, effort });
    if (record.payload?.type === 'task_complete') record.payload.last_agent_message = 'OK';
    if (record.payload?.type === 'message' && record.payload.phase === 'final_answer')
      record.payload.content.forEach(block => { block.text = 'OK'; });
    return record;
  });
}

function writeSession(codeHome, session, model = 'gpt-6-luna', effort = 'max', provider = 'openai') {
  const date = new Date();
  const directory = path.join(codeHome, 'sessions', String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'rollout-' + Date.now() + '-' + session + '.jsonl');
  fs.writeFileSync(file, sessionTranscript(session, model, effort, provider));
  return file;
}

function childFor(output, code = 0, pid = 24037, input = []) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write(value) { input.push(String(value)); },
    end() {},
  };
  child.pid = pid;
  process.nextTick(() => {
    child.stdout.emit('data', Buffer.from(output));
    child.emit('close', code, null);
  });
  return child;
}

function probe() {
  return {
    schema: 'shipyard.codex-runtime-probe.v1',
    version: 1,
    status: 'available',
    executable: 'codex',
    runtime_version: '0.155.1',
    capabilities,
  };
}

function staticContent(resolution = { model: 'gpt-6.1-sol', effort: 'high' }) {
  return [
    '# shipyard-policy-id = "' + policy.POLICY.id + '"',
    '# shipyard-policy-version = "' + policy.POLICY_VERSION + '"',
    '# shipyard-policy-hash = "' + policy.POLICY_HASH + '"',
    '# shipyard-policy-runtime = "codex"',
    '# shipyard-policy-role = "research"',
    '# shipyard-policy-rung = "base"',
    'name = "shipyard-inv-research"',
    'model = "' + resolution.model + '"',
    'model_reasoning_effort = "' + resolution.effort + '"',
    'sandbox_mode = "read-only"',
    "developer_instructions = '''",
    'Follow the scoped research contract.',
    "'''",
    '',
  ].join('\n');
}

function recordedTypedSession() {
  const ids = { '<SESSION-2>': PARENT_ID, '<SESSION-6>': CHILD_ID };
  const parentRaw = captured(PARENT_FIXTURE, ids);
  const recorded = captured(CHILD_FIXTURE, ids);
  const elided = recorded.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .find((record) => record.type === 'response_item' && record.payload.role === 'developer')
    .payload.content[0].text;
  const instructions = elided + '\n';
  const childRaw = transformJsonl(recorded.replace(JSON.stringify(elided), JSON.stringify(instructions)), record => {
    if (record.payload?.type === 'custom_tool_call_output') record.payload.output = [record.payload.output[0],
      { type: 'input_text', text: 'TASK_SHA256=' + CAPTURED_SHA256 }];
    return record;
  });
  return { parentRaw, childRaw, parent: PARENT_ID, child: CHILD_ID, instructions };
}

function transformJsonl(raw, transform) {
  return raw.split('\n').filter(Boolean).map((line) => JSON.stringify(transform(JSON.parse(line)))).join('\n') + '\n';
}

function relayChild(codeHome, parentRaw, childRaw, options = {}) {
  const input = options.input || [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = options.pid || 24050;
  child.stdin = {
    write(value) { input.push(String(value)); },
    end() {
      const sent = input.join('');
      const task = { file: /^TASK_FILE=(.*)$/m.exec(sent)[1], sha256: /^TASK_SHA256=(.*)$/m.exec(sent)[1] };
      const now = new Date();
      const directory = path.join(codeHome, 'sessions', String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'rollout-' + PARENT_ID + '.jsonl'), parentRaw);
      if (childRaw !== null) {
        const replay = childRaw.split('<TMP>').join(JSON.stringify(task.file).slice(1, -1));
        fs.writeFileSync(path.join(directory, 'rollout-' + CHILD_ID + '.jsonl'),
          options.mutate ? options.mutate(replay, task) : replay);
      }
      if (options.onTask) options.onTask(task);
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from(stream(PARENT_ID)));
        child.emit('close', 0, null);
      });
    },
  };
  return child;
}

suite('codex-runtime-host — native launch and independent evidence');

test('signer permission profile denies host signing paths and preserves the selected baseline', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-signer-sandbox-'));
  try {
    const customGpg = path.join(root, 'custom gpg home');
    const socket = path.join(root, 'ssh agent.sock');
    const protectedPaths = signerProtectionPaths({ GNUPGHOME: customGpg, SSH_AUTH_SOCK: socket }, root);
    assert.ok(protectedPaths.includes(path.resolve(customGpg)));
    assert.ok(protectedPaths.includes(path.resolve(path.join(os.homedir(), '.gnupg'))));
    assert.ok(protectedPaths.includes(path.resolve(path.join(os.homedir(), '.ssh'))));
    assert.ok(protectedPaths.includes(path.resolve(socket)));
    const writable = signerPermissionProfileArgs(protectedPaths, 'workspace-write');
    assert.ok(writable.includes('default_permissions="shipyard-runtime"'));
    assert.ok(writable.includes('permissions.shipyard-runtime.extends=":workspace"'));
    assert.ok(writable.includes('permissions.shipyard-runtime.filesystem={'
      + protectedPaths.map((entry) => JSON.stringify(entry) + '=\"deny\"').join(',') + '}'));
    const readonly = signerPermissionProfileArgs(protectedPaths, 'read-only');
    assert.ok(readonly.includes('permissions.shipyard-runtime.extends=":read-only"'));
    assert.throws(() => signerPermissionProfileArgs([], 'workspace-write'), (error) => error.code === 'SIGNER_ISOLATION_UNAVAILABLE');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('codex permission profile adds executor write extensions only to workspace-write', () => {
  const denied = [path.resolve(path.join(os.homedir(), '.ssh'))];
  const writable = signerPermissionProfileArgs(denied, 'workspace-write', null, ['/opt/shipyard-cache']);
  assert.ok(writable.includes('permissions.shipyard-runtime.filesystem={'
    + JSON.stringify(denied[0]) + '="deny",' + JSON.stringify('/opt/shipyard-cache') + '="write"}'));
  const readonly = signerPermissionProfileArgs(denied, 'read-only', null, ['/opt/shipyard-cache']);
  assert.ok(!readonly.some((arg) => arg.includes('/opt/shipyard-cache')));
  assert.throws(() => signerPermissionProfileArgs(denied, 'workspace-write', null, ['relative']),
    (error) => error.code === 'INVALID_INPUT');
  assert.throws(() => signerPermissionProfileArgs(denied, 'workspace-write', null, [path.dirname(denied[0])]),
    (error) => error.code === 'INVALID_INPUT');
});

test('signer protection covers the configured user.signingkey file, absolute or home-relative', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-signer-key-')));
  try {
    const git = (...args) => require('node:child_process').execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    const absolute = path.join(root, 'signing key');
    git('config', 'user.signingkey', absolute);
    assert.ok(signerProtectionPaths({}, root).includes(absolute));
    git('config', 'user.signingkey', '~/.shipyard-signing-test-key');
    assert.ok(signerProtectionPaths({}, root).includes(path.resolve(path.join(os.homedir(), '.shipyard-signing-test-key'))));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('signer protection covers the private key beside a public ssh signing key and the .pub beside a private one', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-signer-ssh-')));
  try {
    const git = (...args) => require('node:child_process').execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    const privateKey = path.join(root, 'elsewhere', 'id_ed25519');
    git('config', 'user.signingkey', `${privateKey}.pub`);
    assert.ok(signerProtectionPaths({}, root).includes(privateKey));
    assert.ok(signerProtectionPaths({}, root).includes(`${privateKey}.pub`));
    git('config', 'user.signingkey', privateKey);
    assert.ok(signerProtectionPaths({}, root).includes(`${privateKey}.pub`));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a second thread identity in the stream is refused', () => {
  const started = stream().split('\n').find((line) => line.includes('"thread.started"'));
  const foreign = started.replace('11111111-1111-4111-8111-111111111111', 'foreign');
  assert.notEqual(foreign, started);
  assert.throws(() => parseCodexStream(stream() + foreign + '\n'),
    (error) => error.code === 'RUNTIME_EVIDENCE_INVALID' && /conflicting thread identities/.test(error.message));
});

const NOTICE_FIXTURE = 'tests/fixtures/captured/codex-agent-stream-error-notice.jsonl';

function noticeRecords() {
  return fs.readFileSync(path.resolve(__dirname, '../..', NOTICE_FIXTURE), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function jsonl(records) {
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

test('an error notice followed by a completed turn with usage is accepted', () => {
  const parsed = parseCodexStream(jsonl(noticeRecords()));
  assert.equal(parsed.session_id, '<SESSION-1>');
  assert.equal(parsed.turns, 1);
  assert.equal(parsed.usage_records, 1);
});

test('an error notice not cleared by a later completed turn with usage is refused', () => {
  const records = noticeRecords();
  const notice = records.find((record) => record.type === 'error');
  const completed = records.find((record) => record.type === 'turn.completed');
  const refused = (stream) => assert.throws(() => parseCodexStream(jsonl(stream)),
    (error) => error.code === 'RUNTIME_EVIDENCE_INVALID' && error.message.includes(notice.message));
  refused([...records.filter((record) => record !== notice), notice]);
  const { usage, ...bare } = completed;
  assert.ok(usage);
  refused([...records.filter((record) => record !== notice), notice, bare]);
});

test('a stream whose only turn never completed is still refused after a notice', () => {
  const records = noticeRecords().filter((record) => record.type !== 'turn.completed');
  assert.throws(() => parseCodexStream(jsonl(records)),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
});

test('a failed turn stays fatal before or after a completed turn', () => {
  const records = noticeRecords();
  const notice = records.find((record) => record.type === 'error');
  const failed = { ...notice, type: 'turn.failed' };
  const rest = records.filter((record) => record !== notice);
  const before = records.map((record) => record === notice ? failed : record);
  for (const stream of [before, [...rest, failed]]) {
    assert.throws(() => parseCodexStream(jsonl(stream)),
      (error) => error.code === 'RUNTIME_EVIDENCE_INVALID' && error.message.includes(notice.message));
  }
});

test('parses thread and completed-turn evidence', () => {
  const parsed = parseCodexStream(stream());
  const native = parseNativeCodexTranscript(sessionTranscript(parsed.session_id), parsed.session_id);
  assert.equal(parsed.session_id, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(observedSelection(parsed, 'gpt-6-luna', 'max', {
    model: 'gpt-6-luna', effort: 'max',
  }, native), {
    model: 'gpt-6-luna',
    effort: 'max',
    source: 'codex-native-session-transcript',
  });
  assert.equal(parsed.turns, 1);
  assert.equal(parsed.usage_records, 1);
  assert.deepEqual(native.models, ['gpt-6-luna']);
  assert.deepEqual(native.efforts, ['max']);
});

test('native transcript evidence is session-bound and ignores unrelated nested model fields', () => {
  const session = '22222222-2222-4222-8222-222222222222';
  const parsed = parseNativeCodexTranscript(sessionTranscript(session), session);
  assert.deepEqual(parsed.selections, [{ model: 'gpt-6-luna', effort: 'max' }]);
  assert.throws(() => parseNativeCodexTranscript(sessionTranscript('33333333-3333-4333-8333-333333333333'), session),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
  assert.throws(() => parseNativeCodexTranscript(sessionTranscript(session, 'gpt-6-sol', 'high'), session)
    && observedSelection(parseCodexStream(stream(session)), 'gpt-6-luna', 'max', { model: 'gpt-6-luna', effort: 'max' },
      parseNativeCodexTranscript(sessionTranscript(session, 'gpt-6-sol', 'high'), session)),
  (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
  assert.throws(() => parseNativeCodexTranscript(sessionTranscript(session, 'gpt-6-luna', 'max', 'anthropic'), session),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
});

test('Codex launcher passes explicit model and reasoning effort to exec', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-runtime-'));
  const calls = [];
  const input = [];
  const codeHome = path.join(root, 'codex-home');
  const prompt = 'run the scoped task\nwith its acceptance criteria';
  try {
    const launch = createCodexCliLauncher({
      scope: { ...SCOPE, worktree: root },
      capabilities,
      transcriptDir: path.join(root, 'transcripts'),
      env: {
        CODEX_HOME: codeHome,
        OPENAI_API_KEY: 'ignored-test-key',
        CODEX_API_KEY: 'ignored-test-key',
        ANTHROPIC_API_KEY: 'ignored-anthropic-key',
        ANTHROPIC_AUTH_TOKEN: 'ignored-anthropic-token',
        CLAUDE_CODE_OAUTH_TOKEN: 'ignored-claude-token',
        SHIPYARD_ROLE_CHILD: '0',
      },
      spawn: (executable, args, options) => {
        calls.push({ executable, args, options });
        writeSession(options.env.CODEX_HOME, '22222222-2222-4222-8222-222222222222');
        return childFor(stream('22222222-2222-4222-8222-222222222222'), 0, 24038, input);
      },
    });
    const result = await launch(prompt, {
      model: 'gpt-6-luna',
      effort: 'max',
      sandbox_mode: 'workspace-write',
      dispatch_id: 'dispatch-codex-1',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].executable, 'codex');
    assert.deepEqual(calls[0].args.slice(0, 2), ['exec', '--json']);
    assert.ok(calls[0].args.includes('--model'));
    assert.ok(calls[0].args.includes('gpt-6-luna'));
    assert.ok(calls[0].args.includes('--config'));
    assert.ok(calls[0].args.includes('model_reasoning_effort="max"'));
    assert.ok(calls[0].args.includes('model_provider="openai"'));
    assert.ok(calls[0].args.includes('forced_login_method="chatgpt"'));
    assert.ok(!calls[0].args.includes('--sandbox'));
    assert.ok(calls[0].args.includes('default_permissions="shipyard-runtime"'));
    assert.ok(calls[0].args.includes('permissions.shipyard-runtime.extends=":workspace"'));
    const publications = path.join(fs.realpathSync(os.homedir()), '.local/state/shipyard/code-review-publications');
    assert.ok(!result.runtime_evidence.sandbox_evidence.protected_paths.includes(publications), 'a deny entry would also block reads by gate verification');
    assert.ok(!calls[0].args.some((arg) => arg.includes(JSON.stringify(publications))));
    assert.ok(result.runtime_evidence.sandbox_evidence.protected_paths.length >= 2);
    assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
    assert.equal(calls[0].options.env.CODEX_API_KEY, undefined);
    assert.equal(calls[0].options.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(calls[0].options.env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(calls[0].options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(calls[0].options.env.SHIPYARD_ROLE_CHILD, '1');
    assert.ok(calls[0].args.includes('--cd'));
    assert.equal(calls[0].options.cwd, root);
    assert.equal(input.join(''), prompt);
    assert.equal(result.session_id, '22222222-2222-4222-8222-222222222222');
    assert.equal(result.process_id, 24038);
    assert.equal(result.runtime_evidence.dispatch_id, 'dispatch-codex-1');
    assert.equal(result.runtime_evidence.stream_evidence.format, 'jsonl');
    assert.equal(result.runtime_evidence.native_session_evidence.provider, 'openai');
    assert.equal(result.runtime_evidence.native_session_evidence.models[0], 'gpt-6-luna');
    assert.equal(result.runtime_evidence.native_session_evidence.efforts[0], 'max');
    assert.ok(fs.existsSync(result.runtime_evidence.transcript.path));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex native pid persistence precedes stdin and failed persistence kills the child', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-pid-'));
  const input = [];
  let killed = false;
  try {
    const launch = createCodexCliLauncher({ scope: { ...SCOPE, worktree: root }, capabilities,
      env: { CODEX_HOME: path.join(root, 'codex-home') },
      spawn: () => {
        const child = childFor('', 0, 24038, input);
        child.kill = () => { killed = true; };
        return child;
      } });
    await assert.rejects(launch('task', { model: 'gpt-6-luna', effort: 'max',
      sandbox_mode: 'workspace-write', dispatch_id: 'dispatch-pid-failure',
      onProcessSpawned(pid) {
        assert.equal(pid, 24038);
        assert.deepEqual(input, []);
        throw Object.assign(new Error('private pid checkpoint failed'), { code: 'CHECKPOINT_FAILED' });
      } }), { code: 'CHECKPOINT_FAILED' });
    assert.equal(killed, true);
    assert.deepEqual(input, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host-owned additional protected paths deny the finalization state root and cannot be overridden by a launch request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-state-deny-'));
  const calls = [];
  const codeHome = path.join(root, 'codex-home');
  const stateRoot = path.join(root, 'host-state', 'finalization');
  const attackerPath = path.join(root, 'attacker-injected-path');
  fs.mkdirSync(stateRoot, { recursive: true });
  try {
    const launch = createCodexCliLauncher({
      scope: { ...SCOPE, worktree: root },
      capabilities,
      transcriptDir: null,
      env: { CODEX_HOME: codeHome },
      additionalProtectedPaths: [stateRoot],
      spawn: (executable, args, options) => {
        calls.push({ executable, args, options });
        writeSession(options.env.CODEX_HOME, '55555555-5555-4555-8555-555555555555');
        return childFor(stream('55555555-5555-4555-8555-555555555555'), 0, 24041);
      },
    });
    const result = await launch('run the scoped task', {
      model: 'gpt-6-luna',
      effort: 'max',
      sandbox_mode: 'workspace-write',
      dispatch_id: 'dispatch-codex-state-1',
      additionalProtectedPaths: [attackerPath],
      protectedPaths: [],
    });
    assert.equal(calls.length, 1);
    const filesystemArg = calls[0].args.find((value) => value.startsWith('permissions.shipyard-runtime.filesystem='));
    assert.ok(filesystemArg.includes(JSON.stringify(fs.realpathSync(stateRoot)) + '="deny"'));
    assert.ok(!filesystemArg.includes('attacker-injected-path'));
    assert.ok(result.runtime_evidence.sandbox_evidence.protected_paths.includes(fs.realpathSync(stateRoot)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('static launcher consumes the immutable generated instructions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-static-'));
  const input = [];
  const rootPath = path.join(os.tmpdir(), 'shipyard-codex-static-' + crypto.randomUUID());
  const codeHome = path.join(rootPath, 'codex-home');
  fs.mkdirSync(rootPath, { recursive: true });
  try {
    const launch = createCodexCliLauncher({
      scope: { ...SCOPE, worktree: root },
      capabilities,
      transcriptDir: null,
      env: { CODEX_HOME: codeHome },
      spawn: (_executable, args, options) => {
        assert.ok(args.includes('--model'));
        writeSession(options.env.CODEX_HOME, '33333333-3333-4333-8333-333333333333', 'gpt-6.1-sol', 'high');
        return childFor(stream('33333333-3333-4333-8333-333333333333'), 0, 24039, input);
      },
    });
    const content = staticContent();
    const digest = crypto.createHash('sha256').update(content).digest('hex');
    await launch('ticket contract', {
      model: 'gpt-6.1-sol',
      effort: 'high',
      sandbox_mode: 'read-only',
      agent_file: 'shipyard-inv-research.toml',
      agent_file_digest: digest,
      agent_file_content: content,
      dispatch_id: 'dispatch-static-1',
    });
    assert.ok(input.join('').startsWith('Follow the scoped research contract.'));
    await assert.rejects(
      () => launch('ticket contract', {
        model: 'gpt-6.1-sol',
        effort: 'high',
        sandbox_mode: 'read-only',
        agent_file: 'shipyard-inv-research.toml',
        agent_file_digest: '0'.repeat(64),
        agent_file_content: content,
        dispatch_id: 'dispatch-static-2',
      }),
      (error) => error.code === 'STALE_GENERATED_AGENT',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(rootPath, { recursive: true, force: true });
  }
});

const SESSION_FAULTS = {
  'a throwing onSessionStarted callback': {
    session: () => { throw new Error('forced callback failure'); },
    check: error => error.message === 'forced callback failure' },
  'stdout beyond its transcript bound': {
    extraStdout: () => Buffer.alloc(128 * 1024 * 1024 + 1, 'x'),
    check: error => error.code === 'RUNTIME_EVIDENCE_INVALID' && /exceeds its transcript bound/.test(error.message) },
  'stderr beyond its transcript bound': {
    extraStderr: () => Buffer.alloc(128 * 1024 * 1024 + 1, 'x'),
    check: error => error.code === 'RUNTIME_EVIDENCE_INVALID' && /stderr exceeds its transcript bound/.test(error.message) },
};
for (const [name, fault] of Object.entries(SESSION_FAULTS)) test('a session callback fault is never swallowed: ' + name, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-session-fault-'));
  const codeHome = path.join(root, 'codex-home');
  try {
    const launch = createCodexCliLauncher({
      scope: { ...SCOPE, worktree: root }, capabilities, transcriptDir: null, env: { CODEX_HOME: codeHome },
      spawn: () => {
        writeSession(codeHome, '33333333-3333-4333-8333-333333333333', 'gpt-6.1-sol', 'high');
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 24039;
        child.stdin = { write() {}, end() {} };
        process.nextTick(() => {
          child.stdout.emit('data', Buffer.from(stream('33333333-3333-4333-8333-333333333333')));
          if (fault.extraStdout) child.stdout.emit('data', fault.extraStdout());
          if (fault.extraStderr) child.stderr.emit('data', fault.extraStderr());
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    const content = staticContent();
    await assert.rejects(() => launch('ticket contract', {
      model: 'gpt-6.1-sol', effort: 'high', sandbox_mode: 'read-only', agent_file: 'shipyard-inv-research.toml',
      agent_file_digest: crypto.createHash('sha256').update(content).digest('hex'), agent_file_content: content,
      dispatch_id: 'dispatch-session-fault', onSessionStarted: fault.session || (() => {}),
    }), fault.check);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const key of ['input_transport', 'input_bundle', 'input_prepared']) test('the host launch refuses the removed file-input field ' + key + ' before spawning', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-file-input-'));
  let spawned = 0;
  try {
    const host = createCodexRuntimeHost({ scope: { ...SCOPE, worktree: root }, capabilities, probe: probe(),
      env: { CODEX_HOME: path.join(root, 'home') }, recorderDir: path.join(root, 'receipts'), transcriptDir: null,
      spawn() { spawned++; throw new Error('unexpected spawn'); } });
    const content = staticContent();
    await assert.rejects(host.launchStatic({ model: 'gpt-6.1-sol', effort: 'high', sandbox_mode: 'read-only',
      agent_file: 'shipyard-inv-research.toml', agent_file_content: content,
      agent_file_digest: crypto.createHash('sha256').update(content).digest('hex') },
    { dispatch_id: 'dispatch-file-input', prompt: 'ticket contract', [key]: {} }),
    error => error.code === 'INVALID_INPUT' && /file input transport is no longer supported/.test(error.message));
    assert.equal(spawned, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('drift-check alone holds an evidence write grant; the read-only review profile has no write rule', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-evidence-'));
  const codeHome = path.join(root, 'codex-home');
  const content = staticContent();
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  const calls = [];
  let count = 0;
  try {
    const launch = createCodexCliLauncher({
      scope: { ...SCOPE, worktree: root }, capabilities, transcriptDir: null,
      env: { CODEX_HOME: codeHome },
      spawn: (_executable, args, options) => {
        calls.push(args);
        const session = ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555'][count++];
        writeSession(options.env.CODEX_HOME, session, 'gpt-6.1-sol', 'high');
        return childFor(stream(session), 0, 24040 + count, []);
      },
    });
    for (const [agentFile, evidenceName] of [
      ['shipyard-drift-check.toml', '.shipyard-drift-evidence.md'],
      ['shipyard-arch-review-critical.toml', null],
    ]) {
      const result = await launch('judge', {
        model: 'gpt-6.1-sol', effort: 'high', sandbox_mode: 'read-only',
        agent_file: agentFile, agent_file_digest: digest, agent_file_content: content,
        dispatch_id: 'dispatch-evidence-' + count,
      });
      const filesystem = calls.at(-1).find((value) => value.startsWith('permissions.shipyard-runtime.filesystem='));
      assert.ok(calls.at(-1).includes('permissions.shipyard-runtime.extends=":read-only"'));
      assert.equal(filesystem.includes('="write"'), evidenceName !== null);
      assert.equal(result.runtime_evidence.sandbox_evidence.evidence_write_path, evidenceName && path.join(root, evidenceName));
    }
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, '.shipyard-drift-evidence.md'));
    await assert.rejects(() => launch('judge', {
      model: 'gpt-6.1-sol', effort: 'high', sandbox_mode: 'read-only',
      agent_file: 'shipyard-drift-check.toml', agent_file_digest: digest,
      agent_file_content: content, dispatch_id: 'dispatch-evidence-symlink',
    }), (error) => error.code === 'INVALID_INPUT');
    assert.equal(calls.length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('controller-owned host binds run identity and returns process evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-host-'));
  const session = '11111111-1111-4111-8111-111111111111';
  const ownerCalls = [];
  const controller = {
    assertOwner(runId) { ownerCalls.push(runId); },
  };
  const host = createCodexRuntimeHost({
    scope: { ...SCOPE, worktree: root },
    probe: probe(),
    controller,
    recorder: () => true,
    env: { CODEX_HOME: path.join(root, 'codex-home') },
    spawn: (_executable, _args, options) => {
      writeSession(options.env.CODEX_HOME, session);
      return childFor(stream(session), 0, 24040);
    },
    transcriptDir: null,
  });
  const result = await host.launch(
    { model: 'gpt-6-luna', reasoning_effort: 'max', sandbox_mode: 'workspace-write' },
    { run_id: SCOPE.run_id, dispatch_id: 'dispatch-host-1', prompt: 'scoped prompt' },
  );
  assert.equal(host.scope.run_id, SCOPE.run_id);
  assert.equal(result.runtime_evidence.run_id, SCOPE.run_id);
  assert.equal(result.runtime_evidence.provider, 'openai');
  assert.equal(result.observed_model, 'gpt-6-luna');
  assert.equal(result.observed_effort, 'max');
  assert.deepEqual(ownerCalls, [SCOPE.run_id, SCOPE.run_id, SCOPE.run_id]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('host reports unavailable capability without fabricating a receipt', () => {
  const unavailable = [];
  assert.throws(
    () => createCodexRuntimeHost({
      scope: SCOPE,
      probe: { status: 'unavailable', reason: 'runtime_missing' },
      controller: { markUnavailable(runId, input) { unavailable.push([runId, input.reason]); } },
      recorder: () => true,
    }),
    (error) => error.code === 'RUNTIME_UNAVAILABLE',
  );
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0][0], SCOPE.run_id);
});

test('probe requires the real CLI surface and explicit host capability evidence', () => {
  const calls = [];
  const result = probeCodexRuntime({
    capabilities,
    spawnSync: (command, args) => {
      calls.push([command, args]);
      if (args[0] === '--version') return { status: 0, stdout: 'codex-cli 0.155.1\n', stderr: '' };
      return { status: 0, stdout: '--json --model --config --cd --ignore-user-config', stderr: '' };
    },
  });
  assert.equal(result.status, 'available');
  assert.equal(result.runtime_version, 'codex-cli 0.155.1');
  assert.deepEqual(calls, [['codex', ['--version']], ['codex', ['exec', '--help']]]);
  const missing = probeCodexRuntime({
    capabilities: null,
    spawnSync: () => ({ status: 1, stdout: '', stderr: 'not found' }),
  });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.reason, 'capability_evidence_missing');
});

const HOST_SCRIPT = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/codex-runtime-host.cjs');

function runCapabilityOnly(script, env, extra = []) {
  const { spawnSync: spawn } = require('node:child_process');
  const result = spawn(process.execPath, [script, '--capability-only', ...extra], { encoding: 'utf8', env });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function fakeCodex(root) {
  const file = path.join(root, 'codex');
  fs.writeFileSync(file, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.155.1"; else echo "--json --model --config --cd --ignore-user-config"; fi\n', { mode: 0o755 });
  return file;
}

function installedBundle(root) {
  const { codexCapabilities } = require('../smoke/installed-launch/lib.cjs');
  const home = path.join(root, 'codex-home');
  const bundle = path.join(home, 'shipyard');
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  fs.cpSync(path.dirname(HOST_SCRIPT), path.join(bundle, 'scripts'), { recursive: true });
  const evidence = Buffer.from(JSON.stringify(codexCapabilities()));
  fs.writeFileSync(path.join(bundle, 'codex-capabilities.json'), evidence);
  fs.writeFileSync(path.join(home, 'agents', '.shipyard-manifest.json'), JSON.stringify({
    phase: 2, codexHome: home, scriptsRoot: bundle, capabilities_file: 'codex-capabilities.json',
    capabilities_digest: crypto.createHash('sha256').update(evidence).digest('hex'),
  }));
  return { home, script: path.join(bundle, 'scripts', 'codex-runtime-host.cjs') };
}

test('--capability-only explains missing evidence on stderr, exits 0 and keeps stdout JSON', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-capability-only-')));
  try {
    const executable = fakeCodex(root);
    const missing = runCapabilityOnly(HOST_SCRIPT, { PATH: process.env.PATH, HOME: root }, ['--executable', executable]);
    assert.equal(missing.status, 0);
    assert.equal(JSON.parse(missing.stdout).status, 'unavailable');
    assert.equal(JSON.parse(missing.stdout).reason, 'capability_evidence_missing');
    assert.match(missing.stderr, /hint\[RUNTIME_CAPABILITY_MISSING\]/);
    const dflt = path.join(root, '.codex', 'shipyard', 'codex-capabilities.json');
    fs.mkdirSync(path.dirname(dflt), { recursive: true });
    for (const invalid of ['{}', '{"supportedEfforts":["low"]}', '{"supportedModels":["gpt-6.1-sol"]}']) {
      fs.writeFileSync(dflt, invalid);
      assert.equal(JSON.parse(runCapabilityOnly(HOST_SCRIPT, { PATH: process.env.PATH, HOME: root }, ['--executable', executable]).stdout).reason, 'capability_evidence_missing', invalid);
    }
    const file = path.join(root, 'capabilities.json');
    fs.writeFileSync(file, JSON.stringify(capabilities));
    const healthy = runCapabilityOnly(HOST_SCRIPT, { PATH: process.env.PATH, HOME: root }, ['--executable', executable, '--capabilities-file', file]);
    assert.equal(healthy.status, 0);
    assert.equal(JSON.parse(healthy.stdout).status, 'available');
    assert.doesNotMatch(healthy.stderr, /hint\[/);
    fs.writeFileSync(dflt, JSON.stringify(capabilities));
    const found = runCapabilityOnly(HOST_SCRIPT, { PATH: process.env.PATH, HOME: root }, ['--executable', executable]);
    assert.equal(JSON.parse(found.stdout).status, 'available');
    fs.renameSync(dflt, path.join(root, 'moved.json'));
    const home = path.join(root, 'elsewhere', 'shipyard');
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(root, 'moved.json'), path.join(home, 'codex-capabilities.json'));
    const viaHome = runCapabilityOnly(HOST_SCRIPT, { PATH: process.env.PATH, HOME: root, CODEX_HOME: path.join(root, 'elsewhere') }, ['--executable', executable]);
    assert.equal(JSON.parse(viaHome.stdout).status, 'available');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('--capability-only names the delivery host, which implements --preflight, in the unavailable remedy', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-capability-host-')));
  try {
    const file = path.join(root, 'capabilities.json');
    fs.writeFileSync(file, JSON.stringify(capabilities));
    const gone = runCapabilityOnly(HOST_SCRIPT, { PATH: process.env.PATH, HOME: root },
      ['--executable', path.join(root, 'no-such-codex'), '--capabilities-file', file]);
    assert.equal(gone.status, 0);
    assert.equal(JSON.parse(gone.stdout).reason, 'runtime_missing');
    assert.match(gone.stderr, /hint\[RUNTIME_UNAVAILABLE\]/);
    assert.match(gone.stderr, /codex-delivery-host\.cjs --preflight/);
    assert.doesNotMatch(gone.stderr, /codex-runtime-host\.cjs --preflight/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installed bundle resolves its own evidence with an empty env and refuses a disagreeing CODEX_HOME', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-installed-host-')));
  try {
    const executable = fakeCodex(root);
    const { script } = installedBundle(root);
    const env = { PATH: process.env.PATH, HOME: root };
    const ok = runCapabilityOnly(script, env, ['--executable', executable]);
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).status, 'available');
    assert.doesNotMatch(ok.stderr, /hint\[/);
    const conflict = runCapabilityOnly(script, { ...env, CODEX_HOME: path.join(root, 'elsewhere') }, ['--executable', executable]);
    assert.equal(conflict.status, 0);
    assert.equal(JSON.parse(conflict.stdout).status, 'unavailable');
    assert.equal(JSON.parse(conflict.stdout).reason, 'ENV_CONFLICT');
    assert.match(JSON.parse(conflict.stdout).detail, /disagrees/);
    assert.match(conflict.stderr, /hint\[ENV_CONFLICT\]/);
    assert.match(conflict.stderr, /CODEX_HOME=/);
    assert.doesNotMatch(conflict.stderr, /hint\[RUNTIME_UNAVAILABLE\]|hint\[RUNTIME_CAPABILITY_MISSING\]/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('launchAgent sends dynamic selection through the adapter boundary', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-agent-launch-'));
  try {
    fs.mkdirSync(path.join(root, '.planning'));
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({}));
    const host = {
      capabilities,
      recorder: () => true,
      launch(selection, context) {
        return {
          launch_id: 'host-launch-1',
          applied_model: selection.model,
          applied_effort: selection.reasoning_effort,
          observed_model: selection.model,
          observed_effort: selection.reasoning_effort,
          context_dispatch_id: context.dispatch_id,
        };
      },
    };
    const result = launchAgent('executor', {
      cwd: root,
      capabilities,
      host,
      dispatch_id: 'dispatch-agent-1',
      context: { prompt: 'execute the scoped ticket' },
    });
    assert.equal(result.receipt.compliance, 'verified');
    assert.equal(result.receipt.applied_model, 'gpt-6.1-sol');
    assert.equal(result.receipt.applied_effort, 'low');
    assert.equal(result.receipt.launch_id, 'host-launch-1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recorded CLI 0.157.1 parent proves an explicit native typed spawn', () => {
  const { parentRaw: raw, parent } = recordedTypedSession();
  const value = parseNativeParentSpawn(raw, parent, 'gsd-plan-checker', 'gpt-6-luna', 'low');
  assert.equal(value.parent_thread_id, parent);
  assert.equal(value.task_name, 'gsd_task');
  const records = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const waitCall = records.find((record) => record.type === 'response_item'
    && record.payload.type === 'function_call' && record.payload.name === 'wait_agent');
  const waitOutput = records.find((record) => record.type === 'response_item'
    && record.payload.type === 'function_call_output' && record.payload.call_id === waitCall.payload.call_id);
  const secondWait = structuredClone(waitCall);
  secondWait.payload.id = 'wait-call-recheck';
  secondWait.payload.call_id = 'wait-recheck';
  const secondOutput = structuredClone(waitOutput);
  secondOutput.payload.id = 'wait-output-recheck';
  secondOutput.payload.call_id = 'wait-recheck';
  assert.equal(parseNativeParentSpawn([...records, secondWait, secondOutput].map((record) => JSON.stringify(record)).join('\n'),
    parent, 'gsd-plan-checker', 'gpt-6-luna', 'low').task_name, 'gsd_task');
  const withWaitOutput = (output) => transformJsonl(raw, (record) => {
    if (record.type === 'response_item' && record.payload.call_id === waitCall.payload.call_id
        && record.payload.type === 'function_call_output') record.payload.output = output;
    return record;
  });
  assert.equal(parseNativeParentSpawn(withWaitOutput('{"message":"Wait timed out.","timed_out":true}'),
    parent, 'gsd-plan-checker', 'gpt-6-luna', 'low').task_name, 'gsd_task');
  for (const bad of ['{"message":"Wait completed."}', '{"timed_out":"false"}', 'not json', '[]', '', 'aborted before dispatch.']) {
    assert.throws(() => parseNativeParentSpawn(withWaitOutput(bad), parent, 'gsd-plan-checker', 'gpt-6-luna', 'low'),
      (error) => error.code === 'RUNTIME_EVIDENCE_INVALID');
  }
  const ABORTED = 'aborted before dispatch';
  const spawnParent = (text) => parseNativeParentSpawn(text, parent, 'gsd-plan-checker', 'gpt-6-luna', 'low');
  const addWait = (text, id, output, name = 'wait_agent') => text + [
    { ...structuredClone(waitCall), payload: { ...waitCall.payload, call_id: id, name } },
    { ...structuredClone(waitOutput), payload: { ...waitOutput.payload, call_id: id, output } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n';
  const timedOut = withWaitOutput('{"message":"Wait timed out.","timed_out":true}');
  assert.equal(spawnParent(addWait(timedOut, 'wait-aborted', ABORTED)).timed_out, true);
  assert.equal(spawnParent(addWait(raw + '\n', 'wait-aborted', ABORTED)).timed_out, false);
  assert.throws(() => spawnParent(withWaitOutput(ABORTED)), (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
  const midSession = [['send', '', 'send_message'], ['a1', ABORTED], ['w2', '{"timed_out":true}'], ['a2', ABORTED],
    ['w3', '{"message":"Wait completed.","timed_out":false}']].reduce((text, step) => addWait(text, ...step), timedOut);
  assert.equal(spawnParent(midSession).timed_out, true);
  assert.equal(spawnParent(addWait(withWaitOutput(ABORTED), 'w2', '{"timed_out":false}')).timed_out, false);
  assert.throws(() => parseNativeParentSpawn(raw.split('\n').filter((line) => !line.includes(waitCall.payload.call_id)
    || line.includes('"wait_agent"')).join('\n'), parent, 'gsd-plan-checker', 'gpt-6-luna', 'low'),
  (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
  assert.throws(() => parseNativeParentSpawn(raw, parent, 'gsd-planner', 'gpt-6-luna', 'low'),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
  assert.throws(() => parseNativeParentSpawn(raw, parent, 'gsd-plan-checker', 'gpt-6-sol', 'max'),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
  assert.throws(() => parseNativeParentSpawn(raw + raw.split('\n').filter((line) => line.includes('"spawn_agent"'))[0] + '\n',
    parent, 'gsd-plan-checker', 'gpt-6-luna', 'low'),
  (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
  assert.throws(() => parseNativeParentSpawn(raw.split('\n').filter((line) => !line.includes('"wait_agent"')).join('\n'),
    parent, 'gsd-plan-checker', 'gpt-6-luna', 'low'),
  (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
  assert.throws(() => parseNativeParentSpawn(transformJsonl(raw, (record) => {
    if (record.type === 'response_item' && record.payload.name === 'spawn_agent') {
      const args = JSON.parse(record.payload.arguments);
      args.fork_turns = 'all';
      record.payload.arguments = JSON.stringify(args);
    }
    return record;
  }), parent, 'gsd-plan-checker', 'gpt-6-luna', 'low'),
  (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
});

test('recorded CLI child proves task identity and exact developer instructions', () => {
  const { parentRaw, childRaw, parent, child, instructions } = recordedTypedSession();
  const spawnEvidence = parseNativeParentSpawn(parentRaw, parent, 'gsd-plan-checker', 'gpt-6-luna', 'low');
  const agent = {
    file: '/tmp/codex-home/agents/gsd-plan-checker.toml', sha256: 'a'.repeat(64),
    instructions, instructions_sha256: crypto.createHash('sha256').update(instructions).digest('hex'),
  };
  const observed = parseNativeChildTranscript(childRaw, child, parent, 'gsd-plan-checker',
    'gpt-6-luna', 'low', agent, spawnEvidence);
  assert.equal(observed.task_path, '/root/gsd_task');
  assert.equal(observed.agent_instructions_digest, agent.instructions_sha256);
  const reject = (raw, expectedParent = parent, expectedRole = 'gsd-plan-checker', expectedEffort = 'low', evidence = spawnEvidence) =>
    assert.throws(() => parseNativeChildTranscript(raw, child, expectedParent, expectedRole,
      'gpt-6-luna', expectedEffort, agent, evidence),
    (error) => ['RUNTIME_EVIDENCE_MISMATCH', 'RUNTIME_EVIDENCE_INVALID', 'RUNTIME_EVIDENCE_MISSING'].includes(error.code));
  reject(childRaw, 'other-parent');
  reject(childRaw, parent, 'gsd-planner');
  reject(childRaw, parent, 'gsd-plan-checker', 'high');
  reject(childRaw + childRaw.split('\n')[0] + '\n');
  reject(childRaw.split('\n').filter((line) => !line.includes('"task_complete"')).join('\n'));
  reject(childRaw, parent, 'gsd-plan-checker', 'low', { ...spawnEvidence, task_path: '/root/foreign' });
  reject(transformJsonl(childRaw, (record) => {
    if (record.type === 'response_item' && record.payload.role === 'developer'
        && record.payload.content[0]?.text === instructions) {
      record.payload.content[0].text += 'tampered';
    }
    return record;
  }));
  reject(transformJsonl(childRaw, (record) => {
    if (record.type === 'response_item' && record.payload.role === 'developer'
        && record.payload.content[0]?.text === instructions) record.payload.role = 'assistant';
    return record;
  }));
  reject(transformJsonl(childRaw, (record) => {
    if (record.type === 'response_item' && record.payload.role === 'developer'
        && record.payload.content[0]?.text === instructions) {
      record.payload.content.push({ type: 'input_text', text: instructions });
    }
    return record;
  }));
});

const ROLE_TOML = (instructions) => 'name = "gsd-plan-checker"\ndescription = "Plan checker"\nsandbox_mode = "read-only"\ndeveloper_instructions = \'\'\'\n' + instructions + "'''\n";
const TYPED = { model: 'gpt-6-luna', effort: 'low', sandbox_mode: 'read-only', gsd_role: 'gsd-plan-checker' };

test('typed launch pins a prevalidated GSD file and accepts matching native child evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-typed-'));
  const codeHome = path.join(root, 'codex-home');
  const agents = path.join(codeHome, 'agents');
  const roleFile = path.join(agents, 'gsd-plan-checker.toml');
  const { parent, child, parentRaw, childRaw, instructions } = recordedTypedSession();
  const calls = [];
  try {
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(roleFile, ROLE_TOML(instructions));
    const agent = installedGsdAgent('gsd-plan-checker', { CODEX_HOME: codeHome });
    assert.equal(agent.file, roleFile);
    const launch = createCodexCliLauncher({
      scope: { ...SCOPE, worktree: root }, capabilities, taskDir: root + '-tasks', env: {
        CODEX_HOME: codeHome, GNUPGHOME: '/tmp/secret-gpg', GPG_TTY: '/tmp/tty',
        SSH_AUTH_SOCK: '/tmp/ssh.sock', ANTHROPIC_API_KEY: 'test-secret', OPENAI_API_KEY: 'test-secret',
      },
      spawn: (_executable, args, options) => {
        calls.push({ args, options });
        return relayChild(codeHome, parentRaw, childRaw);
      },
    });
    const result = await launch(CAPTURED_TASK, TYPED);
    assert.equal(result.gsd_role, 'gsd-plan-checker');
    assert.equal(result.runtime_evidence.native_child_evidence.session_id, child);
    assert.equal(result.runtime_evidence.native_child_evidence.parent_thread_id, parent);
    assert.equal(result.runtime_evidence.native_child_evidence.task_path, '/root/gsd_task');
    assert.equal(result.runtime_evidence.native_child_evidence.task_relay.sha256, CAPTURED_SHA256);
    assert.equal(result.runtime_evidence.native_child_evidence.agent_file_digest, agent.sha256);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes('agents.gsd-plan-checker.config_file=' + JSON.stringify(roleFile)));
    assert.ok(calls[0].args.includes('features.multi_agent=true'));
    assert.ok(calls[0].args.includes('features.multi_agent_v2=false'));
    assert.equal(calls[0].options.env.GNUPGHOME, undefined);
    assert.equal(calls[0].options.env.GPG_TTY, undefined);
    assert.equal(calls[0].options.env.SSH_AUTH_SOCK, undefined);
    assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
    assert.equal(calls[0].options.env.ANTHROPIC_API_KEY, undefined);
    fs.appendFileSync(roleFile, 'model = "gpt-6-sol"\n');
    assert.throws(() => installedGsdAgent('gsd-plan-checker', { CODEX_HOME: codeHome }),
      (error) => error.code === 'CONFLICTING_OVERRIDE');
  } finally {
    fs.rmSync(root + '-tasks', { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('typed launch accepts a completed native child after timeout-only parent waits', async () => {
  const { child, parentRaw, childRaw, instructions } = recordedTypedSession();
  const timeoutOnly = transformJsonl(parentRaw, (record) => {
    if (record.type === 'response_item' && record.payload.type === 'function_call_output'
        && /timed_out/.test(String(record.payload.output))) {
      record.payload.output = '{"message":"Wait timed out.","timed_out":true}';
    }
    return record;
  });
  assert.ok(!timeoutOnly.includes('"timed_out\\":false'));
  const runLaunch = async (childTranscript) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-timeout-'));
    const codeHome = path.join(root, 'codex-home');
    try {
      fs.mkdirSync(path.join(root, 'worktree'));
      fs.mkdirSync(path.join(codeHome, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(codeHome, 'agents', 'gsd-plan-checker.toml'), ROLE_TOML(instructions));
      const launch = createCodexCliLauncher({
        scope: { ...SCOPE, worktree: path.join(root, 'worktree') }, capabilities,
        taskDir: path.join(root, 'tasks'), env: { CODEX_HOME: codeHome },
        spawn: () => relayChild(codeHome, timeoutOnly, childTranscript),
      });
      let started;
      const result = await launch(CAPTURED_TASK, {
        ...TYPED, onSessionStarted(value) { started = value; },
      });
      assert.deepStrictEqual(result.runtime_evidence.sandbox_evidence, started.runtime_launch.sandbox_evidence);
      return result;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const result = await runLaunch(childRaw);
  assert.equal(result.runtime_evidence.native_child_evidence.session_id, child);
  await assert.rejects(runLaunch(null));
  const lines = childRaw.split('\n');
  const completion = lines.find((line) => /task_complete/.test(line));
  assert.ok(completion);
  await assert.rejects(runLaunch(lines.concat(completion).join('\n')));
});

test('typed launch relays the task by host-owned file path and digest outside the worktree', async () => {
  const { parentRaw, childRaw, instructions } = recordedTypedSession();
  const runRelay = async (options = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-relay-'));
    const worktree = path.join(root, 'worktree');
    const taskDir = path.join(root, 'state', 'tasks');
    const codeHome = path.join(root, 'codex-home');
    const input = [];
    const observed = {};
    try {
      fs.mkdirSync(path.join(codeHome, 'agents'), { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(codeHome, 'agents', 'gsd-plan-checker.toml'), ROLE_TOML(instructions));
      assert.throws(() => createCodexCliLauncher({ scope: { ...SCOPE, worktree }, capabilities,
        taskDir: path.join(worktree, 'tasks') }), (error) => error.code === 'INVALID_STATE_DIR');
      const launch = createCodexCliLauncher({
        scope: { ...SCOPE, worktree }, capabilities, taskDir, env: { CODEX_HOME: codeHome },
        spawn: () => relayChild(codeHome, parentRaw, childRaw, {
          input,
          mutate: options.mutate,
          onTask(task) {
            Object.assign(observed, task, {
              real: fs.realpathSync(task.file), mode: fs.statSync(task.file).mode & 0o777,
              body: fs.readFileSync(task.file, 'utf8'),
            });
            if (options.onTask) options.onTask(task);
          },
        }),
      });
      let outcome;
      try { outcome = { result: await launch(CAPTURED_TASK, { ...TYPED, dispatch_id: 'd-1' }) }; }
      catch (error) { outcome = { error }; }
      assert.equal(observed.mode, 0o600);
      assert.equal(observed.body, CAPTURED_TASK);
      assert.equal(observed.sha256, CAPTURED_SHA256);
      assert.equal(path.dirname(observed.real), fs.realpathSync(taskDir));
      assert.ok(!observed.real.startsWith(fs.realpathSync(worktree) + path.sep));
      assert.ok(input.join('').includes('TASK_FILE=' + observed.file + '\n'));
      assert.ok(!input.join('').includes(CAPTURED_TASK));
      assert.ok(input.join('').includes('filesystem read-only'));
      assert.ok(input.join('').includes('inline python -c or node -e'));
      assert.ok(input.join('').includes('Do not use shell heredocs, create temporary files'));
      assert.ok(input.join('').includes('first small standalone output'));
      assert.ok(input.join('').includes('separate FIRST text item'));
      assert.ok(!fs.existsSync(observed.file));
      return outcome;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const happy = await runRelay();
  assert.equal(happy.error, undefined);
  assert.equal(happy.result.runtime_evidence.native_child_evidence.task_relay.sha256, CAPTURED_SHA256);
  const onToolCall = (edit) => (raw) => transformJsonl(raw, (record) => {
    if (record.type === 'response_item' && record.payload.type === 'custom_tool_call') edit(record.payload);
    return record;
  });
  const tampered = {
    'first tool call reading TASK_FILE': { mutate: (raw, task) => onToolCall((item) => {
      item.input = item.input.split(task.file).join(task.file.slice(0, -3));
    })(raw) },
    'TASK_SHA256 in child tool output': { mutate: (raw) => raw.split(CAPTURED_SHA256).join('0'.repeat(64)) },
    'unchanged task file': { onTask: (task) => fs.appendFileSync(task.file, 'shortened\n') },
    '/root agent_message to /root/gsd_task': { mutate: (raw) => raw.split('\n')
      .filter((line) => !line.includes('"type":"agent_message"')).join('\n') },
    'first tool call reading TASK_FILE ': { mutate: (raw, task) => onToolCall((item) => {
      item.input = item.input.split(task.file).join(path.join(path.dirname(task.file), 'other.md'));
    })(raw) },
  };
  for (const [missing, options] of Object.entries(tampered)) {
    const outcome = await runRelay(options);
    assert.ok(outcome.error, missing);
    assert.equal(outcome.error.code, 'TASK_RELAY_UNVERIFIED', missing + ': ' + outcome.error.message);
    assert.ok(outcome.error.details.missing.includes(missing.trim()), missing + ': ' + outcome.error.message);
  }
  for (const field of ['parent_thread_id', 'agent_role']) {
    const outcome = await runRelay({ mutate: (raw) => transformJsonl(raw, (record) => {
      if (record.type === 'session_meta') {
        record.payload.source.subagent.thread_spawn[field] = 'foreign';
      }
      return record;
    }) });
    assert.equal(outcome.error.code, 'RUNTIME_EVIDENCE_MISMATCH', field);
    assert.equal(outcome.result, undefined);
  }
});

test('actual typed host and adapter retain all-deny launch/completion evidence', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-typed-profile-')));
  const worktree = path.join(root, 'worktree');
  const codeHome = path.join(root, 'codex-home');
  const { parentRaw, childRaw, instructions } = recordedTypedSession();
  let started;
  try {
    fs.mkdirSync(worktree);
    assert.equal(fs.existsSync(path.join(worktree, '.git')), false);
    fs.mkdirSync(path.join(codeHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(codeHome, 'agents', 'gsd-plan-checker.toml'), ROLE_TOML(instructions));
    const graph = path.join(worktree, '.planning', 'graph');
    const archive = path.join(worktree, '.shipyard-role-artifacts');
    const authority = path.join(root, 'role-artifact-authority');
    const staging = path.join(root, '.git', 'shipyard-role-archive-staging');
    const resolution = { ...policy.resolveDispatch({
      runtime: 'codex', role: 'decomposition', dispatch_id: 'typed-profile',
    }), gsd_role: 'gsd-plan-checker' };
    const matchingSelection = (raw) => transformJsonl(raw, (record) => {
      if (record.type === 'turn_context') {
        Object.assign(record.payload, { model: resolution.model, effort: resolution.effort });
      }
      if (record.type === 'response_item' && record.payload.type === 'function_call'
          && record.payload.name === 'spawn_agent') {
        const args = JSON.parse(record.payload.arguments);
        Object.assign(args, { model: resolution.model, reasoning_effort: resolution.effort });
        record.payload.arguments = JSON.stringify(args);
      }
      return record;
    });
    const host = createCodexRuntimeHost({
      scope: { ...SCOPE, worktree }, probe: probe(), controller: { assertOwner() {} },
      recorder: () => true, taskDir: path.join(root, 'tasks'),
      env: { CODEX_HOME: codeHome }, additionalProtectedPaths: [authority, staging, graph, archive],
      spawn: () => relayChild(codeHome, matchingSelection(parentRaw), matchingSelection(childRaw)),
    });
    const context = { run_id: SCOPE.run_id, prompt: CAPTURED_TASK, sandbox_mode: 'read-only',
      onSessionStarted(value) { started = value; } };
    const receipt = await createCodexDispatchAdapter({ host }).launch(resolution, context);
    assert.equal(receipt.gsd_role, 'gsd-plan-checker');
    assert.equal(receipt.gsd_launch_mechanism, 'typed-gsd-callback');
    assert.deepStrictEqual(receipt.runtime_evidence.sandbox_evidence, started.runtime_launch.sandbox_evidence);
    const sandbox = receipt.runtime_evidence.sandbox_evidence;
    if (Object.hasOwn(sandbox, 'read_only_protected_paths')) {
      assert.deepStrictEqual(sandbox.read_only_protected_paths, []);
    }
    assert.ok(receipt.runtime_evidence.command.args.includes('permissions.shipyard-runtime.filesystem={'
      + sandbox.protected_paths.map((entry) => JSON.stringify(entry) + '=\"deny\"').join(',') + '}'));
    for (const denied of [authority, staging, graph, archive]) {
      assert.ok(sandbox.protected_paths.includes(denied));
    }

    const applied = { ...receipt, runtime_evidence: receipt.runtime_evidence };
    const validate = (value) => createCodexDispatchAdapter({
      host: { ...host, launchTypedGsd() { return value; } },
    }).launch(resolution, context);
    const clone = () => JSON.parse(JSON.stringify(applied));
    const filesystem = (value, reads = [], permission = 'read') => {
      const evidence = value.runtime_evidence;
      const rules = evidence.sandbox_evidence.protected_paths.map((entry) =>
        JSON.stringify(entry) + '=' + JSON.stringify(reads.includes(entry) ? permission : 'deny'));
      const index = evidence.command.args.findIndex((entry) => entry.startsWith('permissions.shipyard-runtime.filesystem='));
      evidence.command.args[index] = 'permissions.shipyard-runtime.filesystem={' + rules.join(',') + '}';
      evidence.command_digest = crypto.createHash('sha256').update(JSON.stringify(evidence.command.args)).digest('hex');
    };
    const readProfile = () => {
      const value = clone();
      value.runtime_evidence.sandbox_evidence.read_only_protected_paths = [graph, archive];
      filesystem(value, [graph, archive]);
      return value;
    };
    const positive = readProfile();
    assert.deepStrictEqual(validate(positive).runtime_evidence, positive.runtime_evidence);
    const legacyAllDeny = clone();
    delete legacyAllDeny.runtime_evidence.sandbox_evidence.read_only_protected_paths;
    assert.deepStrictEqual(validate(legacyAllDeny).runtime_evidence, legacyAllDeny.runtime_evidence);
    const explicitAllDeny = clone();
    explicitAllDeny.runtime_evidence.sandbox_evidence.read_only_protected_paths = [];
    assert.deepStrictEqual(validate(explicitAllDeny).runtime_evidence, explicitAllDeny.runtime_evidence);

    const rejects = (name, edit, base = readProfile) => {
      const value = base();
      edit(value.runtime_evidence.sandbox_evidence, value);
      assert.throws(() => validate(value), (error) => error.code === 'MISSING_RECEIPT', name);
    };
    for (const invalid of [null, false, {}, 'read', [null], [graph, graph], [archive, archive],
      [path.join(worktree, 'foreign')], [authority], [staging], [graph + '/child'],
      [path.join(root, '.planning', 'graph')], [worktree + '/.planning/../.planning/graph']]) {
      rejects('malformed or foreign read metadata: ' + JSON.stringify(invalid), (sandbox, value) => {
        sandbox.read_only_protected_paths = invalid;
        if (Array.isArray(invalid) && invalid.every((entry) => typeof entry === 'string')) {
          for (const entry of invalid) if (!sandbox.protected_paths.includes(entry)) sandbox.protected_paths.push(entry);
          filesystem(value, invalid);
        }
      });
    }
    rejects('missing read metadata', (sandbox) => { delete sandbox.read_only_protected_paths; });
    rejects('explicit undefined read metadata', (sandbox) => {
      sandbox.read_only_protected_paths = undefined;
    }, clone);
    rejects('incomplete read metadata', (sandbox) => { sandbox.read_only_protected_paths = [graph]; });
    rejects('missing protected metadata', (sandbox) => { delete sandbox.protected_paths; });
    rejects('duplicate protected metadata', (sandbox, value) => {
      sandbox.protected_paths.push(graph); filesystem(value, [graph, archive]);
    });
    rejects('missing protected membership', (sandbox, value) => {
      sandbox.protected_paths = sandbox.protected_paths.filter((entry) => entry !== graph);
      filesystem(value, [graph, archive]);
    });
    rejects('malformed protected metadata', (sandbox) => { sandbox.protected_paths.push(null); });
    for (const denied of [authority, staging]) {
      rejects('missing private denial: ' + denied, (sandbox) => {
        sandbox.protected_paths = sandbox.protected_paths.filter((entry) => entry !== denied);
      });
      rejects('weakened private denial: ' + denied, (_sandbox, value) => {
        filesystem(value, [graph, archive, denied]);
      });
    }
    rejects('unknown profile metadata', (sandbox) => { sandbox.permissions = 'write'; });
    rejects('unknown profile', (sandbox) => { sandbox.profile = 'caller-runtime'; });
    rejects('weakened parent', (sandbox, value) => {
      sandbox.base_profile = ':workspace';
      const args = value.runtime_evidence.command.args;
      args[args.findIndex((entry) => entry.startsWith('permissions.shipyard-runtime.extends='))]
        = 'permissions.shipyard-runtime.extends=":workspace"';
    });
    rejects('read metadata with deny command', (_sandbox, value) => filesystem(value));
    rejects('write instead of read', (_sandbox, value) => filesystem(value, [graph, archive], 'write'));
    for (const prefix of ['default_permissions=', 'permissions.shipyard-runtime.extends=', 'permissions.shipyard-runtime.filesystem=']) {
      rejects('duplicate ' + prefix, (_sandbox, value) => {
        const args = value.runtime_evidence.command.args;
        args.push('--config', args.find((entry) => entry.startsWith(prefix)));
      });
      rejects('missing ' + prefix, (_sandbox, value) => {
        const args = value.runtime_evidence.command.args;
        args.splice(args.findIndex((entry) => entry.startsWith(prefix)) - 1, 2);
      });
    }
    for (const denied of [worktree, path.join(worktree, '.planning'), path.parse(worktree).root]) {
      const stronger = clone();
      stronger.runtime_evidence.sandbox_evidence.protected_paths.push(denied);
      filesystem(stronger);
      assert.deepStrictEqual(validate(stronger).runtime_evidence, stronger.runtime_evidence);
      rejects('read below stronger denial: ' + denied, (sandbox, value) => {
        sandbox.protected_paths.push(denied); filesystem(value, [graph, archive]);
      });
    }
    rejects('noncanonical denial cannot hide an enclosing deny', (sandbox, value) => {
      sandbox.protected_paths.push(worktree + '/.planning/..');
      filesystem(value, [graph, archive]);
    });
    rejects('nonexistent read worktree', (_sandbox, value) => {
      value.runtime_evidence.worktree = path.join(root, 'missing');
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('actual launcher refuses a nonexistent worktree without requiring Git for existing fixtures', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-missing-worktree-')));
  const worktree = path.join(root, 'missing');
  try {
    await assert.rejects(async () => {
      const launch = createCodexCliLauncher({
        scope: { ...SCOPE, worktree }, capabilities,
        executable: process.execPath, taskDir: path.join(root, 'tasks'),
      });
      await launch('fixture', { model: 'gpt-6.1-sol', effort: 'low', sandbox_mode: 'workspace-write' });
    }, (error) => ((error.code === 'ENOENT' || error.code === 'ENOTDIR') && error.path === worktree)
      || (error.code === 'RUNTIME_UNAVAILABLE'
        && ['ENOENT', 'ENOTDIR'].some((code) => error.message
          === 'codex-runtime-host: Codex process could not start: spawn ' + process.execPath + ' ' + code)));
    assert.equal(fs.existsSync(worktree), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a synchronous native spawn throw proves that this dispatch did not start', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-spawn-outcome-'));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  const scope = { ...SCOPE, worktree };
  const dispatchId = 'original-dispatch';
  const launch = spawn => createCodexCliLauncher({
    scope, capabilities, executable: 'codex', taskDir: path.join(root, 'tasks'), spawn,
  })('fixture', { model: 'gpt-6.1-sol', effort: 'low', sandbox_mode: 'workspace-write', dispatch_id: dispatchId });
  try {
    await assert.rejects(() => launch(() => { throw new Error('synchronous spawn failure'); }), error => {
      assert.equal(error.code, 'RUNTIME_UNAVAILABLE');
      assert.equal(isNativeSpawnFailure(error, scope, dispatchId), true);
      assert.equal(isNativeSpawnFailure(error, scope, 'different-dispatch'), false);
      assert.equal(isNativeSpawnFailure(error, { ...scope, run_id: 'different-run' }, dispatchId), false);
      assert.equal(isNativeSpawnFailure({ ...error }, scope, dispatchId), false);
      return true;
    });
    await assert.rejects(() => launch(() => ({})), error => {
      assert.equal(error.code, 'RUNTIME_UNAVAILABLE');
      assert.equal(isNativeSpawnFailure(error, scope, dispatchId), false);
      return true;
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('actual asynchronous pre-PID spawn failure preserves its dispatch evidence without signaling the caller', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-pre-pid-runtime-')));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  try {
    const scope = { ...SCOPE, worktree };
    const module = require.resolve('../../plugins/delivery-pipeline/scripts/codex-runtime-host.cjs');
    const child = spawnSync(process.execPath, ['-e', `
const { createCodexCliLauncher, isNativeSpawnFailure } = require(process.argv[1]);
const options = JSON.parse(process.argv[2]);
const dispatchId = 'original-dispatch';
createCodexCliLauncher(options)('fixture', { model: 'gpt-6.1-sol', effort: 'low', sandbox_mode: 'workspace-write',
  dispatch_id: dispatchId, onProcessSpawned() { throw new Error('an absent executable reported a PID'); } })
  .then(() => { process.exitCode = 1; }, error => {
    console.log(JSON.stringify({ code: error.code, current: isNativeSpawnFailure(error, options.scope, dispatchId),
      foreign: isNativeSpawnFailure(error, options.scope, 'different-dispatch') }));
  });
`, module, JSON.stringify({ scope, capabilities, executable: path.join(root, 'missing-codex'), taskDir: path.join(root, 'tasks') })],
    { detached: true, timeout: 5000, encoding: 'utf8' });
    assert.equal(child.signal, null, 'the launcher must not signal its own process for a missing PID');
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { code: 'RUNTIME_UNAVAILABLE', current: true, foreign: false });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native CI gates a dedicated group before Codex can start or inherit the caller group', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gated-runtime-')));
  const executable = path.join(root, 'codex-fixture');
  const started = path.join(root, 'started');
  const identity = path.join(root, 'group.json');
  const runtime = require.resolve('../../plugins/delivery-pipeline/scripts/codex-runtime-host.cjs');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  const options = { scope: { ...SCOPE, worktree }, capabilities, executable, taskDir: path.join(root, 'tasks') };
  try {
    fs.writeFileSync(executable, `#!/bin/sh\ncat > ${JSON.stringify(started)}\nexit 23\n`, { mode: 0o700 });
    const driver = `
      const fs = require('node:fs');
      const { createCodexCliLauncher } = require(process.argv[1]);
      const mode = process.argv[4];
      const exit = () => process.kill(process.pid, 'SIGKILL');
      const hasGroup = group => {
        try { process.kill(-group, 0); return true; }
        catch (error) { if (error.code === 'ESRCH') return false; throw error; }
      };
      createCodexCliLauncher(JSON.parse(process.argv[2]))('fixture prompt', {
        model: 'gpt-6.1-sol', effort: 'low', sandbox_mode: 'workspace-write', dispatch_id: 'gated-fixture',
        onBeforeProcessSpawn(group) {
          fs.writeFileSync(process.argv[3], JSON.stringify({ group, present: hasGroup(group), caller: process.pid }));
          if (mode === 'before-pid') exit();
        },
        onProcessSpawned() { if (mode === 'after-pid') exit(); },
      }).then(() => { process.exitCode = 1; }, error => {
        const expected = mode === 'lingering' ? 'Codex process group did not become quiescent after leader exit'
          : 'Codex process exited 23';
        if (!error.message.endsWith(expected)) {
          console.error(error.message);
          process.exitCode = 1;
        }
      });
    `;
    for (const mode of ['before-pid', 'after-pid', 'normal', 'lingering']) {
      if (mode === 'lingering') {
        fs.writeFileSync(executable, '#!/bin/sh\ncat >/dev/null\nsleep 10 </dev/null >/dev/null 2>&1 &\nexit 23\n');
      }
      const host = spawnSync(process.execPath, ['-e', driver, runtime, JSON.stringify(options), identity, mode],
        { timeout: 5000, encoding: 'utf8' });
      assert.ok(fs.existsSync(identity), `${mode}: ${host.stderr || host.error || host.signal}`);
      const { group, present, caller } = JSON.parse(fs.readFileSync(identity, 'utf8'));
      assert.ok(Number.isSafeInteger(group) && group > 1);
      assert.equal(present, true);
      assert.notEqual(caller, group);
      if (mode === 'lingering') {
        assert.equal(host.status, 0, host.stderr);
      } else if (mode === 'normal') {
        assert.equal(host.status, 0, host.stderr);
        assert.equal(fs.readFileSync(started, 'utf8').trim(), 'fixture prompt');
      } else {
        assert.equal(host.signal, 'SIGKILL', host.stderr);
        const running = () => {
          try { process.kill(-group, 0); return true; }
          catch (error) { return error.code !== 'ESRCH'; }
        };
        for (let poll = 0; poll < 50 && running(); poll++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(running(), false);
        assert.equal(fs.existsSync(started), false);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const tamper of [null, 'missing', 'missing-start', 'missing-final', 'duplicate', 'duplicate-start', 'duplicate-final', 'reordered', 'foreign-turn', 'foreign-final', 'altered-final', 'divergent-cli', 'late-cli', 'altered-transcript']) {
  test('non-typed runtime completion carries original final: ' + (tamper || 'genuine'), async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-native-final-'));
    const home = path.join(root, 'codex-home');
    const session = '77777777-7777-4777-8777-777777777777';
    let completed;
    let restoreRead = () => {};
    try {
      const host = createCodexRuntimeHost({ scope: { ...SCOPE, worktree: root }, probe: probe(),
        controller: { assertOwner() {} }, recorder: () => true, env: { CODEX_HOME: home }, transcriptDir: null,
        spawn: () => {
          const file = writeSession(home, session);
          const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
          const at = records.findIndex(record => record.payload?.type === 'task_complete');
          if (tamper === 'missing') records.splice(at, 1);
          if (tamper === 'missing-start') records.splice(records.findIndex(record => record.payload?.type === 'task_started'), 1);
          if (tamper === 'missing-final') records.splice(records.findIndex(record => record.payload?.phase === 'final_answer'), 1);
          if (tamper === 'duplicate') records.push(records[at]);
          if (tamper === 'duplicate-start') records.push(records.find(record => record.payload?.type === 'task_started'));
          if (tamper === 'duplicate-final') records.push(records.find(record => record.payload?.phase === 'final_answer'));
          if (tamper === 'foreign-final') records.find(record => record.payload?.phase === 'final_answer')
            .payload.internal_chat_message_metadata_passthrough.turn_id = 'foreign';
          if (tamper === 'reordered') records.unshift(records.splice(at, 1)[0]);
          if (tamper === 'foreign-turn') records[at].payload.turn_id = 'foreign';
          if (tamper === 'altered-final') records.find(record => record.payload?.phase === 'final_answer').payload.content[0].text = 'altered';
          fs.writeFileSync(file, records.map(JSON.stringify).join('\n') + '\n');
          if (tamper === 'altered-transcript') {
            const originalRead = fs.readFileSync;
            let reads = 0;
            fs.readFileSync = function (target, ...args) {
              if (target === file && ++reads === 2) fs.appendFileSync(file, '\n');
              return originalRead.call(this, target, ...args);
            };
            restoreRead = () => { fs.readFileSync = originalRead; };
          }
          let output = stream(session);
          if (tamper === 'divergent-cli') output = output.replace('"text":"OK"', '"text":"other"');
          if (tamper === 'late-cli') {
            const cli = output.split('\n').filter(Boolean).map(JSON.parse);
            cli.push(cli.splice(2, 1)[0]);
            output = cli.map(JSON.stringify).join('\n') + '\n';
          }
          return childFor(output);
        },
      });
      const launch = () => host.launch({ model: 'gpt-6-luna', reasoning_effort: 'max', sandbox_mode: 'workspace-write' },
        { run_id: SCOPE.run_id, dispatch_id: 'native-final', prompt: 'Return OK.', onCompleted(value) { completed = value; } });
      if (tamper) {
        await assert.rejects(launch, error => /^RUNTIME_EVIDENCE_/.test(error.code));
        assert.equal(completed, undefined);
      } else {
        const result = await launch();
        assert.equal(completed.last_agent_message, 'OK');
        assert.equal(completed.session_id, result.session_id);
        assert.equal(completed.runtime_evidence.native_session_evidence.session_id, session);
      }
    } finally { restoreRead(); fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('focused runtime association cannot be minted from serialized contract markers', () => {
  const context = require('../../plugins/delivery-pipeline/scripts/codex-arch-review-context.cjs');
  assert.throws(() => context.authenticateFocusedLaunch({ prepared: {
    review_contract: context.FOCUSED_CONTRACT, ticket: 'T-49-20' } }, 'forged', {
    ticket: 'T-49-20', phase: 49, worktree: '/tmp', dispatch_id: 'forged' }), /private host custody/);
});

function grantFixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-codex-grant-')));
  const [root, runTempRoot, cache, extension] = ['worktree', 'run-temp', 'cache', 'extension'].map((name) => {
    fs.mkdirSync(path.join(base, name));
    return path.join(base, name);
  });
  return { base, root, runTempRoot, cache, extension, codeHome: path.join(base, 'codex-home') };
}

const fullGrant = (f) => ({ repo: 'owner/repo', cacheRead: [f.cache], cacheEnv: { npm_config_cache: f.cache },
  loopback: true, unixSockets: true });
const cacheGrant = (f) => ({ ...fullGrant(f), loopback: false, unixSockets: false });
const loopbackGrant = (f) => ({ ...fullGrant(f), cacheRead: [], cacheEnv: {}, unixSockets: false });
const probed = (kind, outcome = 'refused') => JSON.stringify({ probe: kind, outcome }) + '\n';
const effectiveSettings = () => ({ config: {
  default_permissions: 'shipyard-runtime',
  features: { network_proxy: { enabled: true } },
  permissions: { 'shipyard-runtime': { extends: ':workspace', filesystem: { glob_scan_max_depth: null }, network: null } },
} });
const denying = () => ({
  direct: () => probed('direct'), proxy: () => probed('proxy'), settings: () => effectiveSettings(),
});

function grantOptions(f, extra = {}) {
  return { scope: { ...SCOPE, worktree: f.root }, capabilities, transcriptDir: null, env: { CODEX_HOME: f.codeHome },
    platform: 'darwin', runTempRoot: f.runTempRoot, outboundChecks: denying(), writeWarning: () => {}, ...extra };
}

const recordingWarnings = () => {
  const lines = [];
  return { lines, writeWarning: (line) => { lines.push(line); } };
};
const layerOf = (source) => ({ name: source, version: 'sha256:0', config: {} });
const LOCAL_LAYERS = [layerOf({ type: 'sessionFlags' }), layerOf({ type: 'user', file: '/codex/config.toml' }),
  layerOf({ type: 'system', file: '/etc/codex/config.toml' })];
const cloudLayered = (name) => () => ({ ...effectiveSettings(),
  layers: [...LOCAL_LAYERS, layerOf({ type: 'enterpriseManaged', id: 'layer-1', name })] });

function recordingSpawn(f, calls, model = 'gpt-6-luna', effort = 'max') {
  return (executable, args, options) => {
    const session = crypto.randomUUID();
    const tmp = options.env.TMPDIR;
    calls.push({ args, options, runDirectories: fs.readdirSync(f.runTempRoot),
      mode: tmp && tmp.startsWith(f.runTempRoot) ? fs.statSync(tmp).mode & 0o777 : null });
    writeSession(f.codeHome, session, model, effort);
    return childFor(stream(session), 0, 24038);
  };
}

async function grantLaunch(f, sandboxGrant, extra = {}, sandbox = 'workspace-write') {
  const calls = [];
  const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, calls), ...extra }));
  const result = await launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max', sandbox_mode: sandbox,
    dispatch_id: 'grant-dispatch', sandboxGrant });
  return { result, calls, args: calls[0].args, env: calls[0].options.env };
}

const configValue = (args, key) => args.filter((value) => value.startsWith(key + '='));

async function withGrantFixture(action) {
  const f = grantFixture();
  try { await action(f); } finally { fs.rmSync(f.base, { recursive: true, force: true }); }
}

test('a full grant renders cache reads, loopback, both socket paths and a removed private run directory', () => withGrantFixture(async (f) => {
  const { result, calls, args, env } = await grantLaunch(f, fullGrant(f));
  const run = env.TMPDIR;
  assert.equal(path.dirname(run), f.runTempRoot);
  assert.ok(path.basename(run).length <= 16);
  assert.equal(calls[0].mode, 0o700);
  assert.deepEqual(calls[0].runDirectories, [path.basename(run)]);
  assert.deepEqual(fs.readdirSync(f.runTempRoot), []);
  assert.equal(env.npm_config_cache, f.cache);
  const [filesystem] = configValue(args, 'permissions.shipyard-runtime.filesystem');
  assert.ok(filesystem.endsWith(`,${JSON.stringify(run)}="write",${JSON.stringify(f.cache)}="read"}`));
  assert.deepEqual(configValue(args, 'permissions.shipyard-runtime.network'), ['permissions.shipyard-runtime.network='
    + `{enabled=true,allow_local_binding=true,unix_sockets={${JSON.stringify(f.root)}="allow",${JSON.stringify(run)}="allow"}}`]);
  assert.deepEqual(configValue(args, 'features.network_proxy.enabled'), ['features.network_proxy.enabled=true']);
  assert.ok(args.includes('--ignore-rules'));
  assert.ok(!args.some((value) => value.includes('domains')));
  assert.deepEqual(result.runtime_evidence.sandbox_evidence.write_paths, [run]);
  assert.deepEqual(result.runtime_evidence.sandbox_evidence.grant,
    { read_paths: [f.cache], socket_paths: [f.root, run], loopback: true });
}));

test('a cache-only grant adds read rules and the proxy feature, and no network table or run directory', () => withGrantFixture(async (f) => {
  const plain = await grantLaunch(f, undefined);
  const { args, env, calls } = await grantLaunch(f, cacheGrant(f));
  assert.deepEqual(configValue(args, 'permissions.shipyard-runtime.network'), []);
  assert.ok(configValue(args, 'permissions.shipyard-runtime.filesystem')[0].includes(`${JSON.stringify(f.cache)}="read"`));
  assert.ok(!configValue(args, 'permissions.shipyard-runtime.filesystem')[0].includes('="write"'));
  assert.ok(args.includes('features.network_proxy.enabled=true'));
  assert.equal(env.TMPDIR, plain.env.TMPDIR);
  assert.deepEqual(calls[0].runDirectories, []);
}));

test('a loopback-only grant has local binding and no unix socket, read rule, write rule or cache variable', () => withGrantFixture(async (f) => {
  const plain = await grantLaunch(f, undefined);
  const { args, env, calls } = await grantLaunch(f, loopbackGrant(f));
  assert.deepEqual(configValue(args, 'permissions.shipyard-runtime.network'),
    ['permissions.shipyard-runtime.network={enabled=true,allow_local_binding=true}']);
  assert.ok(args.includes('features.network_proxy.enabled=true'));
  assert.ok(!args.some((value) => value.includes('unix_sockets') || value.includes('="read"') || value.includes('="write"')));
  assert.equal(env.TMPDIR, plain.env.TMPDIR);
  assert.equal(env.npm_config_cache, plain.env.npm_config_cache);
  assert.deepEqual(calls[0].runDirectories, []);
}));

test('a launch without a grant, on Linux or read-only keeps the ordinary arguments, environment and evidence', () => withGrantFixture(async (f) => {
  let checked = 0;
  const outboundChecks = { direct: () => { checked++; }, proxy: () => { checked++; }, settings: () => { checked++; } };
  const warnings = recordingWarnings();
  const { writeWarning } = warnings;
  const plain = await grantLaunch(f, undefined, { outboundChecks, writeWarning });
  const sandbox = plain.result.runtime_evidence.sandbox_evidence;
  assert.deepEqual(Object.keys(sandbox), ['profile', 'base_profile', 'protected_paths']);
  const start = plain.args.indexOf('default_permissions="shipyard-runtime"') - 1;
  const expected = signerPermissionProfileArgs(sandbox.protected_paths, 'workspace-write');
  assert.deepEqual(plain.args.slice(start, start + expected.length), expected);
  assert.ok(!plain.args.some((value) => value.includes('network_proxy') || value.includes('.network=')));
  assert.ok(!plain.args.includes('--ignore-rules'));
  const linux = await grantLaunch(f, fullGrant(f), { outboundChecks, writeWarning, platform: 'linux' });
  assert.deepEqual(linux.args, plain.args);
  assert.deepEqual(linux.env, plain.env);
  assert.deepEqual(linux.result.runtime_evidence.sandbox_evidence, sandbox);
  const readOnly = await grantLaunch(f, fullGrant(f), { outboundChecks, writeWarning }, 'read-only');
  assert.equal(readOnly.env.TMPDIR, plain.env.TMPDIR);
  assert.deepEqual(Object.keys(readOnly.result.runtime_evidence.sandbox_evidence), ['profile', 'base_profile', 'protected_paths']);
  assert.deepEqual(warnings.lines, []);
  assert.equal(checked, 0);
  assert.deepEqual(fs.readdirSync(f.runTempRoot), []);
}));

test('the default run directory root is the resolved system temporary directory', () => withGrantFixture(async (f) => {
  const original = fs.mkdtempSync;
  const systemPrefix = path.join(fs.realpathSync('/tmp'), 'sy-');
  let redirected = 0;
  fs.mkdtempSync = (prefix, ...rest) => {
    if (prefix !== systemPrefix) return original.call(fs, prefix, ...rest);
    redirected++;
    return original.call(fs, path.join(f.runTempRoot, 'sy-'), ...rest);
  };
  try {
    const { env } = await grantLaunch(f, fullGrant(f), { runTempRoot: undefined });
    assert.equal(path.dirname(env.TMPDIR), f.runTempRoot);
    assert.equal(redirected, 2);
  } finally { fs.mkdtempSync = original; }
}));

test('outbound checks get the launch config arguments, directory and a new empty CODEX_HOME', () => withGrantFixture(async (f) => {
  const seen = [];
  const observe = (answer) => (request) => {
    seen.push({ ...request, homeEntries: fs.readdirSync(request.env.CODEX_HOME) });
    return answer();
  };
  const checks = denying();
  const { args, env } = await grantLaunch(f, fullGrant(f), { outboundChecks: {
    direct: observe(checks.direct), proxy: observe(checks.proxy), settings: observe(checks.settings) } });
  const configArgs = args.flatMap((value, index) => (value === '--config' ? [value, args[index + 1]] : []));
  assert.equal(seen.length, 3);
  for (const request of seen) {
    assert.deepEqual(request.configArgs, configArgs);
    assert.equal(request.cwd, f.root);
    assert.equal(request.executable, 'codex');
    assert.equal(request.env.TMPDIR, env.TMPDIR);
    assert.notEqual(request.env.CODEX_HOME, f.codeHome);
    assert.deepEqual(request.homeEntries, []);
    assert.ok(!fs.existsSync(request.env.CODEX_HOME));
  }
}));

const layered = (change) => () => { const value = effectiveSettings(); change(value.config); return value; };
const managed = (network) => () => ({ ...effectiveSettings(), requirements: { network } });
const OUTBOUND_REFUSALS = {
  'a managed requirement allows a domain': { settings: managed({ domains: { 'example.org': 'allow' } }) },
  'a managed requirement lists an allowed domain': { settings: managed({ allowedDomains: ['example.org'] }) },
  'a managed requirement sets a dangerous flag': { settings: managed({ dangerouslyAllowAllUnixSockets: true }) },
  'a managed requirement allows a unix socket': { settings: managed({ unixSockets: { '/var/run/docker.sock': 'allow' } }) },
  'a managed requirement lists a unix socket': { settings: managed({ allowUnixSockets: ['/var/run/docker.sock'] }) },
  'the managed requirements are unreadable': { settings: () => ({ ...effectiveSettings(), requirements: 'unknown' }) },
  'a direct connection succeeds': { direct: () => probed('direct', 'connected') },
  'a direct connection times out': { direct: () => probed('direct', 'timeout') },
  'the direct attempt throws': { direct: () => { throw new Error('codex sandbox exited 1'); } },
  'the direct attempt is unparsable': { direct: () => 'not json' },
  'the direct attempt reports the other probe': { direct: () => probed('proxy') },
  'a direct attempt reports no proxy': { direct: () => probed('direct', 'none') },
  'the proxy request succeeds': { proxy: () => probed('proxy', 'connected') },
  'the proxy request times out': { proxy: () => probed('proxy', 'timeout') },
  'the proxy attempt throws': { proxy: () => Promise.reject(new Error('timed out')) },
  'the proxy attempt is unparsable': { proxy: () => '' },
  'the settings read throws': { settings: () => { throw new Error('closed'); } },
  'the settings are unparsable': { settings: () => 'not settings' },
  'another layer allows a domain': { settings: layered((config) => {
    config.features.network_proxy.domains = { 'example.org': 'allow' }; }) },
  'a profile allows a wildcard domain': { settings: layered((config) => {
    config.permissions['shipyard-runtime'].network = { enabled: true, domains: { '*.example.org': 'allow' } }; }) },
  'an extended profile allows a domain': { settings: layered((config) => {
    config.permissions['shipyard-runtime'].extends = 'managed-base';
    config.permissions['managed-base'] = { extends: ':workspace', network: { domains: { 'example.org': 'allow' } } }; }) },
  'an extended profile is missing': { settings: layered((config) => {
    config.permissions['shipyard-runtime'].extends = 'missing-base'; }) },
  'the profile extends full access': { settings: layered((config) => {
    config.permissions['shipyard-runtime'].extends = ':danger-full-access'; }) },
  'a dangerous feature key is set': { settings: layered((config) => {
    config.features.network_proxy.dangerously_allow_non_loopback_proxy = true; }) },
  'a dangerous profile key is set': { settings: layered((config) => {
    config.permissions['shipyard-runtime'].network = { dangerously_allow_all_unix_sockets: true }; }) },
  'another layer allows a unix socket': { settings: layered((config) => {
    config.permissions['shipyard-runtime'].network = { unix_sockets: { '/var/run/docker.sock': 'allow' } }; }) },
  'the proxy feature is not enabled': { settings: layered((config) => { config.features.network_proxy = { enabled: false }; }) },
  'the proxy feature is absent': { settings: layered((config) => { config.features = {}; }) },
  'another default profile is effective': { settings: layered((config) => { config.default_permissions = 'other'; }) },
  'a cloud-managed config layer is visible': { settings: cloudLayered('Workspace policy') },
  'a disabled cloud-managed config layer is visible': { settings: () => ({ ...effectiveSettings(),
    layers: [{ ...layerOf({ type: 'enterpriseManaged', id: 'layer-1', name: 'Workspace policy' }), disabledReason: 'off' }] }) },
};

for (const [name, override] of Object.entries(OUTBOUND_REFUSALS)) {
  test('a granted launch is refused and never spawns when ' + name, () => withGrantFixture(async (f) => {
    const calls = [];
    const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, calls),
      outboundChecks: { ...denying(), ...override } }));
    let prepared = 0;
    await assert.rejects(launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max', sandbox_mode: 'workspace-write',
      dispatch_id: 'refused-grant', sandboxGrant: fullGrant(f), onBeforeProcessSpawn: () => { prepared++; } }),
    (error) => error.code === 'SANDBOX_OUTBOUND_UNVERIFIED' && /outbound access is not proven denied/.test(error.message)
      && isNativeSpawnFailure(error, { run_id: SCOPE.run_id, worktree: f.root }, 'refused-grant'));
    assert.equal(calls.length, 0);
    assert.equal(prepared, 0);
    assert.deepEqual(fs.readdirSync(f.runTempRoot), []);
  }));
}

async function cloudRefusal(f, layerName) {
  const calls = [];
  const warnings = recordingWarnings();
  const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, calls),
    outboundChecks: { ...denying(), settings: cloudLayered(layerName) }, writeWarning: warnings.writeWarning }));
  const error = await launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max', sandbox_mode: 'workspace-write',
    dispatch_id: 'cloud-grant', sandboxGrant: fullGrant(f) }).then(() => null, (failure) => failure);
  assert.equal(error?.code, 'SANDBOX_OUTBOUND_UNVERIFIED');
  assert.match(error.message, /cloud-managed \(enterpriseManaged\) Codex policy layer/);
  assert.equal(calls.length, 0);
  assert.deepEqual(warnings.lines, []);
  return error.message;
}

test('a cloud-layer refusal names the layer, cleaned and bounded', () => withGrantFixture(async (f) => {
  assert.match(await cloudRefusal(f, 'Workspace policy'), /"Workspace policy"/);
  const hostile = 'Org\u001b[31m\npolicy\u202e\u2028\u0085' + 'x'.repeat(500);
  const message = await cloudRefusal(f, hostile);
  assert.match(message, /"Org \[31m policy x+"/);
  assert.doesNotMatch(message, /[\p{C}\p{Zl}\p{Zp}]/u);
  assert.equal(/"([^"]*)"/.exec(message)[1].length, 80);
  for (const unnamed of ['', '\u0000\n', undefined, 7]) assert.doesNotMatch(await cloudRefusal(f, unnamed), /"/);
  assert.doesNotMatch(await cloudRefusal(f, 'a' + '\u{1F600}'.repeat(100)), /[\p{C}\p{Zl}\p{Zp}]/u);
  assert.match(await cloudRefusal(f, 'say "allowed"'), /: "say allowed"$/);
}));

test('a granted launch passes with only session, user and system layers', () => withGrantFixture(async (f) => {
  const settings = () => ({ ...effectiveSettings(), layers: LOCAL_LAYERS });
  const { calls } = await grantLaunch(f, fullGrant(f), { outboundChecks: { ...denying(), settings } });
  assert.equal(calls.length, 1);
}));

test('a passing granted launch warns once and records that a cloud policy is not detectable', () => withGrantFixture(async (f) => {
  for (const grant of [fullGrant(f), cacheGrant(f), loopbackGrant(f)]) {
    const warnings = recordingWarnings();
    let started;
    const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, []),
      writeWarning: warnings.writeWarning }));
    const result = await launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max', sandbox_mode: 'workspace-write',
      dispatch_id: 'warned-grant', sandboxGrant: grant, onSessionStarted: (value) => { started = value; } });
    assert.equal(warnings.lines.length, 1);
    assert.match(warnings.lines[0], /^shipyard: warning: a cloud-managed Codex policy cannot be detected[^\n]*\n$/);
    assert.equal(result.runtime_evidence.sandbox_evidence.cloud_policy, 'not-detectable');
    assert.deepStrictEqual(result.runtime_evidence.sandbox_evidence, started.runtime_launch.sandbox_evidence);
  }
}));

test('the runtime host passes its warning writer to the launcher', () => withGrantFixture(async (f) => {
  const warnings = recordingWarnings();
  const { receipt } = await hostReceipt(f, fullGrant(f), { writeWarning: warnings.writeWarning });
  assert.equal(warnings.lines.length, 1);
  assert.equal(receipt.runtime_evidence.sandbox_evidence.cloud_policy, 'not-detectable');
}));

test('the default warning writer is stderr', () => withGrantFixture(async (f) => {
  const original = process.stderr.write;
  const seen = [];
  process.stderr.write = function write(chunk, ...rest) {
    if (!String(chunk).startsWith('shipyard: warning: ')) return original.call(this, chunk, ...rest);
    seen.push(String(chunk));
    return true;
  };
  try {
    await grantLaunch(f, fullGrant(f), { writeWarning: undefined });
  } finally { process.stderr.write = original; }
  assert.equal(seen.length, 1);
}));

test('a warning writer that is not a function is refused', () => withGrantFixture(async (f) => {
  assert.throws(() => createCodexCliLauncher(grantOptions(f, { writeWarning: 'stderr' })),
    (error) => error.code === 'INVALID_INPUT');
}));

const socketGrant = (f) => ({ ...fullGrant(f), cacheRead: [], cacheEnv: {}, loopback: false });
const LOCAL_BINDING = {
  'the proxy feature': layered((config) => { config.features.network_proxy.allow_local_binding = true; }),
  'the launch profile': layered((config) => {
    config.permissions['shipyard-runtime'].network = { allow_local_binding: true }; }),
  'an extended profile': layered((config) => {
    config.permissions['shipyard-runtime'].extends = 'managed-base';
    config.permissions['managed-base'] = { extends: ':workspace', network: { allow_local_binding: true } }; }),
  'a managed requirement': managed({ allowLocalBinding: true }),
};

for (const [name, settings] of Object.entries(LOCAL_BINDING)) {
  test('a grant without loopback is refused when local binding comes from ' + name, () => withGrantFixture(async (f) => {
    for (const grant of [socketGrant(f), cacheGrant(f)]) {
      const calls = [];
      const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, calls),
        outboundChecks: { ...denying(), settings } }));
      await assert.rejects(launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max',
        sandbox_mode: 'workspace-write', dispatch_id: 'refused-binding', sandboxGrant: grant }),
      (error) => error.code === 'SANDBOX_OUTBOUND_UNVERIFIED' && /local binding/.test(error.message));
      assert.equal(calls.length, 0);
    }
    const granted = await grantLaunch(f, loopbackGrant(f), { outboundChecks: { ...denying(), settings } });
    assert.equal(granted.calls.length, 1);
  }));
}

test('a grant refuses automatic approval, which an ungranted launch keeps', () => withGrantFixture(async (f) => {
  for (const [extra, context] of [[{ approveForMe: true }, {}], [{}, { approve_for_me: true }]]) {
    const calls = [];
    const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, calls), ...extra }));
    const run = (sandboxGrant) => launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max',
      sandbox_mode: 'workspace-write', dispatch_id: 'approval-grant', sandboxGrant, ...context });
    await assert.rejects(run(fullGrant(f)),
      (error) => error.code === 'INVALID_INPUT' && /automatic approval/.test(error.message));
    assert.equal(calls.length, 0);
    assert.deepEqual(fs.readdirSync(f.runTempRoot), []);
    await run(undefined);
    assert.ok(calls[0].args.includes('--approve-for-me'));
  }
}));

test('managed requirements that allow nothing leave the grant in place', () => withGrantFixture(async (f) => {
  const settings = managed({ domains: { 'example.org': 'deny' }, allowedDomains: null, unixSockets: null,
    dangerouslyAllowAllUnixSockets: false, dangerouslyAllowNonLoopbackProxy: null, deniedDomains: ['example.org'] });
  const { args } = await grantLaunch(f, fullGrant(f), { outboundChecks: { ...denying(), settings } });
  assert.ok(args.includes('features.network_proxy.enabled=true'));
}));

test('a sandbox that exports no proxy still launches with its grant', () => withGrantFixture(async (f) => {
  const { args } = await grantLaunch(f, fullGrant(f), { outboundChecks: { ...denying(), proxy: () => probed('proxy', 'none') } });
  assert.ok(args.includes('features.network_proxy.enabled=true'));
}));

test('a grant read path inside a protected path is refused before any launch', () => withGrantFixture(async (f) => {
  await assert.rejects(grantLaunch(f, fullGrant(f), { additionalProtectedPaths: [f.cache] }),
    (error) => error.code === 'INVALID_INPUT' && /overlaps a protected signer path/.test(error.message));
  assert.deepEqual(fs.readdirSync(f.runTempRoot), []);
}));

const keptOutputDirectory = () => path.join(fs.realpathSync(os.homedir()), '.local', 'state', 'shipyard', 'verification-output');

test('a launch without caller paths denies the kept output directory, read-only or writing', () => withGrantFixture(async (f) => {
  const kept = keptOutputDirectory();
  for (const sandbox of ['read-only', 'workspace-write']) {
    const { result, args } = await grantLaunch(f, undefined, {}, sandbox);
    assert.ok(result.runtime_evidence.sandbox_evidence.protected_paths.includes(kept), sandbox + ' evidence');
    const [filesystem] = configValue(args, 'permissions.shipyard-runtime.filesystem');
    assert.ok(filesystem.includes(JSON.stringify(kept) + '="deny"'), sandbox + ' filesystem argument');
  }
}));

test('a caller that passes the kept output directory gets it listed once', () => withGrantFixture(async (f) => {
  const kept = keptOutputDirectory();
  const { result, args } = await grantLaunch(f, undefined, { additionalProtectedPaths: [kept] });
  assert.equal(result.runtime_evidence.sandbox_evidence.protected_paths.filter((entry) => entry === kept).length, 1);
  const [filesystem] = configValue(args, 'permissions.shipyard-runtime.filesystem');
  assert.equal(filesystem.split(JSON.stringify(kept) + '=').length - 1, 1);
}));

test('a grant that reads the kept output directory, an entry inside it or its parent is refused before any launch', () => withGrantFixture(async (f) => {
  const kept = keptOutputDirectory();
  for (const entry of [kept, path.join(kept, 'run'), path.dirname(kept)]) {
    const calls = [];
    const launch = createCodexCliLauncher(grantOptions(f, { spawn: recordingSpawn(f, calls) }));
    await assert.rejects(launch('run the scoped task', { model: 'gpt-6-luna', effort: 'max', sandbox_mode: 'workspace-write',
      dispatch_id: 'kept-output-grant', sandboxGrant: { ...cacheGrant(f), cacheRead: [entry] } }),
    (error) => error.code === 'INVALID_INPUT' && /overlaps a protected signer path/.test(error.message), entry);
    assert.equal(calls.length, 0);
  }
}));

async function hostReceipt(f, sandboxGrant, extra = {}) {
  const dispatchId = 'grant-receipt';
  const resolution = policy.resolveDispatch({ runtime: 'codex', role: 'executor', dispatch_id: dispatchId });
  const calls = [];
  const host = createCodexRuntimeHost(grantOptions(f, { probe: probe(), controller: { assertOwner() {} },
    recorder: () => true, taskDir: path.join(f.base, 'tasks'),
    spawn: recordingSpawn(f, calls, resolution.model, resolution.effort), ...extra }));
  const context = { run_id: SCOPE.run_id, prompt: 'run the scoped task', sandbox_mode: 'workspace-write', sandboxGrant };
  const receipt = await createCodexDispatchAdapter({ host }).launch(resolution, context);
  const applied = () => JSON.parse(JSON.stringify(receipt));
  const validate = (value, authority = host) => createCodexDispatchAdapter({ host: { ...authority, launch: () => value } })
    .launch(resolution, context);
  return { host, receipt, applied, validate, dispatchId, args: calls[0].args };
}

function alter(value, key, change) {
  const args = value.runtime_evidence.command.args;
  const index = args.findIndex((entry) => entry.startsWith(key + '='));
  args[index] = change(args[index]);
  return value;
}

const FILESYSTEM = 'permissions.shipyard-runtime.filesystem';
const NETWORK = 'permissions.shipyard-runtime.network';
const addRule = (entry, access) => (argument) => argument.slice(0, -1) + `,${JSON.stringify(entry)}="${access}"}`;

test('receipts from granted and write-extension launches verify against the host authorization', () => withGrantFixture(async (f) => {
  for (const [grant, extensions] of [[fullGrant(f)], [cacheGrant(f)], [loopbackGrant(f)],
    [undefined, { allowWrite: [f.extension] }], [fullGrant(f), { allowWrite: [f.extension] }]]) {
    const { receipt, applied, validate, host, dispatchId } = await hostReceipt(f, grant, { sandboxExtensions: extensions });
    assert.deepEqual(validate(applied()).runtime_evidence, receipt.runtime_evidence);
    const authorized = host.sandboxAuthorization(dispatchId);
    assert.equal(authorized.proxy, Boolean(grant));
    assert.equal(authorized.writePaths.includes(f.extension), Boolean(extensions));
    assert.ok(Object.keys({ ...host }).includes('sandboxAuthorization'));
    assert.equal(host.sandboxAuthorization('another-dispatch'), null);
  }
}));

test('a granted receipt is refused when altered, unauthorized or widened in both arguments and evidence', () => withGrantFixture(async (f) => {
  const { applied, validate, host } = await hostReceipt(f, fullGrant(f));
  const refused = (value, authority) => assert.throws(() => validate(value, authority), (error) => error.code === 'MISSING_RECEIPT');
  refused(alter(applied(), NETWORK, (argument) => argument.replace('allow_local_binding=true,', '')));
  refused(alter(applied(), FILESYSTEM, addRule('/private/extra', 'write')));
  const write = alter(applied(), FILESYSTEM, addRule('/private/extra', 'write'));
  write.runtime_evidence.sandbox_evidence.write_paths.push('/private/extra');
  refused(write);
  const read = alter(applied(), FILESYSTEM, addRule('/private/extra', 'read'));
  read.runtime_evidence.sandbox_evidence.grant.read_paths.push('/private/extra');
  refused(read);
  const socket = alter(applied(), NETWORK, (argument) => argument.replace('unix_sockets={', 'unix_sockets={"/private/extra"="allow",'));
  socket.runtime_evidence.sandbox_evidence.grant.socket_paths.unshift('/private/extra');
  refused(socket);
  const stripped = applied();
  delete stripped.runtime_evidence.sandbox_evidence.grant;
  refused(stripped);
  const unproxied = applied();
  unproxied.runtime_evidence.command.args.splice(
    unproxied.runtime_evidence.command.args.indexOf('features.network_proxy.enabled=true') - 1, 2);
  refused(unproxied);
  const ruled = applied();
  ruled.runtime_evidence.command.args.splice(ruled.runtime_evidence.command.args.indexOf('--ignore-rules'), 1);
  refused(ruled);
  refused(applied(), { ...host, sandboxAuthorization: undefined });
}));

test('network arguments are refused for an ungranted or cache-only launch', () => withGrantFixture(async (f) => {
  for (const grant of [undefined, cacheGrant(f)]) {
    const { applied, validate } = await hostReceipt(f, grant);
    const value = applied();
    value.runtime_evidence.command.args.push('--config', NETWORK + '={enabled=true,allow_local_binding=true}');
    assert.throws(() => validate(value), (error) => error.code === 'MISSING_RECEIPT');
    const claimed = applied();
    claimed.runtime_evidence.sandbox_evidence.grant = { read_paths: [], socket_paths: [], loopback: true };
    assert.throws(() => validate(claimed), (error) => error.code === 'MISSING_RECEIPT');
  }
}));

function fakeChild(respond) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.written = [];
  child.killed = 0;
  child.kill = () => { child.killed++; };
  child.stdin = { write(value) { child.written.push(JSON.parse(value)); respond?.(child, JSON.parse(value)); }, end() {} };
  return child;
}

test('the default connection check runs codex sandbox with the launch profile and reads its output', async () => {
  const calls = [];
  const request = { executable: 'codex', configArgs: ['--config', 'a="b"'], cwd: '/work', env: { CODEX_HOME: '/empty' },
    spawn: (executable, args, options) => {
      const child = fakeChild();
      calls.push({ executable, args, options, child });
      process.nextTick(() => { child.stdout.emit('data', Buffer.from(probed('direct'))); child.emit('close', 0); });
      return child;
    } };
  assert.equal(await outboundChecks.direct(request), probed('direct'));
  const [{ args, options, child }] = calls;
  assert.deepEqual(args.slice(0, -3), ['sandbox', '--config', 'a="b"', '--permission-profile', 'shipyard-runtime',
    '--include-managed-config', '--cd', '/work', process.execPath]);
  assert.equal(args.at(-3), '-e');
  assert.equal(args.at(-1), 'direct');
  assert.equal(options.cwd, '/work');
  assert.deepEqual(options.env, { CODEX_HOME: '/empty' });
  assert.equal(child.killed, 1);
  const failing = { ...request, spawn: () => {
    const child = fakeChild();
    process.nextTick(() => child.emit('close', 1));
    return child;
  } };
  await assert.rejects(outboundChecks.proxy(failing), /exited 1/);
});

test('the default settings read asks codex app-server for the effective config of the launch', async () => {
  let child;
  let requirementsReply = '{"id":3,"result":{"requirements":null}}\n';
  const answer = (target, message) => process.nextTick(() => {
    if (message.method === 'initialize') target.stdout.emit('data', Buffer.from('{"id":1,"result":{}}\n'));
    if (message.method === 'config/read') target.stdout.emit('data', Buffer.from('{"method":"note"}\n{"id":2,"result":{"config":{}}}\n'));
    if (message.method === 'configRequirements/read') target.stdout.emit('data', Buffer.from(requirementsReply));
  });
  const request = { executable: 'codex', configArgs: ['--config', 'a="b"'], cwd: '/work', env: {},
    spawn: (_executable, args) => { child = fakeChild(answer); child.args = args; return child; } };
  assert.deepEqual(await outboundChecks.settings(request), { config: {}, requirements: null });
  assert.deepEqual(child.args, ['app-server', '--config', 'a="b"']);
  assert.deepEqual(child.written.map((message) => message.method),
    ['initialize', 'initialized', 'config/read', 'configRequirements/read']);
  assert.deepEqual(child.written[0].params.capabilities, { experimentalApi: true });
  assert.deepEqual(child.written[2].params, { includeLayers: true, cwd: '/work' });
  assert.equal(child.killed, 1);
  for (const [reply, expected] of [['{"id":3,"error":{}}\n', /refused/], ['{"id":3,"result":{}}\n', /no managed requirements/]]) {
    requirementsReply = reply;
    await assert.rejects(outboundChecks.settings(request), expected);
  }
  for (const [output, expected] of [['{"id":1,"error":{}}\n', /refused/], ['noise\n', /unreadable/], [null, /closed before/]]) {
    await assert.rejects(outboundChecks.settings({ ...request, spawn: () => {
      const target = fakeChild();
      process.nextTick(() => (output ? target.stdout.emit('data', Buffer.from(output)) : target.emit('close', 0)));
      return target;
    } }), expected);
  }
});

async function probeSource() {
  let source;
  await outboundChecks.direct({ executable: 'codex', configArgs: [], cwd: '/work', env: {}, spawn: (_executable, args) => {
    source = args.at(-2);
    const child = fakeChild();
    process.nextTick(() => child.emit('close', 0));
    return child;
  } });
  return source;
}

function runProbe(source, kind, env, behave) {
  const dialled = [];
  return new Promise((resolve) => {
    const net = { connect: ({ host, port }) => {
      const socket = new EventEmitter();
      socket.destroy = () => {};
      socket.write = (data) => behave.reply?.(socket, data);
      dialled.push(`${host}:${port}`);
      process.nextTick(() => (behave.error ? socket.emit('error', { code: behave.error }) : socket.emit('connect')));
      return socket;
    } };
    vm.runInNewContext(source, { require: () => net, Buffer, URL, setTimeout, clearTimeout,
      process: { argv: ['node', kind], env, stdout: { write: (line) => resolve({ ...JSON.parse(line), dialled }) } } });
  });
}

test('the sandboxed probe counts only an explicit denial or proxy refusal', async () => {
  const source = await probeSource();
  const answer = (text) => ({ reply: (socket) => process.nextTick(() => socket.emit('data', Buffer.from(text))) });
  const direct = async (behave) => (await runProbe(source, 'direct', {}, behave)).outcome;
  assert.equal(await direct({ error: 'EPERM' }), 'refused');
  assert.equal(await direct({ error: 'EACCES' }), 'refused');
  assert.equal(await direct({ error: 'ENETUNREACH' }), 'error');
  assert.equal(await direct({}), 'connected');
  const env = { HTTP_PROXY: 'http://127.0.0.1:4001', https_proxy: '127.0.0.1:4001', NO_PROXY: 'localhost',
    ELECTRON_GET_USE_PROXY: 'true', npm_config_noproxy: 'http://ignored' };
  const proxied = (behave, values = env) => runProbe(source, 'proxy', values, behave);
  const refusal = await proxied(answer('HTTP/1.1 403 Forbidden\r\n\r\n'));
  assert.equal(refusal.outcome, 'refused');
  assert.deepEqual(refusal.dialled, ['127.0.0.1:4001', '127.0.0.1:4001']);
  assert.equal((await proxied(answer('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'))).outcome, 'refused');
  assert.equal((await proxied(answer('HTTP/1.1 200 OK\r\n\r\n'))).outcome, 'connected');
  assert.equal((await proxied(answer('HTTP/1.1 502 Bad Gateway\r\n\r\n'))).outcome, 'error');
  assert.equal((await proxied({ error: 'EPERM' })).outcome, 'refused');
  assert.equal((await proxied({ error: 'ECONNREFUSED' })).outcome, 'error');
  assert.equal((await proxied({}, { NO_PROXY: 'localhost' })).outcome, 'none');
  assert.equal((await proxied({}, { ALL_PROXY: 'https://127.0.0.1:4002' })).outcome, 'error');
  const socks = (code) => {
    let writes = 0;
    return { reply: (socket) => process.nextTick(() => socket.emit('data',
      Buffer.from(++writes === 1 ? [5, 0] : [5, code, 0, 1, 0, 0, 0, 0, 0, 0]))) };
  };
  const socksEnv = { ALL_PROXY: 'socks5h://127.0.0.1:4003' };
  assert.equal((await proxied(socks(2), socksEnv)).outcome, 'refused');
  assert.equal((await proxied(socks(0), socksEnv)).outcome, 'connected');
  assert.equal((await proxied(socks(1), socksEnv)).outcome, 'error');
});

async function codeReviewRuntimeFixture(action, critical = false) {
  await Promise.all(originalRuntimeCases);
  const helper = require('./helpers/codex-arch-review-fixtures.cjs');
  const code = require('../../plugins/delivery-pipeline/scripts/codex-code-review-context.cjs');
  const target = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
  const f = helper.fixture();
  const storage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-runtime-')));
  const originalHome = os.homedir;
  os.homedir = () => storage;
  try {
    const graphDir = path.join(f.root, '.planning/graph');
    const graph = JSON.parse(fs.readFileSync(path.join(graphDir, 'tickets.json')));
    const row = Object.values(graph.tickets)[0]; row.epic = 'epic/38-code-runtime'; row.human_checkpoint = critical ? 'merge' : false;
    helper.write(f.root, '.planning/graph/tickets.json', JSON.stringify(graph));
    helper.git(f.root, ['add', '.']); helper.git(f.root, ['commit', '-m', 'code review runtime phase']);
    helper.git(f.root, ['switch', '-c', row.epic]);
    Object.assign(f.pr, { headRefName: row.epic, headRefOid: helper.git(f.root, ['rev-parse', 'HEAD']) });
    const scope = { run_id: 'code-runtime', phase: 38, worktree: f.root, runtime: 'codex', provider: 'openai',
      ticket: target.phaseBinding({ graph, state: JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'))),
        phase: 38, repository: target.repositoryIdentity(f.root), pr: f.pr.number,
        head: f.pr.headRefOid, base: f.pr.baseRefOid, branch: row.epic }).subject };
    const value = code.prepare(scope, { role: 'code-review', context: {}, signals: {} },
      { graphDir, storageRoot: storage, refreshGit: false, getPullRequest: () => f.pr, inflightDispatchId: 'code-runtime-dispatch' });
    const selected = policy.resolveDispatch({ runtime: 'codex', role: 'code-review', signals: value.launch.signals });
    const content = staticContent(selected).replace('shipyard-policy-role = "research"', 'shipyard-policy-role = "code-review"')
      .replace('shipyard-inv-research', 'shipyard-code-review');
    const agentDir = path.join(storage, 'agents'); fs.mkdirSync(agentDir);
    fs.writeFileSync(path.join(agentDir, selected.agent_file), content);
    const digest = crypto.createHash('sha256').update(content).digest('hex');
    const agentManifest = path.join(agentDir, '.shipyard-manifest.json');
    fs.writeFileSync(agentManifest, JSON.stringify({ agent_files: [selected.agent_file], agent_digests: { [selected.agent_file]: digest } }));
    code.admitInstalledLaunch(value, { agentDir, agentFile: selected.agent_file, agentManifest, capabilities });
    const selection = { model: selected.model, effort: selected.effort, sandbox_mode: 'read-only', agent_file: selected.agent_file,
      agent_file_content: content, agent_file_digest: digest };
    const context = { dispatch_id: value.launch.dispatch_id, prompt: code.admittedPrompt(value), review_prepared: value };
    await action({ f, storage, scope, code, value, selection, context });
  } finally {
    os.homedir = originalHome;
    fs.rmSync(f.root, { recursive: true, force: true }); fs.rmSync(storage, { recursive: true, force: true });
  }
}

for (const mutation of ['prompt', 'ticket', 'phase', 'worktree', 'dispatch', 'agent', 'look-alike', 'cross-role', 'focused-key', 'file-input'])
test('code review runtime refuses foreign private custody: ' + mutation, () => codeReviewRuntimeFixture(async f => {
  let launches = 0;
  const scope = { ...f.scope }, context = { ...f.context }, selection = { ...f.selection };
  if (mutation === 'prompt') context.prompt += 'changed';
  if (mutation === 'ticket') scope.ticket += 'changed';
  if (mutation === 'phase') scope.phase++;
  if (mutation === 'worktree') {
    scope.worktree = path.join(f.storage, 'foreign-worktree');
    require('./helpers/codex-arch-review-fixtures.cjs').git(f.f.root, ['worktree', 'add', '--detach', scope.worktree, 'HEAD']);
  }
  if (mutation === 'dispatch') context.dispatch_id += 'changed';
  if (mutation === 'agent') selection.agent_file_digest = 'a'.repeat(64);
  if (mutation === 'look-alike') context.review_prepared = { ...f.value };
  if (mutation === 'cross-role') selection.agent_file = 'shipyard-arch-review.toml';
  if (mutation === 'focused-key') context.focused_prepared = {};
  if (mutation === 'file-input') context.input_transport = 'host-files';
  const host = createCodexRuntimeHost({ scope, capabilities, probe: probe(),
    env: { CODEX_HOME: path.join(f.storage, 'home') }, recorderDir: path.join(f.storage, 'receipts'),
    transcriptDir: path.join(f.storage, 'transcripts'), spawn() { launches++; throw new Error('unexpected spawn'); } });
  await assert.rejects(host.launchStatic(selection, context), error => mutation === 'worktree'
    ? error.code === 'STALE_CONTEXT' && /launch association differs/.test(error.message)
    : mutation === 'file-input' ? error.code === 'INVALID_INPUT' && /file input transport is no longer supported/.test(error.message)
    : error.message !== 'unexpected spawn');
  assert.equal(launches, 0);
  assert.equal(host.recorder.getVerifiedRecord(context.dispatch_id), null);
}));

for (const critical of [false, true])
test('code review runtime requires private custody: ' + JSON.stringify({ critical }), () => codeReviewRuntimeFixture(async f => {
  let launches = 0;
  const context = { ...f.context };
  delete context.review_prepared;
  const host = createCodexRuntimeHost({ scope: f.scope, capabilities, probe: probe(),
    env: { CODEX_HOME: path.join(f.storage, 'home') }, recorderDir: path.join(f.storage, 'receipts'),
    transcriptDir: path.join(f.storage, 'transcripts'), spawn() { launches++; throw new Error('unexpected spawn'); } });
  await assert.rejects(host.launchStatic(f.selection, context), error => error.code === 'CODE_REVIEW_CONTEXT_REQUIRED');
  assert.equal(launches, 0);
  assert.equal(host.recorder.getVerifiedRecord(context.dispatch_id), null);
}, critical));

for (const critical of [false, true])
test('code review runtime records private custody and a read-only profile with no write rule: ' + JSON.stringify({ critical }), () => codeReviewRuntimeFixture(async f => {
  const helper = require('./helpers/codex-arch-review-fixtures.cjs');
  const session = crypto.randomUUID(), home = path.join(f.storage, 'home');
  const binding = f.code.authenticateLaunch(f.value, f.context.prompt, { ...f.scope, dispatch_id: f.context.dispatch_id });
  const text = JSON.stringify({ ...binding, ticket_set: f.value.prepared.binding.ticketSet, findings: [], dispositions: [],
    summary: 'Complete review', review_completeness: 'complete', limitations: [], unresolved_sources: [], evidence_markdown: 'Evidence' });
  const native = helper.focusedNativeSession({ session, worktree: f.scope.worktree, model: f.selection.model,
    effort: f.selection.effort, text, prompt: f.context.prompt });
  const now = new Date();
  const nativeDir = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(nativeDir, { recursive: true }); fs.writeFileSync(path.join(nativeDir, session + '.jsonl'), native);
  const output = transformJsonl(captured(EXEC_FIXTURE, { '<SESSION-1>': session }), record => {
    if (record.item?.type === 'agent_message') record.item.text = text;
    return record;
  });
  const calls = [];
  const host = createCodexRuntimeHost({ scope: f.scope, capabilities, probe: probe(), env: { CODEX_HOME: home },
    recorderDir: path.join(f.storage, 'receipts'), transcriptDir: path.join(f.storage, 'transcripts'),
    spawn(_executable, args) { calls.push(args); return childFor(output); } });
  const result = await host.launchStatic(f.selection, f.context);
  assert.equal(calls.length, 1);
  assert.equal(f.selection.agent_file, critical ? 'shipyard-code-review-critical.toml' : 'shipyard-code-review.toml');
  const sandbox = result.runtime_evidence.sandbox_evidence;
  const filesystem = calls[0].find(value => value.startsWith('permissions.shipyard-runtime.filesystem='));
  assert.ok(calls[0].includes('default_permissions="shipyard-runtime"'));
  assert.ok(calls[0].includes('permissions.shipyard-runtime.extends=":read-only"'));
  assert.equal(sandbox.base_profile, ':read-only');
  assert.equal(sandbox.evidence_write_path, undefined);
  assert.ok(sandbox.protected_paths.includes(path.join(f.storage, '.gnupg')));
  assert.ok(sandbox.protected_paths.includes(path.join(f.storage, '.ssh')));
  assert.equal(filesystem, 'permissions.shipyard-runtime.filesystem={'
    + sandbox.protected_paths.map(entry => JSON.stringify(entry) + '="deny"').join(',') + '}');
  assert.deepEqual(result.runtime_evidence.code_review, binding);
  assert.equal(result.runtime_evidence.focused_review, undefined);
  assert.equal(result.runtime_evidence.input_transport, undefined);
}, critical));



done();
