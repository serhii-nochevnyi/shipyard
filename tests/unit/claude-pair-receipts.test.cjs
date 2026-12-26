'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const TOOL = path.join(ROOT, 'tests/smoke/claude-pair-receipts.cjs');
const EVIDENCE = path.join(ROOT, 'docs/audits/phase58/release-evidence.json');
const tool = require(TOOL);
const policy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
const { CLAUDE_MODEL_ALIASES } = require('../../plugins/delivery-pipeline/scripts/runtime-adapters.cjs');

const EXPECTED = [
  ['sonnet-low', 'sonnet', 'low', 'pr-sentinel', {}],
  ['sonnet-medium', 'sonnet', 'medium', 'executor', {}],
  ['sonnet-high', 'sonnet', 'high', 'ci-fix', {}],
  ['sonnet-xhigh', 'sonnet', 'xhigh', 'executor', { critical: true }],
  ['opus-high', 'opus', 'high', 'arch-review', { critical: true }],
];

const scratch = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (...dirs) => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); };

function row(pair, index) {
  const selection = { model: pair.model, effort: pair.effort };
  return {
    key: pair.key,
    model: pair.model,
    effort: pair.effort,
    role: pair.role,
    dispatch_id: `pair-${pair.key}-id`,
    receipt_file: `record-${String(index).repeat(64)}.json`,
    compliance: 'verified',
    requested: { ...selection },
    applied: { ...selection },
    observed: { ...selection },
  };
}

function good() {
  return {
    schema: tool.SCHEMA,
    policy_version: policy.POLICY_VERSION,
    source_head: 'a'.repeat(40),
    pairs: tool.pairs().map(row),
  };
}

const check = (evidence) => tool.validateEvidence(evidence, { policyVersion: policy.POLICY_VERSION });

function cli(args, env = {}) {
  const home = scratch('pair-receipts-home-');
  const bin = scratch('pair-receipts-bin-');
  try {
    const result = spawnSync(process.execPath, [TOOL, ...args], {
      encoding: 'utf8',
      timeout: 30000,
      env: { PATH: bin, HOME: home, ...env },
    });
    return { ...result, homeEntries: fs.readdirSync(home) };
  } finally {
    cleanup(home, bin);
  }
}

test('pairs() lists the five changed Claude pairs and derives every model from the aliases', () => {
  const listed = tool.pairs();
  assert.equal(listed.length, 5);
  assert.deepEqual(tool.REQUIRED_KEYS, EXPECTED.map(([key]) => key));
  listed.forEach((pair, index) => {
    const [key, alias, effort, role, signals] = EXPECTED[index];
    assert.deepEqual(Object.keys(pair).sort(), ['effort', 'key', 'model', 'role', 'signals']);
    assert.equal(pair.key, key);
    assert.equal(pair.model, CLAUDE_MODEL_ALIASES[alias]);
    assert.equal(pair.effort, effort);
    assert.equal(pair.role, role);
    assert.deepEqual(pair.signals, signals);
  });
});

test('every pair is exactly what the canonical Claude policy resolves for its role and signals', () => {
  for (const pair of tool.pairs()) {
    const resolved = policy.resolveDispatch({ runtime: 'claude', role: pair.role, signals: { ...pair.signals } });
    assert.equal(pair.model, resolved.model, pair.key);
    assert.equal(pair.effort, resolved.effort, pair.key);
  }
});

test('no pair rides a role the dispatch boundary reserves for a phase subject', () => {
  const { PHASE_ONLY_ROLES } = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
  assert.ok(PHASE_ONLY_ROLES.length > 0);
  for (const pair of tool.pairs()) {
    assert.ok(!PHASE_ONLY_ROLES.includes(pair.role), `${pair.key}: ${pair.role}`);
  }
});

test('a well-formed evidence file validates', () => {
  const result = check(good());
  assert.deepEqual(result, { ok: true, errors: [] });
});

const CASES = [
  ['a missing pair', (e) => { e.pairs.pop(); }, 'opus-high'],
  ['an extra pair', (e) => { e.pairs.push({ ...e.pairs[0], key: 'opus-xhigh', dispatch_id: 'pair-extra-id' }); }, 'opus-xhigh'],
  ['a repeated key', (e) => { e.pairs[1] = { ...e.pairs[0], dispatch_id: 'pair-other-id' }; }, 'sonnet-low'],
  ['a repeated dispatch_id', (e) => { e.pairs[1].dispatch_id = e.pairs[0].dispatch_id; }, 'sonnet-medium'],
  ['an empty dispatch_id', (e) => { e.pairs[2].dispatch_id = ''; }, 'sonnet-high'],
  ['a blank dispatch_id', (e) => { e.pairs[2].dispatch_id = '   '; }, 'sonnet-high'],
  ['compliance other than verified', (e) => { e.pairs[3].compliance = 'unverified'; }, 'sonnet-xhigh'],
  ['a requested model that differs', (e) => { e.pairs[0].requested.model = CLAUDE_MODEL_ALIASES.opus; }, 'sonnet-low'],
  ['a requested effort that differs', (e) => { e.pairs[1].requested.effort = 'high'; }, 'sonnet-medium'],
  ['an applied model that differs', (e) => { e.pairs[2].applied.model = CLAUDE_MODEL_ALIASES.opus; }, 'sonnet-high'],
  ['an applied effort that differs', (e) => { e.pairs[3].applied.effort = 'high'; }, 'sonnet-xhigh'],
  ['an observed model that differs', (e) => { e.pairs[4].observed.model = CLAUDE_MODEL_ALIASES.sonnet; }, 'opus-high'],
  ['an observed effort that differs', (e) => { e.pairs[4].observed.effort = 'xhigh'; }, 'opus-high'],
  ['a receipt_file with a slash', (e) => { e.pairs[1].receipt_file = 'nested/record.json'; }, 'sonnet-medium'],
  ['an absolute receipt_file', (e) => { e.pairs[1].receipt_file = '/Users/someone/record.json'; }, 'sonnet-medium'],
  ['a receipt_file with a backslash', (e) => { e.pairs[2].receipt_file = 'dir\\record.json'; }, 'sonnet-high'],
  ['a numeric role', (e) => { e.pairs[4].role = 7; }, 'opus-high'],
  ['a numeric dispatch_id', (e) => { e.pairs[0].dispatch_id = 42; }, 'sonnet-low'],
  ['a non-string compliance', (e) => { e.pairs[2].compliance = true; }, 'sonnet-high'],
  ['a model that is not the current alias', (e) => {
    const stale = 'claude-sonnet-5-5';
    const target = e.pairs[0];
    target.model = stale;
    for (const stage of ['requested', 'applied', 'observed']) target[stage].model = stale;
  }, 'sonnet-low'],
  ['an unexpected row field', (e) => { e.pairs[0].transcript = 'free text'; }, 'sonnet-low'],
];

for (const [name, mutate, key] of CASES) {
  test(`validateEvidence rejects ${name} and names the row ${key}`, () => {
    const evidence = good();
    mutate(evidence);
    const result = check(evidence);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.some((message) => message.includes(key)), result.errors.join('\n'));
  });
}

test('validateEvidence rejects a wrong schema and names the field', () => {
  const evidence = good();
  evidence.schema = 'shipyard.release-pair-evidence.v0';
  const result = check(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => message.includes('schema')));
});

test('validateEvidence rejects a policy_version different from the argument', () => {
  const evidence = good();
  const result = tool.validateEvidence(evidence, { policyVersion: 'adr-014.v0' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => message.includes('policy_version')));
});

for (const head of ['', 'abc', 'g'.repeat(40), 'A'.repeat(40), 'a'.repeat(41), 7, null]) {
  test(`validateEvidence rejects source_head ${JSON.stringify(head)}`, () => {
    const evidence = good();
    evidence.source_head = head;
    const result = check(evidence);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => message.includes('source_head')));
  });
}

test('validateEvidence rejects an unexpected top-level field', () => {
  const evidence = good();
  evidence.home = '/Users/someone';
  const result = check(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => message.includes('home')));
});

test('validateEvidence reports a pairs value that is not an array', () => {
  const evidence = good();
  evidence.pairs = { 'sonnet-low': {} };
  const result = check(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => message.includes('pairs')));
});

test('validateEvidence reports a row that is not an object without throwing', () => {
  const evidence = good();
  evidence.pairs[2] = 'not a row';
  const result = check(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => message.includes('pairs[2]')));
});

const NOT_OBJECTS = [
  ['undefined', undefined], ['null', null], ['a string', 'text'], ['a number', 7],
  ['a boolean', true], ['an empty array', []], ['an array holding evidence', [good()]],
];

for (const [name, value] of NOT_OBJECTS) {
  test(`validateEvidence returns not-ok for ${name} and never throws`, () => {
    const result = tool.validateEvidence(value, { policyVersion: policy.POLICY_VERSION });
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  });
}

test('validateEvidence never throws when the options argument is missing or malformed', () => {
  for (const options of [undefined, null, 'x', 3, {}]) {
    const result = tool.validateEvidence(good(), options);
    assert.equal(typeof result.ok, 'boolean');
    assert.ok(Array.isArray(result.errors));
  }
});

test('--validate accepts a good file and prints release evidence ok', () => {
  const dir = scratch('pair-receipts-validate-');
  try {
    const file = path.join(dir, 'evidence.json');
    fs.writeFileSync(file, JSON.stringify(good(), null, 2));
    const result = cli(['--validate', file]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /release evidence ok/);
    assert.deepEqual(result.homeEntries, []);
  } finally {
    cleanup(dir);
  }
});

test('--validate rejects a broken copy, prints each error and exits 1', () => {
  const dir = scratch('pair-receipts-broken-');
  try {
    const evidence = good();
    evidence.pairs[0].compliance = 'unverified';
    evidence.pairs[4].observed.effort = 'xhigh';
    const file = path.join(dir, 'evidence.json');
    fs.writeFileSync(file, JSON.stringify(evidence, null, 2));
    const result = cli(['--validate', file]);
    assert.equal(result.status, 1);
    const output = `${result.stdout}${result.stderr}`;
    assert.ok(output.includes('sonnet-low'));
    assert.ok(output.includes('opus-high'));
    assert.doesNotMatch(output, /release evidence ok/);
  } finally {
    cleanup(dir);
  }
});

test('--validate exits 1 for a missing file and for text that is not JSON', () => {
  const dir = scratch('pair-receipts-missing-');
  try {
    const missing = cli(['--validate', path.join(dir, 'absent.json')]);
    assert.equal(missing.status, 1);
    assert.doesNotMatch(missing.stdout, /release evidence ok/);
    const file = path.join(dir, 'garbage.json');
    fs.writeFileSync(file, '{ not json');
    const garbage = cli(['--validate', file]);
    assert.equal(garbage.status, 1);
    assert.doesNotMatch(garbage.stdout, /release evidence ok/);
  } finally {
    cleanup(dir);
  }
});

test('--live without --worktree exits 2 with a usage line and starts no other process', () => {
  const result = cli(['--live']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/i);
  assert.doesNotMatch(result.stderr, /ENOENT|spawn|claude: not found/);
  assert.deepEqual(result.homeEntries, []);
});

test('unknown and incomplete arguments exit 2 with the usage line', () => {
  for (const args of [[], ['--bogus'], ['--validate'], ['--live', '--worktree'], ['--validate', 'a', '--live']]) {
    const result = cli(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /usage/i);
  }
});

test('the committed release evidence validates when it exists', {
  skip: fs.existsSync(EVIDENCE) ? false : 'the operator records the evidence at the checkpoint',
}, () => {
  const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
  const result = check(evidence);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(evidence.pairs.length, 5);
  assert.doesNotMatch(fs.readFileSync(EVIDENCE, 'utf8'), /\/Users\/|\/home\/|\/private\/|\/var\/folders\//);
});

test('pairs() and validateEvidence never touch the home directory', () => {
  const home = scratch('pair-receipts-purity-');
  const before = process.env.HOME;
  process.env.HOME = home;
  try {
    tool.pairs();
    check(good());
    check(null);
    assert.deepEqual(fs.readdirSync(home), []);
  } finally {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    cleanup(home);
  }
});

function harness(options = {}) {
  const root = scratch('pair-receipts-root-');
  const worktree = fs.realpathSync(scratch('pair-receipts-wt-'));
  const stateRoot = scratch('pair-receipts-state-');
  const out = path.join(root, 'docs', 'audits', 'phase58', 'release-evidence.json');
  const log = { git: [], hosts: [], dispatches: [], stdout: '', stderr: '' };
  const head = 'c'.repeat(40);
  const git = (args, cwd) => {
    log.git.push({ args: [...args], cwd });
    const joined = args.join(' ');
    if (joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${options.topLevel || worktree}\n` };
    if (joined === 'status --porcelain --untracked-files=all') {
      return { status: 0, stdout: options.dirty ? ' M tracked.txt\n' : '' };
    }
    if (joined === 'rev-parse HEAD') return { status: 0, stdout: `${head}\n` };
    return { status: 1, stdout: '' };
  };
  const createHost = (hostOptions) => {
    const store = new Map();
    const host = {
      options: hostOptions,
      store,
      recorder: { getVerifiedRecord: (id) => store.get(id) },
      agent: () => { throw new Error('the fake host never launches'); },
      applicationEvidence: ({ result }) => result.evidence,
    };
    log.hosts.push(host);
    return host;
  };
  const dispatch = async (dispatchOptions) => {
    const index = log.dispatches.length;
    log.dispatches.push(dispatchOptions);
    const { host } = dispatchOptions;
    const { model, effort } = dispatchOptions;
    const mutate = options.mutate ? options.mutate(index, dispatchOptions) || {} : {};
    const receipt = {
      receipt_type: 'adr-014.application',
      dispatch_id: dispatchOptions.dispatchId,
      role: dispatchOptions.role,
      compliance: 'verified',
      requested_model: model,
      requested_effort: effort,
      applied_model: model,
      applied_effort: effort,
      observed_model: model,
      observed_effort: effort,
      ...(mutate.receipt || {}),
    };
    const evidence = {
      applied_model: model,
      applied_effort: effort,
      observed_model: model,
      observed_effort: effort,
      ...(mutate.evidence || {}),
    };
    if (!mutate.skipStore) {
      host.store.set(receipt.dispatch_id, { receipt: mutate.storedReceipt || receipt });
    }
    if (!mutate.skipFile) {
      fs.mkdirSync(host.options.recorderDir, { recursive: true });
      const key = crypto.createHash('sha256').update(String(receipt.dispatch_id)).digest('hex');
      fs.writeFileSync(path.join(host.options.recorderDir, `record-${key}.json`), '{}');
    }
    return { result: { evidence }, receipt };
  };
  const io = {
    root,
    stateRoot,
    git,
    probe: () => options.probe || { status: 'available', runtime_version: 'fake-1' },
    createHost,
    dispatch,
    stdout: (text) => { log.stdout += text; },
    stderr: (text) => { log.stderr += text; },
  };
  const argv = ['--live', '--worktree', options.worktree || worktree, '--out', out];
  return {
    root, worktree, stateRoot, out, log, io, argv, head,
    dispose: () => cleanup(root, worktree, stateRoot),
  };
}

test('a fully verified live round writes validated evidence once, ids and file names only', async () => {
  const h = harness();
  try {
    const code = await tool.run(h.argv, h.io);
    assert.equal(code, 0, h.log.stderr);
    assert.equal(h.log.dispatches.length, 5);
    assert.deepEqual(h.log.dispatches.map((call) => call.model), tool.pairs().map((pair) => pair.model));
    assert.deepEqual(h.log.dispatches.map((call) => call.effort), tool.pairs().map((pair) => pair.effort));
    assert.deepEqual(h.log.dispatches.map((call) => call.role), tool.pairs().map((pair) => pair.role));
    for (const call of h.log.dispatches) {
      assert.equal(call.prompt, 'Reply with exactly: shipyard-pair-ok');
      assert.deepEqual(call.agentOptions, { readOnly: true });
      assert.equal(typeof call.dispatchId, 'string');
    }
    assert.equal(new Set(h.log.hosts.map((host) => host.options.recorderDir)).size, 5);
    for (const host of h.log.hosts) {
      assert.equal(host.options.transcriptDir, null);
      assert.ok(host.options.recorderDir.startsWith(h.stateRoot + path.sep));
      assert.equal(host.options.scope.worktree, h.worktree);
      assert.equal(host.options.scope.runtime, 'claude');
    }
    const text = fs.readFileSync(h.out, 'utf8');
    const evidence = JSON.parse(text);
    assert.equal(check(evidence).ok, true);
    assert.equal(evidence.source_head, h.head);
    assert.equal(evidence.pairs.length, 5);
    assert.ok((text.match(/dispatch_id/g) || []).length >= 5);
    assert.ok(text.split('\n').filter((line) => line.includes('dispatch_id')).length >= 5);
    assert.ok(!text.includes(h.stateRoot));
    assert.ok(!text.includes(h.worktree));
    assert.ok(!text.includes(os.homedir()));
    assert.deepEqual(fs.readdirSync(path.dirname(h.out)), ['release-evidence.json']);
    for (const pair of evidence.pairs) {
      assert.match(pair.receipt_file, /^record-[0-9a-f]{64}\.json$/);
    }
    assert.match(h.log.stdout, /sonnet-low/);
    assert.match(h.log.stdout, /opus-high/);
  } finally {
    h.dispose();
  }
});

test('every dispatch the live round issues passes the real dispatch preflight and stops only at the process spawn', async () => {
  const { createClaudeRuntimeHost } = require('../../plugins/delivery-pipeline/scripts/claude-runtime-host.cjs');
  const { createClaudeWorkflowDispatch } = require('../../plugins/delivery-pipeline/scripts/claude-dispatch-adapter.cjs');
  const h = harness();
  const replayState = scratch('pair-receipts-replay-');
  const graphDir = process.env.SHIPYARD_GRAPH_DIR;
  delete process.env.SHIPYARD_GRAPH_DIR;
  try {
    assert.equal(await tool.run(h.argv, h.io), 0, h.log.stderr);
    assert.equal(h.log.dispatches.length, 5);
    let spawned = 0;
    for (const [index, call] of h.log.dispatches.entries()) {
      const { scope } = h.log.hosts[index].options;
      const host = createClaudeRuntimeHost({
        scope,
        probe: {
          status: 'available',
          runtime_version: 'stub',
          executable: path.join(replayState, 'claude'),
          capabilities: { sandboxedBash: true, assistantTranscriptEvidence: true },
        },
        recorderDir: path.join(replayState, scope.run_id),
        transcriptDir: null,
        spawn: () => { spawned += 1; throw new Error('stub spawn refused'); },
      });
      await assert.rejects(
        async () => createClaudeWorkflowDispatch({ ...call, host, agent: host.agent }),
        (error) => error.code === 'RUNTIME_UNAVAILABLE' && /stub spawn refused/.test(error.message),
        `${call.role} ${call.model} ${call.effort}`,
      );
    }
    assert.equal(spawned, 5);
  } finally {
    if (graphDir !== undefined) process.env.SHIPYARD_GRAPH_DIR = graphDir;
    cleanup(replayState);
    h.dispose();
  }
});

test('a pair whose observed effort differs stops the round, names the pair and writes nothing', async () => {
  const h = harness({
    mutate: (index) => (index === 2 ? { evidence: { observed_effort: 'low' } } : {}),
  });
  try {
    const code = await tool.run(h.argv, h.io);
    assert.equal(code, 1);
    assert.equal(h.log.dispatches.length, 3);
    assert.match(h.log.stderr, /sonnet-high/);
    assert.match(h.log.stderr, /selection/i);
    assert.equal(fs.existsSync(h.out), false);
    assert.equal(fs.existsSync(path.dirname(h.out)), false);
  } finally {
    h.dispose();
  }
});

test('a receipt that is not verified stops at the first pair', async () => {
  const h = harness({ mutate: (index) => (index === 0 ? { receipt: { compliance: 'unverified' } } : {}) });
  try {
    const code = await tool.run(h.argv, h.io);
    assert.equal(code, 1);
    assert.equal(h.log.dispatches.length, 1);
    assert.match(h.log.stderr, /sonnet-low/);
    assert.match(h.log.stderr, /receipt/i);
    assert.equal(fs.existsSync(h.out), false);
  } finally {
    h.dispose();
  }
});

test('an applied model that is not the pair model stops the round', async () => {
  const h = harness({ mutate: (index) => (index === 4 ? { receipt: { applied_model: CLAUDE_MODEL_ALIASES.sonnet } } : {}) });
  try {
    const code = await tool.run(h.argv, h.io);
    assert.equal(code, 1);
    assert.equal(h.log.dispatches.length, 5);
    assert.match(h.log.stderr, /opus-high/);
    assert.equal(fs.existsSync(h.out), false);
  } finally {
    h.dispose();
  }
});

test('a receipt that was not durably recorded stops the round', async () => {
  const missing = harness({ mutate: (index) => (index === 1 ? { skipStore: true } : {}) });
  const different = harness({
    mutate: (index) => (index === 1 ? { storedReceipt: { compliance: 'verified', dispatch_id: 'other' } } : {}),
  });
  const noFile = harness({ mutate: (index) => (index === 1 ? { skipFile: true } : {}) });
  try {
    for (const h of [missing, different, noFile]) {
      const code = await tool.run(h.argv, h.io);
      assert.equal(code, 1);
      assert.equal(h.log.dispatches.length, 2);
      assert.match(h.log.stderr, /sonnet-medium/);
      assert.match(h.log.stderr, /durabl/i);
      assert.equal(fs.existsSync(h.out), false);
    }
  } finally {
    missing.dispose();
    different.dispose();
    noFile.dispose();
  }
});

test('the scratch worktree refusals run before any dispatch', async () => {
  const dirty = harness({ dirty: true });
  const elsewhere = harness({ topLevel: '/nonexistent-top-level' });
  const absent = harness({ worktree: path.join(os.tmpdir(), 'pair-receipts-no-such-worktree') });
  const same = harness();
  try {
    for (const h of [dirty, elsewhere, absent]) {
      const code = await tool.run(h.argv, h.io);
      assert.equal(code, 1);
      assert.equal(h.log.dispatches.length, 0);
      assert.equal(h.log.hosts.length, 0);
      assert.equal(fs.existsSync(h.out), false);
    }
    same.io.root = same.worktree;
    const code = await tool.run(same.argv, same.io);
    assert.equal(code, 1);
    assert.equal(same.log.dispatches.length, 0);
    assert.match(same.log.stderr, /repository_root|repository root/);
  } finally {
    dirty.dispose();
    elsewhere.dispose();
    absent.dispose();
    same.dispose();
  }
});

test('an unavailable Claude runtime writes nothing and starts no dispatch', async () => {
  const h = harness({ probe: { status: 'unavailable', reason: 'RUNTIME_AUTH_UNAVAILABLE' } });
  try {
    const code = await tool.run(h.argv, h.io);
    assert.equal(code, 1);
    assert.equal(h.log.dispatches.length, 0);
    assert.match(h.log.stderr, /RUNTIME_AUTH_UNAVAILABLE/);
    assert.equal(fs.existsSync(h.out), false);
  } finally {
    h.dispose();
  }
});

test('a thrown dispatch failure names the pair and writes nothing', async () => {
  const h = harness();
  h.io.dispatch = async () => { throw Object.assign(new Error('boundary refused'), { code: 'MISSING_RECEIPT' }); };
  try {
    const code = await tool.run(h.argv, h.io);
    assert.equal(code, 1);
    assert.match(h.log.stderr, /sonnet-low/);
    assert.match(h.log.stderr, /MISSING_RECEIPT/);
    assert.equal(fs.existsSync(h.out), false);
  } finally {
    h.dispose();
  }
});
