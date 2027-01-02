'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const {
  EFFORTS,
  createClaudeCliLauncher,
  createClaudeRuntimeHost,
  launchSummary,
  observedSelection,
  parseClaudeStream,
  probeClaudeRuntime,
} = require('../../plugins/delivery-pipeline/scripts/claude-runtime-host.cjs');
const { CLAUDE_MODEL_ALIASES } = require('../../plugins/delivery-pipeline/scripts/runtime-adapters.cjs');
const { claudeSchemaFor } = require('../../scripts/capture-boundary-fixtures.cjs');
const { capture: captureSessionStart } = require('../../plugins/delivery-pipeline/scripts/claude-agent-start-hook.cjs');

const SESSION = '11111111-1111-4111-8111-111111111111';
const ROOT = path.resolve(__dirname, '..', '..');
const EXECUTOR_STREAM = 'tests/fixtures/captured/claude-stream-executor.jsonl';
const RESEARCH_STREAM = 'tests/fixtures/captured/claude-stream-research.jsonl';
const TRANSCRIPT = [
  { type: 'attachment', sessionId: SESSION, model: 'claude-opus-5', effort: 'high' },
  { type: 'assistant', sessionId: SESSION, entrypoint: 'sdk-ts', message: { role: 'assistant', model: 'claude-haiku-4-5-20251001' } },
  { type: 'assistant', sessionId: '22222222-2222-4222-8222-222222222222', effort: 'high', message: { role: 'assistant', model: 'claude-opus-5-6' } },
  { type: 'assistant', sessionId: SESSION, effort: 'low', agentSetting: 'gsd-plan-checker', message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'redacted' }] } },
  { type: 'assistant', sessionId: SESSION, effort: 'low', agentSetting: 'gsd-plan-checker', message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pwd' } }] } },
];
const SCOPE = {
  run_id: 'run-38-02',
  ticket: 'T-38-02',
  phase: 38,
  worktree: '/tmp/shipyard-t3802',
  runtime: 'claude',
  provider: 'anthropic',
};

function capturedLines(rel) {
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((line) => line.trim());
  assert.ok(JSON.parse(lines[0]).shipyard_fixture, `${rel} must start with a provenance line`);
  return lines.slice(1);
}

function capturedSession(rel) {
  return JSON.parse(capturedLines(rel)[0]).session_id;
}

function replayLines(rel, session = SESSION, transform = (record) => record) {
  const placeholder = capturedSession(rel);
  return capturedLines(rel).map((line) => {
    const record = transform(JSON.parse(line.split(placeholder).join(session)));
    return `${JSON.stringify(record)}\n`;
  });
}

function childFor(rel = EXECUTOR_STREAM, code = 0, transform = undefined) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {}, end() {} };
  child.pid = 24038;
  const lines = rel ? replayLines(rel, SESSION, transform) : [];
  process.nextTick(() => {
    for (const line of lines) child.stdout.emit('data', Buffer.from(line));
    child.emit('close', code, null);
  });
  return child;
}

function withoutStructuredOutput(record) {
  if (!Object.hasOwn(record, 'structured_output')) return record;
  const { structured_output: _dropped, ...rest } = record;
  return rest;
}

function fixtureRecords() {
  return TRANSCRIPT.map((record) => ({ ...record }));
}

function typedFixtureRecords(role) {
  return [
    ...fixtureRecords().map((record) => {
      if (record.type !== 'assistant') return record;
      const { agentSetting, ...rest } = record;
      return rest;
    }),
    { type: 'agent-setting', sessionId: SESSION, agentSetting: role },
  ];
}

function writeSession(root, records, session = SESSION, project = 'project-a') {
  const directory = path.join(root, project);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${session}.jsonl`);
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return file;
}

function captureConfiguredSessionStart(args, transcriptPath, agentType) {
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const worktree = settings.sandbox.filesystem.allowWrite[0];
  const hook = settings.hooks.SessionStart[0].hooks[0];
  const hookArgs = hook.args;
  const value = (name) => hookArgs[hookArgs.indexOf(name) + 1];
  captureSessionStart({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: value('--expected-session'),
    transcript_path: transcriptPath,
    ...(agentType ? { agent_type: agentType } : {}),
    cwd: worktree,
  }, {
    evidenceFile: value('--evidence-file'),
    expectedSession: value('--expected-session'),
    ...(hookArgs.includes('--expected-agent') ? { expectedAgent: value('--expected-agent') } : {}),
  });
}

function probe() {
  return {
    schema: 'shipyard.claude-runtime-probe.v1',
    version: 1,
    status: 'available',
    executable: 'claude',
    runtime_version: '2.1.280',
    capabilities: {
      supportedModels: Object.values(CLAUDE_MODEL_ALIASES),
      supportedEfforts: EFFORTS,
      observedModel: true,
      observedEffort: true,
      assistantTranscriptEvidence: true,
      restrictedTools: true,
      sandboxedBash: true,
    },
  };
}

suite('claude-runtime-host — exact-session selection and scoped launch');

test('stream identifies the process session but does not establish model or effort', () => {
  const parsed = parseClaudeStream(capturedLines(EXECUTOR_STREAM).join('\n'));
  assert.equal(parsed.session_id, capturedSession(EXECUTOR_STREAM));
  assert.match(parsed.session_id, /^<SESSION-\d+>$/);
  assert.equal(parsed.assistant_count, 2);
  assert.equal(parsed.usage_count, 3);
  assert.deepEqual(parsed.efforts, []);
});

test('a second session identity in the stream is refused', () => {
  const foreign = JSON.stringify({ type: 'system', session_id: 'foreign' });
  assert.throws(() => parseClaudeStream([...capturedLines(EXECUTOR_STREAM), foreign].join('\n')),
    (error) => error.code === 'RUNTIME_EVIDENCE_INVALID' && /conflicting session identities/.test(error.message));
});

test('the captured result record carries the schema-bound structured_output', () => {
  for (const rel of [EXECUTOR_STREAM, RESEARCH_STREAM]) {
    const parsed = parseClaudeStream(capturedLines(rel).join('\n'));
    assert.equal(parsed.result.type, 'result');
    assert.equal(typeof parsed.result.structured_output, 'object');
    assert.deepEqual(JSON.parse(parsed.result.result), parsed.result.structured_output);
  }
});

test('only matching assistant transcript records establish Opus 5.5 and effort', () => {
  const selected = observedSelection(fixtureRecords(), SESSION, 'claude-opus-5-6', 'low');
  assert.deepEqual(selected, {
    model: 'claude-opus-5-6',
    effort: 'low',
    assistant_records: 2,
  });
});

test('the rolling Fable alias accepts the pinned hyphenated model ID', () => {
  assert.deepEqual(observedSelection([
    { type: 'assistant', sessionId: SESSION, effort: 'high', message: { model: 'claude-fable-5-1' } },
  ], SESSION, 'fable', 'high'), {
    model: 'claude-fable-5-1',
    effort: 'high',
    assistant_records: 1,
  });
});

test('rolling aliases require a concrete model ID in the session transcript', () => {
  assert.throws(
    () => observedSelection([
      { type: 'assistant', sessionId: SESSION, effort: 'high', message: { model: 'sonnet' } },
    ], SESSION, 'sonnet', 'high'),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH',
  );
});

test('model and effort from separate incomplete records cannot be combined', () => {
  assert.throws(
    () => observedSelection([
      { type: 'assistant', sessionId: SESSION, message: { model: 'claude-opus-5-6' } },
      { type: 'assistant', sessionId: SESSION, effort: 'low', message: { role: 'assistant' } },
    ], SESSION, 'claude-opus-5-6', 'low'),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISSING',
  );
});

test('does not accept an older Opus ID from an assistant record', () => {
  const records = fixtureRecords();
  records.push({
    type: 'assistant',
    sessionId: SESSION,
    effort: 'low',
    message: { role: 'assistant', model: 'claude-opus-5' },
  });
  assert.throws(
    () => observedSelection(records, SESSION, 'claude-opus-5-6', 'low'),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH',
  );
});

test('executor sandbox extensions widen writes and network only for writable launches', async () => {
  for (const readOnly of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-runtime-'));
    const projects = path.join(root, 'claude', 'projects');
    const transcript = writeSession(projects, fixtureRecords());
    const calls = [];
    try {
      const launch = createClaudeCliLauncher({
        scope: { ...SCOPE, worktree: root },
        transcriptDir: path.join(root, 'stream-transcripts'),
        transcriptPollMs: 5,
        uuid: () => SESSION,
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude'), ANTHROPIC_API_KEY: 'test-key' },
        sandboxExtensions: { allowWrite: ['/opt/shipyard-cache'], allowedDomains: ['registry.npmjs.org'] },
        spawn: (executable, args, options) => {
          calls.push({ executable, args, options });
          captureConfiguredSessionStart(args, transcript);
          return childFor();
        },
        runtime_version: '2.1.280',
      });
      await launch('run the scoped task', { model: 'claude-opus-5-6', effort: 'low', ...(readOnly ? { readOnly } : {}) });
      const args = calls[0].args;
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.deepEqual(settings.sandbox.filesystem.allowWrite, readOnly ? [root] : [root, '/opt/shipyard-cache']);
      if (readOnly) assert.equal(settings.sandbox.network, undefined);
      else assert.deepEqual(settings.sandbox.network, { allowedDomains: ['registry.npmjs.org'] });
      assert.ok(settings.sandbox.filesystem.denyWrite.length >= 2);
      const keptOutput = path.join(fs.realpathSync(os.homedir()), '.local', 'state', 'shipyard', 'verification-output');
      const keptOutputGlob = `//${keptOutput.split(path.sep).filter(Boolean).join('/')}/**`;
      for (const tool of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) {
        assert.ok(settings.permissions.deny.includes(`${tool}(${keptOutputGlob})`), `${tool} is denied under the kept output directory`);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  assert.throws(() => createClaudeCliLauncher({ scope: SCOPE, sandboxExtensions: { allowWrite: ['relative/path'] } }),
    (error) => error.code === 'INVALID_INPUT');
  assert.throws(() => createClaudeCliLauncher({ scope: SCOPE, sandboxExtensions: { allowedDomains: [7] } }),
    (error) => error.code === 'INVALID_INPUT');
});

test('native launcher ignores conflicting stdout model and effort and records transcript proof', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-runtime-'));
  const projects = path.join(root, 'claude', 'projects');
  const transcript = writeSession(projects, fixtureRecords());
  const calls = [];
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: path.join(root, 'stream-transcripts'),
      transcriptPollMs: 5,
      uuid: () => SESSION,
      env: {
        CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
        ANTHROPIC_API_KEY: 'test-key',
        ANTHROPIC_BASE_URL: 'https://provider.invalid',
        OPENAI_API_KEY: 'test-openai-key',
        CODEX_API_KEY: 'test-codex-key',
        GITHUB_TOKEN: 'test-token',
        CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token',
        SHIPYARD_ROLE_CHILD: '0',
      },
      spawn: (executable, args, options) => {
        calls.push({ executable, args, options });
        captureConfiguredSessionStart(args, transcript);
        return childFor();
      },
      runtime_version: '2.1.280',
    });
    const result = await launch('run the scoped task', { model: 'claude-opus-5-6', effort: 'low' });
    const args = calls[0].args;
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].executable, 'claude');
    assert.equal(calls[0].options.cwd, root);
    assert.ok(args.includes('--restricted'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
    assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-6');
    assert.equal(args[args.indexOf('--effort') + 1], 'low');
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'Bash,Read,Edit,Write,Glob,Grep');
    assert.equal(args[args.indexOf('--tools') + 1], 'Bash,Read,Edit,Write,Glob,Grep');
    assert.equal(settings.sandbox.enabled, true);
    assert.equal(settings.sandbox.failIfUnavailable, true);
    assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
    assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
    const evidenceFile = settings.hooks.SessionStart[0].hooks[0].args[2];
    const evidenceGlob = `//${path.dirname(evidenceFile).split(path.sep).filter(Boolean).join('/')}/**`;
    for (const tool of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) {
      assert.ok(settings.permissions.deny.includes(`${tool}(${evidenceGlob})`));
    }
    const publications = path.join(fs.realpathSync(os.homedir()), '.local/state/shipyard/code-review-publications');
    const publicationsGlob = `//${publications.split(path.sep).filter(Boolean).join('/')}/**`;
    assert.ok(settings.sandbox.filesystem.denyWrite.includes(publications));
    const keptOutput = path.join(fs.realpathSync(os.homedir()), '.local', 'state', 'shipyard', 'verification-output');
    assert.ok(settings.sandbox.filesystem.denyRead.includes(keptOutput));
    assert.ok(settings.sandbox.filesystem.denyWrite.includes(keptOutput));
    assert.ok(!settings.sandbox.filesystem.denyRead.includes(publications), 'a child may read the extension records, since gate verification reads them');
    for (const tool of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) assert.equal(settings.permissions.deny.includes(`${tool}(${publicationsGlob})`), ['Edit', 'Write'].includes(tool));
    assert.deepEqual(settings.sandbox.filesystem.allowWrite[0], root);
    assert.equal(settings.sandbox.filesystem.allowWrite.length, 1);
    assert.ok(settings.sandbox.credentials.envVars.some((item) => item.name === 'GITHUB_TOKEN' && item.mode === 'deny'));
    assert.ok(settings.sandbox.credentials.envVars.some((item) => item.name === 'CLAUDE_CODE_OAUTH_TOKEN' && item.mode === 'deny'));
    assert.equal(calls[0].options.env.CLAUDE_CONFIG_DIR, path.join(root, 'claude'));
    assert.equal(calls[0].options.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
    assert.equal(calls[0].options.env.SHIPYARD_ROLE_CHILD, '1');
    assert.equal(calls[0].options.env.ANTHROPIC_API_KEY, 'test-key');
    assert.equal(calls[0].options.env.ANTHROPIC_BASE_URL, 'https://provider.invalid');
    assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
    assert.equal(calls[0].options.env.CODEX_API_KEY, undefined);
    assert.equal(calls[0].options.env.GITHUB_TOKEN, 'test-token');
    assert.equal(calls[0].options.env.CLAUDE_CODE_OAUTH_TOKEN, 'test-oauth-token');
    assert.equal(result.applicationEvidence.applied_model, 'claude-opus-5-6');
    assert.equal(result.applicationEvidence.applied_effort, 'low');
    assert.equal(result.applicationEvidence.observed_model, 'claude-opus-5-6');
    assert.equal(result.applicationEvidence.observed_effort, 'low');
    assert.equal(result.applicationEvidence.process_id, 24038);
    assert.equal(result.applicationEvidence.runtime_version, '2.1.280');
    assert.equal(result.applicationEvidence.stream_evidence.format, 'stream-json');
    assert.ok(!Object.hasOwn(result.applicationEvidence.stream_evidence, 'models'));
    assert.ok(fs.existsSync(result.applicationEvidence.transcript.path));
    assert.equal(result.applicationEvidence.selection_evidence.source, 'claude-session-assistant-transcript');
    assert.equal(result.applicationEvidence.selection_evidence.assistant_records, 2);
    assert.equal(result.applicationEvidence.selection_evidence.transcript.path, `project-a/${SESSION}.jsonl`);
    assert.equal(result.applicationEvidence.selection_evidence.transcript.bytes, fs.statSync(transcript).size);
    assert.match(result.applicationEvidence.selection_evidence.transcript.sha256, /^[a-f0-9]{64}$/);
    assert.equal(fs.existsSync(path.dirname(JSON.parse(args[args.indexOf('--settings') + 1]).hooks.SessionStart[0].hooks[0].args[2])), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('read-only smoke removes shell and edit tools from the Claude launch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-readonly-smoke-'));
  const projects = path.join(root, 'claude', 'projects');
  const transcript = writeSession(projects, fixtureRecords());
  let capturedArgs;
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
      spawn: (_executable, args) => {
        capturedArgs = args;
        captureConfiguredSessionStart(args, transcript);
        return childFor();
      },
    });
    await launch('run the read-only sentinel smoke', {
      model: 'claude-opus-5-6', effort: 'low', readOnly: true,
    });
    const tools = capturedArgs[capturedArgs.indexOf('--tools') + 1];
    assert.equal(tools, 'Read,Write,Glob,Grep');
    assert.equal(capturedArgs[capturedArgs.indexOf('--allowedTools') + 1], tools);
    assert.equal(tools.includes('Bash'), false);
    assert.equal(tools.includes('Edit'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function launchReplay(launchOptions, rel = EXECUTOR_STREAM, transform = undefined) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-schema-'));
  const transcript = writeSession(path.join(root, 'claude', 'projects'), fixtureRecords());
  let capturedArgs;
  let spawned = false;
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
      spawn: (_executable, args) => {
        spawned = true;
        capturedArgs = args;
        captureConfiguredSessionStart(args, transcript);
        return childFor(rel, 0, transform);
      },
    });
    const result = await launch('return the declared handback', { model: 'claude-opus-5-6', effort: 'low', ...launchOptions });
    return { args: capturedArgs, result };
  } catch (error) {
    error.spawned = spawned;
    throw error;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function launchArgs(launchOptions) {
  return (await launchReplay(launchOptions)).args;
}

test('a declared output schema reaches the Claude CLI as --json-schema', async () => {
  const schema = {
    type: 'object',
    required: ['id', 'status', 'summary'],
    properties: { id: { type: 'string' }, status: { enum: ['committed', 'blocked'] }, summary: { type: 'string', maxLength: 500 } },
  };
  const args = await launchArgs({ schema });
  assert.ok(args.includes('--json-schema'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]), schema);
  assert.ok(args.indexOf('--json-schema') > args.indexOf('--settings'));
});

test('a launch without a schema keeps the argv free of --json-schema', async () => {
  const args = await launchArgs({});
  assert.equal(args.includes('--json-schema'), false);
});

test('a schema that is not a plain object is refused before launch', async () => {
  for (const schema of ['{"type":"object"}', ['object'], null, 7]) {
    let refused;
    try {
      await launchArgs({ schema });
    } catch (error) {
      refused = error;
    }
    assert.ok(refused, `schema ${JSON.stringify(schema)} must be refused`);
    assert.equal(refused.code, 'INVALID_INPUT');
    assert.match(refused.message, /schema must be a plain JSON object/);
    assert.equal(refused.spawned, false);
  }
});

test('a schema that cannot be serialized is refused before launch', async () => {
  const schema = { type: 'object' };
  schema.self = schema;
  let refused;
  try {
    await launchArgs({ schema });
  } catch (error) {
    refused = error;
  }
  assert.ok(refused);
  assert.equal(refused.code, 'INVALID_INPUT');
  assert.match(refused.message, /schema must be serializable JSON/);
  assert.equal(refused.spawned, false);
});

test('replayed structured_output takes precedence over the result text', async () => {
  for (const rel of [EXECUTOR_STREAM, RESEARCH_STREAM]) {
    const { result } = await launchReplay({}, rel);
    const record = JSON.parse(capturedLines(rel).at(-1));
    assert.deepEqual(result.output, record.structured_output);
    assert.equal(result.applicationEvidence.session_id, SESSION);
  }
  const { result } = await launchReplay({}, EXECUTOR_STREAM);
  assert.equal(result.output.status, 'committed');
});

test('a replayed result without structured_output falls back to the result text', async () => {
  const { result } = await launchReplay({}, EXECUTOR_STREAM, withoutStructuredOutput);
  const record = JSON.parse(capturedLines(EXECUTOR_STREAM).at(-1));
  assert.equal(result.output, record.result);
  assert.equal(typeof result.output, 'string');
});

test('each capture variant maps to the schema whose structured_output was replayed', () => {
  const executor = claudeSchemaFor('executor');
  assert.deepEqual(executor.required, ['id', 'status', 'summary']);
  assert.ok(executor.properties.status.enum.includes('committed'));
  const research = claudeSchemaFor('research');
  assert.deepEqual(research.required, ['summary']);
  assert.equal(research.properties.summary.maxLength, 500);
  for (const variant of [undefined, '', 'parent']) {
    assert.throws(() => claudeSchemaFor(variant), /--variant executor or --variant research/);
  }
});

test('a versioned run scope launches with its ticket, phase and provider', async () => {
  const { createRunScope } = require('../../plugins/delivery-pipeline/scripts/run-scope.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-run-scope-'));
  const transcript = writeSession(path.join(root, 'claude', 'projects'), fixtureRecords());
  try {
    const scope = createRunScope({
      run_id: 'run-39-12', repository_id: root, phase: 39, ticket: 'T-39-12', worktree: root,
      runtime: 'claude', owner_id: 'owner-39-12',
      dispatch: { runtime: 'claude', role: 'pr-sentinel', dispatch_id: 'dispatch-39-12' },
    });
    let spawned = false;
    const launch = createClaudeCliLauncher({
      scope,
      transcriptDir: null,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
      spawn: (_executable, args) => {
        spawned = true;
        captureConfiguredSessionStart(args, transcript);
        return childFor();
      },
    });
    await launch('guard the round', { model: 'claude-opus-5-6', effort: 'low' });
    assert.equal(spawned, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('waits for a flushed transcript and ignores stdout-only model and effort', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-flush-'));
  const projects = path.join(root, 'projects');
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      sessionTranscriptRoot: projects,
      transcriptTimeoutMs: 1000,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      spawn: (_executable, args) => {
        const anticipated = path.join(projects, 'project-a', `${SESSION}.jsonl`);
        fs.mkdirSync(path.dirname(anticipated), { recursive: true });
        captureConfiguredSessionStart(args, anticipated);
        setTimeout(() => writeSession(projects, fixtureRecords()), 15);
        return childFor();
      },
    });
    const result = await launch('wait for transcript flush', { model: 'claude-opus-5-6', effort: 'low' });
    assert.equal(result.applicationEvidence.selection_evidence.session_id, SESSION);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing native transcript refuses even when stdout reports model and effort', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-no-transcript-'));
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      sessionTranscriptRoot: path.join(root, 'projects'),
      transcriptTimeoutMs: 20,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      spawn: () => childFor(),
    });
    await assert.rejects(
      () => launch('missing proof', { model: 'claude-opus-5-6', effort: 'low' }),
      (error) => error.code === 'RUNTIME_EVIDENCE_MISSING',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('contradictory assistant transcript selection refuses a successful process exit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-conflict-'));
  const projects = path.join(root, 'projects');
  try {
    writeSession(projects, [
      { type: 'assistant', sessionId: SESSION, effort: 'low', message: { model: 'claude-opus-5-6' } },
      { type: 'assistant', sessionId: SESSION, effort: 'high', message: { model: 'claude-opus-5-6' } },
    ]);
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      sessionTranscriptRoot: projects,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      spawn: (_executable, args) => {
        captureConfiguredSessionStart(args, path.join(projects, 'project-a', `${SESSION}.jsonl`));
        return childFor();
      },
    });
    await assert.rejects(
      () => launch('contradictory proof', { model: 'claude-opus-5-6', effort: 'low' }),
      (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('typed GSD launch applies --agent and proves it in SessionStart and agent-setting records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-gsd-agent-'));
  const projects = path.join(root, 'claude', 'projects');
  const agents = path.join(root, 'claude', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'gsd-plan-checker.md'), '---\nname: gsd-plan-checker\ndescription: Check phase plans\ntools: Read, Bash, Glob, Grep\ndisallowedTools: Write, Edit\n---\nCheck the plan.\n');
  const transcript = writeSession(projects, typedFixtureRecords('gsd-plan-checker'));
  let capturedArgs;
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
      spawn: (_executable, args) => {
        capturedArgs = args;
        captureConfiguredSessionStart(args, transcript, 'gsd-plan-checker');
        return childFor();
      },
    });
    const result = await launch('check the plan', {
      model: 'claude-opus-5-6', effort: 'low', gsd_role: 'gsd-plan-checker',
    });
    assert.equal(capturedArgs[capturedArgs.indexOf('--agent') + 1], 'gsd-plan-checker');
    assert.equal(capturedArgs.includes('--restricted'), true);
    const agent = JSON.parse(capturedArgs[capturedArgs.indexOf('--agents') + 1]);
    assert.deepEqual(agent['gsd-plan-checker'].tools, ['Bash', 'Read', 'Glob', 'Grep']);
    assert.equal(agent['gsd-plan-checker'].prompt, 'Check the plan.\n');
    assert.ok(capturedArgs.includes('--strict-mcp-config'));
    assert.equal(capturedArgs[capturedArgs.indexOf('--tools') + 1], 'Bash,Read,Glob,Grep');
    assert.equal(capturedArgs[capturedArgs.indexOf('--allowedTools') + 1], 'Bash,Read,Glob,Grep');
    assert.equal(capturedArgs[capturedArgs.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(capturedArgs[capturedArgs.indexOf('--permission-prompts') + 1], 'none');
    assert.equal(capturedArgs[capturedArgs.indexOf('--setting-sources') + 1], '');
    const settings = JSON.parse(capturedArgs[capturedArgs.indexOf('--settings') + 1]);
    assert.deepEqual(Object.keys(settings.permissions), ['blockReadsOutsideWorkingDirectories', 'deny']);
    assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
    assert.equal(settings.sandbox.enabled, true);
    assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
    assert.equal(settings.sandbox.autoAllowBashIfSandboxed, true);
    assert.deepEqual(result.applicationEvidence.gsd_agent_evidence, {
      schema: 'shipyard.gsd-agent-application.v1',
      runtime: 'claude',
      role: 'gsd-plan-checker',
      session_id: SESSION,
      session_start_agent_type: 'gsd-plan-checker',
      transcript_agent_setting: 'gsd-plan-checker',
      agent_setting_records: 1,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('typed GSD launch refuses when the transcript does not name the requested agent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-gsd-agent-mismatch-'));
  const projects = path.join(root, 'claude', 'projects');
  const agents = path.join(root, 'claude', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'gsd-plan-checker.md'), '---\nname: gsd-plan-checker\ndescription: Check phase plans\ntools: Read, Bash, Glob, Grep\n---\nCheck the plan.\n');
  const transcript = writeSession(projects, typedFixtureRecords('gsd-planner'));
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      transcriptDir: null,
      transcriptPollMs: 5,
      uuid: () => SESSION,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
      spawn: (_executable, args) => {
        captureConfiguredSessionStart(args, transcript, 'gsd-plan-checker');
        return childFor();
      },
    });
    await assert.rejects(() => launch('check the plan', {
      model: 'claude-opus-5-6', effort: 'low', gsd_role: 'gsd-plan-checker',
    }), (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('typed GSD evidence requires an exact-session agent-setting record', () => {
  const records = typedFixtureRecords('gsd-plan-checker');
  const args = [SESSION, 'claude-opus-5-6', 'low', 'gsd-plan-checker'];
  assert.throws(() => observedSelection(records.filter((record) => record.type !== 'agent-setting'), ...args),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
  const foreign = records.map((record) => record.type === 'agent-setting'
    ? { ...record, sessionId: '22222222-2222-4222-8222-222222222222' } : record);
  assert.throws(() => observedSelection(foreign, ...args),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISSING');
  const contradictory = [...records, { type: 'agent-setting', sessionId: SESSION, agentSetting: 'gsd-planner' }];
  assert.throws(() => observedSelection(contradictory, ...args),
    (error) => error.code === 'RUNTIME_EVIDENCE_MISMATCH');
});

test('typed GSD launch refuses a symlinked agent definition before spawning', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-gsd-symlink-'));
  const agents = path.join(root, 'claude', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  const source = path.join(root, 'agent.md');
  fs.writeFileSync(source, '---\nname: gsd-plan-checker\ndescription: Check\ntools: Read, Bash, Glob, Grep\n---\nCheck.\n');
  fs.symlinkSync(source, path.join(agents, 'gsd-plan-checker.md'));
  let spawned = false;
  try {
    const launch = createClaudeCliLauncher({
      scope: { ...SCOPE, worktree: root },
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
      spawn: () => { spawned = true; throw new Error('unexpected spawn'); },
    });
    await assert.rejects(() => launch('check', {
      model: 'claude-opus-5-6', effort: 'low', gsd_role: 'gsd-plan-checker',
    }), (error) => error.code === 'RUNTIME_CAPABILITY_MISSING');
    assert.equal(spawned, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude capability refusals render a Claude-specific remedy, never the Codex capability file', async () => {
  const { hintForError } = require('../../plugins/delivery-pipeline/scripts/refusal-hints.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-hint-'));
  const launch = createClaudeCliLauncher({
    scope: { ...SCOPE, worktree: root },
    env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') },
    spawn: () => { throw new Error('unexpected spawn'); },
  });
  try {
    const missing = await launch('check', { model: 'claude-opus-5-6', effort: 'low', gsd_role: 'gsd-plan-checker' }).catch((error) => error);
    assert.equal(missing.code, 'RUNTIME_CAPABILITY_MISSING');
    const agentHint = hintForError(missing, 'claude-role-host.cjs');
    assert.match(agentHint, /^hint\[RUNTIME_CAPABILITY_MISSING\]: /);
    assert.match(agentHint, /Install or update the GSD plugin/);
    assert.doesNotMatch(agentHint, /SHIPYARD_CODEX_CAPABILITIES_FILE|codex plugin/);
    for (const bad of [{ model: 'claude-nope-1', effort: 'low' }, { model: 'claude-opus-5-6', effort: 'nope' }]) {
      const refused = await launch('check', bad).catch((error) => error);
      assert.equal(refused.code, 'RUNTIME_CAPABILITY_MISSING');
      const selectionHint = hintForError(refused, 'claude-role-host.cjs');
      assert.match(selectionHint, /not one this Shipyard version supports/);
      assert.match(selectionHint, /claude plugin update shipyard/);
      assert.doesNotMatch(selectionHint, /SHIPYARD_CODEX_CAPABILITIES_FILE|codex plugin/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('probe requires the scoped permission and sandbox CLI surface', () => {
  const calls = [];
  const result = probeClaudeRuntime({
    env: {
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_BASE_URL: 'https://provider.invalid',
      OPENAI_API_KEY: 'test-openai-key',
      CODEX_API_KEY: 'test-codex-key',
    },
    spawnSync: (command, args, options) => {
      calls.push({ command, args, env: options.env });
      if (args[0] === '--version') return { status: 0, stdout: '2.1.280\n', stderr: '' };
      if (args[0] === '--help') return {
        status: 0,
        stdout: '--model --effort --output-format stream-json --session-id --permission-mode --permission-prompts --allowedTools --tools --restricted --strict-mcp-config --settings --setting-sources --agent --agents',
        stderr: '',
      };
      return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' };
    },
  });
  assert.equal(result.status, 'available');
  assert.equal(result.runtime_version, '2.1.280');
  assert.equal(result.auth_method, 'claude.ai');
  assert.equal(result.source, 'capability');
  assert.equal(result.live_execution, 'not_run');
  assert.equal(result.capabilities.assistantTranscriptEvidence, true);
  assert.equal(result.capabilities.sandboxedBash, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.env.ANTHROPIC_API_KEY === 'test-key'
    && call.env.ANTHROPIC_BASE_URL === 'https://provider.invalid'
    && call.env.OPENAI_API_KEY === undefined
    && call.env.CODEX_API_KEY === undefined));
});

test('probe refuses otherwise supported help missing exactly --setting-sources without a runtime launch or receipt', () => {
  const calls = [];
  const help = '--model --effort --output-format stream-json --session-id --permission-mode --permission-prompts --allowedTools --tools --restricted --strict-mcp-config --settings --setting-sources --agent --agents';
  const result = probeClaudeRuntime({ spawnSync(command, args) {
    calls.push({ command, args });
    if (args[0] === '--version') return { status: 0, stdout: '2.1.280\n', stderr: '' };
    if (args[0] === '--help') return { status: 0, stdout: help.replace(' --setting-sources', ''), stderr: '' };
    assert.deepEqual(args, ['auth', 'status', '--json']);
    return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' };
  } });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'runtime_capability_missing');
  assert.deepEqual(result.missing, ['--setting-sources']);
  assert.equal(result.receipt, undefined);
  assert.deepEqual(calls.map(call => call.args), [['--version'], ['--help']]);
});

test('probe refuses a near-match --setting-sources-file without a runtime launch or receipt', () => {
  const calls = [];
  const help = '--model --effort --output-format stream-json --session-id --permission-mode --permission-prompts --allowedTools --tools --restricted --strict-mcp-config --settings --setting-sources-file --agent --agents';
  const result = probeClaudeRuntime({ spawnSync(command, args) {
    calls.push({ command, args });
    if (args[0] === '--version') return { status: 0, stdout: '2.1.280\n', stderr: '' };
    if (args[0] === '--help') return { status: 0, stdout: help, stderr: '' };
    assert.deepEqual(args, ['auth', 'status', '--json']);
    return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' };
  } });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'runtime_capability_missing');
  assert.deepEqual(result.missing, ['--setting-sources']);
  assert.equal(result.receipt, undefined);
  assert.deepEqual(calls.map(call => call.args), [['--version'], ['--help']]);
});

test('probe reports unavailable without turning missing runtime into a receipt', () => {
  const result = probeClaudeRuntime({ spawnSync: () => ({ status: 1, stdout: '', stderr: 'not found' }) });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'runtime_missing');
});

test('controller-owned host binds the native assistant transcript evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-host-'));
  const projects = path.join(root, 'projects');
  writeSession(projects, fixtureRecords());
  const ownerCalls = [];
  const controller = {
    assertOwner(runId) { ownerCalls.push(['assert', runId]); },
  };
  try {
    const host = createClaudeRuntimeHost({
      scope: { ...SCOPE, worktree: root },
      probe: probe(),
      controller,
      recorder: { record() {} },
      uuid: () => SESSION,
      spawn: (_executable, args) => {
        captureConfiguredSessionStart(args, path.join(projects, 'project-a', `${SESSION}.jsonl`));
        return childFor();
      },
      transcriptDir: null,
      sessionTranscriptRoot: projects,
      transcriptPollMs: 5,
    });
    const result = await host.agent('scoped prompt', { model: 'claude-opus-5-6', effort: 'low' });
    const evidence = host.applicationEvidence({ result });
    assert.equal(host.scope.run_id, SCOPE.run_id);
    assert.equal(host.scope.ticket, SCOPE.ticket);
    assert.equal(evidence.session_id, SESSION);
    assert.equal(evidence.selection_evidence.transcript.path, `project-a/${SESSION}.jsonl`);
    assert.deepEqual(ownerCalls, [['assert', SCOPE.run_id], ['assert', SCOPE.run_id]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unavailable probe is reported to the controller and refuses launch', () => {
  const unavailable = [];
  assert.throws(
    () => createClaudeRuntimeHost({
      scope: SCOPE,
      probe: { status: 'unavailable', reason: 'runtime_auth_unavailable' },
      controller: { markUnavailable(runId, input) { unavailable.push([runId, input.reason]); } },
      recorder: { record() {} },
    }),
    (error) => error.code === 'RUNTIME_UNAVAILABLE',
  );
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0][0], SCOPE.run_id);
});

suite('claude-runtime-host — per-repository sandbox grant');

function grantFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-claude-grant-')));
  const worktree = path.join(root, 'worktree');
  const tempRoot = path.join(root, 'rt');
  const cache = path.join(root, 'cache');
  for (const directory of [worktree, tempRoot, cache]) fs.mkdirSync(directory);
  const transcript = writeSession(path.join(root, 'claude', 'projects'), fixtureRecords());
  return { root, worktree, tempRoot, cache, transcript };
}

function grantOf(fixture, overrides = {}) {
  return {
    repo: 'acme/app',
    cacheRead: [fixture.cache],
    cacheEnv: { COREPACK_HOME: fixture.cache, npm_config_cache: fixture.cache },
    loopback: true,
    unixSockets: true,
    ...overrides,
  };
}

const NO_CACHE = Object.freeze({ cacheRead: [], cacheEnv: {} });

async function grantLaunch(fixture, { grant, readOnly, extensions, runTempRoot = fixture.tempRoot, spawnError } = {}) {
  const evidenceFile = path.join(fixture.root, 'evidence', 'session-start.json');
  fs.rmSync(evidenceFile, { force: true });
  let captured;
  const launch = createClaudeCliLauncher({
    scope: { ...SCOPE, worktree: fixture.worktree },
    transcriptDir: path.join(fixture.root, 'stream-transcripts'),
    startEvidenceFile: evidenceFile,
    transcriptPollMs: 5,
    uuid: () => SESSION,
    env: { CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude') },
    ...(runTempRoot === null ? {} : { runTempRoot }),
    ...(extensions ? { sandboxExtensions: extensions } : {}),
    spawn: (_executable, args, options) => {
      const settingsText = args[args.indexOf('--settings') + 1];
      const settings = JSON.parse(settingsText);
      const sockets = settings.sandbox.network?.allowUnixSockets;
      const runTemp = sockets ? options.env.CLAUDE_CODE_TMPDIR : undefined;
      captured = {
        args, env: options.env, settingsText, settings, runTemp,
        mode: runTemp ? fs.statSync(runTemp).mode & 0o777 : undefined,
        listing: fs.readdirSync(fixture.tempRoot),
      };
      if (spawnError) throw spawnError(captured);
      captureConfiguredSessionStart(args, fixture.transcript);
      return childFor();
    },
  });
  try {
    await launch('run the scoped task', {
      model: 'claude-opus-5-6', effort: 'low',
      ...(grant === undefined ? {} : { sandboxGrant: grant }),
      ...(readOnly ? { readOnly } : {}),
    });
  } catch (error) {
    error.captured = captured;
    throw error;
  }
  return captured;
}

async function withGrantFixture(body) {
  const fixture = grantFixture();
  try { await body(fixture); }
  finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
}

function environmentChanges(before, after) {
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((name) => before[name] !== after[name]).map((name) => [name, after[name]]));
}

function withSandbox(settings, { filesystem = {}, network } = {}) {
  return {
    ...settings,
    sandbox: {
      ...settings.sandbox,
      filesystem: { ...settings.sandbox.filesystem, ...filesystem },
      ...(network ? { network } : {}),
    },
  };
}

test('a full grant renders cache reads, loopback, two socket paths and a private run temp directory', () => withGrantFixture(async (fixture) => {
  const plain = await grantLaunch(fixture);
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture) });
  assert.equal(path.dirname(granted.runTemp), fixture.tempRoot);
  assert.equal(granted.mode, 0o700);
  assert.deepEqual(granted.settings, withSandbox(plain.settings, {
    filesystem: { allowRead: [fixture.cache] },
    network: { allowLocalBinding: true, allowUnixSockets: [fixture.worktree, granted.runTemp] },
  }));
  assert.equal(granted.settingsText.includes('allowedDomains'), false);
  assert.deepEqual(environmentChanges(plain.env, granted.env), {
    COREPACK_HOME: fixture.cache, npm_config_cache: fixture.cache, CLAUDE_CODE_TMPDIR: granted.runTemp,
  });
  assert.equal(fs.existsSync(granted.runTemp), false);
  assert.deepEqual(fs.readdirSync(fixture.tempRoot), []);
  const settingsAt = plain.args.indexOf('--settings') + 1;
  assert.deepEqual(granted.args.filter((_, index) => index !== settingsAt),
    plain.args.filter((_, index) => index !== settingsAt));
}));

test('a socket grant gets its own run temp directory on every launch', () => withGrantFixture(async (fixture) => {
  const first = await grantLaunch(fixture, { grant: grantOf(fixture) });
  const second = await grantLaunch(fixture, { grant: grantOf(fixture) });
  assert.notEqual(first.runTemp, second.runTemp);
  assert.deepEqual(fs.readdirSync(fixture.tempRoot), []);
}));

test('the run temp directory is removed when the launch fails', () => withGrantFixture(async (fixture) => {
  await assert.rejects(() => grantLaunch(fixture, {
    grant: grantOf(fixture), spawnError: () => new Error('fixture spawn refused'),
  }), (error) => error.code === 'RUNTIME_UNAVAILABLE' && /fixture spawn refused/.test(error.message)
    && path.dirname(error.captured.runTemp) === fixture.tempRoot && fs.existsSync(error.captured.runTemp) === false);
  assert.deepEqual(fs.readdirSync(fixture.tempRoot), []);
}));

test('the default run-temp root is the resolved /tmp with a directory name of at most 16 characters', () => withGrantFixture(async (fixture) => {
  const system = fs.realpathSync('/tmp');
  const original = fs.mkdtempSync;
  const requested = [];
  fs.mkdtempSync = (prefix, ...rest) => {
    if (path.dirname(prefix) !== system || path.basename(prefix).length > 10) return original(prefix, ...rest);
    requested.push(path.basename(prefix));
    return original(path.join(fixture.tempRoot, path.basename(prefix)), ...rest);
  };
  try {
    const granted = await grantLaunch(fixture, { grant: grantOf(fixture), runTempRoot: null });
    assert.equal(requested.length, 1);
    assert.ok(path.basename(granted.runTemp).length <= 16, path.basename(granted.runTemp));
    assert.equal(granted.mode, 0o700);
    assert.equal(fs.existsSync(granted.runTemp), false);
  } finally { fs.mkdtempSync = original; }
}));

test('a cache-only grant adds only cache reads and the cache environment', () => withGrantFixture(async (fixture) => {
  const plain = await grantLaunch(fixture);
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture, { loopback: false, unixSockets: false }) });
  assert.deepEqual(granted.settings, withSandbox(plain.settings, { filesystem: { allowRead: [fixture.cache] } }));
  assert.equal(Object.hasOwn(granted.settings.sandbox, 'network'), false);
  assert.deepEqual(environmentChanges(plain.env, granted.env), { COREPACK_HOME: fixture.cache, npm_config_cache: fixture.cache });
  assert.deepEqual(granted.listing, []);
}));

test('a loopback-only grant adds only local binding', () => withGrantFixture(async (fixture) => {
  const plain = await grantLaunch(fixture);
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture, { ...NO_CACHE, unixSockets: false }) });
  assert.deepEqual(granted.settings, withSandbox(plain.settings, { network: { allowLocalBinding: true } }));
  assert.deepEqual(environmentChanges(plain.env, granted.env), {});
  assert.deepEqual(granted.listing, []);
}));

test('cache reads with loopback render no socket list', () => withGrantFixture(async (fixture) => {
  const plain = await grantLaunch(fixture);
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture, { unixSockets: false }) });
  assert.deepEqual(granted.settings, withSandbox(plain.settings, {
    filesystem: { allowRead: [fixture.cache] }, network: { allowLocalBinding: true },
  }));
  assert.deepEqual(granted.listing, []);
}));

test('a socket-only grant adds only the socket list and the run temp directory', () => withGrantFixture(async (fixture) => {
  const plain = await grantLaunch(fixture);
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture, { ...NO_CACHE, loopback: false }) });
  assert.deepEqual(granted.settings, withSandbox(plain.settings, {
    network: { allowUnixSockets: [fixture.worktree, granted.runTemp] },
  }));
  assert.deepEqual(environmentChanges(plain.env, granted.env), { CLAUDE_CODE_TMPDIR: granted.runTemp });
}));

test('a grant adds no allowed domain beside the host extensions', () => withGrantFixture(async (fixture) => {
  const extensions = { allowedDomains: ['registry.npmjs.org'] };
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture, { ...NO_CACHE, unixSockets: false }), extensions });
  assert.deepEqual(granted.settings.sandbox.network, { allowedDomains: ['registry.npmjs.org'], allowLocalBinding: true });
}));

test('a read-only launch ignores a grant passed to it', () => withGrantFixture(async (fixture) => {
  const plain = await grantLaunch(fixture, { readOnly: true });
  const granted = await grantLaunch(fixture, { readOnly: true, grant: grantOf(fixture) });
  assert.deepEqual(granted.args, plain.args);
  assert.deepEqual(granted.env, plain.env);
  assert.deepEqual(granted.listing, []);
}));

test('a launch without a grant keeps the previous settings, arguments and environment', () => withGrantFixture(async (fixture) => {
  const expectedEnvironment = {
    ...process.env, CLAUDE_CONFIG_DIR: path.join(fixture.root, 'claude'),
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', SHIPYARD_ROLE_CHILD: '1',
  };
  delete expectedEnvironment.OPENAI_API_KEY;
  delete expectedEnvironment.CODEX_API_KEY;
  const plain = await grantLaunch(fixture);
  assert.deepEqual(plain.env, expectedEnvironment);
  assert.deepEqual(Object.keys(plain.settings), ['sandbox', 'permissions', 'hooks']);
  assert.deepEqual(Object.keys(plain.settings.sandbox),
    ['enabled', 'failIfUnavailable', 'allowUnsandboxedCommands', 'autoAllowBashIfSandboxed', 'filesystem', 'credentials']);
  assert.deepEqual(Object.keys(plain.settings.sandbox.filesystem), ['allowWrite', 'denyRead', 'denyWrite']);
  assert.deepEqual(plain.settings.sandbox.filesystem.allowWrite, [fixture.worktree]);
  assert.deepEqual(plain.args, [
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--model', 'claude-opus-5-6', '--effort', 'low', '--session-id', SESSION, '--restricted', '--strict-mcp-config',
    '--tools', 'Bash,Read,Edit,Write,Glob,Grep', '--allowedTools', 'Bash,Read,Edit,Write,Glob,Grep',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--setting-sources', '', '--settings', plain.settingsText,
  ]);
  for (const grant of [null, grantOf(fixture, { ...NO_CACHE, loopback: false, unixSockets: false })]) {
    const same = await grantLaunch(fixture, { grant });
    assert.equal(same.settingsText, plain.settingsText);
    assert.deepEqual(same.args, plain.args);
    assert.deepEqual(same.env, plain.env);
    assert.deepEqual(same.listing, []);
  }
}));

test('a malformed grant is refused before launch', () => withGrantFixture(async (fixture) => {
  const malformed = [
    'all',
    grantOf(fixture, { cacheRead: ['relative/cache'] }),
    grantOf(fixture, { cacheRead: fixture.cache }),
    grantOf(fixture, { cacheEnv: { HOME: fixture.cache } }),
    grantOf(fixture, { cacheEnv: { COREPACK_HOME: 'relative' } }),
    grantOf(fixture, { cacheEnv: null }),
    grantOf(fixture, { loopback: 'yes' }),
    grantOf(fixture, { unixSockets: 1 }),
  ];
  for (const grant of malformed) {
    await assert.rejects(() => grantLaunch(fixture, { grant }),
      (error) => error.code === 'INVALID_INPUT' && /sandboxGrant/.test(error.message) && error.captured === undefined,
      JSON.stringify(grant));
  }
  assert.throws(() => createClaudeCliLauncher({ scope: SCOPE, runTempRoot: 'relative' }),
    (error) => error.code === 'INVALID_INPUT' && /runTempRoot/.test(error.message));
  assert.deepEqual(fs.readdirSync(fixture.tempRoot), []);
}));

test('the runtime host passes its run-temp root and the grant to the launch', () => withGrantFixture(async (fixture) => {
  const projects = path.join(fixture.root, 'claude', 'projects');
  let runTemp;
  const host = createClaudeRuntimeHost({
    scope: { ...SCOPE, worktree: fixture.worktree },
    probe: probe(),
    controller: { assertOwner() {} },
    recorder: { record() {} },
    uuid: () => SESSION,
    runTempRoot: fixture.tempRoot,
    spawn: (_executable, args, options) => {
      runTemp = options.env.CLAUDE_CODE_TMPDIR;
      captureConfiguredSessionStart(args, path.join(projects, 'project-a', `${SESSION}.jsonl`));
      return childFor();
    },
    transcriptDir: null,
    sessionTranscriptRoot: projects,
    transcriptPollMs: 5,
  });
  await host.agent('scoped prompt', { model: 'claude-opus-5-6', effort: 'low', sandboxGrant: grantOf(fixture) });
  assert.equal(path.dirname(runTemp), fixture.tempRoot);
}));

function admissionBoundary() {
  const Module = require('node:module');
  const file = require.resolve('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
  const copy = new Module(file, module);
  copy.filename = file;
  copy.paths = Module._nodeModulePaths(path.dirname(file));
  copy._compile(`${fs.readFileSync(file, 'utf8')}\nmodule.exports = { ...module.exports, admitFixture: (value) => epicAuthorities.add(value) };\n`, file);
  return copy.exports;
}

test('epic admission keeps the grant network for an executor and removes it from a repair duty', () => withGrantFixture(async (fixture) => {
  const boundary = admissionBoundary();
  const graphDir = path.join(fixture.root, '.planning', 'graph');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, 'tickets.json'),
    JSON.stringify({ tickets: { 'T-38-02': { files: ['src/owned.txt'] } } }));
  const granted = await grantLaunch(fixture, { grant: grantOf(fixture) });
  const admitted = (kind) => {
    const authority = {
      kind, graphDir, ticket: 'T-38-02', entry: { worktree: fixture.worktree }, env: {},
      link: { role: kind === 'successor' ? 'executor' : 'review-fix' },
      receiptDirectory: () => path.join(fixture.root, 'receipts'),
      beforeSpawn() {},
      child() {},
    };
    boundary.admitFixture(authority);
    let rewritten;
    const spawn = boundary.epicNativeSpawn('claude', (_executable, args) => { rewritten = args; });
    boundary.withEpicAdmission(authority, () => spawn('claude', granted.args, { cwd: fixture.worktree, env: {} }));
    return JSON.parse(rewritten[rewritten.indexOf('--settings') + 1]).sandbox;
  };
  const executor = admitted('successor');
  assert.deepEqual(executor.network, granted.settings.sandbox.network);
  assert.deepEqual(executor.filesystem.allowRead, [fixture.cache]);
  assert.deepEqual(admitted('duty').network, { allowedDomains: [] });
}));

suite('claude-runtime-host — shared Claude home rule');

test('config roots come from resolveClaudeHome, never a private expression, and CLAUDE_HOME is inert', () => {
  const source = fs.readFileSync(path.join(ROOT, 'plugins/delivery-pipeline/scripts/claude-runtime-host.cjs'), 'utf8');
  assert.equal((source.match(/resolveClaudeHome\(/g) || []).length, 2);
  assert.ok(!/CLAUDE_CONFIG_DIR \|\| process\.env\.CLAUDE_CONFIG_DIR\s*\|\|\s*path\.join/.test(source));
  assert.ok(!/CLAUDE_HOME/.test(source));
  const { resolveClaudeHome } = require('../../plugins/delivery-pipeline/scripts/runtime-context.cjs');
  assert.equal(resolveClaudeHome({ env: { HOME: '/fixture/home' } }), path.join('/fixture/home', '.claude'));
  assert.equal(resolveClaudeHome({ env: { HOME: '/fixture/home', CLAUDE_CONFIG_DIR: '/fixture/cfg' } }), '/fixture/cfg');
  assert.equal(resolveClaudeHome({ env: { HOME: '/fixture/home', CLAUDE_HOME: '/fixture/other' } }),
    path.join('/fixture/home', '.claude'));
});

test('a long launch summary is cut on code points, ends with an ellipsis and never exceeds the shared 500-character bound', () => {
  const cyrillic = launchSummary('я'.repeat(600));
  assert.equal(Array.from(cyrillic).length, 500);
  assert.equal(cyrillic.endsWith('\u2026'), true);
  const emoji = launchSummary('\u{1F600}'.repeat(600));
  assert.equal(Array.from(emoji).length, 500);
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji), false);
  assert.equal(launchSummary('exactly\nshort'), 'exactly short');
  assert.equal(launchSummary('x'.repeat(500)), 'x'.repeat(500));
  assert.equal(launchSummary(''), '');
});

done();
