'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planCommands, inspectPlan, admit, assignPlan, run, evidence, readEvidence, verifyPlan } = require('../../plugins/delivery-pipeline/scripts/host-verification.cjs');

const accountHome = process.env.HOME;
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-home-'));
process.env.HOME = testHome;
const emptyWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-empty-'));
test.after(() => {
  process.env.HOME = accountHome;
  fs.rmSync(testHome, { recursive: true, force: true });
  fs.rmSync(emptyWorktree, { recursive: true, force: true });
});

test('PLAN bullets tokenize quoted arguments and reject shell operators', () => {
  assert.deepEqual(planCommands('# Plan\n## Verification commands\n- `node --test "a b.cjs"`\n- `make check`\n## Next\n- `ignored`'),
    [['node', '--test', 'a b.cjs'], ['make', 'check']]);
  for (const command of ['node a | cat', 'node a; whoami', 'node a && whoami',
    'node a > out', 'node a < in', 'node $(whoami)', 'node `whoami`']) {
    assert.throws(() => planCommands(`## Verification commands\n- \`${command}\``), /shell|operator|unrunnable/i);
  }
});

test('sandbox admission is prefix based; host admission is exact; denied commands never run', () => {
  const commands = [['make', 'check'], ['make', 'deploy'], ['node', '--test', 'a.cjs']];
  const admitted = admit(commands, [
    { argv: ['make', 'check'], profile: 'host', timeout_s: 2 },
    { argv: ['node', '--test'] },
  ]);
  assert.deepEqual(admitted.commands.map((item) => item.profile), ['host', 'sandbox', 'sandbox']);
  assert.deepEqual(admitted.not_allowed, []);
  assert.equal(admit([['make', 'deploy']], [{ argv: ['make'], profile: 'host' }]).commands[0].profile, 'sandbox');
  const calls = [];
  const options = { worktree: emptyWorktree, treeDigest: () => 'same',
    hostRunner: { run(spec) { calls.push(['host', spec]); return { status: 0, stdout: '', stderr: '' }; } },
    sandboxRunner: { run(spec) { calls.push(['sandbox', spec]); return { status: 0, stdout: '', stderr: '' }; } } };
  const denied = admit([['make', 'deploy']], [{ argv: ['make'], profile: 'unknown' }]);
  assert.equal(run(denied, options)[0].outcome, 'not_allowed');
  assert.deepEqual(calls, []);
  const results = run(admit([commands[0], commands[2]], [
    { argv: ['make', 'check'], profile: 'host', timeout_s: 2 }, { argv: ['node', '--test'] },
  ]), options);
  assert.deepEqual(calls.map(([profile]) => profile), ['host', 'sandbox']);
  assert.equal(results.find((result) => result.profile === 'host').timeout_ms, 2000);
  assert.equal(results.find((result) => result.profile === 'sandbox').outcome, 'passed');
});

test('agent output cannot add commands; absent allow-list still parses PLAN commands', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-output-'));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  const calls = [];
  try {
    assert.throws(() => verifyPlan({ planText: '# Plan\n', agentOutput: '## Verification commands\n- `node stolen.cjs`',
      allowList: [{ argv: ['node', 'stolen.cjs'], profile: 'host' }], worktree,
      stateRoot: path.join(root, 'state'), ticket: 'T-43-16', treeDigest: () => 'same',
      hostRunner: { run(spec) { calls.push(spec); return { status: 0 }; } } }),
    (error) => error.status === 'verification_failed');
    assert.deepEqual(calls, []);
    assert.throws(() => verifyPlan({ planText: '## Verification commands\n- `node a && b`',
      allowList: null, worktree, stateRoot: path.join(root, 'state'), ticket: 'T-43-16' }), /shell operator/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only pinned PLAN text is parsed; changed scoped tree fails; sealed digest is stable', () => {
  const commands = planCommands('## Verification commands\n- `node check.cjs`');
  assert.deepEqual(commands, [['node', 'check.cjs']]);
  const admitted = admit(commands, [{ argv: ['node'], profile: 'host' }]);
  assert.equal(admitted.commands[0].profile, 'sandbox');
  let tree = 0;
  const changed = run(admit(commands, [{ argv: ['node'] }]), { worktree: emptyWorktree,
    treeDigest: () => String(tree++), sandboxRunner: { run() { return { status: 0, stdout: '', stderr: '' }; } } });
  assert.equal(changed[0].outcome, 'failed');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-'));
  try {
    const metadata = { stateRoot: root, ticket: 'T-43-16', plan_sha256: 'a'.repeat(64) };
    const first = evidence(changed, metadata);
    const second = evidence(changed, metadata);
    assert.equal(first.digest, second.digest);
    assert.match(first.digest, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);
    assert.equal(readEvidence(first.path, first.digest).ticket, 'T-43-16');
    const original = fs.readFileSync(first.path, 'utf8');
    fs.writeFileSync(first.path, original.replace('"failed"', '"passed"'));
    assert.equal(readEvidence(first.path, first.digest), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only an admitted command with a clean, completed nonzero exit is retryable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-retry-'));
  const planText = '## Verification commands\n- `node check.cjs`';
  const base = { planText, worktree: root, stateRoot: path.join(root, 'state'),
    ticket: 'T-43-16', treeDigest: () => 'stable' };
  try {
    assert.throws(() => verifyPlan({ ...base, allowList: [], sandboxRunner: { run() {
      throw Object.assign(new Error('sandbox unavailable'), { code: 'SANDBOX_UNAVAILABLE' });
    } }, hostRunner: { run() { assert.fail('sandbox refusal must never fall back to host'); } } }), (error) => error.retryable === false && error.command?.join(' ') === 'node check.cjs');
    assert.throws(() => verifyPlan({ ...base,
      allowList: [{ argv: ['node', 'check.cjs'], profile: 'host' }],
      hostRunner: { run() { return { status: 4, stdout: '', stderr: 'failed' }; } },
    }), (error) => error.retryable === true && error.command?.join(' ') === 'node check.cjs');
    let tree = 0;
    assert.throws(() => verifyPlan({ ...base,
      allowList: [{ argv: ['node', 'check.cjs'], profile: 'host' }],
      treeDigest: () => String(tree++),
      hostRunner: { run() { return { status: 4, stdout: '', stderr: 'failed' }; } },
    }), (error) => error.retryable === false && /changed scoped tree/.test(error.message));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('pre-dispatch assignment defaults to sandbox and refuses unknown profiles', () => {
  const plan = '## Verification commands\n- `node check.cjs`';
  const entries = [{ argv: ['node', 'check.cjs'], profile: 'host', timeout_s: 5 }];
  const assigned = assignPlan(plan, entries);
  assert.deepEqual(assigned, admit(planCommands(plan), entries).commands);
  assert.equal(Object.isFrozen(assigned), true);
  assert.equal(Object.isFrozen(assigned[0].argv), true);
  assert.throws(() => assigned[0].argv.push('extra'), TypeError);
  entries[0].argv.push('changed');
  assert.deepEqual(assigned[0].argv, ['node', 'check.cjs']);
  for (const allowList of [[{ argv: ['node', 'check.cjs'], profile: 'other' }],
    [{ argv: ['node', 'check.cjs'], profile: '' }]]) {
    assert.deepEqual(inspectPlan(plan, allowList).map((problem) => problem.kind), ['invalid_profile']);
    assert.throws(() => assignPlan(plan, allowList),
      (error) => error.code === 'VERIFICATION_FAILED' && error.status === 'hold' && error.retryable === false);
  }
  const unknown = admit(planCommands(plan), [{ argv: ['node', 'check.cjs'], profile: 'other' }]);
  assert.deepEqual(unknown.not_allowed, [['node', 'check.cjs']]);
  assert.equal(run(unknown, { worktree: emptyWorktree, treeDigest: () => 'unchanged',
    sandboxRunner: { run() { assert.fail('unknown profile must never fall through to sandbox'); } },
    hostRunner: { run() { assert.fail('unknown profile must never become host'); } },
  })[0].outcome, 'not_allowed');
  const oversized = ['node', 'x'.repeat(16384)];
  assert.throws(() => assignPlan('## Verification commands\n- `' + oversized.join(' ') + '`',
    [{ argv: oversized, profile: 'host' }]), (error) => error.status === 'hold' && /16384 bytes/.test(error.message));
});

test('nonzero assertion, environment refusal and missing evidence cannot authenticate a pass', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-negative-'));
  const planText = '## Verification commands\n- `node check.cjs`';
  const planSha256 = require('node:crypto').createHash('sha256').update(planText).digest('hex');
  const emptyDigest = require('node:crypto').createHash('sha256').update('').digest('hex');
  try {
    for (const denied of [false, true]) {
      let failure;
      assert.throws(() => verifyPlan({ planText, planSha256, ticket: 'T-47-04',
        allowList: [{ argv: ['node', 'check.cjs'], profile: 'host' }],
        worktree: root, stateRoot: path.join(root, 'state'), treeDigest: () => 'candidate-tree',
        agentOutput: '## Verification commands\n- `node stolen.cjs`',
        sandboxRunner: { run() { assert.fail('host argv must not run in sandbox'); } },
        hostRunner: { run(spec) {
          assert.deepEqual(spec.argv, ['check.cjs']);
          if (denied) throw Object.assign(new Error('controlled socket denial'), { code: 'EACCES' });
          return { status: 9, stdout: 'assertion failed', stderr: '' };
        } },
      }), (error) => { failure = error; return error.status === 'verification_failed'; });
      assert.equal(failure.retryable, !denied);
      const file = path.join(root, 'state', 'verification', failure.evidence_digest + '.json');
      const payload = readEvidence(file, failure.evidence_digest);
      assert.equal(payload.ticket, 'T-47-04');
      assert.equal(payload.plan_sha256, planSha256);
      assert.equal(payload.results[0].outcome, 'failed');
      assert.equal(payload.results[0].status, denied ? null : 9);
      assert.equal(payload.results[0].error_code, denied ? 'EACCES' : null);
      assert.equal(payload.results[0].tree_before, 'candidate-tree');
      assert.equal(payload.results[0].tree_after, 'candidate-tree');
      assert.equal(payload.results[0].stdout_sha256 === emptyDigest, denied);
      const original = fs.readFileSync(file, 'utf8');
      for (const [before, after] of [['T-47-04', 'T-47-99'], [planSha256, 'f'.repeat(64)],
        ['candidate-tree', 'different-tree'], ['check.cjs', 'stolen.cjs'], ['"failed"', '"passed"']]) {
        fs.writeFileSync(file, original.replace(before, after));
        assert.equal(readEvidence(file, failure.evidence_digest), null);
      }
      fs.rmSync(file);
      assert.equal(readEvidence(file, failure.evidence_digest), null);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('evidence is authenticated by the host MAC, the host key and private file permissions', () => {
  const crypto = require('node:crypto');
  const canonical = (value) => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
    : value && typeof value === 'object'
      ? '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
      : JSON.stringify(value);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-mac-'));
  try {
    const sealed = evidence([{ outcome: 'passed' }], { stateRoot: root, ticket: 'T-1', plan_sha256: 'a'.repeat(64) });
    const keyPath = path.join(root, 'verification', 'hmac.key');
    const key = fs.readFileSync(keyPath);
    const original = fs.readFileSync(sealed.path, 'utf8');
    const admit = () => readEvidence(sealed.path, sealed.digest);
    assert.equal(admit().ticket, 'T-1');
    const forged = (mutate) => {
      const envelope = JSON.parse(original);
      mutate(envelope);
      fs.writeFileSync(sealed.path, JSON.stringify(envelope), { mode: 0o600 });
      return readEvidence(sealed.path, crypto.createHash('sha256').update(canonical(envelope)).digest('hex'));
    };
    assert.equal(forged((envelope) => { envelope.integrity.mac = '0'.repeat(64); }), null, 'invalid MAC with recomputed digest');
    assert.equal(forged((envelope) => { envelope.payload.ticket = 'foreign'; }), null, 'tampered payload with recomputed digest');
    assert.equal(forged((envelope) => {
      envelope.payload.schema = 'foreign';
      envelope.integrity.mac = crypto.createHmac('sha256', key).update(canonical(envelope.payload)).digest('hex');
    }), null, 'authenticated payload with a foreign schema');
    fs.writeFileSync(sealed.path, original, { mode: 0o600 });
    fs.writeFileSync(keyPath, crypto.randomBytes(32));
    assert.equal(admit(), null, 'wrong key');
    fs.writeFileSync(keyPath, key);
    fs.chmodSync(keyPath, 0o644);
    assert.equal(admit(), null, 'key permissions');
    fs.chmodSync(keyPath, 0o600);
    fs.chmodSync(sealed.path, 0o644);
    assert.equal(admit(), null, 'evidence permissions');
    fs.chmodSync(sealed.path, 0o600);
    assert.equal(admit().ticket, 'T-1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const REPOSITORY = path.join(__dirname, '..', '..');
const configured = JSON.parse(fs.readFileSync(path.join(REPOSITORY, '.planning', 'config.json'), 'utf8'))
  .delivery_pipeline.verification_commands.default;

test('every configured verification command has a known shape and names only files that exist', () => {
  assert.ok(configured.length > 0);
  for (const entry of configured) {
    const label = entry.argv.join(' ');
    assert.deepEqual(Object.keys(entry).sort(), ['argv', 'profile', 'timeout_s'], label);
    assert.ok(['node', 'bash', 'make'].includes(entry.argv[0]), label);
    assert.ok(['host', 'sandbox'].includes(entry.profile), label);
    assert.ok(Number.isInteger(entry.timeout_s) && entry.timeout_s > 0, label);
    for (const part of entry.argv.filter((item) => ['tests/', 'scripts/', 'plugins/'].some((prefix) => item.startsWith(prefix)))) {
      assert.ok(fs.existsSync(path.join(REPOSITORY, part)), `${label} names a missing file: ${part}`);
    }
  }
});

test('the legacy Codex verification spec carries the one hour limit', () => {
  const { planVerification } = require('../../plugins/delivery-pipeline/scripts/codex-delivery-host.cjs');
  const spec = planVerification({ path: 'PLAN.md', text: '## Verification commands\n- `node --test a.cjs`' }, null);
  assert.deepEqual(spec.commands.map((command) => command.timeoutMs), [3600000]);
});

test('both Codex verification paths call the pre-command hook before each command', () => {
  const { collectVerificationEvidence, planVerification } = require('../../plugins/delivery-pipeline/scripts/codex-delivery-host.cjs');
  const worktree = fs.mkdtempSync(path.join(testHome, 'hook-'));
  const text = '## Verification commands\n- `node first.cjs`\n- `node second.cjs`';
  const identity = { run_id: 'run', dispatch_id: 'dispatch', launch_id: 'launch', policy_hash: 'policy' };
  const commands = planVerification({ path: 'PLAN.md', text }, null).commands.map((command) => ({ ...command, cwd: '.' }));
  for (const allowList of [[{ argv: ['node'] }], null]) {
    const events = [];
    const runner = { run() { events.push('run'); return { status: 0, stdout: '', stderr: '' }; } };
    collectVerificationEvidence({ verificationAllowList: allowList, verificationGrant: null, identity,
      plan: { text, sha256: 'plan' }, graphDigest: 'graph', key: Buffer.alloc(32),
      stateRoot: fs.mkdtempSync(path.join(testHome, 'state-')), commit: { worktree, ticket: 'T-01-01' } },
    { spec: { commands, required: ['plan-1', 'plan-2'] }, digest: 'spec' },
    { verificationRunner: runner,
      scopedTree: () => ({ tree: 'same' }), beforeVerificationCommand: () => events.push('before') });
    assert.deepEqual(events, ['before', 'run', 'before', 'run'], allowList ? 'approved commands' : 'legacy commands');
  }
});

test('every configured command that runs a test file allows the whole default limit', () => {
  const testRuns = configured.filter((entry) => entry.argv.some((part) => part.startsWith('tests/')));
  assert.ok(testRuns.length > 0);
  assert.deepEqual(testRuns.filter((entry) => entry.timeout_s !== 3600).map((entry) => entry.argv.join(' ')), []);
});

test('unconfigured programs default to sandbox without host authority', () => {
  for (const refused of [['node', '-e', 'process.exit(0)'], ['bash', '-c', 'true'], ['npm', 'test'],
    ['make', 'test'], ['git', 'status'], ['node', '--test']]) {
    assert.equal(admit([refused], configured).commands[0].profile, 'sandbox', refused.join(' '));
  }
});

test('one extra trailing argument is never admitted through a host entry', () => {
  for (const entry of configured.filter((item) => item.profile === 'host')) {
    const extended = [...entry.argv, 'extra.cjs'];
    assert.ok(!admit([extended], configured).commands.some((item) => item.profile === 'host'), entry.argv.join(' '));
  }
});

test('both delivery hosts share the bounded verification-retry rules', () => {
  const claude = require('../../plugins/delivery-pipeline/scripts/claude-delivery-host.cjs');
  const codex = require('../../plugins/delivery-pipeline/scripts/codex-delivery-host.cjs');
  const failure = { status: 'verification_failed', retryable: true, command: ['make', 'check'], evidence_digest: 'a'.repeat(64) };
  for (const [host, wrap] of [[claude, (value) => [value]], [codex, (value) => value]]) {
    assert.ok(host.retryableVerificationFailure(wrap(failure)));
    assert.ok(!host.retryableVerificationFailure(wrap({ ...failure, retryable: 1 })));
    const controller = (retry, woken) => ({ status: () => ({ retry }), retry: () => ({ result: { scheduled: true } }),
      wake: (runId, options) => { woken.push(options.force); return { result: { woken: true } }; } });
    const woken = [];
    assert.equal(host.scheduleVerificationRetry(controller({ attempts: 0, max_attempts: 2 }, woken), 'run', failure), true);
    assert.deepEqual(woken, [true]);
    assert.equal(host.scheduleVerificationRetry(controller({ attempts: 1, max_attempts: 2 }, woken), 'run', failure), false);
    assert.equal(host.scheduleVerificationRetry(controller({ exhausted: true }, woken), 'run', failure), false);
  }
});

test('inspectPlan accepts quoted inline code but reports unquoted shell composition', () => {
  const plan = ['## Verification commands', '- `node -e "const c=1;process.exit(0)"`',
    '- `node --test a.cjs && node --test b.cjs`', '- `bash -c "true && false"`'].join('\n');
  const problems = inspectPlan(plan, null);
  assert.deepEqual(problems.map((problem) => problem.kind), ['unrunnable']);
  assert.match(problems[0].reason, /"&" is unquoted/);
  assert.throws(() => planCommands(plan), /unrunnable shell operator in PLAN command/);
});

test('inspectPlan agrees with assignPlan on absent allow-lists, empty plans and approved plans', () => {
  const plan = '## Verification commands\n- `make check`\n';
  assert.equal(inspectPlan(plan, [{ argv: ['make', 'check'] }]).length, 0);
  assert.ok(assignPlan(plan, [{ argv: ['make', 'check'] }]));
  for (const entries of [null, []]) {
    assert.deepEqual(inspectPlan(plan, entries), []);
    assert.equal(assignPlan(plan, entries)[0].profile, 'sandbox');
  }
  assert.equal(inspectPlan('# Plan\n', null).length, 0);
  assert.equal(assignPlan('# Plan\n', null), null);
  assert.deepEqual(inspectPlan('# Plan\n', [{ argv: ['make'] }]).map((problem) => problem.kind), ['no_commands']);
  assert.throws(() => assignPlan('# Plan\n', [{ argv: ['make'] }]), (error) => error.status === 'hold');
});

const PAIR = [{ argv: ['node', '--test', 'a.cjs', 'b.cjs'], profile: 'host', timeout_s: 600 }];
const listed = (...commands) => ['## Verification commands', ...commands.map((command) => `- \`${command}\``), ''].join('\n');
const findings = (command, allowList) => inspectPlan(listed(command), allowList)
  .map(({ kind, configured }) => (configured ? { kind, configured } : { kind }));

test('a strict prefix or extension of a host command is a near miss and an equal argv is admitted', () => {
  const near = [{ kind: 'near_miss', configured: 'node --test a.cjs b.cjs' }];
  assert.deepEqual(findings('node --test a.cjs', PAIR), near);
  assert.deepEqual(findings('node --test a.cjs b.cjs c.cjs', PAIR), near);
  assert.deepEqual(findings('node --test a.cjs b.cjs', PAIR), []);
  assert.deepEqual(findings('node --test a.cjs', [...PAIR, { argv: ['node', '--test', 'a.cjs'], profile: 'sandbox' }]), []);
  assert.deepEqual(findings('node --test a.cjs', [...PAIR, { argv: ['node', '--test'] }]), near);
  assert.deepEqual(findings('node --test b.cjs', PAIR), [{ kind: 'unmatched' }]);
  assert.deepEqual(findings('node --test a.cjs c.cjs', PAIR), [{ kind: 'unmatched' }]);
  assert.deepEqual(findings('node --test a.cjs', [{ argv: ['node', '--test', 'a.cjs', 'b.cjs'] }]), [{ kind: 'unmatched' }]);
  assert.deepEqual(findings('make check fast', [{ argv: ['make', 'check'] }]), []);
  for (const allowList of [null, undefined, []]) assert.deepEqual(findings('node --test a.cjs', allowList), []);
  for (const command of ['node --test a.cjs', 'node --test a.cjs b.cjs c.cjs']) {
    assert.equal(admit(planCommands(listed(command)), PAIR).commands[0].profile, 'sandbox', command);
  }
  const [problem] = inspectPlan(listed('node --test a.cjs'), PAIR);
  assert.equal(problem.command, 'node --test a.cjs');
  assert.match(problem.reason, /node --test a\.cjs b\.cjs/);
});

test('a near miss or an unmatched command does not stop the assignment size check', () => {
  const oversized = `node ${'x'.repeat(16384)}`;
  for (const first of ['node --test a.cjs', 'node other.cjs']) {
    const kinds = inspectPlan(listed(first, oversized), PAIR).map((problem) => problem.kind);
    assert.equal(kinds.at(-1), 'hold', first);
    assert.equal(kinds.length, 3, first);
  }
});

test('new PLAN commands default to sandbox without approval and still require passing evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-default-sandbox-'));
  const planText = '## Verification commands\n- `node --test new.test.cjs`';
  try {
    for (const [allowList, kinds] of [[undefined, []], [null, []], [[], []],
      [[{ argv: ['node', '--test', 'old.test.cjs'], profile: 'host' }], ['unmatched']],
      [[{ argv: ['node', '--test'], profile: 'host' }], ['near_miss']]]) {
      assert.deepEqual(inspectPlan(planText, allowList).map((problem) => problem.kind), kinds);
      const assigned = assignPlan(planText, allowList);
      assert.equal(assigned[0].profile, 'sandbox');
      assert.equal(assigned[0].timeout_ms, 3600000);
      for (const status of [0, 1]) {
        let calls = 0;
        const verify = () => verifyPlan({ planText, allowList, worktree: root, stateRoot: path.join(root, 'state'),
          ticket: 'T-default', treeDigest: () => 'stable',
          sandboxRunner: { run(spec) {
            calls++;
            assert.deepEqual(spec.argv, ['--test', 'new.test.cjs']);
            return { status, stdout: '', stderr: '' };
          } }, hostRunner: { run() { assert.fail('unconfigured commands must never execute on host'); } } });
        if (status === 0) assert.equal(verify().outcome, 'passed');
        else assert.throws(verify, (error) => error.status === 'verification_failed' && error.retryable === true);
        assert.equal(calls, 1);
      }
    }
    assert.equal(assignPlan('## Verification commands\n- `node check.cjs`',
      [{ argv: ['node'], profile: 'sandbox', timeout_s: 7 }])[0].timeout_ms, 7000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const git = (cwd, ...args) => require('node:child_process').execFileSync('git', ['-C', cwd,
  '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}

const REFUSED = "['EPERM', 'EACCES', 'EROFS', 'EBUSY'].includes(e.code)";

test('a real OS-sandboxed PLAN writes caches but never git data, installed packages or the scoped source', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-real-sandbox-')));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  try {
    try {
      require('../../plugins/delivery-pipeline/scripts/command-runner.cjs').createVerificationRunner({
        readOnlyPaths: [worktree, path.dirname(process.execPath)], deniedPaths: [path.join(root, 'state')],
      });
    } catch (error) {
      if (error.code !== 'SANDBOX_UNAVAILABLE' || process.env.SHIPYARD_REQUIRE_OS_SANDBOX === '1') throw error;
      t.skip(error.message); return;
    }
    const installed = ['node_modules/pkg/index.js', 'node_modules/.pnpm/p@1/node_modules/p/index.js'];
    const protectedFiles = ['.git/forbidden', ...installed, 'node_modules/.pnpm/forbidden',
      '.claude/settings.local.json', '.venv/bin/tool', 'out/pre-push'];
    git(worktree, 'init', '-q');
    fs.mkdirSync(path.join(worktree, '.git', 'hooks'), { recursive: true });
    fs.symlinkSync('../../out/pre-push', path.join(worktree, '.git', 'hooks', 'pre-push'));
    write(worktree, { 'out/pre-push': 'hook', '.venv/bin/tool': 'installed' });
    write(worktree, {
      '.gitignore': 'node_modules\nout\nbuild.log\n.venv\n',
      'source.txt': 'tracked',
      'check.cjs': `const fs = require('node:fs');
fs.writeFileSync('node_modules/.cache/x', 'cache');
fs.writeFileSync('build.log', 'ignored');
fs.mkdirSync('out/fixture/.git', { recursive: true });
fs.mkdirSync('out/fixture/node_modules/own', { recursive: true });
fs.writeFileSync('out/fixture/.git/x', 'own');
fs.writeFileSync('out/fixture/node_modules/own/x', 'own');
for (const file of ${JSON.stringify(protectedFiles)}) {
  try { fs.writeFileSync(file, 'bad'); process.exit(9); } catch (e) { if (!${REFUSED}) throw e; }
}
`,
      'change.cjs': "require('node:fs').writeFileSync('source.txt', 'changed');\n",
      ...Object.fromEntries(installed.map((file) => [file, 'installed'])),
    });
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', 'base');
    const base = { worktree, stateRoot: path.join(root, 'state'), ticket: 'T-real-sandbox',
      allowList: null, expectedHead: git(worktree, 'rev-parse', 'HEAD'), files_modified: ['source.txt'],
      hostRunner: { run() { assert.fail('default verification must never use the host profile'); } } };
    const sealed = verifyPlan({ ...base, planText: '## Verification commands\n- `node check.cjs`' });
    assert.equal(sealed.outcome, 'passed');
    const record = readEvidence(sealed.path, sealed.digest);
    assert.equal(record.results[0].profile, 'sandbox');
    assert.equal(fs.readFileSync(path.join(worktree, 'node_modules', '.cache', 'x'), 'utf8'), 'cache');
    assert.equal(fs.readFileSync(path.join(worktree, 'build.log'), 'utf8'), 'ignored');
    for (const file of installed) assert.equal(fs.readFileSync(path.join(worktree, file), 'utf8'), 'installed');
    assert.equal(fs.existsSync(path.join(worktree, '.git', 'forbidden')), false);
    for (const shell of ['bash', 'sh']) {
      const passed = verifyPlan({ ...base,
        planText: '## Verification commands\n- `' + shell + ' -c "test 1 = 1 && exit 0"`' });
      assert.equal(passed.outcome, 'passed');
      assert.throws(() => verifyPlan({ ...base,
        planText: '## Verification commands\n- `' + shell + ' -c "true && false"`' }),
      (error) => error.status === 'verification_failed' && error.retryable === true);
    }
    const inline = verifyPlan({ ...base,
      planText: '## Verification commands\n- `node -e "const fs = require(\'node:fs\'); try { fs.writeFileSync(\'.git/forbidden\', \'x\'); process.exit(9); } catch (e) { if (e.code !== \'EPERM\' && e.code !== \'EACCES\' && e.code !== \'EROFS\') throw e; }"`' });
    assert.equal(inline.outcome, 'passed');
    assert.throws(() => verifyPlan({ ...base,
      planText: '## Verification commands\n- `node -e "process.exit(3)"`' }),
    (error) => error.status === 'verification_failed' && error.retryable === true);
    assert.throws(() => verifyPlan({ ...base, planText: '## Verification commands\n- `node change.cjs`' }),
      (error) => error.status === 'verification_failed' && !error.retryable && /changed scoped tree/.test(error.message));
    assert.equal(fs.readFileSync(path.join(worktree, 'source.txt'), 'utf8'), 'tracked');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('quoted inline scripts preserve operators, escaped quotes, regexes and literal substitutions', () => {
  const scripts = [
    String.raw`const fs = require('node:fs'); const text = fs.readFileSync('README.md', 'utf8'); ['options.style', 'greet(\'Ada\')'].forEach(value => { if (!text.includes(value)) throw new Error(value); });`,
    String.raw`const text = "a;b|c&d<e>f$g"; if (!/\w+\x3b/.test(text)) process.exit(1);`,
    'console.log(`literal $(touch forbidden) ${1 + 2}`)',
  ];
  for (const script of scripts) {
    const command = 'node -e ' + JSON.stringify(script);
    const plan = '## Verification commands\n- `' + command + '`';
    const [argv] = planCommands(plan);
    assert.deepEqual(argv, ['node', '-e', script]);
    assert.deepEqual(inspectPlan(plan, null), []);
    assert.equal(assignPlan(plan, null)[0].profile, 'sandbox');
    new (require('node:vm').Script)(argv[2]);
  }
  assert.deepEqual(planCommands('## Verification commands\n- `node "a b.cjs"`'), [['node', 'a b.cjs']]);
  assert.throws(() => planCommands('## Verification commands\n- `node "unterminated`'), /quoted/);
  assert.throws(() => planCommands('## Verification commands\n- `node trailing' + String.fromCharCode(92) + '`'), /escape/);
});

test('explicit shells are sandboxed by default and retain exact host admission', () => {
  const plan = '## Verification commands\n- `bash -c "true && false"`';
  const argv = ['bash', '-c', 'true && false'];
  assert.deepEqual(planCommands(plan), [argv]);
  assert.equal(assignPlan(plan, null)[0].profile, 'sandbox');
  assert.equal(assignPlan(plan, [{ argv: ['bash'], profile: 'host' }])[0].profile, 'sandbox');
  assert.equal(assignPlan(plan, [{ argv, profile: 'host' }])[0].profile, 'host');
  assert.equal(assignPlan(plan, [{ argv: ['bash', '-c', 'true'], profile: 'host' }])[0].profile, 'sandbox');
});

const CACHES = ['.cache', '.vite', '.vite-temp'];

test('tool scratch is a real directory under a real node_modules and nowhere else', () => {
  const { toolScratchPaths } = require('../../plugins/delivery-pipeline/scripts/host-verification.cjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-tool-scratch-')));
  try {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    assert.deepEqual(toolScratchPaths(plain), [], 'no node_modules, no scratch');
    const real = path.join(root, 'real');
    fs.mkdirSync(path.join(real, 'node_modules'), { recursive: true });
    assert.deepEqual(toolScratchPaths(real).sort(), CACHES.map((name) => path.join(real, 'node_modules', name)));
    for (const name of CACHES) assert.ok(fs.statSync(path.join(real, 'node_modules', name)).isDirectory());
    const linked = path.join(root, 'linked');
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(real, 'node_modules'), path.join(linked, 'node_modules'));
    assert.deepEqual(toolScratchPaths(linked), [], 'a symlinked node_modules gets no scratch');
    const hijacked = path.join(root, 'hijacked');
    fs.mkdirSync(path.join(hijacked, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(hijacked, 'src'));
    fs.symlinkSync(path.join(hijacked, 'src'), path.join(hijacked, 'node_modules', '.vite-temp'));
    assert.deepEqual(toolScratchPaths(hijacked).sort(), ['.cache', '.vite']
      .map((name) => path.join(hijacked, 'node_modules', name)), 'a symlinked .vite-temp is not scratch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('missing prepared package manager is reported as environment preparation, not a typecheck failure', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-verification-preparation-'));
  try {
    assert.throws(() => verifyPlan({
      planText: '## Verification commands\n- `node check.cjs`', worktree: root,
      stateRoot: path.join(root, 'state'), ticket: 'T-43-16', treeDigest: () => 'same',
      sandboxRunner: { run() { throw Object.assign(new Error('pinned pnpm is absent'),
        { code: 'VERIFICATION_ENVIRONMENT_UNAVAILABLE' }); } },
    }), error => error.status === 'verification_failed' && !error.retryable
      && /verification environment preparation failed.*VERIFICATION_ENVIRONMENT_UNAVAILABLE/.test(error.message));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const commandRunner = require('../../plugins/delivery-pipeline/scripts/command-runner.cjs');

test('verifyPlan hands a grant to the default sandbox runner only', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-grant-')));
  const original = commandRunner.createVerificationRunner;
  const built = [];
  const passing = { run: () => ({ status: 0, stdout: '', stderr: '' }) };
  const grant = Object.freeze({ repo: 'acme/app', cacheRead: [], cacheEnv: {}, loopback: true, unixSockets: false });
  try {
    require('node:child_process').execFileSync('git', ['init', '-q', root]);
    commandRunner.createVerificationRunner = (options) => { built.push(options); return passing; };
    const base = { planText: '## Verification commands\n- `node check.cjs`', worktree: root,
      stateRoot: path.join(root, 'state'), ticket: 'T-43-16', treeDigest: () => 'stable', allowList: null };
    assert.equal(verifyPlan({ ...base, grant }).outcome, 'passed');
    assert.equal(verifyPlan(base).outcome, 'passed');
    verifyPlan({ ...base, grant, sandboxRunner: passing });
    verifyPlan({ ...base, grant, allowList: [{ argv: ['node', 'check.cjs'], profile: 'host' }], hostRunner: passing });
    assert.equal(built.length, 2);
    assert.equal(built[0].grant, grant);
    assert.equal(built[0].worktree, root);
    assert.equal(built[1].grant ?? null, null);
  } finally {
    commandRunner.createVerificationRunner = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const pinnedRecord = (root, extra = {}) => {
  const state = path.join(root, 'state');
  fs.mkdirSync(path.join(state, 'verification'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, 'verification', 'hmac.key'), Buffer.alloc(32, 7), { mode: 0o600 });
  const sealed = verifyPlan({ planText: '## Verification commands\n- `node check.cjs`', worktree: root, stateRoot: state,
    ticket: 'T-43-16', planSha256: 'a'.repeat(64), allowList: null, treeDigest: () => 'stable',
    sandboxRunner: { run: () => ({ status: 0, stdout: '', stderr: '' }) }, ...extra });
  return { sealed, bytes: fs.readFileSync(sealed.path, 'utf8'), record: readEvidence(sealed.path, sealed.digest) };
};

const UNGRANTED_DIGEST = 'c622006c6ce47a5a04e7cd456180f52c225190ea1f6c4accf112f7d97b1fafb7';
const UNGRANTED_BYTES = `${JSON.stringify({ format: 'shipyard.host-authenticated.v1',
  payload: { schema: 'shipyard.host-verification.v1', ticket: 'T-43-16', plan_sha256: 'a'.repeat(64),
    verification: 'configured', results: [{ argv: ['node', 'check.cjs'], profile: 'sandbox', timeout_ms: 3600000,
      backend: null, backend_digest: null, profile_sha256: null, status: 0, signal: null, timed_out: false,
      error_code: null, stdout_sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      stderr_sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', tree_before: 'stable',
      tree_after: 'stable', outcome: 'passed' }] },
  integrity: { algorithm: 'hmac-sha256', mac: '41b86f55171a486f96d225f91fcd2032e1abd4ca3c0105f6a332d34874c03322' } })}\n`;

test('without a grant the verification record keeps its pinned bytes', () => {
  for (const extra of [{}, { grant: null }]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-ungranted-')));
    try {
      const { sealed, bytes, record } = pinnedRecord(root, extra);
      assert.equal(sealed.digest, UNGRANTED_DIGEST);
      assert.equal(bytes, UNGRANTED_BYTES);
      assert.equal(Object.hasOwn(record, 'grant'), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('a record names the grant with home-relative cache entries and reads back', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-record-')));
  try {
    const home = path.join(root, 'home');
    const linked = path.join(root, 'volume', 'cache');
    const cacache = path.join(home, '.npm', '_cacache');
    const corepack = path.join(linked, 'node', 'corepack');
    for (const directory of [cacache, corepack]) fs.mkdirSync(directory, { recursive: true });
    fs.symlinkSync(linked, path.join(home, '.cache'));
    const grant = Object.freeze({ repo: 'acme/app', cacheRead: [cacache, corepack], cacheEnv: {},
      loopback: true, unixSockets: false });
    const { sealed, bytes, record } = pinnedRecord(root, { grant, home });
    assert.notEqual(sealed.digest, UNGRANTED_DIGEST);
    assert.deepEqual(record.grant, { repo: 'acme/app', cache_read: ['~/.cache/node/corepack', '~/.npm/_cacache'],
      loopback: true, unix_sockets: false });
    assert.equal(bytes.includes(root), false, 'no absolute home path reaches the record');
    fs.writeFileSync(sealed.path, bytes.replace('"loopback":true', '"loopback":false'));
    assert.equal(readEvidence(sealed.path, sealed.digest), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a record of verification that did not run names no grant', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-unused-grant-')));
  try {
    const grant = Object.freeze({ repo: 'acme/app', cacheRead: [], cacheEnv: {}, loopback: true, unixSockets: false });
    const sealed = verifyPlan({ planText: '# Plan\n', worktree: root, stateRoot: path.join(root, 'state'),
      ticket: 'T-1', planSha256: 'a'.repeat(64), grant });
    const record = readEvidence(sealed.path, sealed.digest);
    assert.equal(record.verification, 'not-configured');
    assert.deepEqual(record.results, []);
    assert.equal(Object.hasOwn(record, 'grant'), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a granted directory with no home-relative form is never written to a record', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-outside-')));
  try {
    const home = path.join(root, 'home');
    const outside = path.join(root, 'elsewhere');
    for (const directory of [home, outside]) fs.mkdirSync(directory, { recursive: true });
    const grant = { repo: 'acme/app', cacheRead: [outside], cacheEnv: {}, loopback: false, unixSockets: false };
    assert.throws(() => pinnedRecord(root, { grant, home }), /no home-relative form/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a granted PLAN command finds its cache through a shell wrapper in a real OS sandbox', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-granted-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'w');
  const cache = path.join(root, 'home', '.npm', '_cacache');
  for (const directory of [worktree, cache]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(cache, 'entry'), 'cached');
  try {
    commandRunner.createVerificationRunner({ readOnlyPaths: [worktree, path.dirname(process.execPath)] });
  } catch (error) {
    if (error.code !== 'SANDBOX_UNAVAILABLE' || process.env.SHIPYARD_REQUIRE_OS_SANDBOX === '1') throw error;
    t.skip(error.message); return;
  }
  require('node:child_process').execFileSync('git', ['init', '-q', worktree]);
  const base = { worktree, stateRoot: path.join(root, 'state'), ticket: 'T-43-16', allowList: null,
    treeDigest: () => 'stable', planText: '## Verification commands\n- `bash -c \'test -r "$npm_config_cache/_cacache/entry"\'`' };
  const grant = { repo: 'acme/app', cacheRead: [cache], cacheEnv: { npm_config_cache: path.dirname(cache) },
    loopback: false, unixSockets: false };
  assert.equal(verifyPlan({ ...base, grant, home: path.join(root, 'home') }).outcome, 'passed');
  assert.throws(() => verifyPlan(base), (error) => error.status === 'verification_failed');
});

const crypto = require('node:crypto');
const digestOf = (value) => crypto.createHash('sha256').update(value).digest('hex');
const DAY_MS = 24 * 60 * 60 * 1000;
const storeOf = () => path.join(process.env.HOME, '.local', 'state', 'shipyard', 'verification-output');
const readKept = (digest) => require('../../plugins/delivery-pipeline/scripts/host-verification.cjs').readKeptOutput(digest);

function keptFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-kept-')));
  const previous = process.env.HOME;
  process.env.HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.HOME);
  t.after(() => { process.env.HOME = previous; fs.rmSync(root, { recursive: true, force: true }); });
  const attempt = ({ name = 'run', result, stateRoot = path.join(root, name, 'state') }) => {
    const worktree = path.join(root, name, 'worktree');
    fs.mkdirSync(worktree, { recursive: true });
    let failure = null;
    let sealed = null;
    try {
      sealed = verifyPlan({ planText: '## Verification commands\n- `node check.cjs`', worktree, stateRoot,
        ticket: 'T-1', treeDigest: () => 'stable', sandboxRunner: { run: () => result } });
    } catch (error) {
      if (error.status !== 'verification_failed') throw error;
      failure = error;
    }
    const digest = failure?.evidence_digest || sealed.digest;
    const file = path.join(stateRoot, 'verification', digest + '.json');
    return { failure, sealed, stateRoot, bytes: fs.readFileSync(file, 'utf8'), record: readEvidence(file, digest) };
  };
  return { root, attempt };
}

const failing = (stdout, stderr = '') => ({ status: 1, stdout, stderr });

function age(file, days) {
  const time = new Date(Date.now() - days * DAY_MS);
  fs.utimesSync(file, time, time);
}

function quietStderr(t) {
  const written = [];
  t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });
  return written;
}

test('a failed command keeps both streams in private files named by the recorded hashes', (t) => {
  const { attempt } = keptFixture(t);
  const { record, bytes, stateRoot } = attempt({ result: failing('out-marker', 'err-marker') });
  const [result] = record.results;
  assert.equal(fs.statSync(storeOf()).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(storeOf()).sort(), [result.stdout_sha256, result.stderr_sha256].sort());
  for (const [digest, text] of [[result.stdout_sha256, 'out-marker'], [result.stderr_sha256, 'err-marker']]) {
    assert.equal(fs.statSync(path.join(storeOf(), digest)).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(storeOf(), digest), 'utf8'), text);
    assert.equal(readKept(digest), text);
  }
  assert.doesNotMatch(bytes, /out-marker|err-marker/);
  assert.equal(fs.existsSync(path.join(stateRoot, 'verification', 'output')), false);
});

test('a passing run and empty output keep nothing', (t) => {
  const { attempt } = keptFixture(t);
  assert.equal(attempt({ name: 'pass', result: { status: 0, stdout: 'fine', stderr: 'noise' } }).sealed.outcome, 'passed');
  assert.ok(attempt({ name: 'silent', result: failing('') }).failure);
  assert.equal(fs.existsSync(storeOf()), false);
});

test('non-ASCII output over the bound from the host runner is kept within it under its own hash', (t) => {
  const { root } = keptFixture(t);
  fs.writeFileSync(path.join(root, 'loud.cjs'),
    "process.stdout.write('a'.repeat(Number(process.argv[2])) + '\\u20ac'.repeat(400000)); process.exitCode = 1;\n");
  for (const offset of ['0', '1', '2']) {
    const admitted = admit([['node', 'loud.cjs', offset]], [{ argv: ['node', 'loud.cjs', offset], profile: 'host' }]);
    const [result] = run(admitted, { worktree: root, treeDigest: () => 'stable' });
    assert.equal(result.outcome, 'failed');
    const kept = fs.readFileSync(path.join(storeOf(), result.stdout_sha256));
    assert.ok(kept.length <= 1024 * 1024 && kept.length > 1024 * 1024 - 3, String(kept.length));
    assert.equal(digestOf(kept), result.stdout_sha256);
  }
});

test('output over the bound or unlike its recorded hash leaves no file and the outcome unchanged', (t) => {
  const { attempt } = keptFixture(t);
  const written = quietStderr(t);
  for (const [name, result] of [['large', failing('x'.repeat(1024 * 1024 + 1))],
    ['forged', { ...failing('actual-marker'), stdout_sha256: digestOf('other') }]]) {
    const { failure, record } = attempt({ name, result });
    assert.equal(failure.retryable, true);
    assert.equal(record.results[0].outcome, 'failed');
  }
  assert.deepEqual(fs.existsSync(storeOf()) ? fs.readdirSync(storeOf()) : [], []);
  assert.match(written.join(''), /failed output was not kept/);
  assert.doesNotMatch(written.join(''), /actual-marker|xxxx/);
});

test('a later keep from another run and worktree removes files older than 14 days', (t) => {
  const { root, attempt } = keptFixture(t);
  attempt({ name: 'a', stateRoot: path.join(root, 'claude', 'dispatch-1', 'state'), result: failing('from-a') });
  const first = path.join(storeOf(), digestOf('from-a'));
  age(first, 15);
  const young = path.join(storeOf(), digestOf('young'));
  fs.writeFileSync(young, 'young', { mode: 0o600 });
  age(young, 13);
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, 'outside');
  age(outside, 30);
  fs.symlinkSync(outside, path.join(storeOf(), digestOf('link')));
  attempt({ name: 'b', stateRoot: path.join(root, 'codex', 'worktree-b', 'state'), result: failing('from-b') });
  assert.equal(fs.existsSync(first), false);
  assert.equal(readKept(digestOf('from-a')), null);
  assert.equal(fs.existsSync(young), true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
  assert.equal(readKept(digestOf('from-b')), 'from-b');
});

test('keeping the same output again refreshes its age', (t) => {
  const { attempt } = keptFixture(t);
  attempt({ result: failing('again') });
  const file = path.join(storeOf(), digestOf('again'));
  age(file, 20);
  attempt({ result: failing('again') });
  assert.ok(Date.now() - fs.statSync(file).mtimeMs < DAY_MS);
});

test('an unwritable, open or symlinked store leaves the outcome unchanged', (t) => {
  const { root, attempt } = keptFixture(t);
  const written = quietStderr(t);
  const target = path.join(root, 'target');
  fs.mkdirSync(target, { mode: 0o700 });
  fs.mkdirSync(path.dirname(storeOf()), { recursive: true });
  for (const [name, prepare] of [
    ['file', () => fs.writeFileSync(storeOf(), '')],
    ['symlink', () => fs.symlinkSync(target, storeOf())],
    ['open', () => { fs.mkdirSync(storeOf()); fs.chmodSync(storeOf(), 0o755); }],
  ]) {
    prepare();
    const { failure, record } = attempt({ name, result: failing('secret-marker') });
    assert.equal(failure.retryable, true, name);
    assert.equal(record.results[0].outcome, 'failed', name);
    assert.equal(readKept(digestOf('secret-marker')), null, name);
    assert.deepEqual(fs.readdirSync(target), [], name);
    if (name === 'open') assert.deepEqual(fs.readdirSync(storeOf()), []);
    fs.rmSync(storeOf(), { recursive: true, force: true });
  }
  assert.equal(written.filter((line) => /failed output was not kept/.test(line)).length, 3);
  assert.doesNotMatch(written.join(''), /secret-marker/);
});

test('the reader returns null for a missing, altered, open or malformed entry', (t) => {
  const { attempt } = keptFixture(t);
  const digest = digestOf('kept');
  assert.equal(readKept(digest), null);
  attempt({ result: failing('kept') });
  const file = path.join(storeOf(), digest);
  assert.equal(readKept(digest), 'kept');
  fs.chmodSync(file, 0o644);
  assert.equal(readKept(digest), null);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, 'altered');
  assert.equal(readKept(digest), null);
  for (const value of ['../' + digest, '', undefined]) assert.equal(readKept(value), null);
});

const excerptOf = (ran) => require('../../plugins/delivery-pipeline/scripts/host-verification.cjs')
  .failureExcerpt(ran.stateRoot, ran.failure.evidence_digest);
const fakeToken = () => ['gh', 'p_', 'a1B2c3D4'.repeat(5)].join('');

test('a failure with output on one stream only yields an excerpt from kept files of the real writer', (t) => {
  const { attempt } = keptFixture(t);
  const out = attempt({ name: 'out', result: failing('only-out\n') });
  const err = attempt({ name: 'err', result: failing('', 'only-err\n') });
  assert.equal(fs.readdirSync(storeOf()).length, 2);
  assert.equal(excerptOf(out), 'only-out');
  assert.equal(excerptOf(err), 'only-err');
});

test('the excerpt redacts before it cuts, so a secret across the 2048 byte cut is not partly visible', (t) => {
  const { attempt } = keptFixture(t);
  const secret = fakeToken();
  for (const after of [2030, 2040, 2047]) {
    const ran = attempt({ name: `cut-${after}`, result: failing(`${'h'.repeat(100)} ${secret} ${'z'.repeat(after)}`) });
    const excerpt = excerptOf(ran);
    assert.ok(Buffer.byteLength(excerpt) <= 2048);
    assert.doesNotMatch(excerpt, /a1B2|c3D4|ghp_/);
    assert.ok(excerpt.endsWith('z'.repeat(after)));
  }
});

test('the excerpt is at most 2048 bytes of whole characters and keeps the end of each stream', (t) => {
  const { attempt } = keptFixture(t);
  for (const lead of [0, 1, 2]) {
    const text = 'a'.repeat(lead) + '\u20ac'.repeat(3000);
    const ran = attempt({ name: `wide-${lead}`, result: failing(`${text}out-end`, `${text}err-end`) });
    const excerpt = excerptOf(ran);
    assert.ok(Buffer.byteLength(excerpt) <= 2048 && Buffer.byteLength(excerpt) > 2040);
    assert.doesNotMatch(excerpt, /\ufffd/);
    assert.match(excerpt, /out-end\n\u20ac+err-end$/);
  }
  const uneven = excerptOf(attempt({ name: 'uneven', result: failing('short-out', 'e'.repeat(5000)) }));
  assert.equal(uneven, `short-out\n${'e'.repeat(2048 - 'short-out\n'.length)}`);
});

test('a missing or altered file for a stream that had output, or two empty streams, yield null', (t) => {
  const { root, attempt } = keptFixture(t);
  const ran = attempt({ result: failing('has-out', 'has-err') });
  assert.equal(excerptOf(ran), 'has-out\nhas-err');
  const file = path.join(storeOf(), digestOf('has-err'));
  fs.writeFileSync(file, 'altered');
  assert.equal(excerptOf(ran), null);
  fs.unlinkSync(file);
  assert.equal(excerptOf(ran), null);
  assert.equal(excerptOf(attempt({ name: 'silent', result: failing('') })), null);
  const { failureExcerpt } = require('../../plugins/delivery-pipeline/scripts/host-verification.cjs');
  for (const [state, digest] of [[path.join(root, 'absent'), ran.failure.evidence_digest],
    [ran.stateRoot, 'f'.repeat(64)], [ran.stateRoot, '../x'], [undefined, undefined]]) {
    assert.equal(failureExcerpt(state, digest), null);
  }
});

test('the excerpt comes from the one shared store for any state root and writes nothing under it', (t) => {
  const { root, attempt } = keptFixture(t);
  const first = attempt({ name: 'a', stateRoot: path.join(root, 'claude', 'state'), result: failing('from-a') });
  const second = attempt({ name: 'b', stateRoot: path.join(root, 'codex', 'state'), result: failing('from-b') });
  assert.equal(excerptOf(first), 'from-a');
  assert.equal(excerptOf(second), 'from-b');
  for (const ran of [first, second]) {
    assert.deepEqual(fs.readdirSync(path.join(ran.stateRoot, 'verification')).sort(),
      [`${ran.failure.evidence_digest}.json`, 'hmac.key'].sort());
    assert.deepEqual(fs.readdirSync(ran.stateRoot), ['verification']);
  }
});

test('the excerpt is no part of the failure context, retry reason or record', (t) => {
  const { attempt } = keptFixture(t);
  const ran = attempt({ result: failing('private-marker') });
  const { failureContext, failureReason } = require('../../plugins/delivery-pipeline/scripts/host-verification.cjs');
  assert.equal(excerptOf(ran), 'private-marker');
  assert.doesNotMatch(ran.bytes + JSON.stringify(failureContext(ran.failure, assert.fail)) + failureReason(ran.failure),
    /private-marker/);
});

const MIB = 1024 * 1024;
const cutSecret = () => ['https://deploy:', 'p4ssw0rd-cut'].join('');
const filled = (head, bytes) => head + 'z'.repeat(bytes - head.length - cutSecret().length) + cutSecret();

test('a stream cut at the kept bound loses its partial last line before redaction', (t) => {
  const { attempt } = keptFixture(t);
  for (const bytes of [MIB - 3, MIB]) {
    const excerpt = excerptOf(attempt({ name: `full-${bytes}`, result: failing(filled('first\nwhole-line\n', bytes)) }));
    assert.equal(excerpt, 'first\nwhole-line', String(bytes));
  }
  assert.equal(excerptOf(attempt({ name: 'one-line', result: failing(filled('', MIB), 'other') })), null);
  assert.match(excerptOf(attempt({ name: 'under', result: failing(filled('kept\n', MIB - 4)) })), /p4ssw0rd-cut$/);
});

test('a stream cut by the shared buffer limit or a timeout loses its partial last line', (t) => {
  const { attempt } = keptFixture(t);
  for (const [name, stopped] of [['buffer', { error_code: 'ENOBUFS' }], ['timeout', { timed_out: true }]]) {
    const ran = attempt({ name, result: { ...failing(`${name}-out\n${cutSecret()}`, `${name}-err\n`), ...stopped } });
    assert.equal(excerptOf(ran), `${name}-out\n${name}-err`);
  }
});

test('the excerpt masks an escaped JSON password printed by a failing command', (t) => {
  const { attempt } = keptFixture(t);
  const printed = `body ${JSON.stringify(JSON.stringify({ password: ['plain', 'value'].join('') }))}\n`;
  assert.equal(excerptOf(attempt({ result: failing('', printed) })), 'body "{\\"password\\":\\"[REDACTED]\\"}"');
});

const UNPRINTABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

test('the excerpt of coloured output is plain text with a coloured key redacted', (t) => {
  const { attempt } = keptFixture(t);
  const key = ['s', 'k-', 'a1B2c3D4'.repeat(5)].join('');
  const excerpt = excerptOf(attempt({ result: failing(
    `\x1b[31mFAIL\x1b[0m\tsum\r\nkey \x1b[33m${key}\x1b[0m\n`, '\x1b]8;;file:///w\x07\x1b[1mexpected 1\x1b[22m\x1b]8;;\x07\n') }));
  assert.equal(excerpt, 'FAIL\tsum\nkey [REDACTED]\nexpected 1');
});

test('the excerpt drops bare control bytes before redaction and keeps line breaks as boundaries', (t) => {
  const { attempt } = keptFixture(t);
  const tail = 'a1B2c3D4'.repeat(5);
  const split = ['s', 'k-', '\x00', tail].join('');
  const excerpt = excerptOf(attempt({ result: failing(
    `be\x07ll\x00 back\x08 del\x7f c1\u0085\nsplit ${split}\nprogress\r${['s', 'k-', tail].join('')}\x0cpage\x0bend\n`) }));
  assert.doesNotMatch(excerpt, UNPRINTABLE);
  assert.equal(excerpt, 'bell back del c1\nsplit [REDACTED]\nprogress\n[REDACTED]\npage\nend');
  assert.equal(excerptOf(attempt({ name: 'controls', result: failing('\x00\x1b[0m\x07\r\n') })), null);
});

const PLAN = '## Verification commands\n- `node check.cjs`';
const passing = () => ({ status: 0, stdout: '', stderr: '' });

function checkout(t, files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-worktree-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  git(worktree, 'init', '-q');
  write(worktree, files);
  return { root, worktree };
}

function verified(root, worktree, extra = {}) {
  const stateRoot = path.join(root, 'state');
  let failure = null;
  let sealed = null;
  try {
    sealed = verifyPlan({ planText: PLAN, worktree, stateRoot, ticket: 'T-60-06', treeDigest: () => 'stable',
      allowList: null, ...extra });
  } catch (error) {
    if (error.status !== 'verification_failed') throw error;
    failure = error;
  }
  const digest = failure?.evidence_digest || sealed.digest;
  const [result] = readEvidence(path.join(stateRoot, 'verification', `${digest}.json`), digest).results;
  return { failure, result };
}

function launched(root, worktree, command = passing) {
  const original = commandRunner.createVerificationRunner;
  const built = [];
  commandRunner.createVerificationRunner = (options) => { built.push(options); return { run: command }; };
  try {
    return { ...verified(root, worktree), built, options: built[0] };
  } finally { commandRunner.createVerificationRunner = original; }
}

const relative = (worktree, entries) => [...new Set(entries)]
  .map((entry) => path.relative(worktree, entry).split(path.sep).join('/')).sort();
const cachesOf = (directory) => CACHES.map((name) => `${directory}/${name}`);

test('the default runner protects git data, the hooks directory and every outermost node_modules', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verification-discovery-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  write(main, { '.gitignore': 'node_modules\n', 'src/a.txt': 'a' });
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', worktree);
  git(main, 'config', 'core.hooksPath', 'tools/hooks');
  write(worktree, {
    'vendor/lib/.git/config': '',
    'node_modules/dep/.git/config': '',
    'node_modules/dep/node_modules/inner/index.js': '',
    'packages/a/node_modules/own/index.js': '',
  });
  const { options, failure } = launched(root, worktree);
  assert.equal(failure, null);
  assert.deepEqual(relative(worktree, options.writableWorktree.protectedPaths),
    ['../main/.git', '.claude', '.codex', '.git', 'node_modules', 'packages/a/node_modules', 'tools/hooks',
      'vendor']);
  assert.deepEqual(options.writableWorktree.protectedLinks, []);
  assert.deepEqual(relative(worktree, options.scratchPaths),
    [...cachesOf('node_modules'), ...cachesOf('packages/a/node_modules')]);
  assert.deepEqual(fs.readdirSync(path.join(worktree, 'tools', 'hooks')), []);
  fs.writeFileSync(path.join(worktree, 'tools', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran > hook-ran\n',
    { mode: 0o755 });
  git(path.join(worktree, 'src'), 'commit', '-q', '--allow-empty', '-m', 'hook');
  assert.ok(fs.existsSync(path.join(worktree, 'hook-ran')), 'git resolves a relative hooks path at the worktree top');
});

test('the protected list does not grow with the number of installed packages', (t) => {
  const listed = [1, 200].map((count) => {
    const { root, worktree } = checkout(t);
    for (let index = 0; index < count; index++) {
      const store = path.join('.pnpm', `p${index}@1`, 'node_modules', `p${index}`);
      write(worktree, { [path.join('node_modules', store, 'index.js')]: '' });
      fs.symlinkSync(store, path.join(worktree, 'node_modules', `p${index}`));
    }
    const { options } = launched(root, worktree);
    return { protected: relative(worktree, options.writableWorktree.protectedPaths),
      links: options.writableWorktree.protectedLinks, scratch: relative(worktree, options.scratchPaths) };
  });
  assert.deepEqual(listed[1], listed[0]);
  assert.deepEqual(listed[0], { protected: ['.claude', '.codex', '.git', 'node_modules'], links: [], scratch: cachesOf('node_modules') });
});

test('a nested node_modules gets only the cache folders it already has', (t) => {
  const { root, worktree } = checkout(t, {
    'node_modules/dep/node_modules/.cache/x': '',
    'node_modules/.pnpm/p@1/node_modules/.vite/x': '',
    'node_modules/other/node_modules/pkg/index.js': '',
  });
  const { options } = launched(root, worktree);
  assert.deepEqual(relative(worktree, options.scratchPaths), [...cachesOf('node_modules'),
    'node_modules/.pnpm/p@1/node_modules/.vite', 'node_modules/dep/node_modules/.cache'].sort());
  for (const missing of ['other/node_modules/.cache', 'dep/node_modules/.vite']) {
    assert.equal(fs.existsSync(path.join(worktree, 'node_modules', missing)), false, missing);
  }
});

test('a symlinked cache folder is never re-allowed', (t) => {
  const { root, worktree } = checkout(t, { 'src/a': '', 'node_modules/dep/node_modules/pkg/x': '' });
  fs.symlinkSync('../src', path.join(worktree, 'node_modules', '.cache'));
  fs.symlinkSync('../../../src', path.join(worktree, 'node_modules', 'dep', 'node_modules', '.vite'));
  const { options } = launched(root, worktree);
  assert.deepEqual(relative(worktree, options.scratchPaths), ['node_modules/.vite', 'node_modules/.vite-temp']);
});

test('a node_modules link into the worktree protects each link on the way and the target', (t) => {
  const { root, worktree } = checkout(t, { 'deps/a/pkg/index.js': '', 'deps/b/pkg/index.js': '',
    'node_modules/store/c/.vite/x': '', 'packages/a/x': '', 'packages/b/x': '', 'packages/c/x': '' });
  fs.symlinkSync('deps', path.join(worktree, 'alias'));
  fs.symlinkSync('../../deps/a', path.join(worktree, 'packages', 'a', 'node_modules'));
  fs.symlinkSync('../../alias/b', path.join(worktree, 'packages', 'b', 'node_modules'));
  fs.symlinkSync('../../node_modules/store/c', path.join(worktree, 'packages', 'c', 'node_modules'));
  const { options } = launched(root, worktree);
  assert.deepEqual(relative(worktree, options.writableWorktree.protectedPaths),
    ['.claude', '.codex', '.git', 'deps/a', 'deps/b', 'node_modules']);
  const links = options.writableWorktree.protectedLinks.map((link) => path.relative(worktree, link));
  assert.deepEqual([...links].sort(), ['alias', 'packages/a/node_modules', 'packages/b/node_modules',
    'packages/c/node_modules']);
  assert.ok(links.indexOf('packages/b/node_modules') < links.indexOf('alias'), 'links keep resolution order');
  assert.deepEqual(relative(worktree, options.scratchPaths), [...cachesOf('deps/a'), ...cachesOf('deps/b'),
    ...cachesOf('node_modules'), 'node_modules/store/c/.vite'].sort());
  assert.equal(fs.existsSync(path.join(worktree, 'node_modules', 'store', 'c', '.cache')), false);
});

test('a link that spells its target in another case protects the name on disk', (t) => {
  const { root, worktree } = checkout(t, { 'deps/a/x': '' });
  if (!fs.existsSync(path.join(worktree, 'DEPS'))) { t.skip('case-sensitive filesystem'); return; }
  fs.symlinkSync('DEPS/A', path.join(worktree, 'node_modules'));
  const { options } = launched(root, worktree);
  assert.deepEqual(relative(worktree, options.writableWorktree.protectedPaths), ['.claude', '.codex', '.git', 'deps/a']);
});

test('a node_modules link to the worktree root refuses the command', (t) => {
  const { root, worktree } = checkout(t);
  fs.symlinkSync('.', path.join(worktree, 'node_modules'));
  const { built, failure, result } = launched(root, worktree);
  assert.equal(built.length, 0);
  assert.equal(failure.retryable, false);
  assert.equal(result.error_code, 'VERIFICATION_FAILED');
});

test('a node_modules link that leaves the worktree is protected as a link and gets no cache folder', (t) => {
  const { root, worktree } = checkout(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(worktree, 'node_modules'));
  const { options } = launched(root, worktree);
  assert.deepEqual(relative(worktree, options.writableWorktree.protectedPaths), ['.claude', '.codex', '.git']);
  assert.deepEqual(options.writableWorktree.protectedLinks, [path.join(worktree, 'node_modules')]);
  assert.deepEqual(options.scratchPaths, []);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a cache folder that is the hooks directory, or holds it, stays read-only', (t) => {
  for (const [hooks, kept] of [['node_modules/.cache/hooks', ['.vite', '.vite-temp']],
    ['node_modules/.vite', ['.cache', '.vite-temp']]]) {
    const { root, worktree } = checkout(t, { 'node_modules/dep/x': '' });
    git(worktree, 'config', 'core.hooksPath', hooks);
    const { options } = launched(root, worktree);
    assert.deepEqual(relative(worktree, options.scratchPaths), kept.map((name) => `node_modules/${name}`), hooks);
    assert.ok(options.writableWorktree.protectedPaths.includes(path.join(worktree, hooks)), hooks);
    assert.ok(fs.statSync(path.join(worktree, hooks)).isDirectory(), hooks);
  }
});

test('a symlinked git entry or hooks directory keeps the worktree read-only and creates nothing', (t) => {
  const cases = {
    'nested .git link': (worktree) => {
      fs.mkdirSync(path.join(worktree, 'vendor'));
      fs.symlinkSync('../elsewhere', path.join(worktree, 'vendor', '.git'));
    },
    'root .git link': (worktree) => {
      fs.renameSync(path.join(worktree, '.git'), path.join(path.dirname(worktree), 'git-data'));
      fs.symlinkSync('../git-data', path.join(worktree, '.git'));
    },
    'hooks directory link': (worktree) => {
      fs.mkdirSync(path.join(worktree, 'kept-hooks'));
      fs.symlinkSync('kept-hooks', path.join(worktree, '.husky'));
      git(worktree, 'config', 'core.hooksPath', '.husky');
    },
    'hooks path through a link': (worktree) => {
      fs.mkdirSync(path.join(worktree, 'tools'));
      fs.symlinkSync('tools', path.join(worktree, 'alias'));
      git(worktree, 'config', 'core.hooksPath', 'alias/hooks');
    },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const { root, worktree } = checkout(t, { 'node_modules/dep/x': '' });
    prepare(worktree);
    const { options } = launched(root, worktree);
    assert.equal(Object.hasOwn(options, 'writableWorktree'), false, name);
    assert.deepEqual(relative(worktree, options.scratchPaths), ['node_modules/.vite-temp'], name);
    assert.deepEqual(fs.readdirSync(path.join(worktree, 'node_modules')).sort(), ['.vite-temp', 'dep'], name);
    assert.equal(fs.existsSync(path.join(worktree, 'tools', 'hooks')), false, name);
    assert.equal(fs.existsSync(path.join(worktree, '.claude')), false, name);
  }
});

test('a part of the worktree that cannot be listed refuses the command', (t) => {
  if (process.getuid?.() === 0) { t.skip('root lists every directory'); return; }
  const { root, worktree } = checkout(t, { 'sealed/x': '' });
  const sealed = path.join(worktree, 'sealed');
  fs.chmodSync(sealed, 0o000);
  try {
    const { built, failure, result } = launched(root, worktree);
    assert.equal(built.length, 0);
    assert.ok(failure);
    assert.equal(result.error_code, 'VERIFICATION_FAILED');
  } finally { fs.chmodSync(sealed, 0o700); }
});

test('a caller-supplied runner and the host profile get no new folders', (t) => {
  const { root, worktree } = checkout(t, { 'node_modules/dep/x': '' });
  git(worktree, 'config', 'core.hooksPath', 'tools/hooks');
  const original = commandRunner.createVerificationRunner;
  commandRunner.createVerificationRunner = () => assert.fail('no default runner is built');
  try {
    assert.equal(verified(root, worktree, { sandboxRunner: { run: passing } }).failure, null);
    assert.equal(verified(root, worktree, { allowList: [{ argv: ['node', 'check.cjs'], profile: 'host' }],
      hostRunner: { run: passing } }).failure, null);
  } finally { commandRunner.createVerificationRunner = original; }
  assert.deepEqual(fs.readdirSync(path.join(worktree, 'node_modules')), ['dep']);
  assert.equal(fs.existsSync(path.join(worktree, 'tools')), false);
  assert.equal(fs.existsSync(path.join(worktree, '.claude')), false);
});

function linkedModules(t) {
  const { root, worktree } = checkout(t, { 'deps/pkg/index.js': '' });
  fs.symlinkSync('deps', path.join(worktree, 'alias'));
  const link = path.join(worktree, 'node_modules');
  fs.symlinkSync('alias', link);
  return { root, worktree, link };
}

const asideOf = (worktree, name) => fs.readdirSync(worktree).filter((entry) => entry.startsWith(`${name}.`));

function assertLinkRefused({ failure, result }) {
  assert.equal(result.error_code, 'PROTECTED_LINK_CHANGED');
  assert.equal(result.outcome, 'failed');
  assert.equal(failure.retryable, false);
  assert.match(failure.message, /PROTECTED_LINK_CHANGED/);
}

const changing = (change) => ({ sandboxRunner: { run() { change(); return passing(); } } });

test('a command that replaces a node_modules link fails and the link returns beside what replaced it', (t) => {
  const { root, worktree, link } = linkedModules(t);
  t.mock.method(process.stderr, 'write', () => true);
  assertLinkRefused(verified(root, worktree, changing(() => {
    fs.unlinkSync(link);
    write(link, { 'kept.txt': 'kept' });
  })));
  assert.equal(fs.readlinkSync(link), 'alias');
  const [aside, ...others] = asideOf(worktree, 'node_modules');
  assert.deepEqual(others, []);
  assert.equal(fs.readFileSync(path.join(worktree, aside, 'replaced', 'kept.txt'), 'utf8'), 'kept');
});

test('a removed link is created again and a repointed link on the way is restored', (t) => {
  const { root, worktree, link } = linkedModules(t);
  t.mock.method(process.stderr, 'write', () => true);
  assertLinkRefused(verified(root, worktree, changing(() => fs.unlinkSync(link))));
  assert.equal(fs.readlinkSync(link), 'alias');
  const alias = path.join(worktree, 'alias');
  assertLinkRefused(verified(root, worktree, changing(() => {
    fs.unlinkSync(alias);
    fs.symlinkSync('elsewhere', alias);
  })));
  assert.equal(fs.readlinkSync(alias), 'deps');
  assert.equal(asideOf(worktree, 'alias').length, 1);
});

test('the default runner restores a changed link even when the command throws', (t) => {
  const { root, worktree, link } = linkedModules(t);
  t.mock.method(process.stderr, 'write', () => true);
  assertLinkRefused(launched(root, worktree, () => {
    fs.unlinkSync(link);
    throw Object.assign(new Error('stopped'), { code: 'SANDBOX_UNAVAILABLE' });
  }));
  assert.equal(fs.readlinkSync(link), 'alias');
});

test('a command that leaves every link alone passes', (t) => {
  const { root, worktree } = linkedModules(t);
  assert.equal(verified(root, worktree, changing(() => {})).failure, null);
  assert.equal(launched(root, worktree).failure, null);
});

test('agent settings, virtual environments and vendor folders are protected like node_modules', (t) => {
  const { root, worktree } = checkout(t, { '.claude/settings.local.json': '{}', '.venv/bin/tool': '',
    'app/.codex/x': '', 'app/vendor/lib/vendor/x': '', 'node_modules/dep/vendor/x': '', 'deps/env/x': '',
    'tools/x': '' });
  fs.symlinkSync('../deps/env', path.join(worktree, 'tools', '.venv'));
  const { options, failure } = launched(root, worktree);
  assert.equal(failure, null);
  assert.deepEqual(relative(worktree, options.writableWorktree.protectedPaths),
    ['.claude', '.codex', '.git', '.venv', 'app/.codex', 'app/vendor', 'deps/env', 'node_modules']);
  assert.deepEqual(options.writableWorktree.protectedLinks, [path.join(worktree, 'tools', '.venv')]);
  assert.deepEqual(relative(worktree, options.scratchPaths), cachesOf('node_modules'));
  assert.deepEqual(fs.readdirSync(path.join(worktree, '.codex')), []);
  assert.deepEqual(fs.readdirSync(path.join(worktree, 'deps', 'env')), ['x']);
});

function hookLink(worktree, target, name = 'pre-push') {
  const hooks = path.join(worktree, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.symlinkSync(target, path.join(hooks, name));
}

test('what a link in the hooks directory points to is protected', (t) => {
  const { root, worktree } = checkout(t, { 'dist/pre-push': '', 'node_modules/.cache/pre-commit': '',
    'node_modules/tool/run.js': '', 'node_modules/.bin/x': '' });
  fs.symlinkSync('../tool/run.js', path.join(worktree, 'node_modules', '.bin', 'run'));
  hookLink(worktree, '../../dist/pre-push');
  hookLink(worktree, '../../node_modules/.cache/pre-commit', 'pre-commit');
  hookLink(worktree, '../../node_modules/.bin/run', 'commit-msg');
  const { options } = launched(root, worktree);
  assert.deepEqual(relative(worktree, options.writableWorktree.protectedPaths),
    ['.claude', '.codex', '.git', 'dist/pre-push', 'node_modules']);
  assert.deepEqual(relative(worktree, options.scratchPaths), ['node_modules/.vite', 'node_modules/.vite-temp']);
});

test('a hook link that cannot be protected keeps the worktree read-only', (t) => {
  const cases = {
    'missing target': (worktree) => hookLink(worktree, '../../dist/pre-push'),
    'route through a worktree link': (worktree) => {
      write(worktree, { 'scripts/pre-push': '' });
      fs.symlinkSync('scripts', path.join(worktree, 'alias'));
      hookLink(worktree, '../../alias/pre-push');
    },
    'the worktree root': (worktree) => hookLink(worktree, '../..'),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const { root, worktree } = checkout(t);
    prepare(worktree);
    const { options } = launched(root, worktree);
    assert.equal(Object.hasOwn(options, 'writableWorktree'), false, name);
  }
});

test('the protected set is read once, before the first command', (t) => {
  const { root, worktree } = checkout(t, { 'node_modules/dep/x': '' });
  const original = commandRunner.createVerificationRunner;
  const built = [];
  commandRunner.createVerificationRunner = (options) => {
    built.push({ ...options, existing: options.scratchPaths.filter((entry) => fs.existsSync(entry)) });
    return { run() {
      write(worktree, { 'out/repo/.git/x': '', 'out/node_modules/own/x': '' });
      fs.rmSync(path.join(worktree, 'node_modules', '.vite'), { recursive: true, force: true });
      return passing();
    } };
  };
  try {
    const planText = '## Verification commands\n- `node first.cjs`\n- `node second.cjs`';
    assert.equal(verifyPlan({ planText, worktree, stateRoot: path.join(root, 'state'), ticket: 'T-60-06',
      allowList: null, treeDigest: () => 'stable' }).outcome, 'passed');
  } finally { commandRunner.createVerificationRunner = original; }
  assert.equal(built.length, 2);
  assert.deepEqual(built[1].writableWorktree, built[0].writableWorktree);
  assert.deepEqual(built[1].scratchPaths, built[0].scratchPaths);
  assert.deepEqual(built[1].existing, built[1].scratchPaths, 'a removed cache folder is there again');
});

function committed(t, files) {
  const made = checkout(t, files);
  git(made.worktree, 'add', '.');
  git(made.worktree, 'commit', '-qm', 'base');
  return made;
}

const scoped = (worktree) => ({ treeDigest: undefined, expectedHead: git(worktree, 'rev-parse', 'HEAD'),
  files_modified: ['src/**'] });
const statusOf = (worktree) => git(worktree, 'status', '--porcelain', '--untracked-files=all');

test('scoped files a rejected command changed are put back, so a rerun cannot accept them', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a', 'src/b.txt': 'b' });
  write(worktree, { 'src/a.txt': 'executor', 'src/new.txt': 'executor' });
  const before = statusOf(worktree);
  const changed = verified(root, worktree, { ...scoped(worktree), ...changing(() => {
    write(worktree, { 'src/a.txt': 'command', 'src/new.txt': 'command', 'src/added.txt': 'command' });
    git(worktree, 'init', '-q', 'src/repo');
    write(worktree, { 'src/repo/x': 'command' });
    git(path.join(worktree, 'src', 'repo'), 'add', '.');
    git(path.join(worktree, 'src', 'repo'), 'commit', '-qm', 'nested');
    fs.unlinkSync(path.join(worktree, 'src', 'b.txt'));
  }) });
  assert.match(changed.failure.message, /changed scoped tree/);
  assert.equal(statusOf(worktree), before);
  for (const [name, text] of [['a', 'executor'], ['new', 'executor'], ['b', 'b']]) {
    assert.equal(fs.readFileSync(path.join(worktree, 'src', `${name}.txt`), 'utf8'), text, name);
  }
  const rerun = verified(root, worktree, { ...scoped(worktree), sandboxRunner: { run: passing } });
  assert.equal(rerun.failure, null);
  assert.equal(rerun.result.tree_before, changed.result.tree_before);
});

test('scoped edits are put back when the command also wrote outside the scope', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a', 'other.txt': 'o' });
  const { result } = verified(root, worktree, { ...scoped(worktree), ...changing(() => {
    write(worktree, { 'src/a.txt': 'command', 'other.txt': 'command' });
  }) });
  assert.equal(result.tree_after, null);
  assert.equal(fs.readFileSync(path.join(worktree, 'src', 'a.txt'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(path.join(worktree, 'other.txt'), 'utf8'), 'command');
});

function setAside(worktree, name) {
  const directory = path.join(worktree, path.dirname(name));
  const holding = fs.readdirSync(directory).filter((entry) => entry.startsWith(`${path.basename(name)}.shipyard-replaced-`));
  assert.equal(holding.length, 1, name);
  return fs.readFileSync(path.join(directory, holding[0], 'replaced'), 'utf8');
}

const absent = (worktree, name) => assert.equal(fs.existsSync(path.join(worktree, name)), false, name);

test('an untracked file a sandboxed command creates outside the declared paths is set aside and the command passes', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a', 'other/keep.txt': 'k', '.gitignore': 'ignored.log\n' });
  write(worktree, { 'src/a.txt': 'executor', 'src/new.txt': 'executor' });
  const before = statusOf(worktree);
  t.mock.method(process.stderr, 'write', () => true);
  const { failure, result } = verified(root, worktree, { ...scoped(worktree), ...changing(() => {
    write(worktree, { 'other/made.log': 'made', 'stray file.txt': 'stray', 'new/deep/out.txt': 'deep',
      'ignored.log': 'ignored', '.shipyard-evidence.md': 'scratch' });
  }) });
  assert.equal(failure, null);
  assert.equal(result.outcome, 'passed');
  assert.equal(result.tree_after, result.tree_before);
  for (const [name, text] of [['other/made.log', 'made'], ['stray file.txt', 'stray'], ['new/deep/out.txt', 'deep']]) {
    assert.equal(setAside(worktree, name), text, name);
    absent(worktree, name);
  }
  assert.equal(fs.readFileSync(path.join(worktree, 'ignored.log'), 'utf8'), 'ignored');
  assert.equal(fs.readFileSync(path.join(worktree, '.shipyard-evidence.md'), 'utf8'), 'scratch');
  assert.equal(statusOf(worktree).replace('?? .shipyard-evidence.md\n', ''), before);
});

test('a tracked edit outside the declared paths still fails and the new file is kept aside', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a', 'other.txt': 'o' });
  t.mock.method(process.stderr, 'write', () => true);
  const { failure, result } = verified(root, worktree, { ...scoped(worktree), ...changing(() => {
    write(worktree, { 'other.txt': 'command', 'stray.txt': 'stray' });
  }) });
  assert.match(failure.message, /changed scoped tree/);
  assert.equal(result.outcome, 'failed');
  assert.equal(fs.readFileSync(path.join(worktree, 'other.txt'), 'utf8'), 'command');
  assert.equal(setAside(worktree, 'stray.txt'), 'stray');
});

test('a command that fails for its own reason stays failed and its new file is still kept', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a' });
  t.mock.method(process.stderr, 'write', () => true);
  const { failure, result } = verified(root, worktree, { ...scoped(worktree), sandboxRunner: { run() {
    write(worktree, { 'stray.txt': 'stray' });
    return { status: 4, stdout: '', stderr: '' };
  } } });
  assert.equal(failure.retryable, true);
  assert.equal(result.status, 4);
  assert.equal(result.tree_after, result.tree_before);
  assert.equal(setAside(worktree, 'stray.txt'), 'stray');
});

test('only a file the command itself created outside the declared paths is set aside', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a' });
  write(worktree, { 'earlier.txt': 'earlier' });
  t.mock.method(process.stderr, 'write', () => true);
  const stable = { treeDigest: () => 'stable', files_modified: ['src/**'] };
  assert.equal(verified(root, worktree, { ...stable, ...changing(() => write(worktree, { 'later.txt': 'later' })) }).failure, null);
  assert.equal(fs.readFileSync(path.join(worktree, 'earlier.txt'), 'utf8'), 'earlier');
  assert.equal(setAside(worktree, 'later.txt'), 'later');
  const refused = verified(root, worktree, { ...scoped(worktree), sandboxRunner: { run() { assert.fail('refused before it ran'); } } });
  assert.equal(refused.result.outcome, 'failed');
  assert.equal(fs.readFileSync(path.join(worktree, 'earlier.txt'), 'utf8'), 'earlier');
});

test('a host profile command and a run without declared paths move nothing', (t) => {
  const { root, worktree } = committed(t, { 'src/a.txt': 'a' });
  const host = verified(root, worktree, { ...scoped(worktree), allowList: [{ argv: ['node', 'check.cjs'], profile: 'host' }],
    hostRunner: { run() { write(worktree, { 'stray.txt': 'stray' }); return passing(); } } });
  assert.equal(host.result.outcome, 'failed');
  assert.equal(fs.readFileSync(path.join(worktree, 'stray.txt'), 'utf8'), 'stray');
  assert.equal(verified(root, worktree, changing(() => write(worktree, { 'more.txt': 'more' }))).failure, null);
  assert.equal(fs.readFileSync(path.join(worktree, 'more.txt'), 'utf8'), 'more');
});

test('a replaced node_modules link leaves the scoped tree as it was, so later checks pass', (t) => {
  const { root, worktree } = checkout(t, { 'deps/pkg/index.js': '', '.gitignore': 'node_modules\n', 'src/a.txt': 'a' });
  const link = path.join(worktree, 'node_modules');
  fs.symlinkSync('deps', link);
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-qm', 'base');
  t.mock.method(process.stderr, 'write', () => true);
  const replaced = verified(root, worktree, { ...scoped(worktree), ...changing(() => {
    fs.unlinkSync(link);
    write(link, { 'kept.txt': 'kept' });
  }) });
  assert.equal(replaced.result.error_code, 'PROTECTED_LINK_CHANGED');
  assert.equal(replaced.result.tree_after, replaced.result.tree_before);
  assert.equal(statusOf(worktree), '');
  assert.equal(verified(root, worktree, { ...scoped(worktree), sandboxRunner: { run: passing } }).failure, null);
});

test('a link is not restored through a replaced parent, and the other error is still reported', (t) => {
  const { root, worktree } = checkout(t, { 'deps/x': '', 'packages/a/x': '' });
  fs.symlinkSync('../../deps', path.join(worktree, 'packages', 'a', 'node_modules'));
  const outside = path.join(root, 'outside');
  write(outside, { 'node_modules': 'kept' });
  const written = quietStderr(t);
  const { result } = verified(root, worktree, { sandboxRunner: { run() {
    fs.rmSync(path.join(worktree, 'packages', 'a'), { recursive: true });
    fs.symlinkSync(outside, path.join(worktree, 'packages', 'a'));
    return { ...passing(), error_code: 'ENOBUFS' };
  } } });
  assert.equal(result.error_code, 'PROTECTED_LINK_CHANGED');
  assert.deepEqual(fs.readdirSync(outside), ['node_modules']);
  assert.equal(fs.readFileSync(path.join(outside, 'node_modules'), 'utf8'), 'kept');
  assert.match(written.join(''), /also failed with ENOBUFS/);
  assert.match(written.join(''), /was not restored \(PARENT_REPLACED\)/);
});

function canaryEnvironment(t) {
  const variables = { SHIPYARD_CANARY: 'canary', GITHUB_TOKEN: 'canary-token', LANG: 'C', LC_ALL: 'C' };
  const previous = Object.keys(variables).map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, variables);
}

test('a host profile verification command receives only PATH, LANG and LC_ALL', (t) => {
  canaryEnvironment(t);
  const { root, worktree } = checkout(t, {
    'probe.cjs': "require('node:fs').writeFileSync(process.argv[2], JSON.stringify(Object.keys(process.env)));",
  });
  const output = path.join(root, 'keys.json');
  const argv = ['node', 'probe.cjs', output];
  verifyPlan({ planText: `## Verification commands\n- \`${argv.join(' ')}\``, allowList: [{ argv, profile: 'host' }],
    worktree, stateRoot: path.join(root, 'state'), treeDigest: () => 'stable' });
  const keys = JSON.parse(fs.readFileSync(output, 'utf8')).filter((key) => key !== '__CF_USER_TEXT_ENCODING');
  assert.deepEqual(keys.sort(), ['LANG', 'LC_ALL', 'PATH']);
});

test('the default verification sandbox sets only PATH, LANG, LC_ALL, TMPDIR and HOME', (t) => {
  canaryEnvironment(t);
  const { root, worktree } = checkout(t, { 'check.cjs': '' });
  const fake = path.join(root, 'fake-sandbox.cjs');
  fs.writeFileSync(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 });
  const original = commandRunner.createVerificationRunner;
  t.after(() => { commandRunner.createVerificationRunner = original; });
  let args = null;
  commandRunner.createVerificationRunner = (options) => {
    const runner = original({ ...options, backend: { kind: 'bwrap', path: fake, digest: 'x' }, probe: false });
    return { run(spec) {
      const result = runner.run(spec);
      args = JSON.parse(result.stdout);
      return result;
    } };
  };
  assert.equal(verified(root, worktree).failure, null);
  const set = args.flatMap((value, index) => (value === '--setenv' ? [args[index + 1]] : []));
  assert.ok(args.includes('--clearenv'));
  assert.deepEqual(set.sort(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR']);
});
