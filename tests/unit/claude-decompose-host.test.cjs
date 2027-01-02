'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { transcriptEvidence: baseTranscriptEvidence } = require('./claude-test-evidence.cjs');
function transcriptEvidence(value) {
  return baseTranscriptEvidence({ ...value, ...(value.gsd_role === 'gsd-plan-checker'
    ? { output: { verdict: 'pass', summary: 'Completed fixture', findings: [] } } : {}) });
}
const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
const runtimeAdapters = require('../../plugins/delivery-pipeline/scripts/runtime-adapters.cjs');
const { ROLES, canonicalRequest, inlineReferences, trustedAgent, parseArguments,
  runDecomposition: nativeRunDecomposition, recoverDecomposition } = require('../../plugins/delivery-pipeline/scripts/claude-decompose-host.cjs');
const { createPlanningWriterLease, captureSealManifest } = require('../../plugins/delivery-pipeline/scripts/planning-writer-lease.cjs');
const { createDurableRecorder } = require('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
const { createClaudeCliLauncher, createClaudeRuntimeHost, verifyCompletedClaudeLaunch } = require('../../plugins/delivery-pipeline/scripts/claude-runtime-host.cjs');
const { runCli: runCodexDecomposeCli, defaultRunStoreDir } = require('../../plugins/delivery-pipeline/scripts/codex-decompose-host.cjs');
const { runCli: runCodexDeliveryCli } = require('../../plugins/delivery-pipeline/scripts/codex-delivery-host.cjs');

function runDecomposition(request, dependencies = {}) {
  return nativeRunDecomposition(request, { testWriterStateRoot: path.join(path.dirname(request.worktree), 'shared-writer'),
    ...dependencies });
}

const ADR_PATH = '.planning/architecture/ADR-TEST.md';
const ADR_TEXT = '# Test ADR\n';
const ADR_REF = { path: ADR_PATH, sha256: crypto.createHash('sha256').update(ADR_TEXT).digest('hex') };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-decompose-host-'));
  const worktree = path.join(root, 'project');
  const config = path.join(root, 'claude');
  fs.mkdirSync(worktree);
  fs.mkdirSync(path.join(config, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(config, 'gsd-core', 'references'), { recursive: true });
  execFileSync('git', ['init', '-q', worktree]);
  fs.mkdirSync(path.join(worktree, '.planning', 'architecture'), { recursive: true });
  fs.writeFileSync(path.join(worktree, ADR_PATH), ADR_TEXT);
  for (const role of Object.keys(ROLES)) {
    fs.writeFileSync(path.join(config, 'agents', `${role}.md`),
      `---\nname: ${role}\ndescription: Test agent\ntools: Bash, Read, Edit, Write, Glob, Grep\nmodel: claude-sonnet-5\neffort: xhigh\n---\nUse @gsd-core/references/required.md\n`);
  }
  fs.writeFileSync(path.join(config, 'gsd-core', 'references', 'required.md'), 'Required GSD instruction.\n');
  return { root, worktree, config, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function request(worktree, role) {
  return { phase: 38, worktree, role, prompt: 'Create the phase plan.', adr: ADR_PATH };
}

function preparedPhaseFixture() {
  const f = fixture();
  execFileSync('git', ['-C', f.worktree, 'config', 'user.name', 'Decompose Host Test']);
  execFileSync('git', ['-C', f.worktree, 'config', 'user.email', 'decompose-host@example.test']);
  fs.writeFileSync(path.join(f.worktree, 'README.md'), '# test\n');
  execFileSync('git', ['-C', f.worktree, 'add', 'README.md']);
  execFileSync('git', ['-C', f.worktree, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
  const phaseDir = path.join(fs.realpathSync(f.worktree), '.planning', 'phases', '38-test-phase');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), '# Context\n');
  fs.writeFileSync(path.join(phaseDir, '38-01-PLAN.md'), '# Plan\n');
  return { ...f, phaseDir };
}

function validateStubWriter({ scope, writerLease, leaseHandle, snapshot }) {
  const base_revision = execFileSync('git', ['-C', scope.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writerLease.assertFence({ token: leaseHandle.token, epoch: leaseHandle.epoch, base_revision });
  const own = scope.role === 'gsd-phase-researcher' ? ['38-RESEARCH.md']
    : scope.role === 'gsd-planner' ? ['38-01-PLAN.md'] : [];
  const foreign = writerLease.changedSince(snapshot).changed.filter((item) => !own.includes(item));
  if (foreign.length) throw Object.assign(new Error(`foreign phase edit: ${foreign.join(', ')}`), { code: 'FOREIGN_EDIT' });
}

function successDependencies(f, { store, writerLease, onLaunch, mutateEvidence } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      configRoot: f.config,
      store,
      preRecordValidation: validateStubWriter,
      ...(writerLease ? { writerLease } : {}),
      resolveDispatch: ({ runtime, role: boundaryRole, dispatch_id }) => ({
        ...policy.resolveDispatch({ runtime, role: boundaryRole, dispatch_id }),
      }),
      probe: () => ({ status: 'available', executable: 'claude', runtime_version: 'test' }),
      runtimeHostFactory: ({ recorder, controller, scope }) => ({
        recorder, controller, scope,
        capabilities: { supportedModels: Object.values(runtimeAdapters.CLAUDE_MODEL_ALIASES),
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'], observedModel: true, observedEffort: true },
        typedGsdCallback: async (prompt, options, launchedRole) => {
          calls.push({ prompt, options, launchedRole });
          if (onLaunch) await onLaunch();
          const evidence = transcriptEvidence({
            launch_id: `launch-${launchedRole}`, applied_model: options.model,
            applied_effort: options.effort, observed_model: options.model,
            observed_effort: options.effort, gsd_role: launchedRole,
            gsd_launch_mechanism: options.gsd_launch_mechanism,
          });
          if (mutateEvidence) mutateEvidence(evidence);
          return evidence;
        },
        applicationEvidence: ({ result }) => result,
      }),
    },
  };
}

const HELP_MARKERS = [
  '--model', '--effort', '--output-format', 'stream-json', '--session-id',
  '--permission-mode', '--permission-prompts', '--allowedTools', '--tools',
  '--restricted', '--strict-mcp-config', '--settings', '--setting-sources', '--agent', '--agents',
];

function fakeAvailableClaudeBin(root) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const script = path.join(bin, 'claude');
  fs.writeFileSync(script, `#!/usr/bin/env node
'use strict';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('claude 1.0.0 (fake)\\n'); process.exit(0); }
if (args[0] === '--help') { process.stdout.write(${JSON.stringify(HELP_MARKERS.join(' '))} + '\\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) + '\\n'); process.exit(0); }
process.exit(1);
`);
  fs.chmodSync(script, 0o755);
  return bin;
}

test('accepts exactly three canonical typed roles and rejects injected request authority', () => {
  const f = fixture();
  try {
    for (const role of Object.keys(ROLES)) {
      const scope = canonicalRequest(request(f.worktree, role));
      assert.equal(scope.ticket, 'T-38-DECOMPOSE');
      assert.equal(scope.role, role);
      assert.equal(scope.worktree, fs.realpathSync(f.worktree));
    }
    assert.equal(canonicalRequest({ ...request(f.worktree, 'gsd-planner'),
      prompt: 'Read CONTEXT.md\nPlan the phase.\n' }).prompt,
    'Read CONTEXT.md\nPlan the phase.\n');
    assert.throws(() => canonicalRequest(request(f.worktree, 'claude')), { code: 'UNSUPPORTED_ROLE' });
    assert.throws(() => canonicalRequest({ ...request(f.worktree, 'gsd-planner'), model: 'sonnet' }), { code: 'INVALID_INPUT' });
    assert.throws(() => canonicalRequest({ ...request(f.worktree, 'gsd-planner'), effort: 'low' }), { code: 'INVALID_INPUT' });
    assert.throws(() => canonicalRequest({ ...request(f.worktree, 'gsd-planner'), agentFile: '/tmp/evil' }), { code: 'INVALID_INPUT' });
    assert.throws(() => canonicalRequest({ ...request(f.worktree, 'gsd-planner'), signals: { critical: 'true' } }), { code: 'INVALID_SIGNAL' });
    const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
    assert.deepEqual(policy.COMPLEXITY_SIGNALS, ['normal', 'very-complex']);
    for (const complexity of [...policy.COMPLEXITY_SIGNALS, 'simple', 'moderate', 'complex', 'Normal', '']) {
      const accepted = (() => {
        try { canonicalRequest({ ...request(f.worktree, 'gsd-phase-researcher'), signals: { complexity } }); return true; }
        catch (error) {
          assert.equal(error.code, 'INVALID_SIGNAL');
          assert.match(error.message, /use normal or very-complex, or omit it$/);
          return false;
        }
      })();
      const resolved = (() => {
        try { policy.resolveDispatch({ runtime: 'claude', role: 'research', signals: { complexity } }); return true; }
        catch (error) { assert.equal(error.code, 'UNSUPPORTED_SIGNAL'); return false; }
      })();
      assert.equal(accepted, resolved, `the host and the policy agree on complexity ${JSON.stringify(complexity)}`);
    }
    assert.equal(canonicalRequest({ ...request(f.worktree, 'gsd-phase-researcher'), signals: {} }).signals.complexity, undefined);
    assert.deepEqual(parseArguments(['--capability-only']), { capabilityOnly: true });
    assert.deepEqual(parseArguments(['recover', '--dispatch', 'decompose-test']), { recoverDispatch: 'decompose-test' });
    assert.throws(() => parseArguments(['--host-module', 'evil.js']), { code: 'INVALID_INPUT' });
  } finally { f.clean(); }
});

test('inlines only bounded trusted GSD references and refuses missing or symlinked sources', () => {
  const f = fixture();
  try {
    const prompt = trustedAgent('gsd-planner', f.config);
    assert.match(prompt, /Required GSD instruction/);
    assert.doesNotMatch(prompt, /@gsd-core\/references\/required\.md/);
    assert.throws(() => inlineReferences('@gsd-core/references/../secrets.md', path.join(f.config, 'gsd-core')), { code: 'REFERENCE_UNAVAILABLE' });
    fs.rmSync(path.join(f.config, 'gsd-core', 'references', 'required.md'));
    fs.symlinkSync('/etc/hosts', path.join(f.config, 'gsd-core', 'references', 'required.md'));
    assert.throws(() => trustedAgent('gsd-planner', f.config), { code: 'REFERENCE_UNAVAILABLE' });
  } finally { f.clean(); }
});

function gsdTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gsd-fence-'));
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
  return { root, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const included = output => [...output.matchAll(/<gsd-reference source="([^"]+)">/g)].map(match => match[1]);

test('a GSD reference inside a fenced block stays literal while one outside it is inlined', () => {
  const tree = gsdTree({ 'references/a.md': 'Body A.\n', 'references/b.md': 'Body B.\n', 'workflows/executor.md': 'EXECUTOR BODY\n' });
  try {
    const source = ['Read @gsd-core/references/a.md first.', '```markdown', '<execution_context>',
      '@~/.claude/gsd-core/workflows/executor.md', '</execution_context>', '```', '~~~', '@gsd-core/workflows/executor.md', '~~~',
      '   ````', '```', '@gsd-core/workflows/executor.md', '````', 'Then @gsd-core/references/b.md.', ''].join('\n');
    const output = inlineReferences(source, tree.root);
    assert.deepEqual(included(output), ['references/a.md', 'references/b.md']);
    assert.doesNotMatch(output, /EXECUTOR BODY/);
    for (const literal of ['```markdown\n<execution_context>\n@~/.claude/gsd-core/workflows/executor.md\n</execution_context>\n```\n',
      '~~~\n@gsd-core/workflows/executor.md\n~~~\n', '   ````\n```\n@gsd-core/workflows/executor.md\n````\n'])
      assert.ok(output.includes(literal), 'the fenced block is copied byte for byte');
  } finally { tree.clean(); }
});

test('an inline triple backtick, a mismatched closer and an unclosed fence protect nothing', () => {
  const tree = gsdTree({ 'references/a.md': 'Body A.\n', 'references/b.md': 'Body B.\n', 'references/c.md': 'Body C.\n' });
  try {
    const inline = 'Use ```code``` then @gsd-core/references/a.md\n';
    assert.deepEqual(included(inlineReferences(inline, tree.root)), ['references/a.md']);
    const mismatched = '```\n@gsd-core/references/a.md\n~~~\n@gsd-core/references/b.md\n';
    assert.deepEqual(included(inlineReferences(mismatched, tree.root)), ['references/a.md', 'references/b.md']);
    const unclosed = 'Intro.\n```bash\necho start\n@gsd-core/references/a.md\nmiddle @gsd-core/references/b.md\n``\n@gsd-core/references/c.md\n';
    const output = inlineReferences(unclosed, tree.root);
    assert.deepEqual(included(output), ['references/a.md', 'references/b.md', 'references/c.md']);
    for (const text of ['Intro.\n```bash\necho start\n', 'middle ', 'Body A.', 'Body B.', 'Body C.'])
      assert.ok(output.includes(text), 'no text after an unclosed fence is lost: ' + text);
  } finally { tree.clean(); }
});

test('the GSD 1.21 planner chain keeps the executor documents its PLAN template quotes out of the 256 KiB planner prompt', () => {
  const kib = (label, size) => `${label}\n${'x'.repeat(size * 1024)}\n`;
  const template = ['# Phase prompt template', '```markdown', '<execution_context>', '@~/.claude/gsd-core/workflows/execute-plan.md',
    '@~/.claude/gsd-core/templates/summary.md', '@~/.claude/gsd-core/references/checkpoints.md', '</execution_context>', '```',
    kib('template body', 18), '```markdown', '@~/.claude/gsd-core/workflows/execute-plan.md', '@~/.claude/gsd-core/templates/summary.md',
    '@~/.claude/gsd-core/references/checkpoints.md', '```', ''].join('\n');
  const tree = gsdTree({
    'references/planner-guidance.md': kib('guidance', 60) + 'Schema: @~/.claude/gsd-core/templates/phase-prompt.md\n',
    'templates/phase-prompt.md': template,
    'references/planner-antipatterns.md': kib('antipatterns', 70),
    'workflows/execute-plan.md': kib('EXECUTE PLAN', 40) + '@~/.claude/gsd-core/references/git-integration.md\n',
    'references/checkpoints.md': kib('CHECKPOINTS', 36), 'templates/summary.md': kib('SUMMARY TEMPLATE', 12),
    'references/git-integration.md': kib('GIT INTEGRATION', 10) });
  try {
    const planner = kib('planner agent', 20) + 'See @~/.claude/gsd-core/references/planner-guidance.md and @~/.claude/gsd-core/references/planner-antipatterns.md.\n';
    const output = inlineReferences(planner, tree.root);
    assert.ok(Buffer.byteLength(output) <= 256 * 1024, 'the planner fits its bound');
    assert.deepEqual(included(output), ['references/planner-guidance.md', 'templates/phase-prompt.md', 'references/planner-antipatterns.md']);
    for (const executorDocument of ['EXECUTE PLAN', 'CHECKPOINTS', 'SUMMARY TEMPLATE', 'GIT INTEGRATION']) assert.doesNotMatch(output, new RegExp(executorDocument));
    assert.equal(output.split('@~/.claude/gsd-core/workflows/execute-plan.md').length - 1, 2, 'the template keeps both literal execution_context lines');
    fs.writeFileSync(path.join(tree.root, 'templates/phase-prompt.md'), template.replace(/```markdown/g, 'markdown:').replace(/^```$/gm, ''));
    assert.throws(() => inlineReferences(planner, tree.root), { code: 'REFERENCE_UNAVAILABLE', message: /exceeds the 256 KiB limit/ },
      'expanding the quoted executor documents would overflow the bound');
  } finally { tree.clean(); }
});

test('removes inert source model and effort fields before building the explicit typed agent', () => {
  const f = fixture();
  try {
    for (const role of Object.keys(ROLES)) {
      const agent = trustedAgent(role, f.config);
      assert.doesNotMatch(agent, /^model:/m);
      assert.doesNotMatch(agent, /^effort:/m);
      assert.match(agent, new RegExp(`name: ${role}`));
      assert.match(agent, /Required GSD instruction/);
    }
  } finally { f.clean(); }
});

test('routes each role through the boundary and durably records exact-role evidence', async () => {
  const f = fixture();
  try {
    execFileSync('git', ['-C', f.worktree, 'config', 'user.name', 'Decompose Host Test']);
    execFileSync('git', ['-C', f.worktree, 'config', 'user.email', 'decompose-host@example.test']);
    fs.writeFileSync(path.join(f.worktree, 'README.md'), '# test\n');
    execFileSync('git', ['-C', f.worktree, 'add', 'README.md']);
    execFileSync('git', ['-C', f.worktree, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
    const phaseDir = path.join(fs.realpathSync(f.worktree), '.planning', 'phases', '38-test-phase');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), '# Context\n');
    fs.writeFileSync(path.join(phaseDir, '38-01-PLAN.md'), '# Plan\n');
    for (const role of Object.keys(ROLES)) {
      const calls = [];
      const output = await runDecomposition(request(f.worktree, role), {
        configRoot: f.config,
        store: path.join(f.root, `store-${role}`),
        preRecordValidation: validateStubWriter,
        resolveDispatch: ({ runtime, role: boundaryRole, dispatch_id }) => ({
          ...policy.resolveDispatch({ runtime, role: boundaryRole, dispatch_id }),
        }),
        probe: () => ({ status: 'available', executable: 'claude', runtime_version: 'test' }),
        runtimeHostFactory: ({ recorder, controller, scope, gsdAgentRoot }) => ({
          recorder, controller, scope,
          capabilities: { supportedModels: Object.values(runtimeAdapters.CLAUDE_MODEL_ALIASES),
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'], observedModel: true, observedEffort: true },
          typedGsdCallback: async (prompt, options, launchedRole) => {
            const agent = fs.readFileSync(path.join(gsdAgentRoot, `${launchedRole}.md`), 'utf8');
            assert.doesNotMatch(agent, /^(model|effort):/m);
            calls.push({ prompt, options, launchedRole, gsdAgentRoot });
            return transcriptEvidence({
              launch_id: `launch-${launchedRole}`, applied_model: options.model,
              applied_effort: options.effort, observed_model: options.model,
              observed_effort: options.effort, gsd_role: launchedRole,
              gsd_launch_mechanism: options.gsd_launch_mechanism,
            });
          },
          applicationEvidence: ({ result }) => result,
        }),
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].launchedRole, role);
      const expected = policy.resolveDispatch({ runtime: 'claude',
        role: role === 'gsd-phase-researcher' ? 'research' : 'decomposition' });
      assert.equal(calls[0].options.model, expected.model);
      assert.equal(calls[0].options.effort, expected.effort);
      assert.equal(output.receipt.compliance, 'verified');
      assert.equal(output.receipt.gsd_role, role);
      assert.equal(output.receipt.applied_model, expected.model);
      assert.equal(output.receipt.applied_effort, expected.effort);
      const launchFiles = fs.readdirSync(path.join(f.root, `store-${role}`, 'launches'));
      assert.equal(launchFiles.length, 1);
      const launchPath = path.join(f.root, `store-${role}`, 'launches', launchFiles[0]);
      const savedLaunch = JSON.parse(fs.readFileSync(launchPath, 'utf8'));
      assert.equal(savedLaunch.dispatch_id, output.dispatch_id);
      assert.equal(savedLaunch.run_id, output.run_id);
      assert.equal(typeof savedLaunch.session_id, 'string');
      assert.ok(savedLaunch.tree_snapshot.digests);
      assert.equal(fs.statSync(launchPath).mode & 0o077, 0);
      assert.equal(fs.existsSync(calls[0].gsdAgentRoot), false);
      const files = fs.readdirSync(path.join(f.root, `store-${role}`, 'receipts'));
      assert.ok(files.some((file) => file.startsWith('record-')));
      const state = JSON.parse(fs.readFileSync(path.join(f.root, `store-${role}`, 'runs', 'runs.json'), 'utf8'));
      assert.equal(state.runs[output.run_id].run.state, 'completed');
      if (role === 'gsd-planner') {
        assert.equal(output.envelope.schema, 'shipyard.decomposition-result.v1');
        assert.equal(output.envelope.role, 'decomposition');
        assert.equal(output.envelope.plan_count, 2);
        assert.ok(fs.existsSync(output.envelope.artifact_index.path));
        const manifest = JSON.parse(fs.readFileSync(output.envelope.artifact_index.path, 'utf8'));
        assert.deepEqual(manifest.entries.map((entry) => entry.path).sort(), [
          path.join(phaseDir, '38-01-PLAN.md'),
          path.join(phaseDir, 'CONTEXT.md'),
        ].sort());
      } else {
        assert.equal(output.envelope, undefined);
      }
    }
  } finally { f.clean(); }
});

test('executable entrypoint rejects unsupported role before invoking Claude', () => {
  const f = fixture();
  try {
    const input = path.join(f.root, 'request.json');
    fs.writeFileSync(input, JSON.stringify(request(f.worktree, 'general-purpose')));
    const result = require('node:child_process').spawnSync(process.execPath,
      ['plugins/delivery-pipeline/scripts/claude-decompose-host.cjs', '--request-file', input],
      { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /UNSUPPORTED_ROLE/);
    assert.equal(result.stdout, '');
    const lines = result.stderr.split('\n');
    assert.match(lines[0], /UNSUPPORTED_ROLE/);
    assert.match(lines[1], /^hint\[UNSUPPORTED_ROLE\]: /);
  } finally { f.clean(); }
});

test('capability-only failure JSON keeps every existing key and adds a hint', () => {
  const f = fixture();
  try {
    fs.rmSync(path.join(f.config, 'agents', 'gsd-phase-researcher.md'));
    fs.symlinkSync('/etc/hosts', path.join(f.config, 'agents', 'gsd-phase-researcher.md'));
    const bin = fakeAvailableClaudeBin(f.root);
    const childEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      CLAUDE_CONFIG_DIR: f.config };
    for (const key of ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'SHIPYARD_RUNTIME',
      'GSD_RUNTIME', 'SHIPYARD_GSD_TOOLS', 'GSD_TOOLS', 'GSD_CORE_HOME']) delete childEnv[key];
    const result = require('node:child_process').spawnSync(process.execPath,
      ['plugins/delivery-pipeline/scripts/claude-decompose-host.cjs', '--capability-only'],
      {
        cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 10000,
        env: childEnv,
      });
    assert.equal(result.status, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, 'unavailable');
    assert.equal(payload.reason, 'REFERENCE_UNAVAILABLE');
    assert.equal(typeof payload.detail, 'string');
    assert.equal(payload.live_execution, 'not_run');
    assert.match(payload.hint, /^hint\[REFERENCE_UNAVAILABLE\]: .+ — remedy: .+$/);
  } finally { f.clean(); }
});

test('refuses missing, wrong, or cross-session typed role evidence', async () => {
  const f = preparedPhaseFixture();
  try {
    for (const invalid of [
      (evidence) => { delete evidence.gsd_agent_evidence; },
      (evidence) => { evidence.gsd_agent_evidence.session_start_agent_type = 'gsd-planner'; },
      (evidence) => { evidence.gsd_agent_evidence.transcript_agent_setting = 'gsd-planner'; },
      (evidence) => { evidence.gsd_agent_evidence.session_id = 'other-session'; },
      (evidence) => { evidence.observed_effort = 'high'; },
      (evidence) => { evidence.applied_effort = 'high'; },
      (evidence) => { evidence.observed_model = 'claude-sonnet-5'; },
    ]) {
      const store = path.join(f.root, `invalid-${crypto.randomUUID()}`);
      await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), {
        configRoot: f.config, store,
        resolveDispatch: ({ runtime, role, dispatch_id }) => policy.resolveDispatch({ runtime, role, dispatch_id }),
        probe: () => ({ status: 'available' }),
        runtimeHostFactory: ({ recorder }) => ({
          recorder,
          capabilities: { supportedModels: ['claude-sonnet-5-6'], supportedEfforts: ['xhigh'], observedModel: true, observedEffort: true },
          typedGsdCallback: async (prompt, options, role) => {
            const evidence = transcriptEvidence({ launch_id: `launch-${crypto.randomUUID()}`,
              applied_model: options.model, applied_effort: options.effort,
              observed_model: options.model, observed_effort: options.effort,
              gsd_role: role, gsd_launch_mechanism: options.gsd_launch_mechanism });
            invalid(evidence);
            return evidence;
          },
          applicationEvidence: ({ result }) => result,
        }),
      }));
      const receiptFiles = fs.existsSync(path.join(store, 'receipts'))
        ? fs.readdirSync(path.join(store, 'receipts')).filter((file) => file.startsWith('record-')) : [];
      assert.equal(receiptFiles.length, 0);
    }
  } finally { f.clean(); }
});

test('a second session planning the same worktree and phase is refused with WRITER_LEASED before any model launch', async () => {
  const f = preparedPhaseFixture();
  try {
    const stateRoot = fs.mkdtempSync(path.join(f.root, 'lease-state-'));
    const writerLease = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree), phaseDir: f.phaseDir, stateRoot });
    writerLease.acquire({ owner: 'other-session', base_revision: 'deadbeef' });
    const { deps, calls } = successDependencies(f, { store: path.join(f.root, 'store-second-session'), writerLease });
    await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps),
      (error) => error.code === 'WRITER_LEASED');
    assert.equal(calls.length, 0);
  } finally { f.clean(); }
});

test('Claude decomposition refuses a Codex-owned shared physical writer before typed launch', async () => {
  const f = preparedPhaseFixture();
  const sharedRoot = path.join(f.root, 'shared-writer');
  const lease = createPlanningWriterLease({ stateRoot: sharedRoot, worktree: f.worktree,
    phaseDir: f.phaseDir });
  const base = execFileSync('git', ['-C', f.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const owner = lease.acquire({ owner: 'codex-decompose', base_revision: base });
  const original = fs.readFileSync(lease.file, 'utf8');
  try {
    const { calls, deps } = successDependencies(f, { store: path.join(f.root, 'claude-attempt') });
    await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps),
      { code: 'WRITER_LEASED' });
    assert.equal(calls.length, 0);
    assert.equal(fs.readFileSync(lease.file, 'utf8'), original);
    lease.release(owner);
    const next = lease.acquire({ owner: 'claude-decompose', base_revision: base });
    assert.ok(next.epoch > owner.epoch);
    lease.release(next);
  } finally { f.clean(); }
});

test('a live Claude decomposition blocks both genuine Codex typed CLIs before a paid child', async () => {
  const f = preparedPhaseFixture();
  const sharedRoot = path.join(f.root, 'shared-writer');
  let entered;
  let unblock;
  const launched = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { unblock = resolve; });
  const { deps } = successDependencies(f, { store: path.join(f.root, 'claude-owner'),
    onLaunch: async () => { entered(); await held; } });
  const codexScope = { run_id: 'run-t4516-overlap', ticket: 'T-38-DECOMPOSE', phase: 38,
    worktree: f.worktree, runtime: 'codex', provider: 'openai' };
  const decomposeRequest = path.join(f.root, 'codex-decompose-request.json');
  const deliveryRequest = path.join(f.root, 'codex-delivery-request.json');
  fs.writeFileSync(decomposeRequest, JSON.stringify({ scope: codexScope,
    gsd_role: 'gsd-plan-checker', prompt: 'Check.' }));
  fs.writeFileSync(deliveryRequest, JSON.stringify({ scope: { ...codexScope, run_id: 'run-t4516-delivery' },
    role: 'decomposition', gsd_role: 'gsd-planner', context: { prompt: 'Plan.' } }));
  const owner = runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps);
  let childCalls = 0;
  const codexCapabilities = { supportedModels: ['gpt-6-luna', 'gpt-6.1-sol'],
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] };
  const probe = { status: 'available', executable: 'codex', runtime_version: '0.157.1', capabilities: codexCapabilities };
  try {
    await launched;
    const lease = createPlanningWriterLease({ stateRoot: sharedRoot, worktree: f.worktree,
      phaseDir: f.phaseDir });
    const original = fs.readFileSync(lease.file, 'utf8');
    await assert.rejects(runCodexDecomposeCli(['--args-file', decomposeRequest], { write() {} }, {
      testStateRoot: path.join(f.root, 'codex-private'), testWriterStateRoot: sharedRoot,
      capabilities: codexCapabilities, probe,
      spawn: () => { childCalls++; throw new Error('second paid child'); },
    }), { code: 'WRITER_LEASED' });
    await assert.rejects(runCodexDeliveryCli(['--args-file', deliveryRequest], { write() {} }, {
      testWriterStateRoot: sharedRoot, storageRoot: path.join(f.root, 'delivery-private'),
      capabilities: codexCapabilities, probe,
      spawn: () => { childCalls++; throw new Error('second paid child'); },
    }), { code: 'WRITER_LEASED' });
    assert.equal(childCalls, 0);
    assert.equal(fs.readFileSync(lease.file, 'utf8'), original);
    const codexReceipts = path.join(path.dirname(defaultRunStoreDir(codexScope,
      path.join(f.root, 'codex-private'))), 'receipts');
    const deliveryPrivate = path.join(f.root, 'delivery-private');
    assert.equal(fs.existsSync(codexReceipts), false);
    assert.equal(fs.existsSync(deliveryPrivate), false);
    unblock();
    const result = await owner;
    assert.equal(result.receipt.compliance, 'verified');
    const next = lease.acquire({ owner: 'next-typed-owner', base_revision: execFileSync('git',
      ['-C', f.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() });
    lease.release(next);
  } finally {
    unblock();
    await owner.catch(() => {});
    f.clean();
  }
});

function killedHostFixture(f, hostLaunchDir, record) {
  const { spawn, spawnSync } = require('node:child_process');
  const sharedRoot = path.join(f.root, 'shared-writer');
  const lease = createPlanningWriterLease({ stateRoot: sharedRoot, worktree: f.worktree, phaseDir: f.phaseDir });
  const base = execFileSync('git', ['-C', f.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const script = ['const mod = require(process.argv[1]);',
    'const lease = mod.createPlanningWriterLease({ stateRoot: process.argv[2], worktree: process.argv[3], phaseDir: process.argv[4] });',
    'process.stdout.write(JSON.stringify(lease.acquire({ owner: "killed-host", base_revision: process.argv[5], launch_dir: process.argv[6] })));'].join('\n');
  const held = JSON.parse(spawnSync(process.execPath, ['-e', script,
    path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/planning-writer-lease.cjs'),
    sharedRoot, f.worktree, f.phaseDir, base, hostLaunchDir], { encoding: 'utf8' }).stdout);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  fs.mkdirSync(hostLaunchDir, { recursive: true });
  fs.writeFileSync(path.join(hostLaunchDir, 'killed.launch.json'),
    JSON.stringify({ lease_epoch: held.epoch, writer_lease_file: lease.file, ...record(child.pid) }));
  return { lease, held, child };
}

test('after a killed Codex host a live native process keeps the lease against a Claude run, then the next run takes over', async () => {
  const f = preparedPhaseFixture();
  const codexScope = { run_id: 'run-killed-codex', ticket: 'T-38-DECOMPOSE', phase: 38,
    worktree: f.worktree, runtime: 'codex', provider: 'openai' };
  const codexLaunches = path.join(path.dirname(defaultRunStoreDir(codexScope, path.join(f.root, 'codex-private'))), 'launches');
  const { lease, held, child } = killedHostFixture(f, codexLaunches, (pid) => ({ process_spawned: { pid } }));
  try {
    const { deps, calls } = successDependencies(f, { store: path.join(f.root, 'store-after-codex') });
    await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps),
      (error) => error.code === 'WRITER_LEASED' && error.message.includes(`child pid ${child.pid}`));
    assert.equal(calls.length, 0);
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    const output = await runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps);
    assert.equal(output.receipt.compliance, 'verified');
    assert.equal(JSON.parse(fs.readFileSync(lease.file, 'utf8')).recovered_from_epoch, held.epoch);
  } finally {
    child.kill('SIGKILL');
    f.clean();
  }
});

test('after a killed Claude host a live child keeps the lease against a Codex run and names that pid', async () => {
  const f = preparedPhaseFixture();
  const claudeLaunches = path.join(f.root, 'store-killed-claude', 'launches');
  const { child } = killedHostFixture(f, claudeLaunches, (pid) => ({ child_pid: pid }));
  const codexScope = { run_id: 'run-after-claude', ticket: 'T-38-DECOMPOSE', phase: 38,
    worktree: f.worktree, runtime: 'codex', provider: 'openai' };
  const request = path.join(f.root, 'codex-decompose-request.json');
  fs.writeFileSync(request, JSON.stringify({ scope: codexScope, gsd_role: 'gsd-plan-checker', prompt: 'Check.' }));
  const capabilities = { supportedModels: ['gpt-6-luna', 'gpt-6.1-sol'],
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] };
  let childCalls = 0;
  try {
    await assert.rejects(runCodexDecomposeCli(['--args-file', request], { write() {} }, {
      testStateRoot: path.join(f.root, 'codex-private'), testWriterStateRoot: path.join(f.root, 'shared-writer'), capabilities,
      probe: { status: 'available', executable: 'codex', runtime_version: '0.157.1', capabilities },
      spawn: () => { childCalls++; throw new Error('paid child'); },
    }), (error) => error.code === 'WRITER_LEASED' && error.message.includes(`child pid ${child.pid}`));
    assert.equal(childCalls, 0);
  } finally {
    child.kill('SIGKILL');
    f.clean();
  }
});

test('different phases in the same worktree do not contend for the planning writer lease', async () => {
  const f = preparedPhaseFixture();
  try {
    const otherPhaseDir = path.join(fs.realpathSync(f.worktree), '.planning', 'phases', '39-other-phase');
    fs.mkdirSync(otherPhaseDir, { recursive: true });
    fs.writeFileSync(path.join(otherPhaseDir, 'CONTEXT.md'), '# Context\n');
    fs.writeFileSync(path.join(otherPhaseDir, '39-01-PLAN.md'), '# Plan\n');
    const stateRoot = fs.mkdtempSync(path.join(f.root, 'lease-state-'));
    const leaseA = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree), phaseDir: f.phaseDir, stateRoot });
    leaseA.acquire({ owner: 'holder-of-phase-38', base_revision: 'deadbeef' });
    const leaseB = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree), phaseDir: otherPhaseDir, stateRoot });
    const otherRequest = { phase: 39, worktree: f.worktree, role: 'gsd-plan-checker', prompt: 'Check the other phase.', adr: ADR_PATH };
    const { deps } = successDependencies(f, { store: path.join(f.root, 'store-phase-39'), writerLease: leaseB });
    const output = await runDecomposition(otherRequest, deps);
    assert.equal(output.receipt.compliance, 'verified');
  } finally { f.clean(); }
});

test('a lease takeover before sealing refuses with WRITER_FENCED and seals nothing', async () => {
  const f = preparedPhaseFixture();
  try {
    let clock = 1_000;
    const stateRoot = fs.mkdtempSync(path.join(f.root, 'lease-state-'));
    const writerLease = createPlanningWriterLease({
      worktree: fs.realpathSync(f.worktree), phaseDir: f.phaseDir, stateRoot, now: () => clock, ttlMs: 100,
    });
    const store = path.join(f.root, 'store-takeover');
    const { deps } = successDependencies(f, {
      store, writerLease,
      onLaunch: () => { clock += 500; writerLease.acquire({ owner: 'intruder', base_revision: 'deadbeef' }); },
    });
    await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps),
      (error) => error.code === 'WRITER_FENCED');
    assert.equal(fs.existsSync(path.join(store, 'decomposition-index')), false);
  } finally { f.clean(); }
});

test('a planner revision then a fresh checker bind the checked PLAN digests to the latest planner seal', async () => {
  const f = preparedPhaseFixture();
  try {
    const plan = path.join(f.phaseDir, '38-01-PLAN.md');
    const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const planDigests = (envelope) => Object.fromEntries(JSON.parse(fs.readFileSync(envelope.artifact_index.path, 'utf8'))
      .entries.map((entry) => [path.basename(entry.path), entry.sha256]));
    const revise = async (name, body) => runDecomposition(request(f.worktree, 'gsd-planner'),
      successDependencies(f, { store: path.join(f.root, name), onLaunch: () => { fs.writeFileSync(plan, body); } }).deps);
    const first = await revise('store-planner-one', '# Plan, first revision\n');
    const firstDigest = sha(plan);
    assert.equal(planDigests(first.envelope)['38-01-PLAN.md'], firstDigest);
    const second = await revise('store-planner-two', '# Plan, revised after checker findings\n');
    const secondDigest = sha(plan);
    assert.notEqual(secondDigest, firstDigest);
    assert.equal(planDigests(second.envelope)['38-01-PLAN.md'], secondDigest);
    assert.equal(planDigests(second.envelope)['CONTEXT.md'], planDigests(first.envelope)['CONTEXT.md']);
    assert.notEqual(second.envelope.artifact_index.sha256, first.envelope.artifact_index.sha256);
    const checked = await runDecomposition(request(f.worktree, 'gsd-plan-checker'),
      successDependencies(f, { store: path.join(f.root, 'store-checker-fresh') }).deps);
    const report = JSON.parse(fs.readFileSync(checked.artifact_index.path, 'utf8'));
    assert.deepEqual(report.plans.map((entry) => [path.basename(entry.path), entry.sha256]), [['38-01-PLAN.md', secondDigest]]);
  } finally { f.clean(); }
});

test('the planner launch seeds NN-VALIDATION.md from the GSD template (plan-phase step 5.5) and never overwrites it', async () => {
  const f = preparedPhaseFixture();
  try {
    const template = path.join(f.root, 'VALIDATION.template.md');
    fs.writeFileSync(template, '---\nphase: "{N}"\nslug: "{phase-slug}"\ncreated: "{date}"\n---\n\n# Phase {N} — Validation Strategy\n');
    fs.writeFileSync(path.join(f.phaseDir, '38-RESEARCH.md'), '# Research\n\n## Validation Architecture\n\nRun the unit suite.\n');
    const plan = path.join(f.phaseDir, '38-01-PLAN.md');
    const run = (name) => runDecomposition(request(f.worktree, 'gsd-planner'), {
      ...successDependencies(f, { store: path.join(f.root, name), onLaunch: () => { fs.writeFileSync(plan, `# Plan ${name}\n`); } }).deps,
      validationTemplate: template });
    const output = await run('store-seed');
    const validation = path.join(f.phaseDir, '38-VALIDATION.md');
    const body = fs.readFileSync(validation, 'utf8');
    assert.match(body, /^---\nphase: "38"\nslug: "test-phase"\ncreated: "\d{4}-\d{2}-\d{2}"\n---/);
    assert.match(body, /# Phase 38 — Validation Strategy/);
    const names = JSON.parse(fs.readFileSync(output.envelope.artifact_index.path, 'utf8')).entries.map((entry) => path.basename(entry.path)).sort();
    assert.deepEqual(names, ['38-01-PLAN.md', 'CONTEXT.md'], 'the seeded file is the planner baseline, not a planner output');
    fs.writeFileSync(validation, '# Kept validation strategy\n');
    await run('store-keep');
    assert.equal(fs.readFileSync(validation, 'utf8'), '# Kept validation strategy\n');
  } finally { f.clean(); }
});

test('VALIDATION.md is seeded only with Nyquist on and a Validation Architecture section, and a missing template refuses', async () => {
  const f = preparedPhaseFixture();
  try {
    const template = path.join(f.root, 'VALIDATION.template.md');
    fs.writeFileSync(template, '# Phase {N}\n');
    const research = path.join(f.phaseDir, '38-RESEARCH.md'), validation = path.join(f.phaseDir, '38-VALIDATION.md');
    const config = path.join(f.worktree, '.planning', 'config.json');
    const run = (name, templateFile = template) => runDecomposition(request(f.worktree, 'gsd-planner'), {
      ...successDependencies(f, { store: path.join(f.root, name) }).deps, validationTemplate: templateFile });
    fs.writeFileSync(research, '# Research\n\n## Validation Architecture\n');
    fs.writeFileSync(config, JSON.stringify({ workflow: { nyquist_validation: false } }));
    await run('store-nyquist-off');
    assert.equal(fs.existsSync(validation), false, 'Nyquist off seeds nothing');
    fs.rmSync(config);
    fs.writeFileSync(research, '# Research\n\nNo validation section.\n');
    await run('store-no-section');
    assert.equal(fs.existsSync(validation), false, 'research without a Validation Architecture section seeds nothing');
    fs.writeFileSync(research, '# Research\n\n## Validation Architecture\n');
    await assert.rejects(run('store-no-template', path.join(f.root, 'missing-template.md')), /GSD validation template is unavailable/);
    assert.equal(fs.existsSync(validation), false);
  } finally { f.clean(); }
});

test('a researcher revision after a planner seal resolves Open Questions, and the next planner and checker run on it', async () => {
  const f = preparedPhaseFixture();
  try {
    const research = path.join(f.phaseDir, '38-RESEARCH.md'), plan = path.join(f.phaseDir, '38-01-PLAN.md');
    fs.writeFileSync(research, '# Research\n\n## Open Questions\n\n1. Which store backs the cache?\n');
    const run = (role, name, onLaunch) => runDecomposition(request(f.worktree, role),
      successDependencies(f, { store: path.join(f.root, name), onLaunch }).deps);
    await run('gsd-planner', 'store-plan-one', () => { fs.writeFileSync(plan, '# Plan: Redis backs the cache\n'); });
    await assert.rejects(run('gsd-planner', 'store-plan-edits-research', () => {
      fs.writeFileSync(research, '# Research\n\n## Open Questions (RESOLVED)\n');
    }), (error) => error.code === 'FOREIGN_EDIT' || /FOREIGN_EDIT|foreign phase edit|outside the role seal outputs/.test(error.message));
    fs.writeFileSync(research, '# Research\n\n## Open Questions\n\n1. Which store backs the cache?\n');
    await run('gsd-phase-researcher', 'store-research-revision', () => {
      fs.writeFileSync(research, '# Research\n\n## Open Questions (RESOLVED)\n\n1. Which store backs the cache? RESOLVED: Redis, decided in 38-01-PLAN.md\n');
    });
    assert.match(fs.readFileSync(research, 'utf8'), /## Open Questions \(RESOLVED\)/);
    await run('gsd-planner', 'store-plan-two', () => { fs.writeFileSync(plan, '# Plan: Redis backs the cache (revised)\n'); });
    const checked = await run('gsd-plan-checker', 'store-checker-after-research');
    assert.ok(checked.artifact_index.path);
  } finally { f.clean(); }
});

test('a planner run over a phase whose CONTEXT carries the GSD padded name seals that file', async () => {
  const f = preparedPhaseFixture();
  try {
    fs.renameSync(path.join(f.phaseDir, 'CONTEXT.md'), path.join(f.phaseDir, '38-CONTEXT.md'));
    const output = await runDecomposition(request(f.worktree, 'gsd-planner'),
      successDependencies(f, { store: path.join(f.root, 'store-padded-context') }).deps);
    const names = JSON.parse(fs.readFileSync(output.envelope.artifact_index.path, 'utf8')).entries
      .map((entry) => path.basename(entry.path)).sort();
    assert.deepEqual(names, ['38-01-PLAN.md', '38-CONTEXT.md']);
  } finally { f.clean(); }
});

test('a foreign edit to the phase directory mid-run refuses with FOREIGN_EDIT, naming the path', async () => {
  const f = preparedPhaseFixture();
  try {
    const store = path.join(f.root, 'store-foreign-edit');
    const { deps } = successDependencies(f, {
      store,
      onLaunch: () => { fs.writeFileSync(path.join(f.phaseDir, 'stray.md'), 'stray\n'); },
    });
    await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps),
      (error) => error.code === 'FOREIGN_EDIT' && /stray\.md/.test(error.message)
        && error.message.includes(`dispatch_id=${error.dispatch_id}`)
        && error.message.includes(`run_id=${error.run_id}`));
    assert.equal(fs.existsSync(path.join(store, 'decomposition-index')), false);
  } finally { f.clean(); }
});

test('Claude live judgment roles refuse takeover and foreign edits before recorder files exist', async () => {
  for (const role of Object.keys(ROLES)) {
    for (const refusal of ['WRITER_FENCED', 'FOREIGN_EDIT']) {
      const f = preparedPhaseFixture();
      const store = path.join(f.root, `gate-${role}-${refusal}`);
      try {
        const original = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree),
          phaseDir: f.phaseDir, stateRoot: path.join(f.root, `writer-${role}-${refusal}`) });
        const writerLease = refusal === 'WRITER_FENCED' ? { ...original,
          assertFence() { throw Object.assign(new Error('writer taken over'), { code: 'WRITER_FENCED' }); },
        } : original;
        const { deps } = successDependencies(f, { store, writerLease,
          onLaunch: refusal === 'FOREIGN_EDIT'
            ? () => fs.writeFileSync(path.join(f.phaseDir, 'stray.md'), 'foreign\n') : undefined,
        });
        await assert.rejects(runDecomposition(request(f.worktree, role), deps), { code: refusal });
        assert.equal(fs.readdirSync(path.join(store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
      } finally { f.clean(); }
    }
  }
});

test('the planning writer lease releases on success and on failure so a following run acquires immediately', async () => {
  const f = preparedPhaseFixture();
  try {
    const successStateRoot = fs.mkdtempSync(path.join(f.root, 'lease-state-success-'));
    const successLease = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree), phaseDir: f.phaseDir, stateRoot: successStateRoot });
    const { deps: successDeps } = successDependencies(f, { store: path.join(f.root, 'store-release-success'), writerLease: successLease });
    const output = await runDecomposition(request(f.worktree, 'gsd-plan-checker'), successDeps);
    assert.equal(output.receipt.compliance, 'verified');
    assert.doesNotThrow(() => successLease.acquire({ owner: 'a-following-run', base_revision: 'deadbeef' }));

    const failureStateRoot = fs.mkdtempSync(path.join(f.root, 'lease-state-failure-'));
    const failureLease = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree), phaseDir: f.phaseDir, stateRoot: failureStateRoot });
    const { deps: failureDeps } = successDependencies(f, {
      store: path.join(f.root, 'store-release-failure'), writerLease: failureLease,
      mutateEvidence: (evidence) => { delete evidence.gsd_agent_evidence; },
    });
    await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), failureDeps),
      (error) => error.code === 'NONCOMPLIANT_RECEIPT');
    assert.doesNotThrow(() => failureLease.acquire({ owner: 'a-following-run', base_revision: 'deadbeef' }));
  } finally { f.clean(); }
});

function recoveryFixture(role, { cli = false, extraPlannerBaseline = false } = {}) {
  const f = preparedPhaseFixture();
  if (extraPlannerBaseline) fs.writeFileSync(path.join(f.phaseDir, '38-02-PLAN.md'), '# Unchanged plan\n');
  const worktree = fs.realpathSync(f.worktree);
  const repository = fs.realpathSync(path.resolve(worktree, execFileSync('git',
    ['-C', worktree, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()));
  const store = cli ? path.join(f.root, '.local', 'state', 'shipyard', 'claude-decompose',
    digestValue(`${repository}\n${worktree}\n38`)) : path.join(f.root, 'recovery-store');
  const dispatchId = `decompose-${crypto.randomUUID()}`;
  const runId = `decompose-${crypto.randomUUID()}`;
  const sessionId = crypto.randomUUID();
  const policyRole = role === 'gsd-phase-researcher' ? 'research' : 'decomposition';
  const resolution = policy.resolveDispatch({ runtime: 'claude', role: policyRole, dispatch_id: dispatchId });
  const writerLease = createPlanningWriterLease({ worktree: fs.realpathSync(f.worktree), phaseDir: f.phaseDir,
    stateRoot: path.join(f.root, 'shared-writer') });
  const head = execFileSync('git', ['-C', f.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const handle = writerLease.acquire({ owner: 'completed-host', base_revision: head });
  const snapshot = writerLease.snapshotTree();
  writerLease.release({ token: handle.token, epoch: handle.epoch });
  const changedPaths = role === 'gsd-plan-checker' ? []
    : [role === 'gsd-phase-researcher' ? '38-RESEARCH.md' : '38-01-PLAN.md'];
  for (const name of changedPaths) fs.writeFileSync(path.join(f.phaseDir, name), '# Completed artifact\n');
  const transcripts = path.join(store, 'transcripts');
  const nativeProject = path.join(f.config, 'projects', 'project-a');
  fs.mkdirSync(transcripts, { recursive: true, mode: 0o700 });
  fs.mkdirSync(nativeProject, { recursive: true });
  const nativeFile = path.join(nativeProject, `${sessionId}.jsonl`);
  const nativeRecords = [
    { type: 'agent-setting', sessionId, agentSetting: role },
    { type: 'assistant', sessionId, agentSetting: role, effort: resolution.effort,
      message: { role: 'assistant', model: resolution.model, content: 'completed' } },
  ];
  fs.writeFileSync(nativeFile, nativeRecords.map((item) => JSON.stringify(item)).join('\n') + '\n');
  const savedProject = path.join(transcripts, 'projects', 'project-a');
  fs.mkdirSync(savedProject, { recursive: true, mode: 0o700 });
  const savedNativeFile = path.join(savedProject, `${sessionId}.jsonl`);
  fs.copyFileSync(nativeFile, savedNativeFile);
  const startFile = path.join(transcripts, `${runId}-${sessionId}.session-start.json`);
  fs.writeFileSync(startFile, JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup',
    session_id: sessionId, transcript_path: nativeFile, agent_type: role,
    cwd: fs.realpathSync(f.worktree) }), { mode: 0o600 });
  const streamFile = path.join(transcripts, `${runId}-${sessionId}.jsonl`);
  fs.writeFileSync(streamFile, [
    { type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: 'completed' } },
    { type: 'result', session_id: sessionId, result: 'completed',
      structured_output: role === 'gsd-plan-checker'
        ? { verdict: 'pass', summary: 'Completed fixture', findings: [] } : { summary: 'Completed fixture' } },
  ].map((item) => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600 });
  const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const record = { dispatch_id: dispatchId, run_id: runId, session_id: sessionId,
    lease_epoch: handle.epoch, writer_lease_file: writerLease.file,
    tree_snapshot: snapshot, request: request(f.worktree, role),
    resolution, child_pid: 99999999, start_evidence_file: startFile, transcript_path: streamFile,
    native_transcript_path: nativeFile, saved_native_transcript: savedNativeFile,
    saved_native_transcript_sha256: digest(savedNativeFile),
    saved_native_transcript_bytes: fs.statSync(savedNativeFile).size,
    start_evidence_sha256: digest(startFile),
    binding: { repository, worktree, phase: 38, ticket: 'T-38-DECOMPOSE', run_id: runId,
      role, request_sha256: digestValue(JSON.stringify({ role, phase: 38, worktree,
        prompt: 'Create the phase plan.', signals: {} })), adr: ADR_REF, model: resolution.model,
      effort: resolution.effort, policy_hash: resolution.policy_hash ?? null,
      policy_version: resolution.policy_version ?? null, policy_id: resolution.policy_id ?? null,
      policy_rung: resolution.rung ?? null },
    completed: { stream_sha256: digest(streamFile), selection_sha256: digest(savedNativeFile),
      start_sha256: digest(startFile), changed_paths: changedPaths,
      artifact_digests: Object.fromEntries(changedPaths.map((name) => [name, digest(path.join(f.phaseDir, name))])),
      full_output_manifest: captureSealManifest({ role, phaseDir: f.phaseDir, snapshot,
        changed: changedPaths }) } };
  const launchFile = path.join(store, 'launches', `${digestValue(dispatchId)}.launch.json`);
  fs.mkdirSync(path.dirname(launchFile), { recursive: true, mode: 0o700 });
  const save = () => fs.writeFileSync(launchFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  save();
  const recorder = createDurableRecorder(path.join(store, 'receipts'));
  recorder.reserve(dispatchId);
  record.completed.reservation_at = recorder.getReservation(dispatchId).reserved_at;
  save();
  const priorConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = f.config;
  const deps = { store, writerLease, testWriterStateRoot: path.join(f.root, 'shared-writer'),
    resolveDispatch: ({ runtime, role: boundaryRole, dispatch_id }) => ({
      runtime, role: boundaryRole, dispatch_id, ...resolution,
    }),
    runtimeHostFactory: () => { throw new Error('recovery launched Claude'); },
  };
  return { ...f, store, dispatchId, runId, sessionId, nativeFile: savedNativeFile, originalNativeFile: nativeFile,
    streamFile, record, save,
    recorder, deps, finish: () => {
      if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = priorConfig;
      f.clean();
    } };
}

function digestValue(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

test('a live Claude launcher saves evidence that verifies identically after the native transcript disappears', async () => {
  const f = preparedPhaseFixture();
  try {
    const role = 'gsd-planner';
    const selection = policy.resolveDispatch({ runtime: 'claude', role: 'decomposition' });
    const sessionId = crypto.randomUUID();
    const runId = `decompose-${crypto.randomUUID()}`;
    const store = path.join(f.root, 'live-evidence');
    const transcriptDir = path.join(store, 'transcripts');
    const startFile = path.join(transcriptDir, `${runId}-${sessionId}.session-start.json`);
    const nativeDir = path.join(f.config, 'projects', 'project-a');
    fs.mkdirSync(nativeDir, { recursive: true });
    const nativeFile = path.join(nativeDir, `${sessionId}.jsonl`);
    fs.writeFileSync(nativeFile, [
      { type: 'agent-setting', sessionId, agentSetting: role },
      { type: 'assistant', sessionId, effort: selection.effort, agentSetting: role,
        message: { role: 'assistant', model: selection.model } },
    ].map(JSON.stringify).join('\n') + '\n');
    const stream = [
      { type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: 'completed' } },
      { type: 'result', session_id: sessionId, result: 'completed',
        structured_output: role === 'gsd-plan-checker'
        ? { verdict: 'pass', summary: 'Completed fixture', findings: [] } : { summary: 'Completed fixture' } },
    ].map(JSON.stringify).join('\n') + '\n';
    let spawned = 0;
    let completed = 0;
    const launch = createClaudeCliLauncher({
      scope: { run_id: runId, ticket: 'T-38-DECOMPOSE', phase: 38, worktree: f.worktree,
        runtime: 'claude', provider: 'anthropic' },
      gsdAgentRoot: path.join(f.config, 'agents'),
      transcriptDir, startEvidenceFile: startFile,
      env: { CLAUDE_CONFIG_DIR: f.config }, transcriptPollMs: 1,
      onChildSpawn: (pid) => { assert.equal(pid, 24038); spawned++; },
      onCompleted: () => { completed++; },
      spawn: (executable, args) => {
        const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
        const hookArgs = settings.hooks.SessionStart[0].hooks[0].args;
        assert.equal(hookArgs[hookArgs.indexOf('--evidence-file') + 1], startFile);
        fs.writeFileSync(startFile, JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup',
          session_id: sessionId, transcript_path: nativeFile, agent_type: role,
          cwd: path.resolve(f.worktree) }), { mode: 0o600 });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write() {}, end() {} };
        child.pid = 24038;
        process.nextTick(() => { child.stdout.emit('data', Buffer.from(stream)); child.emit('close', 0, null); });
        return child;
      },
    });
    const live = await launch('Create the plan.', { model: selection.model, effort: selection.effort,
      session_id: sessionId, gsd_role: role });
    assert.equal(spawned, 1);
    assert.equal(completed, 1);
    assert.ok(fs.existsSync(path.join(transcriptDir, 'projects', 'project-a', `${sessionId}.jsonl`)));
    fs.rmSync(nativeFile);
    const recovered = await verifyCompletedClaudeLaunch({ session_id: sessionId,
      start_evidence_file: startFile, transcript_path: live.applicationEvidence.transcript.path,
      model: selection.model, effort: selection.effort, gsd_role: role, worktree: f.worktree });
    assert.deepEqual(recovered.result, { status: live.status, summary: live.summary, output: live.output });
    assert.deepEqual(recovered.applicationEvidence.selection_evidence, live.applicationEvidence.selection_evidence);
    assert.deepEqual(recovered.applicationEvidence.gsd_agent_evidence, live.applicationEvidence.gsd_agent_evidence);
    assert.deepEqual(recovered.applicationEvidence.stream_evidence, live.applicationEvidence.stream_evidence);
  } finally { f.clean(); }
});

test('fixture launcher and no-relaunch recovery produce identical authenticated boundary receipt fields for one dispatch with a zero-padded plan', async () => {
  const f = preparedPhaseFixture();
  const store = path.join(f.root, 'same-dispatch-store');
  const role = 'gsd-planner';
  const nativeDir = path.join(f.config, 'projects', 'fixture-project');
  fs.mkdirSync(nativeDir, { recursive: true });
  let launches = 0;
  let originalNativeFile;
  try {
    const deps = {
      configRoot: f.config, store, testWriterStateRoot: path.join(f.root, 'shared-writer'),
      resolveDispatch: ({ runtime, role: boundaryRole, dispatch_id }) =>
        policy.resolveDispatch({ runtime, role: boundaryRole, dispatch_id }),
      probe: () => ({ status: 'available', executable: 'claude-fixture', runtime_version: 'fixture' }),
      runtimeHostFactory: (options) => createClaudeRuntimeHost({
        ...options, env: { CLAUDE_CONFIG_DIR: f.config }, transcriptPollMs: 1,
        spawn: (_executable, args) => {
          launches++;
          const schemaIndex = args.indexOf('--json-schema');
          assert.ok(schemaIndex >= 0, 'native completion must carry the summary schema');
          const outputSchema = JSON.parse(args[schemaIndex + 1]);
          assert.equal(outputSchema.required, undefined, 'the child is not asked to declare changed paths');
          assert.equal(outputSchema.properties.changed_paths, undefined);
          assert.equal(outputSchema.properties.summary.maxLength, 500);
          assert.ok(args[args.indexOf('--tools') + 1].split(',').includes('StructuredOutput'));
          assert.ok(args[args.indexOf('--allowedTools') + 1].split(',').includes('StructuredOutput'));
          const agent = JSON.parse(args[args.indexOf('--agents') + 1]);
          assert.ok(agent[role].tools.includes('StructuredOutput'));
          const sessionId = args[args.indexOf('--session-id') + 1];
          const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
          const hookArgs = settings.hooks.SessionStart[0].hooks[0].args;
          const startFile = hookArgs[hookArgs.indexOf('--evidence-file') + 1];
          originalNativeFile = path.join(nativeDir, `${sessionId}.jsonl`);
          fs.writeFileSync(originalNativeFile, [
            { type: 'agent-setting', sessionId, agentSetting: role },
            { type: 'assistant', sessionId,
              effort: policy.resolveDispatch({ runtime: 'claude', role: 'decomposition' }).effort,
              agentSetting: role,
              message: { role: 'assistant',
                model: policy.resolveDispatch({ runtime: 'claude', role: 'decomposition' }).model, content: 'completed' } },
          ].map(JSON.stringify).join('\n') + '\n');
          fs.writeFileSync(startFile, JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup',
            session_id: sessionId, transcript_path: originalNativeFile, agent_type: role,
            cwd: fs.realpathSync(f.worktree) }), { mode: 0o600 });
          fs.writeFileSync(path.join(f.phaseDir, '038-01-PLAN.md'), '# Completed plan\n');
          const stream = [
            { type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: 'completed' } },
            { type: 'result', session_id: sessionId, result: 'Long native narrative. '.repeat(100),
              structured_output: { summary: 'Completed padded plan' } },
          ].map(JSON.stringify).join('\n') + '\n';
          const child = new EventEmitter();
          child.pid = 99999999;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = { write() {}, end() {} };
          process.nextTick(() => { child.stdout.emit('data', Buffer.from(stream)); child.emit('close', 0, null); });
          return child;
        },
      }),
    };
    const live = await runDecomposition(request(f.worktree, role), deps);
    assert.equal(launches, 1);
    assert.equal(live.envelope.summary, 'Completed padded plan');
    const recorder = createDurableRecorder(path.join(store, 'receipts'));
    const originalReservation = recorder.getReservation(live.dispatch_id);
    assert.ok(originalReservation?.reserved_at);
    const liveRecord = recorder.getVerifiedRecord(live.dispatch_id);
    assert.ok(liveRecord, 'launcher receipt must come from the authenticated boundary record');
    assert.deepEqual(liveRecord.receipt, live.receipt);
    const launchFile = path.join(store, 'launches', `${digestValue(live.dispatch_id)}.launch.json`);
    const launch = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
    assert.equal(launch.native_transcript_path, originalNativeFile);
    assert.equal(launch.completed.reservation_at, originalReservation.reserved_at);
    const recordFile = path.join(store, 'receipts', `record-${digestValue(live.dispatch_id)}.json`);
    fs.rmSync(recordFile);
    assert.deepEqual(recorder.getReservation(live.dispatch_id), { ...originalReservation, recorded: false });
    fs.rmSync(originalNativeFile);
    const recoveryDeps = { ...deps,
      runtimeHostFactory: () => { throw new Error('recovery relaunched Claude'); },
    };
    const recovered = await recoverDecomposition(live.dispatch_id, recoveryDeps);
    assert.equal(launches, 1, 'recovery must make zero additional launcher calls');
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.envelope.summary, 'Completed padded plan');
    assert.equal(live.recovered, undefined);
    assert.equal(recovered.dispatch_id, live.dispatch_id);
    assert.equal(recovered.run_id, live.run_id);
    const recoveredRecord = recorder.getVerifiedRecord(live.dispatch_id);
    assert.ok(recoveredRecord, 'recovered receipt must be authenticated by the boundary recorder');
    assert.deepEqual(recoveredRecord.receipt, recovered.receipt);
    assert.deepEqual(recoveredRecord.resolution, liveRecord.resolution);
    assert.deepEqual(Object.keys(recovered.receipt).sort(), Object.keys(live.receipt).sort());
    for (const field of Object.keys(live.receipt)) {
      assert.deepEqual(recovered.receipt[field], live.receipt[field], `same-dispatch receipt field ${field}`);
    }
    assert.equal(recovered.receipt.dispatch_id, originalReservation.dispatch_id);
    assert.equal(recovered.receipt.gsd_role, role);
    const selection = policy.resolveDispatch({ runtime: 'claude', role: 'decomposition' });
    assert.equal(recovered.receipt.applied_model, selection.model);
    assert.equal(recovered.receipt.applied_effort, selection.effort);
    assert.equal(recovered.receipt.selection_evidence.source, 'claude-session-assistant-transcript');
    assert.equal(recovered.receipt.gsd_agent_evidence.session_start_agent_type, role);
    assert.equal(recovered.receipt.gsd_agent_evidence.transcript_agent_setting, role);
    assert.ok(recovered.receipt.stream_evidence.records >= 2);
    assert.equal(recovered.receipt.transcript.sha256, live.receipt.transcript.sha256);
    assert.equal(recovered.receipt.policy_hash, live.receipt.policy_hash);
    assert.equal(recovered.receipt.policy_version, live.receipt.policy_version);
    assert.equal(recovered.receipt.compliance_proof.dispatch_id, originalReservation.dispatch_id);
    assert.equal(recorder.getReservation(live.dispatch_id).reserved_at, originalReservation.reserved_at);
  } finally { f.clean(); }
});

test('a missing child pid or failed synchronous pid persistence kills Claude before stdin', async () => {
  const f = preparedPhaseFixture();
  try {
    for (const pid of [undefined, -1, 24038]) {
      let stdinWrites = 0;
      let kills = 0;
      let persisted = 0;
      const launch = createClaudeCliLauncher({
        scope: { run_id: `decompose-${crypto.randomUUID()}`, ticket: 'T-38-DECOMPOSE',
          phase: 38, worktree: f.worktree, runtime: 'claude', provider: 'anthropic' },
        gsdAgentRoot: path.join(f.config, 'agents'), env: { CLAUDE_CONFIG_DIR: f.config },
        onChildSpawn: () => { persisted++; throw new Error('synchronous pid write failed'); },
        spawn: () => {
          const child = new EventEmitter();
          child.pid = pid;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = { write() { stdinWrites++; }, end() {} };
          child.kill = () => { kills++; return true; };
          return child;
        },
      });
      const selection = policy.resolveDispatch({ runtime: 'claude', role: 'decomposition' });
      await assert.rejects(launch('Create the plan.', { model: selection.model,
        effort: selection.effort, session_id: crypto.randomUUID(), gsd_role: 'gsd-planner' }),
      { code: 'RUNTIME_UNAVAILABLE' });
      assert.equal(stdinWrites, 0);
      assert.equal(kills, 1);
      assert.equal(persisted, pid === 24038 ? 1 : 0);
    }
  } finally { f.clean(); }
});

test('a completed saved Claude launch recovers one receipt per judgment role with its original dispatch', async () => {
  for (const role of Object.keys(ROLES)) {
    const f = recoveryFixture(role);
    try {
      if (role === 'gsd-phase-researcher') fs.rmSync(f.originalNativeFile);
      const output = await recoverDecomposition(f.dispatchId, f.deps);
      assert.equal(output.dispatch_id, f.dispatchId);
      assert.equal(output.run_id, f.runId);
      assert.equal(output.receipt.dispatch_id, f.dispatchId);
      assert.equal(output.receipt.compliance, 'verified');
      assert.equal(output.receipt.gsd_role, role);
      assert.equal(output.result.output.summary, 'Completed fixture');
      assert.equal(f.recorder.getReservation(f.dispatchId).recorded, true);
      assert.equal(role === 'gsd-planner', Boolean(output.envelope));
      await assert.rejects(recoverDecomposition(f.dispatchId, f.deps), { code: 'RECOVERY_ALREADY_RECORDED' });
    } finally { f.finish(); }
  }
});

test('Claude planner recovery retains original digests for unchanged PLAN and CONTEXT', async () => {
  const f = recoveryFixture('gsd-planner', { extraPlannerBaseline: true });
  try {
    assert.deepEqual(Object.keys(f.record.completed.full_output_manifest).sort(),
      ['38-01-PLAN.md', '38-02-PLAN.md', 'CONTEXT.md']);
    assert.equal(f.record.completed.full_output_manifest['38-02-PLAN.md'].origin, 'unchanged-baseline');
    const output = await recoverDecomposition(f.dispatchId, f.deps);
    assert.equal(output.receipt.compliance, 'verified');
    assert.equal(f.recorder.getReservation(f.dispatchId).recorded, true);
  } finally { f.finish(); }
});

test('Claude planner recovery refuses altered unchanged PLAN with no durable record', async () => {
  const f = recoveryFixture('gsd-planner', { extraPlannerBaseline: true });
  try {
    fs.writeFileSync(path.join(f.phaseDir, '38-02-PLAN.md'), '# Tampered after completion\n');
    await assert.rejects(recoverDecomposition(f.dispatchId, f.deps), { code: 'FOREIGN_EDIT' });
    assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
  } finally { f.finish(); }
});

test('legacy Claude recovery refuses a different original writer namespace before takeover', async () => {
  const f = recoveryFixture('gsd-planner');
  try {
    f.record.writer_lease_file = path.join(f.store, 'writer', 'legacy', 'lease.json');
    f.save();
    const currentLease = f.deps.writerLease.file;
    const original = fs.readFileSync(currentLease);
    await assert.rejects(recoverDecomposition(f.dispatchId, f.deps), { code: 'LEGACY_WRITER_STATE' });
    assert.deepEqual(fs.readFileSync(currentLease), original);
    assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
  } finally { f.finish(); }
});

test('Claude recovery refuses a missing original full seal manifest with no recorder mutation', async () => {
  const f = recoveryFixture('gsd-planner', { extraPlannerBaseline: true });
  try {
    delete f.record.completed.full_output_manifest;
    f.save();
    await assert.rejects(recoverDecomposition(f.dispatchId, f.deps),
      { code: 'RECOVERY_EVIDENCE_INCOMPLETE' });
    assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
  } finally { f.finish(); }
});

test('a separate native process recovers the private reservation through the shared writer gate', () => {
  const f = recoveryFixture('gsd-planner', { cli: true });
  try {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: f.config, SHIPYARD_RUNTIME: 'claude' };
    for (const key of ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'GSD_RUNTIME',
      'SHIPYARD_GSD_TOOLS', 'GSD_TOOLS', 'GSD_CORE_HOME']) delete env[key];
    const hostFile = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/claude-decompose-host.cjs');
    const script = `require(${JSON.stringify(hostFile)}).recoverDecomposition(${JSON.stringify(f.dispatchId)}, `
      + `{ store: ${JSON.stringify(f.store)}, testWriterStateRoot: ${JSON.stringify(path.join(f.root, 'shared-writer'))}, `
      + `configRoot: ${JSON.stringify(f.config)} }).then(value => process.stdout.write(JSON.stringify(value)), `
      + `error => { process.stderr.write(String(error.stack || error)); process.exitCode = 1; });`;
    const result = require('node:child_process').spawnSync(process.execPath,
      ['-e', script],
      { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 10000, env });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.receipt.dispatch_id, f.dispatchId);
    assert.equal(output.recovered, true);
    assert.equal(f.recorder.getReservation(f.dispatchId).recorded, true);
  } finally { f.finish(); }
});

test('recovery refuses missing reservations, incomplete transcripts, mismatched selection, altered artifacts and live pids', async () => {
  const cases = [
    { code: 'RECOVERY_NO_RESERVATION', mutate: (f) => fs.rmSync(path.join(f.store, 'receipts'), { recursive: true }) },
    { code: 'RECOVERY_EVIDENCE_MISSING', mutate: (f) => fs.rmSync(f.streamFile) },
    { code: 'RECOVERY_ARTIFACT_ALTERED', mutate: (f) => fs.rmSync(f.record.start_evidence_file) },
    { code: 'RECOVERY_EVIDENCE_MISSING', mutate: (f) => fs.rmSync(f.nativeFile) },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { delete f.record.completed; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_MISSING', mutate: (f) => {
      fs.writeFileSync(f.nativeFile, JSON.stringify({ type: 'agent-setting', sessionId: f.sessionId,
        agentSetting: 'gsd-planner' }) + '\n');
      f.record.completed.selection_sha256 = digestValue(fs.readFileSync(f.nativeFile)); f.save();
    } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => {
      const records = fs.readFileSync(f.nativeFile, 'utf8').trim().split('\n').map(JSON.parse);
      records[1].effort = 'high';
      fs.writeFileSync(f.nativeFile, records.map(JSON.stringify).join('\n') + '\n');
      f.record.completed.selection_sha256 = digestValue(fs.readFileSync(f.nativeFile)); f.save();
    } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => {
      const records = fs.readFileSync(f.nativeFile, 'utf8').trim().split('\n').map(JSON.parse);
      records[1].message.model = 'claude-sonnet-5';
      fs.writeFileSync(f.nativeFile, records.map(JSON.stringify).join('\n') + '\n');
      f.record.completed.selection_sha256 = digestValue(fs.readFileSync(f.nativeFile)); f.save();
    } },
    { code: 'RECOVERY_ARTIFACT_ALTERED', mutate: (f) => fs.appendFileSync(f.streamFile, '\n') },
    { code: 'RECOVERY_ARTIFACT_ALTERED', mutate: (f) => {
      fs.appendFileSync(f.record.start_evidence_file, ' ');
    } },
    { code: 'FOREIGN_EDIT', mutate: (f) => fs.writeFileSync(path.join(f.phaseDir, 'stray.md'), 'stray\n') },
    { code: 'RECOVERY_ARTIFACT_ALTERED', mutate: (f) => fs.writeFileSync(path.join(f.phaseDir, '38-01-PLAN.md'), '# tampered\n') },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { delete f.record.child_pid; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { f.record.child_pid = -1; f.save(); } },
    { code: 'RECOVERY_UNKNOWN_LIVE', mutate: (f) => { f.record.child_pid = process.pid; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { f.record.request.prompt = 'Substituted'; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { f.record.binding.policy_hash = 'substituted'; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { f.record.completed.reservation_at = 'substituted'; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { f.record.lease_epoch++; f.save(); } },
    { code: 'RECOVERY_ARTIFACT_ALTERED', mutate: (f) => { f.record.saved_native_transcript_bytes++; f.save(); } },
    { code: 'RECOVERY_EVIDENCE_INCOMPLETE', mutate: (f) => { f.record.saved_native_transcript = f.streamFile; f.save(); } },
    { code: 'FOREIGN_EDIT', mutate: (f) => { f.record.completed.changed_paths = []; f.save(); } },
  ];
  for (const { code, mutate } of cases) {
    const f = recoveryFixture('gsd-planner');
    try {
      mutate(f);
      await assert.rejects(recoverDecomposition(f.dispatchId, f.deps), { code });
      assert.notEqual(f.recorder.getReservation(f.dispatchId)?.recorded, true);
      if (fs.existsSync(path.join(f.store, 'receipts'))) {
        assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
      }
    } finally { f.finish(); }
  }
});

test('unknown Claude process probe refuses every judgment role without recorder mutation', async () => {
  const originalKill = process.kill;
  for (const role of Object.keys(ROLES)) {
    const f = recoveryFixture(role);
    try {
      process.kill = (pid, signal) => {
        if (pid === f.record.child_pid) throw Object.assign(new Error('unknown probe'), { code: 'EACCES' });
        return originalKill(pid, signal);
      };
      await assert.rejects(recoverDecomposition(f.dispatchId, f.deps), { code: 'RECOVERY_UNKNOWN_LIVE' });
      assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
      assert.equal(f.recorder.getReservation(f.dispatchId).recorded, false);
    } finally { process.kill = originalKill; f.finish(); }
  }
});

test('Claude recovery fences takeover and foreign edits at the recorder boundary for every judgment role', async () => {
  for (const role of Object.keys(ROLES)) {
    for (const refusal of ['WRITER_FENCED', 'FOREIGN_EDIT']) {
      const f = recoveryFixture(role);
      try {
        let fenceChecks = 0;
        let changeChecks = 0;
        const original = f.deps.writerLease;
        const writerLease = { ...original,
          assertFence(input) {
            fenceChecks++;
            if (refusal === 'WRITER_FENCED' && fenceChecks === 2) {
              throw Object.assign(new Error('writer taken over before record'), { code: 'WRITER_FENCED' });
            }
            return original.assertFence(input);
          },
          changedSince(snapshot) {
            if (refusal === 'FOREIGN_EDIT' && ++changeChecks === 2) {
              fs.writeFileSync(path.join(f.phaseDir, 'stray.md'), 'outside declaration\n');
            }
            return original.changedSince(snapshot);
          },
        };
        await assert.rejects(recoverDecomposition(f.dispatchId, { ...f.deps, writerLease }), { code: refusal });
        assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
        assert.equal(f.recorder.getReservation(f.dispatchId).recorded, false);
      } finally { f.finish(); }
    }
  }
});

test('Claude recovery aborts a provisional role record when ownership changes before finalize', async () => {
  for (const role of Object.keys(ROLES)) {
    for (const refusal of ['WRITER_FENCED', 'FOREIGN_EDIT']) {
      const f = recoveryFixture(role);
      try {
        const original = f.deps.writerLease;
        let afterRecord = 0;
        const writerLease = { ...original,
          assertFence(input) {
            if (f.recorder.getReservation(f.dispatchId).recorded) {
              afterRecord++;
              if (refusal === 'WRITER_FENCED') {
                throw Object.assign(new Error('writer taken over after record'), { code: 'WRITER_FENCED' });
              }
              fs.writeFileSync(path.join(f.phaseDir, 'stray.md'), 'foreign after record\n');
            }
            return original.assertFence(input);
          },
        };
        await assert.rejects(recoverDecomposition(f.dispatchId, { ...f.deps, writerLease }), { code: refusal });
        assert.equal(afterRecord, 1);
        assert.equal(fs.readdirSync(path.join(f.store, 'receipts')).filter((name) => name.startsWith('record-')).length, 0);
        assert.equal(f.recorder.getReservation(f.dispatchId).recorded, false);
      } finally { f.finish(); }
    }
  }
});

test('decomposition seals plans whose phase prefix has leading zeros', async () => {
  const f = preparedPhaseFixture();
  try {
    fs.renameSync(path.join(f.phaseDir, '38-01-PLAN.md'), path.join(f.phaseDir, '038-01-PLAN.md'));
    const { deps } = successDependencies(f, { store: path.join(f.root, 'zero-padded-store') });
    const output = await nativeRunDecomposition(request(f.worktree, 'gsd-planner'), deps);
    assert.ok(output.envelope);
  } finally { f.clean(); }
});

const HOST_SCRIPT = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/claude-decompose-host.cjs');

function hostEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'SHIPYARD_RUNTIME',
    'GSD_RUNTIME', 'SHIPYARD_GSD_TOOLS', 'GSD_TOOLS', 'GSD_CORE_HOME']) delete env[key];
  return env;
}

test('request-file launch with a broken environment refuses with hints and creates no state', () => {
  const f = fixture();
  try {
    const home = path.join(f.root, 'home');
    fs.mkdirSync(home);
    const requestFile = path.join(f.root, 'request.json');
    fs.writeFileSync(requestFile, JSON.stringify(request(f.worktree, 'gsd-planner')));
    const env = hostEnv({ HOME: home, PATH: '/nonexistent-shipyard-bin', CLAUDE_CONFIG_DIR: f.config });
    const result = require('node:child_process').spawnSync(process.execPath,
      [HOST_SCRIPT, '--request-file', requestFile], { cwd: f.root, encoding: 'utf8', timeout: 20000, env });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /hint\[[A-Z_]+\]:/);
    assert.equal(fs.existsSync(path.join(home, '.local', 'state', 'shipyard', 'claude-decompose')), false);
    assert.equal(fs.existsSync(path.join(f.worktree, '.planning', 'phases')), false);
  } finally { f.clean(); }
});

test('--preflight starts nothing and exits by its result', () => {
  const f = fixture();
  try {
    const home = path.join(f.root, 'home');
    fs.mkdirSync(home);
    const env = hostEnv({ HOME: home, PATH: '/nonexistent-shipyard-bin', CLAUDE_CONFIG_DIR: f.config });
    const result = require('node:child_process').spawnSync(process.execPath, [HOST_SCRIPT, '--preflight'],
      { cwd: f.worktree, encoding: 'utf8', timeout: 20000, env });
    const payload = JSON.parse(result.stdout.split('\n').filter((line) => line.startsWith('{')).pop());
    assert.equal(payload.schema, 'shipyard.host-preflight.v1');
    assert.equal(result.status, payload.ok ? 0 : 1);
    assert.equal(fs.existsSync(path.join(home, '.local')), false);
  } finally { f.clean(); }
});

test('--preflight parses alone and with --request-file', () => {
  assert.equal(parseArguments(['--preflight']).preflightOnly, true);
  const both = parseArguments(['--preflight', '--request-file', 'r.json']);
  assert.equal(both.preflightOnly, true);
  assert.equal(both.requestFile, 'r.json');
});

test('a launch whose preflight passes keeps preflight JSON off stdout', () => {
  const f = preparedPhaseFixture();
  try {
    const home = path.join(f.root, 'home');
    fs.mkdirSync(home);
    const bin = fakeAvailableClaudeBin(f.root);
    const requestFile = path.join(f.root, 'request.json');
    fs.writeFileSync(requestFile, JSON.stringify(request(f.worktree, 'gsd-planner')));
    const env = hostEnv({ HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: f.config });
    const result = require('node:child_process').spawnSync(process.execPath, [HOST_SCRIPT, '--request-file', requestFile],
      { cwd: f.root, encoding: 'utf8', timeout: 30000, env });
    assert.match(result.stderr, /preflight: ok/);
    assert.doesNotMatch(result.stdout, /shipyard\.host-preflight\.v1/);
  } finally { f.clean(); }
});

test('recover --dispatch runs an environment preflight before it creates run-controller state', () => {
  const f = recoveryFixture('gsd-planner', { cli: true });
  try {
    const env = { ...hostEnv({ HOME: f.root, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: f.config }), CODEX_SANDBOX: 'seatbelt' };
    const result = require('node:child_process').spawnSync(process.execPath,
      [HOST_SCRIPT, 'recover', '--dispatch', f.dispatchId], { cwd: f.root, encoding: 'utf8', timeout: 30000, env });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^[A-Z_]+: preflight found/m);
    assert.match(result.stderr, /hint\[AMBIGUOUS_RUNTIME\]/);
    assert.equal(fs.existsSync(path.join(f.store, 'recovery-runs')), false);
  } finally { f.finish(); }
});

test('recover --dispatch does not probe the Claude CLI, which recovery never launches', () => {
  const f = recoveryFixture('gsd-planner', { cli: true });
  try {
    const env = hostEnv({ HOME: f.root, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: f.config });
    const result = require('node:child_process').spawnSync(process.execPath,
      [HOST_SCRIPT, 'recover', '--dispatch', f.dispatchId], { cwd: f.root, encoding: 'utf8', timeout: 30000, env });
    assert.match(result.stderr, /preflight: ok/, result.stderr);
    assert.doesNotMatch(result.stderr, /RUNTIME_UNAVAILABLE|preflight found/, result.stderr);
  } finally { f.finish(); }
});

test('recovery runs its environment gate with the original scope before any controller exists', async () => {
  const f = recoveryFixture('gsd-planner');
  try {
    let gated;
    let controllers = 0;
    await assert.rejects(recoverDecomposition(f.dispatchId, { ...f.deps,
      environmentGate: (scope) => { gated = scope.worktree; throw Object.assign(new Error('gate'), { code: 'RUNTIME_UNAVAILABLE' }); },
      controllerFactory: () => { controllers += 1; throw new Error('controller must not be built'); } }),
    { code: 'RUNTIME_UNAVAILABLE' });
    assert.equal(gated, fs.realpathSync(f.worktree));
    assert.equal(controllers, 0);
  } finally { f.finish(); }
});

test('a repository identity failure keeps its own code instead of SCOPE_MISMATCH', () => {
  const f = fixture();
  try {
    const odd = path.join(f.root, 'semi;colon');
    fs.renameSync(f.worktree, odd);
    assert.throws(() => canonicalRequest(request(odd, 'gsd-planner')), { code: 'REPOSITORY_IDENTITY_INVALID' });
  } finally { f.clean(); }
});

test('--preflight with a request on a path no identity can carry reports the finding, exits 1 and starts nothing', () => {
  const f = fixture();
  try {
    const odd = path.join(f.root, 'semi;colon');
    fs.renameSync(f.worktree, odd);
    const requestFile = path.join(f.root, 'request.json');
    fs.writeFileSync(requestFile, JSON.stringify(request(odd, 'gsd-planner')));
    const home = path.join(f.root, 'home');
    fs.mkdirSync(home);
    const bin = fakeAvailableClaudeBin(f.root);
    const env = hostEnv({ HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: f.config });
    const check = require('node:child_process').spawnSync(process.execPath,
      [HOST_SCRIPT, '--preflight', '--request-file', requestFile], { cwd: f.root, encoding: 'utf8', timeout: 30000, env });
    assert.equal(check.status, 1, check.stderr);
    const payload = JSON.parse(check.stdout.split('\n').filter((line) => line.startsWith('{')).pop());
    assert.deepEqual(payload.findings.map((item) => item.code), ['REPOSITORY_IDENTITY_INVALID']);
    assert.match(check.stderr, /hint\[REPOSITORY_IDENTITY_INVALID\]/);
    assert.doesNotMatch(check.stderr, /^REPOSITORY_IDENTITY_INVALID:/m);
    assert.equal(fs.existsSync(path.join(home, '.local')), false);
  } finally { f.clean(); }
});

test('config root follows CLAUDE_CONFIG_DIR, then HOME/.claude, and ignores CLAUDE_HOME', () => {
  const f = fixture();
  try {
    const home = path.join(f.root, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
    const bin = fakeAvailableClaudeBin(f.root);
    const run = (extra) => {
      const env = hostEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, ...extra });
      delete env.CLAUDE_CONFIG_DIR;
      Object.assign(env, extra);
      const result = require('node:child_process').spawnSync(process.execPath, [HOST_SCRIPT, '--capability-only'],
        { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 20000, env });
      return JSON.parse(result.stdout);
    };
    const unset = run({ CLAUDE_HOME: f.config });
    assert.notEqual(unset.status, 'available');
    assert.ok(JSON.stringify(unset).includes(path.join(home, '.claude')));
    assert.ok(!JSON.stringify(unset).includes(f.config));
    const set = run({ CLAUDE_CONFIG_DIR: f.config });
    assert.equal(set.status, 'available');
  } finally { f.clean(); }
});

test('the seal repository is the shared identity for a worktree under a path with a space', () => {
  const f = fixture();
  try {
    const spaced = path.join(f.root, 'with space');
    fs.renameSync(f.worktree, spaced);
    const scope = canonicalRequest(request(spaced, 'gsd-planner'));
    assert.equal(scope.repository, require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs')
      .repositoryIdentity(spaced));
    assert.equal(scope.repository, fs.realpathSync(path.join(spaced, '.git')));
  } finally { f.clean(); }
});

test('a seal subject with the old owner/repo form verifies through acceptedRepositoryValues', () => {
  const f = fixture();
  try {
    const arch = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
    const { decompositionAdr } = require('../../plugins/delivery-pipeline/scripts/planning-result-sealer.cjs');
    fs.mkdirSync(path.join(f.worktree, '.planning/architecture'), { recursive: true });
    fs.writeFileSync(path.join(f.worktree, ADR_PATH), ADR_TEXT);
    const adr = decompositionAdr.resolveAdr(f.worktree, ADR_PATH);
    const accepted = arch.acceptedRepositoryValues(f.worktree);
    const repository = arch.repositoryIdentity(f.worktree);
    const legacy = accepted.find((value) => value !== repository && /^[^/\s]+\/[^/\s]+$/.test(value));
    const forms = [repository, ...(legacy ? [legacy] : [])];
    for (const form of forms) {
      const subject = arch.buildSubject('decomposition-seal', { phase: 3, repository: form, adr: adr.sha256 });
      assert.equal(decompositionAdr.assertDecompositionSubject(subject, { worktree: f.worktree, repository, adr, acceptedRepositories: accepted }).repository, form);
    }
    const old = arch.buildSubject('decomposition-seal', { phase: 3, repository: 'owner/repo', adr: adr.sha256 });
    assert.equal(decompositionAdr.assertDecompositionSubject(old, { worktree: f.worktree, repository, adr, acceptedRepositories: [...accepted, 'owner/repo'] }).repository, 'owner/repo');
  } finally { f.clean(); }
});

for (const verdict of ['pass', 'issues_found', 'blocked', 'missing']) {
  test('Claude checker independently seals semantic ' + verdict, async () => {
    const f = preparedPhaseFixture();
    try {
      const { deps } = successDependencies(f, { store: path.join(f.root, 'store'),
        mutateEvidence(value) {
          value.output = verdict === 'missing' ? { summary: 'Completed.' } : {
            verdict, summary: 'Original checker conclusion.', findings: verdict === 'issues_found'
              ? [{ severity: 'blocker', message: 'Binding failed.' }] : [],
          };
        } });
      if (verdict === 'missing') {
        await assert.rejects(runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps),
          { code: 'CHECKER_VERDICT_UNVERIFIED' });
      } else {
        const result = await runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps);
        assert.equal(result.receipt.compliance, 'verified');
        assert.equal(result.verdict, verdict);
        assert.equal(result.status, verdict === 'pass' ? 'completed' : verdict);
        assert.equal(result.envelope, undefined);
        assert.equal(JSON.parse(fs.readFileSync(result.artifact_index.path)).verdict, verdict);
      }
    } finally { f.clean(); }
  });
}

test('Claude plan checker prompt keeps commands at the worktree root', async () => {
  const f = preparedPhaseFixture();
  try {
    const { deps, calls } = successDependencies(f, { store: path.join(f.root, 'store'),
      mutateEvidence(value) {
        value.output = { verdict: 'issues_found', summary: 'Advisory only.', findings: [{ severity: 'info', message: 'Note.' }] };
      } });
    const result = await runDecomposition(request(f.worktree, 'gsd-plan-checker'), deps);
    assert.match(calls[0].prompt, /Run commands from the worktree root, without `cd`\./);
    assert.equal(result.status, 'completed');
    assert.equal(result.verdict, 'issues_found');
  } finally { f.clean(); }
});
