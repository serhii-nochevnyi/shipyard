'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { transcriptEvidence: testTranscriptEvidence } = require('./claude-test-evidence.cjs');
const {
  CONTEXT_PACKET_SCHEMA,
  CONTEXT_PACKET_VERSION,
  DEFAULT_TOKEN_CEILING,
  estimateTokens,
  buildContextPacket,
  validateContextPacket,
  ROLE_REQUIRED_INPUTS,
} = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
const modelPolicy = require('../../plugins/delivery-pipeline/scripts/model-policy-internal.cjs');
const { createDispatchBoundary, createDurableRecorder } = require('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
const { createClaudeDispatchAdapter, createClaudeWorkflowDispatch, CLAUDE_MODEL_ALIASES } = require('../../plugins/delivery-pipeline/scripts/claude-dispatch-adapter.cjs');
const { createCodexDispatchAdapter, CODEX_MODEL_IDS } = require('../../plugins/delivery-pipeline/scripts/codex-dispatch-adapter.cjs');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function transcriptEvidence(value) {
  return testTranscriptEvidence(value);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-context-packet-'));
  fs.mkdirSync(path.join(root, '.planning', 'backlog'), { recursive: true });
  fs.mkdirSync(path.join(root, '.planning', 'phases', '999-parking'), { recursive: true });
  const policy = 'Required delivery policy: preserve scope, evidence, and live gates.\n';
  const plan = [
    '# T-33-06',
    '',
    '## Files modified',
    '- `src/packet.js`',
    '',
    '## Acceptance',
    '- The child receives the complete policy and selected backlog.',
    '',
    '## Verification',
    '- `node tests/unit/context-packet.test.cjs`',
  ].join('\n');
  const note = [
    '# Important backlog item',
    '',
    'This is a complete selected source section. '.repeat(30),
  ].join('\n');
  fs.writeFileSync(path.join(root, 'POLICY.md'), policy);
  fs.writeFileSync(path.join(root, 'PLAN.md'), plan);
  fs.writeFileSync(path.join(root, '.planning', 'backlog', 'notes.md'), note);
  fs.writeFileSync(path.join(root, 'src-packet.js'), 'export const packet = true;\n');
  return { root, policy, plan, note };
}

function options(f, extra = {}) {
  return {
    root: f.root,
    role: 'executor',
    subject: 'T-33-06',
    sourceRevision: 'a'.repeat(40),
    policyHash: sha256(f.policy),
    policy: { path: path.join(f.root, 'POLICY.md'), content: f.policy },
    planPath: path.join(f.root, 'PLAN.md'),
    scope: {
      files_modified: ['src-packet.js'],
      acceptance: ['The child receives the complete policy and selected backlog.'],
      verification: ['node tests/unit/context-packet.test.cjs'],
    },
    requiredRefs: [path.join(f.root, 'PLAN.md')],
    backend: 'claude',
    selectedBacklogIds: [],
    ...extra,
  };
}

suite('T-33-06 — targeted launch context packets');

test('builds a serializable packet with complete policy, scope, refs and explicit empty backlog', () => {
  const f = fixture();
  try {
    const packet = buildContextPacket(options(f));
    assert.equal(packet.schema, CONTEXT_PACKET_SCHEMA);
    assert.equal(packet.version, CONTEXT_PACKET_VERSION);
    assert.equal(packet.canonical_root, fs.realpathSync(f.root));
    assert.equal(packet.source_revision, 'a'.repeat(40));
    assert.equal(packet.policy_hash, sha256(f.policy));
    assert.equal(packet.policy.content, f.policy);
    assert.deepEqual(packet.immutable_scope.files_modified, ['src-packet.js']);
    assert.ok(packet.required_refs.some((ref) => ref.path === 'PLAN.md'));
    assert.equal(packet.backlog.empty, true);
    assert.deepEqual(packet.backlog.selected_ids, []);
    assert.equal(packet.accounting.backend, 'claude');
    assert.ok(Number.isSafeInteger(packet.accounting.estimated_tokens));
    assert.deepEqual(JSON.parse(JSON.stringify(packet)), packet);
    validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('every routed role that builds a packet has its required inputs, code-review included', () => {
  assert.deepStrictEqual([...ROLE_REQUIRED_INPUTS['code-review']],
    ['exact_diff', 'integration_base', 'ticket_set', 'plan_acceptance', 'prior_findings']);
  for (const role of Object.keys(ROLE_REQUIRED_INPUTS)) {
    assert.ok(modelPolicy.ROLES.includes(role), `${role} is a routed role`);
  }
  assert.ok(Object.isFrozen(ROLE_REQUIRED_INPUTS['code-review']));
});

test('reads the full selected backlog section and binds its source hash', () => {
  const f = fixture();
  try {
    const first = buildContextPacket(options(f));
    const item = first.backlog.inventory.items[0];
    assert.ok(item, 'fixture must expose a backlog item');
    const packet = buildContextPacket(options(f, { selectedBacklogIds: [item.id] }));
    assert.equal(packet.backlog.empty, false);
    assert.equal(packet.backlog.selected.length, 1);
    assert.equal(packet.backlog.selected[0].id, item.id);
    assert.equal(packet.backlog.selected[0].source_hash, sha256(f.note));
    assert.ok(packet.backlog.selected[0].content.length > 600, 'selected content must not be excerpt-only');
    assert.equal(packet.backlog.selected[0].excerpt, undefined);
    validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('marks a packet that exceeds the soft ceiling instead of dropping constraints', () => {
  const f = fixture();
  try {
    const initial = buildContextPacket(options(f));
    const item = initial.backlog.inventory.items[0];
    const packet = buildContextPacket(options(f, {
      selectedBacklogIds: [item.id],
      tokenCeiling: 1,
    }));
    assert.equal(packet.accounting.soft_ceiling, 1);
    assert.equal(packet.accounting.overflow, true);
    assert.ok(packet.overflow && packet.overflow.reason);
    assert.ok(packet.policy.content, 'required policy remains in an overflow packet');
    assert.ok(packet.immutable_scope.files_modified.length, 'required scope remains in an overflow packet');
    validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('an oversized code-review packet pins plan bodies by digest; every other role keeps them', () => {
  const f = fixture();
  try {
    const api = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
    const plan = path.join(f.root, 'BIG-PLAN.md');
    const vague = path.join(f.root, 'VAGUE-PLAN.md');
    fs.writeFileSync(plan, '## Acceptance criteria\n- works\n\n## Notes\n' + 'Plan detail. '.repeat(8000));
    fs.writeFileSync(vague, 'Works as described.\n');
    const roleContext = Object.fromEntries(api.ROLE_REQUIRED_INPUTS['code-review'].map((key) => [key, {}]));
    const extra = { role: 'code-review', requiredRefs: [plan, vague], roleContext };
    assert.equal(typeof buildContextPacket(options(f, { ...extra, tokenCeiling: 999999 })).required_refs.at(-1).content, 'string');
    const packet = buildContextPacket(options(f, { ...extra, tokenCeiling: 20000 }));
    assert.equal(packet.accounting.overflow, false);
    const pinned = packet.required_refs.find((ref) => ref.path === 'BIG-PLAN.md');
    assert.equal(pinned.content, undefined);
    assert.equal(packet.required_refs.find((ref) => ref.path === 'VAGUE-PLAN.md').content, 'Works as described.\n', 'no criteria to fall back on');
    assert.equal(pinned.sha256, sha256(fs.readFileSync(plan)));
    validateContextPacket(api.encodeUniqueContent(packet), { root: f.root, role: 'code-review' });
    const executor = buildContextPacket(options(f, { requiredRefs: [plan], tokenCeiling: 20000 }));
    assert.equal(executor.accounting.overflow, true);
    assert.equal(typeof executor.required_refs.at(-1).content, 'string');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('omits optional source content to fit the ceiling while retaining its verified digest reference', () => {
  const f = fixture();
  try {
    const optionalFile = path.join(f.root, 'OPTIONAL.md');
    fs.writeFileSync(optionalFile, 'Optional reference detail. '.repeat(2000));
    const full = buildContextPacket(options(f, {
      optionalRefs: [optionalFile],
      tokenCeiling: 999999,
    }));
    const reduced = JSON.parse(JSON.stringify(full));
    delete reduced.accounting;
    delete reduced.optional_refs[0].content;
    reduced.optional_refs[0].content_omitted = true;
    reduced.optional_refs[0].content_ref = {
      path: reduced.optional_refs[0].path,
      sha256: reduced.optional_refs[0].sha256,
      bytes: reduced.optional_refs[0].bytes,
    };
    const reducedTokens = estimateTokens(reduced);
    const packet = buildContextPacket(options(f, {
      optionalRefs: [optionalFile],
      tokenCeiling: reducedTokens,
    }));
    assert.equal(packet.accounting.overflow, false);
    assert.equal(packet.optional_refs[0].content_omitted, true);
    assert.deepEqual(packet.accounting.omitted_optional_refs, [packet.optional_refs[0].path]);
    validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('refuses modified sources, selected ids that vanished, and stale verification', () => {
  const f = fixture();
  try {
    const initial = buildContextPacket(options(f));
    const item = initial.backlog.inventory.items[0];
    const packet = buildContextPacket(options(f, { selectedBacklogIds: [item.id] }));
    packet.backlog.selected[0].status = 'verified_closed';
    assert.throws(
      () => validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' }),
      (error) => error.code === 'STALE_CONTEXT_PACKET',
    );
    packet.backlog.selected[0].status = item.status;
    fs.appendFileSync(path.join(f.root, 'PLAN.md'), '\nchanged\n');
    assert.throws(
      () => validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' }),
      (error) => error.code === 'STALE_CONTEXT_PACKET',
    );
    assert.throws(
      () => buildContextPacket(options(f, { selectedBacklogIds: ['local:missing.md#deadbeefdeadbeef:1'] })),
      (error) => error.code === 'MISSING_BACKLOG_ITEM',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('refuses symlinked roots and packet objects that try to carry model authority', () => {
  const f = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-context-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'secret.md'), 'outside');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(f.root, 'secret.md'));
    assert.throws(
      () => buildContextPacket(options(f, { requiredRefs: [path.join(f.root, 'secret.md')] })),
      (error) => error.code === 'SYMLINK_CONTEXT_SOURCE',
    );
    assert.throws(
      () => buildContextPacket(options(f, { scope: { files_modified: ['../outside.js'] } })),
      (error) => error.code === 'CONTEXT_PATH_ESCAPE',
    );
    const packet = buildContextPacket(options(f));
    packet.model = 'opus';
    assert.throws(
      () => validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' }),
      (error) => error.code === 'CONTEXT_PACKET_AUTHORITY',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('both runtime adapters validate the same packet before the host launch', () => {
  const f = fixture();
  const packet = buildContextPacket(options(f, {
    policy: modelPolicy.POLICY,
    policyHash: modelPolicy.POLICY_HASH,
  }));
  const context = {
    ticket: 'T-33-06',
    subject: 'T-33-06',
    worktreePath: f.root,
    contextPacket: packet,
  };
  const claudeCalls = [];
  const claudeAdapter = createClaudeDispatchAdapter({
    capabilities: {
      supportedModels: Object.values(CLAUDE_MODEL_ALIASES),
      supportedEfforts: ['high', 'medium', 'max'],
      observedModel: true,
      observedEffort: true,
    },
    host: {
      launch: (selection) => {
        claudeCalls.push(selection);
        return transcriptEvidence({
          launch_id: 'claude-packet',
          applied_model: selection.model,
          applied_effort: selection.effort,
          observed_model: selection.model,
          observed_effort: selection.effort,
        });
      },
    },
  });
  const claude = createDispatchBoundary({ adapters: { claude: claudeAdapter }, recorder: () => true });
  const claudeResult = claude.dispatch({ runtime: 'claude', role: 'executor' }, context);
  assert.equal(claudeResult.receipt.compliance, 'verified');
  assert.equal(claudeCalls.length, 1);

  const codexCalls = [];
  const codexAdapter = createCodexDispatchAdapter({
    capabilities: {
      supportedModels: Object.values(CODEX_MODEL_IDS),
      supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      observedModel: false,
      observedEffort: false,
    },
    host: {
      launch: (selection) => {
        codexCalls.push(selection);
        return { launch_id: 'codex-packet', applied_model: selection.model, applied_effort: selection.reasoning_effort };
      },
    },
  });
  const codex = createDispatchBoundary({ adapters: { codex: codexAdapter }, recorder: () => true });
  const codexResult = codex.dispatch({ runtime: 'codex', role: 'executor' }, context);
  assert.equal(codexResult.receipt.compliance, 'verified');
  assert.equal(codexCalls.length, 1);
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('the real executor prompt carries the packet and no unrelated transcript', async () => {
  const f = fixture();
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const source = fs.readFileSync(path.join(__dirname, '../../plugins/delivery-pipeline/workflows/executors.mjs'), 'utf8')
    .replace(/^export const meta/m, 'const meta');
  const first = buildContextPacket(options(f, {
    policy: modelPolicy.POLICY,
    policyHash: modelPolicy.POLICY_HASH,
  }));
  const backlogItem = first.backlog.inventory.items[0];
  const packet = buildContextPacket(options(f, {
    policy: modelPolicy.POLICY,
    policyHash: modelPolicy.POLICY_HASH,
    selectedBacklogIds: [backlogItem.id],
    roleContext: {
      plan: path.join(f.root, 'PLAN.md'),
      scope: { files_modified: ['src-packet.js'] },
      acceptance: ['packet is complete'],
      verification: ['node tests/unit/context-packet.test.cjs'],
      backlog: [backlogItem.id],
    },
  }));
  const calls = [];
  const evidence = new WeakMap();
  const recorder = createDurableRecorder(path.join(f.root, 'receipts'));
  const capabilities = {
    supportedModels: [CLAUDE_MODEL_ALIASES.sonnet],
    supportedEfforts: ['medium'],
    observedModel: true,
    observedEffort: true,
  };
  const run = new AsyncFunction(
    'agent', 'parallel', 'phase', 'log', 'args', '__createClaudeWorkflowDispatch', source,
  );
  try {
    const result = await run(
      async (prompt, launchOptions) => {
        calls.push({ prompt, launchOptions });
        const value = { id: 'T-33-06', status: 'blocked', summary: 'tracer only' };
        evidence.set(value, transcriptEvidence({
          launch_id: 'executor-packet',
          applied_model: launchOptions.model,
          applied_effort: launchOptions.effort,
          observed_model: launchOptions.model,
          observed_effort: launchOptions.effort,
        }));
        return value;
      },
      async (thunks) => Promise.all(thunks.map((thunk) => thunk())),
      () => {},
      () => {},
      {
        contextPacketRequired: true,
        tickets: [{
          id: 'T-33-06',
          planPath: path.join(f.root, 'PLAN.md'),
          branch: 'ticket/T-33-06',
          worktreePath: f.root,
          prBase: 'main',
          model: 'claude-sonnet-5-5',
          effort: 'medium',
          signals: {},
          contextPacket: packet,
          contextPacketRequired: true,
        }],
      },
      (dispatchOptions) => createClaudeWorkflowDispatch({
        ...dispatchOptions,
        capabilities,
        recorder,
        applicationEvidence: ({ result: value }) => evidence.get(value),
        artifactConsumer: () => ({}),
      }),
    );
    assert.equal(result.length, 1);
    assert.equal(result[0].status, 'blocked');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes('<TARGETED-CONTEXT-PACKET>'));
    assert.ok(calls[0].prompt.includes(JSON.stringify(packet)));
    assert.ok(calls[0].prompt.includes(backlogItem.id));
    assert.ok(calls[0].prompt.includes('"empty":false'));
    assert.ok(!calls[0].prompt.includes('unrelated historical transcript'));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a selected-scope backlog inventory lists only the selected items', () => {
  const f = fixture();
  try {
    const all = buildContextPacket(options(f));
    const item = all.backlog.inventory.items[0];
    assert.ok(item, 'fixture must expose a backlog item');
    const packet = buildContextPacket(options(f, { selectedBacklogIds: [item.id], backlogInventory: 'selected' }));
    assert.deepEqual(packet.backlog.inventory.items.map((entry) => entry.id), [item.id]);
    assert.equal(packet.backlog.inventory.total_items, all.backlog.inventory.total_items);
    assert.equal(packet.backlog.inventory.matched_items, 1);
    assert.equal(packet.backlog.inventory.scope, 'selected');
    validateContextPacket(packet, { root: f.root, role: 'executor', subject: 'T-33-06' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a selected-scope inventory with an extra item is refused', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, '.planning', 'backlog', 'second.md'),
      '# Second item\n\nAnother complete backlog section for this fixture.\n');
    const all = buildContextPacket(options(f));
    const [first, second] = all.backlog.inventory.items;
    assert.ok(first && second, 'fixture must expose two backlog items');
    const packet = buildContextPacket(options(f, { selectedBacklogIds: [first.id], backlogInventory: 'selected' }));
    const mutated = JSON.parse(JSON.stringify(packet));
    mutated.backlog.inventory.items.push(second);
    assert.throws(
      () => validateContextPacket(mutated, { root: f.root, role: 'executor', subject: 'T-33-06' }),
      (error) => error.code === 'INVALID_CONTEXT_PACKET'
        && error.message === 'packet backlog inventory scope does not match its selection',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('an unknown backlogInventory value is refused', () => {
  const f = fixture();
  try {
    assert.throws(
      () => buildContextPacket(options(f, { backlogInventory: 'some' })),
      (error) => error.code === 'INVALID_BACKLOG_SELECTION',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('unique semantic content preserves distinct governing obligations and refuses tampering', () => {
  const api = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'COPY.md'), f.plan);
    const original = buildContextPacket(options(f, { requiredRefs: ['COPY.md', 'PLAN.md'] }));
    const encoded = api.encodeUniqueContent(original);
    assert.equal(encoded.dictionary.filter(entry => entry.sha256 === sha256(f.plan)).length, 1);
    assert.equal(encoded.obligations.filter(ref => ref.content_sha256 === sha256(f.plan)).length, 2);
    validateContextPacket(encoded);
    assert.equal(original.logical_source_obligations.filter(ref => ref.path === 'PLAN.md').length, 2);
    validateContextPacket(buildContextPacket(options(f, { uniqueContent: true })));
    const reversed = buildContextPacket(options(f, { requiredRefs: ['PLAN.md', 'COPY.md'] }));
    assert.equal(api.encodeUniqueContent(reversed).dictionary_sha256, encoded.dictionary_sha256);
    assert.equal(api.encodeUniqueContent(reversed).obligations_sha256, encoded.obligations_sha256);
    for (const alter of [value => value.obligations.pop(), value => value.dictionary[0].content += 'changed',
      value => value.obligations[0].content_sha256 = '0'.repeat(64), value => value.obligations[0].provenance = [], value => value.dictionary.push(value.dictionary[0]),
      value => value.schema = 'shipyard.semantic-content.v99']) {
      const value = JSON.parse(JSON.stringify(encoded)); alter(value);
      assert.throws(() => api.decodeUniqueContent(value));
    }
    fs.writeFileSync(path.join(f.root, 'COPY.md'), 'mutated');
    assert.throws(() => validateContextPacket(api.decodeUniqueContent(encoded)));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('encoding refuses a required governing source the packet does not carry', () => {
  const api = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
  const broken = { source_revision: 'a'.repeat(40), required_refs: [{ path: 'ADR.md', sha256: 'b'.repeat(64), bytes: 4 }], refs: [] };
  assert.throws(() => api.encodeUniqueContent(broken));
});

assert.ok(DEFAULT_TOKEN_CEILING >= 12000);

test('planning reference association derives linked root and pins graph/config without trusting packet roots', () => {
  const { execFileSync } = require('node:child_process');
  const api = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'planning-association-')));
  const reviewed = path.join(root, 'epic'), coordinator = path.join(root, 'coordinator');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  try {
    fs.mkdirSync(reviewed); git(reviewed, 'init', '-q');
    git(reviewed, '-c', 'user.name=test', '-c', 'user.email=test@test', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '-qm', 'source');
    git(reviewed, 'worktree', 'add', '--detach', coordinator, 'HEAD');
    fs.mkdirSync(path.join(coordinator, '.planning/graph'), { recursive: true });
    fs.writeFileSync(path.join(coordinator, '.planning/graph/tickets.json'), '{}');
    fs.writeFileSync(path.join(coordinator, '.planning/config.json'), '{}');
    const original = api.resolvePlanningReference({ worktree: reviewed, graphDir: path.join(coordinator, '.planning/graph') });
    assert.strictEqual(original.root, coordinator);
    assert.strictEqual(api.authenticatedPlanningRoot(reviewed, original), coordinator);
    assert.strictEqual(api.authenticatedPlanningRoot(reviewed), reviewed);
    assert.throws(() => api.authenticatedPlanningRoot(reviewed, { ...original, root: reviewed }), /changed/);
    assert.throws(() => api.resolvePlanningReference({ worktree: reviewed, graphDir: coordinator }), /placed/);
    assert.throws(() => api.planningReferencePath(coordinator, '.planning/../outside'), /unsafe/);
    fs.appendFileSync(path.join(coordinator, '.planning/config.json'), ' ');
    assert.throws(() => api.authenticatedPlanningRoot(reviewed, original), /changed/);
    const foreign = path.join(root, 'foreign'); fs.mkdirSync(foreign); git(foreign, 'init', '-q');
    fs.mkdirSync(path.join(foreign, '.planning/graph'), { recursive: true });
    fs.writeFileSync(path.join(foreign, '.planning/graph/tickets.json'), '{"tickets":{}}');
    assert.throws(() => api.resolvePlanningReference({ worktree: reviewed, graphDir: path.join(foreign, '.planning/graph') }), /unrelated/);
    const selected = api.resolvePlanningReference({ worktree: reviewed, graphDir: path.join(foreign, '.planning/graph'), repo: 'acme/app' });
    assert.strictEqual(api.authenticatedPlanningRoot(reviewed, selected), foreign);
    const keys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const linked = api.resolvePlanningReference({ worktree: reviewed, graphDir: original.directory });
    const overrides = { GIT_DIR: path.join(reviewed, '.git'), GIT_WORK_TREE: reviewed,
      GIT_COMMON_DIR: path.join(reviewed, '.git'), GIT_INDEX_FILE: path.join(root, 'unused-index') };
    try {
      for (const override of [...keys.map(key => ({ [key]: overrides[key] })), overrides]) {
        for (const key of keys) delete process.env[key];
        Object.assign(process.env, override);
        assert.throws(() => api.resolvePlanningReference({ worktree: reviewed,
          graphDir: selected.directory }), /unrelated/);
        assert.throws(() => api.authenticatedPlanningRoot(reviewed, { ...selected, repo: null }), /unrelated/);
        assert.deepEqual(api.resolvePlanningReference({ worktree: reviewed,
          graphDir: linked.directory }), linked);
        assert.strictEqual(api.authenticatedPlanningRoot(reviewed, linked), coordinator);
        assert.strictEqual(api.authenticatedPlanningRoot(reviewed, selected), foreign);
      }
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    fs.renameSync(path.join(coordinator, '.planning'), path.join(coordinator, 'planning'));
    fs.symlinkSync('planning', path.join(coordinator, '.planning'));
    assert.throws(() => api.resolvePlanningReference({ worktree: reviewed, graphDir: original.directory }), /real directories/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('explicit bounded semantic reconstruction preserves UTF-8 obligations and legacy defaults', () => {
  const api = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
  const legacy = 16 * 1024 * 1024, approved = 32 * 1024 * 1024;
  const content = '€'.repeat(3 * 1024 * 1024);
  const ref = { path: 'complete.md', content, bytes: Buffer.byteLength(content), sha256: sha256(content) };
  const packet = { source_revision: 'a'.repeat(40), refs: [ref, { ...ref, path: 'copy.md' }] };
  const rawBytes = Buffer.byteLength(JSON.stringify(packet));
  assert.ok(rawBytes > legacy && rawBytes <= approved);
  assert.throws(() => api.encodeUniqueContent(packet), /exceeds its bound/);
  const encoded = api.encodeUniqueContent(packet, approved);
  assert.equal(encoded.dictionary.length, 1);
  assert.equal(encoded.accounting.logical_content_bytes, ref.bytes * 2);
  assert.equal(encoded.obligations.length, 2);
  assert.deepEqual(api.decodeUniqueContent(encoded, approved), packet);
  assert.throws(() => api.decodeUniqueContent(encoded), /exceeds its bound/);
  for (const maximum of [0, Infinity, approved + 1, '33554432', null]) {
    assert.throws(() => api.encodeUniqueContent(packet, maximum), /unsupported semantic byte bound/);
    assert.throws(() => api.decodeUniqueContent(encoded, maximum), /unsupported semantic byte bound/);
  }
  const expanded = structuredClone(encoded);
  expanded.body.refs.push(...structuredClone(expanded.body.refs));
  assert.throws(() => api.decodeUniqueContent(expanded, approved), /exceeds its bound/);
  const incomplete = structuredClone(encoded); incomplete.obligations.pop();
  assert.throws(() => api.decodeUniqueContent(incomplete, approved), /logical obligations/);
  const oversizedEncoding = { ...encoded, padding: 'x'.repeat(approved) };
  assert.throws(() => api.decodeUniqueContent(oversizedEncoding, approved), /contract exceeds its bound/);
  for (const maximum of [legacy, approved]) {
    const boundary = { source_revision: 'a'.repeat(40), refs: [{ content: '' }, { content: '' }], padding: '' };
    const overhead = Buffer.byteLength(JSON.stringify(boundary));
    const each = Math.floor((maximum - overhead) / 2);
    for (const ref of boundary.refs) ref.content = 'é'.repeat(Math.floor(each / 2)) + 'x'.repeat(each % 2);
    boundary.padding = 'x'.repeat((maximum - overhead) % 2);
    assert.equal(Buffer.byteLength(JSON.stringify(boundary)), maximum);
    const accepted = api.encodeUniqueContent(boundary, maximum);
    assert.deepEqual(api.decodeUniqueContent(accepted, maximum), boundary);
    boundary.padding += 'x';
    assert.throws(() => api.encodeUniqueContent(boundary, maximum), /exceeds its bound/);
  }
});

done();
