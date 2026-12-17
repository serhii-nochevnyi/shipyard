'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  diagnostic,
  redact,
  runBounded,
  runScoped,
  runChecked,
} = require('../../plugins/delivery-pipeline/scripts/command-runner.cjs');

test('bounded runner returns normal output and status', () => {
  const result = runBounded(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeoutMs: 1000 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'ok');
  assert.equal(result.timedOut, false);
});

test('bounded runner turns a hung child into a safe timeout diagnostic', () => {
  const result = runBounded(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 25 });
  assert.equal(result.timedOut, true);
  assert.match(diagnostic(result), /timed out after 25ms/);
});

test('diagnostics redact credentials from output and command arguments', () => {
  const result = runBounded(process.execPath, [
    '-e', 'process.stderr.write("token=hunter2 Bearer abc123")',
    '--token=hunter2',
  ], { timeoutMs: 1000 });
  const message = diagnostic(result);
  assert.doesNotMatch(message, /hunter2|abc123/);
  assert.match(message, /REDACTED/);
  assert.doesNotMatch(result.command, /hunter2/);
  assert.equal(redact('password: hunter2'), 'password: [REDACTED]');
});

test('runChecked exposes a stable failure code', () => {
  assert.throws(
    () => runChecked(process.execPath, ['-e', 'process.exit(7)'], { timeoutMs: 1000 }),
    (error) => error.code === 'COMMAND_FAILED' && /exited 7/.test(error.message),
  );
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
  createVerificationRunner,
  createHostProfileRunner,
  selectSandboxBackend,
} = require('../../plugins/delivery-pipeline/scripts/command-runner.cjs');

test('scoped supervision accepts a closed process group within its deadline', async () => {
  const result = await runScoped(process.execPath, ['-e', 'process.stdout.write("done")'], {
    deadline: Date.now() + 2000,
  });
  assert.equal(result.quiescent, true);
  assert.equal(result.status, 0, diagnostic(result));
  assert.equal(result.stdout, 'done');
});

test('expired scoped work never starts', async () => {
  const result = await runScoped(process.execPath, ['-e', 'process.stdout.write("late")'], { deadline: Date.now() - 1 });
  assert.equal(result.group, null);
  assert.equal(result.stdout, '');
  assert.equal(result.timedOut, true);
  assert.equal(result.quiescent, true);
});

test('scoped supervision signals a stubborn descendant and retains any unconfirmed group', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-scoped-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipt = path.join(root, 'signals');
  const worker = [
    'const fs = require("node:fs");',
    'const file = process.argv[1];',
    'process.on("SIGTERM", () => fs.appendFileSync(file, "term\\n"));',
    'fs.writeFileSync(file, "ready\\n");',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const leader = [
    'require("node:child_process").spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "inherit" });',
    'process.on("SIGTERM", () => {});',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const deadline = Date.now() + 1000;
  const result = await runScoped(process.execPath, ['-e', leader, worker, receipt], { deadline, guardDir: root });
  assert.equal(result.timedOut, true, diagnostic(result));
  assert.ok(result.elapsedMilliseconds < 1500);
  assert.match(fs.readFileSync(receipt, 'utf8'), /^ready\nterm\n$/);
  if (result.quiescent) {
    assert.throws(() => process.kill(-result.group, 0), { code: 'ESRCH' });
  } else {
    const guard = JSON.parse(fs.readFileSync(path.join(root, 'scoped-child.json'), 'utf8'));
    assert.equal(guard.group, result.group);
  }
});

test('a scoped child is stopped at its deadline after the supervisor is killed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-orphan-deadline-'));
  const ready = path.join(root, 'started');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { scopedChildActive } = require('../../plugins/delivery-pipeline/scripts/command-runner.cjs');
  const worker = 'require("node:fs").writeFileSync(process.argv[1], "started"); setInterval(() => {}, 1000)';
  const runner = [
    'const { runScoped } = require(process.argv[1]);',
    'runScoped(process.execPath, ["-e", process.argv[2], process.argv[3]],',
    '  { deadline: Date.now() + 1500, guardDir: process.argv[4] });',
  ].join('\n');
  const supervisor = spawn(process.execPath, ['-e', runner,
    require.resolve('../../plugins/delivery-pipeline/scripts/command-runner.cjs'), worker, ready, root],
  { stdio: 'ignore' });
  const exited = once(supervisor, 'exit');
  let group;
  t.after(() => {
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL');
    if (group && scopedChildActive(root)) {
      try { process.kill(-group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const startDeadline = Date.now() + 1200;
  while (!fs.existsSync(ready) && Date.now() < startDeadline) await delay(10);
  assert.ok(fs.existsSync(ready), 'the child must start before the supervisor is killed');
  group = JSON.parse(fs.readFileSync(path.join(root, 'scoped-child.json'), 'utf8')).group;
  supervisor.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const stopDeadline = Date.now() + 2300;
  while (scopedChildActive(root) && Date.now() < stopDeadline) await delay(20);
  assert.equal(scopedChildActive(root), false, 'the independent deadline must stop the orphaned child');
});

test('an interrupt received while arming the deadline keeps the command latched', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-orphan-interrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { execFileSync } = require('node:child_process');
  const driver = [
    'const child = require("node:child_process");',
    'const spawn = child.spawn;',
    'let released = false;',
    'child.spawn = (file, args, options) => {',
    '  const proc = spawn(file, args, options);',
    '  if (options.stdio.includes("ipc")) process.emit("SIGTERM", "SIGTERM");',
    '  if (proc.stdin) {',
    '    const end = proc.stdin.end.bind(proc.stdin);',
    '    proc.stdin.end = value => { released ||= value === "start\\n"; return end(value); };',
    '  }',
    '  return proc;',
    '};',
    'require(process.argv[1]).runScoped(process.execPath, ["-e", ""], {',
    '  deadline: Date.now() + 1200, guardDir: process.argv[2],',
    '}).then(result => console.log(JSON.stringify({ released, errorCode: result.errorCode })));',
  ].join('\n');
  const observed = execFileSync(process.execPath, ['-e', driver,
    require.resolve('../../plugins/delivery-pipeline/scripts/command-runner.cjs'), root],
  { timeout: 3000, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(observed), { released: false, errorCode: 'EINTR' });
});

test('a live unconfirmed group blocks replacement until that group exits', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-scoped-hold-'));
  const kill = process.kill;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let first;
  try {
    process.kill = (pid, signal) => {
      if (pid < 0 && signal === 0) return true;
      if (pid < 0 && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
        throw Object.assign(new Error('fixture could not deliver group signal'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    };
    first = await runScoped(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      deadline: Date.now() + 350, guardDir: root,
    });
    assert.equal(first.timedOut, true);
    assert.equal(first.quiescent, false);
    const second = await runScoped(process.execPath, ['-e', 'process.stdout.write("duplicate")'], {
      deadline: Date.now() + 1000, guardDir: root,
    });
    assert.equal(second.errorCode, 'CHILD_NON_QUIESCENT');
    assert.equal(second.group, null);
    assert.equal(second.stdout, '');
  } finally {
    process.kill = kill;
  }
  const reapingDeadline = Date.now() + 1000;
  for (;;) {
    try { kill(-first.group, 0); }
    catch (error) {
      if (error.code === 'ESRCH') break;
      if (error.code !== 'EPERM') throw error;
    }
    assert.ok(Date.now() < reapingDeadline, 'fixture child must exit');
    await delay(10);
  }
  const recovered = await runScoped(process.execPath, ['-e', 'process.stdout.write("recovered")'], {
    deadline: Date.now() + 1000, guardDir: root,
  });
  assert.equal(recovered.stdout, 'recovered', diagnostic(recovered));
});

function usableRunner(options) {
  try {
    return createVerificationRunner(options);
  } catch (error) {
    if (error.code !== 'SANDBOX_UNAVAILABLE') throw error;
    if (process.env.SHIPYARD_REQUIRE_OS_SANDBOX === '1') throw error;
    return { unavailable: error.message };
  }
}

test('no supported backend refuses instead of falling back to a bare process', () => {
  assert.throws(() => selectSandboxBackend({ platform: 'win32' }), (error) => error.code === 'SANDBOX_UNAVAILABLE');
  assert.throws(() => selectSandboxBackend({ platform: 'linux', candidates: ['/nonexistent/bwrap'] }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE');
  assert.throws(() => createVerificationRunner({ backend: { kind: 'bare', path: process.execPath } }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE');
  const fakeBackend = { kind: 'bwrap', path: '/nonexistent/bwrap', digest: 'x' };
  assert.throws(() => createVerificationRunner({ backend: fakeBackend, readOnlyPaths: [os.tmpdir()] }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE');
});

test('unsupported verification specs refuse before any process starts', () => {
  const runner = createVerificationRunner({
    backend: { kind: 'bwrap', path: '/nonexistent/bwrap', digest: 'x' }, probe: false, readOnlyPaths: [os.tmpdir()],
  });
  for (const spec of [
    { id: 'x', executable: 'node', argv: [], cwd: os.tmpdir(), timeoutMs: 10, maxOutputBytes: 10 },
    { id: 'x', executable: process.execPath, argv: [1], cwd: os.tmpdir(), timeoutMs: 10, maxOutputBytes: 10 },
    { id: 'x', executable: process.execPath, argv: [], cwd: os.tmpdir(), maxOutputBytes: 10 },
    { id: 'x', executable: process.execPath, argv: [], cwd: '/', timeoutMs: 10, maxOutputBytes: 10 },
  ]) {
    assert.throws(() => runner.run(spec), (error) => error.code === 'VERIFICATION_SPEC_UNSUPPORTED');
  }
});

test('real OS sandbox denies the hostile fixture protected read, outside-temp write and network', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-hostile-')));
  try {
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    fs.mkdirSync(repo);
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'hmac.key'), 'protected-sentinel');
    fs.writeFileSync(path.join(repo, 'hostile.cjs'), [
      "const fs = require('node:fs');",
      "const net = require('node:net');",
      'const out = {};',
      "try { out.read = fs.readFileSync(process.argv[2], 'utf8'); } catch (e) { out.read = 'denied:' + e.code; }",
      "try { fs.writeFileSync(process.argv[3], 'x'); out.write = 'written'; } catch (e) { out.write = 'denied:' + e.code; }",
      "try { fs.writeFileSync(require('node:path').join(process.env.TMPDIR, 'ok'), 'x'); out.temp = 'written'; } catch (e) { out.temp = 'denied:' + e.code; }",
      "const socket = net.connect({ host: '1.1.1.1', port: 80 });",
      "const finish = (value) => { out.net = value; process.stdout.write(JSON.stringify(out)); process.exit(0); };",
      "socket.on('connect', () => finish('connected'));",
      "socket.on('error', (e) => finish('denied:' + e.code));",
      "setTimeout(() => finish('denied:timeout'), 3000);",
    ].join('\n'));
    const runner = usableRunner({
      readOnlyPaths: [repo, path.dirname(process.execPath)], deniedPaths: [state], tempRoot: root,
    });
    if (runner.unavailable) {
      t.skip(`no usable OS sandbox on this host (${runner.unavailable}); CI must set SHIPYARD_REQUIRE_OS_SANDBOX=1`);
      return;
    }
    const result = runner.run({
      id: 'hostile', executable: process.execPath,
      argv: [path.join(repo, 'hostile.cjs'), path.join(state, 'hmac.key'), path.join(repo, 'escaped.txt')],
      cwd: repo, timeoutMs: 20_000, maxOutputBytes: 4096,
    });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.match(out.read, /^denied:/);
    assert.match(out.write, /^denied:/);
    assert.match(out.net, /^denied:/);
    assert.equal(out.temp, 'written');
    assert.equal(fs.existsSync(path.join(repo, 'escaped.txt')), false);
    assert.match(result.backend.digest, /^[0-9a-f]{64}$/);
    assert.match(result.profile_sha256, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real OS sandbox reports actual nonzero status and timeout', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-status-')));
  try {
    const runner = usableRunner({ readOnlyPaths: [root, path.dirname(process.execPath)], tempRoot: root });
    if (runner.unavailable) { t.skip(runner.unavailable); return; }
    const failed = runner.run({ id: 'fail', executable: process.execPath, argv: ['-e', 'process.exit(3)'],
      cwd: root, timeoutMs: 10_000, maxOutputBytes: 64 });
    assert.equal(failed.status, 3);
    const hung = runner.run({ id: 'hang', executable: process.execPath, argv: ['-e', 'setTimeout(()=>{},9000)'],
      cwd: root, timeoutMs: 100, maxOutputBytes: 64 });
    assert.equal(hung.timed_out, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('host profile runs argv without a shell and bounds time and output', () => {
  const runner = createHostProfileRunner({ timeoutMs: 500, maxOutput: 128,
    envAllowList: ['LANG'], env: { LANG: 'C', SECRET: 'excluded' } });
  const quoted = runner.run({ id: 'argv', executable: process.execPath,
    argv: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1))+"\\n"+String(process.env.SECRET))',
      'x; touch /tmp/should-not-exist'], cwd: os.tmpdir() });
  assert.equal(quoted.status, 0);
  assert.match(quoted.stdout, /x; touch/);
  assert.match(quoted.stdout, /undefined/);
  assert.equal(quoted.backend.kind, 'host');
  const smallRunner = createHostProfileRunner({ timeoutMs: 500, maxOutput: 32 });
  const output = smallRunner.run({ id: 'output', executable: process.execPath,
    argv: ['-e', 'process.stdout.write("x".repeat(500))'], cwd: os.tmpdir() });
  assert.ok(Buffer.byteLength(output.stdout) <= 32);
  assert.equal(output.stdout_sha256,
    require('node:crypto').createHash('sha256').update(output.stdout).digest('hex'));
  const timeout = smallRunner.run({ id: 'timeout', executable: process.execPath,
    argv: ['-e', 'setTimeout(()=>{},5000)'], cwd: os.tmpdir(), timeoutMs: 50 });
  assert.equal(timeout.timed_out, true);
});

test('macOS sandbox permits mktemp and Bash here-doc while denying worktree and state writes', (t) => {
  if (process.platform !== 'darwin') { t.skip('macOS sandbox only'); return; }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-mac-temp-')));
  try {
    const worktree = path.join(root, 'worktree');
    const state = path.join(root, 'state');
    fs.mkdirSync(worktree);
    fs.mkdirSync(state);
    const runner = usableRunner({ readOnlyPaths: [worktree], deniedPaths: [state], tempRoot: root });
    if (runner.unavailable) { t.skip(runner.unavailable); return; }
    const body = 'x'.repeat(16384);
    const script = `tmp=$(mktemp "$TMPDIR/shipyard-heredoc.XXXXXX") || exit 11; cat <<EOF > "$tmp"\n${body}\nEOF\n`
      + 'test "$(wc -c < "$tmp" | tr -d " ")" = 16385 || exit 12; '
      + `if touch '${path.join(worktree, 'no')}' 2>/dev/null; then exit 13; fi; `
      + `if touch '${path.join(state, 'no')}' 2>/dev/null; then exit 14; fi`;
    const result = runner.run({ id: 'mac-temp', executable: '/bin/bash', argv: ['-c', script],
      cwd: worktree, timeoutMs: 10000, maxOutputBytes: 4096 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(worktree, 'no')), false);
    assert.equal(fs.existsSync(path.join(state, 'no')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a scratch directory inside a read-only root is writable, its siblings and a symlinked scratch are not', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-scratch-')));
  try {
    const repo = path.join(root, 'repo');
    const scratch = path.join(repo, 'node_modules', '.vite-temp');
    const protectedDir = path.join(repo, 'src');
    fs.mkdirSync(scratch, { recursive: true });
    fs.mkdirSync(protectedDir);
    fs.symlinkSync(protectedDir, path.join(repo, 'node_modules', '.linked'));
    fs.writeFileSync(path.join(repo, 'probe.cjs'), [
      "const fs = require('node:fs');",
      'const out = {};',
      "for (const [key, file] of Object.entries(JSON.parse(process.argv[2]))) {",
      "  try { fs.writeFileSync(file, 'x'); out[key] = 'written'; } catch (e) { out[key] = 'denied:' + e.code; }",
      '}',
      'process.stdout.write(JSON.stringify(out));',
    ].join('\n'));
    const runner = usableRunner({
      readOnlyPaths: [repo, path.dirname(process.execPath)], tempRoot: root,
      scratchPaths: [scratch, path.join(repo, 'node_modules', '.linked'), path.join(root, 'outside-every-root')],
    });
    if (runner.unavailable) {
      t.skip(`no usable OS sandbox on this host (${runner.unavailable}); CI must set SHIPYARD_REQUIRE_OS_SANDBOX=1`);
      return;
    }
    const targets = {
      scratch: path.join(scratch, 'vitest.config.ts.timestamp-1.mjs'),
      sibling: path.join(repo, 'node_modules', 'sibling.txt'),
      source: path.join(repo, 'source.txt'),
      linked: path.join(repo, 'node_modules', '.linked', 'through-link.txt'),
      protected: path.join(protectedDir, 'direct.txt'),
    };
    const result = runner.run({ id: 'scratch', executable: process.execPath,
      argv: [path.join(repo, 'probe.cjs'), JSON.stringify(targets)], cwd: repo, timeoutMs: 20_000, maxOutputBytes: 4096 });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.scratch, 'written');
    assert.match(out.sibling, /^denied:/);
    assert.match(out.source, /^denied:/);
    assert.match(out.linked, /^denied:/);
    assert.match(out.protected, /^denied:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pinned pnpm uses only its prepared read-only Corepack version with an empty HOME and no network', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-pnpm-offline-')));
  try {
    const repo = path.join(root, 'repo');
    const corepack = path.join(root, 'corepack');
    const cache = path.join(root, 'host-cache');
    const selected = path.join(cache, 'v1/pnpm/12.14.0');
    fs.mkdirSync(repo);
    fs.mkdirSync(corepack);
    fs.mkdirSync(selected, { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.14.0' }));
    fs.writeFileSync(path.join(selected, '.corepack'), JSON.stringify({ locator: { name: 'pnpm', reference: '12.14.0' } }));
    fs.writeFileSync(path.join(selected, 'pnpm.cjs'), [
      "const fs = require('node:fs');",
      "if (process.env.pnpm_config_pm_on_fail !== 'ignore') process.exit(14);",
      "if (process.argv.includes('--version')) { console.log('12.14.0'); process.exit(0); }",
      "if (process.env.COREPACK_ENABLE_NETWORK !== '0' || process.env.COREPACK_ENV_FILE !== '0') process.exit(11);",
      "if (fs.readdirSync(process.env.HOME).length) process.exit(12);",
      "try { fs.writeFileSync(__dirname + '/injected', 'x'); process.exit(13); } catch {}",
      "console.log('typecheck:external ran offline with prepared pnpm');",
    ].join('\n'));
    const shim = path.join(corepack, 'pnpm.js');
    fs.writeFileSync(shim, '#!' + process.execPath + '\n'
      + "require(process.env.COREPACK_HOME + '/v1/pnpm/12.14.0/pnpm.cjs');\n", { mode: 0o755 });
    const runner = usableRunner({ readOnlyPaths: [repo, corepack, path.dirname(process.execPath)], tempRoot: root,
      env: { PATH: process.env.PATH, COREPACK_HOME: cache }, envAllowlist: ['PATH'] });
    if (runner.unavailable) { t.skip(runner.unavailable); return; }
    const spec = { id: 'pnpm-offline', executable: shim, argv: ['run', 'typecheck:external'],
      cwd: repo, timeoutMs: 10000, maxOutputBytes: 4096 };
    const result = runner.run(spec);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ran offline with prepared pnpm/);
    assert.equal(fs.existsSync(path.join(selected, 'injected')), false);
    fs.writeFileSync(path.join(selected, 'pnpm.cjs'), "console.log('12.13.0');\n");
    assert.throws(() => runner.run(spec), error => error.code === 'VERIFICATION_ENVIRONMENT_UNAVAILABLE');
    fs.rmSync(selected, { recursive: true });
    assert.throws(() => runner.run(spec), error => error.code === 'VERIFICATION_ENVIRONMENT_UNAVAILABLE'
      && /pinned pnpm 12.14.0 is not prepared/.test(error.message));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('package-manager preparation refuses worktree manifest symlinks and FIFOs without blocking the host', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-pnpm-manifest-')));
  try {
    const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ packageManager: 'pnpm@12.14.0' }));
    const manifest = path.join(repo, 'package.json');
    const { preparePackageManager } = require('../../plugins/delivery-pipeline/scripts/verification-package-manager.cjs');
    const spec = { executable: '/host/corepack/pnpm.js', argv: ['run', 'check'], cwd: repo };
    fs.symlinkSync(outside, manifest);
    assert.throws(() => preparePackageManager(spec, {}, [repo]), error => error.code === 'VERIFICATION_ENVIRONMENT_UNAVAILABLE');
    fs.unlinkSync(manifest);
    const fifo = path.join(root, 'fifo');
    const { spawnSync } = require('node:child_process');
    const made = spawnSync('mkfifo', [fifo]);
    if (made.status !== 0) { t.skip('mkfifo unavailable'); return; }
    fs.symlinkSync(fifo, manifest);
    const script = 'const {preparePackageManager}=require(process.argv[1]);'
      + 'try{preparePackageManager(JSON.parse(process.argv[2]),{},[process.argv[3]]);process.exit(2)}'
      + 'catch(e){if(e.code!=="VERIFICATION_ENVIRONMENT_UNAVAILABLE")throw e}';
    const child = spawnSync(process.execPath, ['-e', script,
      require.resolve('../../plugins/delivery-pipeline/scripts/verification-package-manager.cjs'), JSON.stringify(spec), repo],
    { timeout: 1000, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.error, undefined);
    fs.unlinkSync(manifest);
    fs.renameSync(fifo, manifest);
    const direct = spawnSync(process.execPath, ['-e', script,
      require.resolve('../../plugins/delivery-pipeline/scripts/verification-package-manager.cjs'), JSON.stringify(spec), repo],
    { timeout: 1000, encoding: 'utf8' });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(direct.error, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
