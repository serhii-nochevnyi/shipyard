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
  displayCommand,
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

const { darwinProfile, linuxArguments } = require('../../plugins/delivery-pipeline/scripts/command-runner.cjs');

const profileInput = Object.freeze({ writable: '/t/run', denied: ['/s'], readOnly: ['/w'], temporary: '/t',
  scratch: ['/w/node_modules/.vite-temp'] });
const profileHead = [
  '(version 1)',
  '(deny default)',
  '(allow process-exec process-fork signal sysctl-read mach-lookup ipc-posix-shm iokit-open)',
  '(allow file-read*)',
  '(allow file-write* (subpath "/t/run") (subpath "/t") (subpath "/private/tmp") (subpath "/tmp") (literal "/dev/null"))',
  '(deny file-write* (subpath "/w"))',
  '(allow file-write* (subpath "/w/node_modules/.vite-temp"))',
];
const profileTail = [
  '(deny file-read* file-write* (subpath "/s"))',
  '(allow file-ioctl (literal "/dev/null"))',
  '',
];
const profileText = (...granted) => [...profileHead, ...granted, ...profileTail].join('\n');
const loopbackRules = [
  '(allow network-bind (local ip "localhost:*"))',
  '(allow network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote ip "localhost:*"))',
];
const socketRules = [
  '(allow network-bind (local unix-socket (subpath "/w")) (local unix-socket (subpath "/t/run")))',
  '(allow network-inbound (local unix-socket (subpath "/w")) (local unix-socket (subpath "/t/run")))',
  '(allow network-outbound (remote unix-socket (subpath "/w")) (remote unix-socket (subpath "/t/run")))',
  '(allow file-write-create file-write-unlink (require-all (subpath "/w") (vnode-type SOCKET)))',
];

function grantOf(fields = {}) {
  return Object.freeze({ repo: 'acme/app', cacheRead: [], cacheEnv: {}, loopback: false, unixSockets: false, ...fields });
}

function linuxFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-grant-args-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [work, writable, first, second] = ['w', 'run', 'cache-a', 'cache-b'].map((name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    return directory;
  });
  const input = { readOnly: [work], writable, denied: [], cwd: work, env: { PATH: '/bin', TMPDIR: writable } };
  const system = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'].filter((entry) => fs.existsSync(entry));
  const bind = (entry) => ['--ro-bind', entry, entry];
  const expected = (...caches) => ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    ...[...system, work, ...caches].flatMap(bind), '--dev', '/dev', '--proc', '/proc', '--bind', writable, writable,
    '--setenv', 'PATH', '/bin', '--setenv', 'TMPDIR', writable, '--chdir', work, '--'];
  return { input, expected, first, second };
}

test('without a grant the macOS profile and the Linux arguments keep their exact text', (t) => {
  const linux = linuxFixture(t);
  for (const extra of [{}, { grant: null, worktree: '/w' }]) {
    assert.equal(darwinProfile({ ...profileInput, ...extra }), profileText());
    assert.deepEqual(linuxArguments({ ...linux.input, ...extra }), linux.expected());
  }
});

test('a full grant adds localhost and socket rules on macOS and read-only cache mounts on Linux', (t) => {
  const linux = linuxFixture(t);
  const grant = grantOf({ cacheRead: [linux.first, linux.second], loopback: true, unixSockets: true });
  assert.equal(darwinProfile({ ...profileInput, grant, worktree: '/w' }), profileText(...loopbackRules, ...socketRules));
  assert.deepEqual(linuxArguments({ ...linux.input, grant }), linux.expected(linux.first, linux.second));
});

test('a cache-only grant leaves the macOS profile unchanged and adds only Linux mounts', (t) => {
  const linux = linuxFixture(t);
  const grant = grantOf({ cacheRead: [linux.first] });
  assert.equal(darwinProfile({ ...profileInput, grant, worktree: '/w' }), profileText());
  assert.deepEqual(linuxArguments({ ...linux.input, grant }), linux.expected(linux.first));
});

test('a loopback-only grant adds only localhost rules on macOS and nothing on Linux', (t) => {
  const linux = linuxFixture(t);
  const grant = grantOf({ loopback: true });
  const profile = darwinProfile({ ...profileInput, grant, worktree: '/w' });
  assert.equal(profile, profileText(...loopbackRules));
  assert.doesNotMatch(profile, /unix-socket|vnode-type/);
  assert.deepEqual(linuxArguments({ ...linux.input, grant }), linux.expected());
});

function fakeBackendFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-grant-run-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [work, tempRoot, runTempRoot] = ['w', 'tmp', 'rt'].map((name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    return directory;
  });
  const backend = (body) => {
    const file = path.join(root, 'fake-sandbox.cjs');
    fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    return { kind: 'sandbox-exec', path: file, digest: 'x' };
  };
  const options = { probe: false, readOnlyPaths: [work], worktree: work, tempRoot, runTempRoot };
  const spec = (argv) => ({ id: 'grant', executable: process.execPath, argv, cwd: work,
    timeoutMs: 20_000, maxOutputBytes: 65_536 });
  return { work, tempRoot, runTempRoot, backend, options, spec };
}

test('grant cache variables reach a command started through a wrapper', (t) => {
  const fixture = fakeBackendFixture(t);
  const backend = fixture.backend([
    "const { status } = require('node:child_process').spawnSync(process.argv[4], process.argv.slice(5), { stdio: 'inherit' });",
    'process.exit(status ?? 1);',
  ].join('\n'));
  const print = 'process.stdout.write(JSON.stringify([process.env.COREPACK_HOME ?? null, process.env.npm_config_cache ?? null]))';
  const wrapper = `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(print)}], { stdio: 'inherit' })`;
  const read = (grant) => {
    const result = createVerificationRunner({ ...fixture.options, backend, grant }).run(fixture.spec(['-e', wrapper]));
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(read(grantOf({ cacheRead: ['/c/corepack'], cacheEnv: { COREPACK_HOME: '/c/corepack', npm_config_cache: '/c/npm' } })),
    ['/c/corepack', '/c/npm']);
  assert.deepEqual(read(null), [null, null]);
});

test('only a socket grant moves the one run directory under the run-temp root', (t) => {
  const fixture = fakeBackendFixture(t);
  const backend = fixture.backend([
    "const fs = require('node:fs');",
    'process.stdout.write(JSON.stringify({ profile: process.argv[3], tmpdir: process.env.TMPDIR, home: process.env.HOME,',
    `  moved: fs.readdirSync(${JSON.stringify(fixture.runTempRoot)}), kept: fs.readdirSync(${JSON.stringify(fixture.tempRoot)}) }));`,
  ].join('\n'));
  const observe = (grant) => {
    const result = createVerificationRunner({ ...fixture.options, backend, grant }).run(fixture.spec(['-e', '']));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(fixture.runTempRoot), []);
    assert.deepEqual(fs.readdirSync(fixture.tempRoot), []);
    return JSON.parse(result.stdout);
  };
  const granted = observe(grantOf({ unixSockets: true }));
  assert.equal(path.dirname(granted.tmpdir), fixture.runTempRoot);
  assert.equal(granted.home, granted.tmpdir);
  assert.deepEqual(granted.moved, [path.basename(granted.tmpdir)]);
  assert.deepEqual(granted.kept, []);
  for (const directory of [fixture.work, granted.tmpdir]) {
    assert.ok(granted.profile.includes(`(local unix-socket (subpath ${JSON.stringify(directory)}))`), granted.profile);
  }
  for (const grant of [null, grantOf({ loopback: true })]) {
    const plain = observe(grant);
    assert.equal(path.dirname(plain.tmpdir), fixture.tempRoot);
    assert.deepEqual(plain.moved, []);
    assert.deepEqual(plain.kept, [path.basename(plain.tmpdir)]);
  }
});

const GRANT_PROBE = `
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const out = {};
const attempt = (action) => { try { return action(); } catch (error) { return 'denied:' + error.code; } };
out.cache = attempt(() => fs.readFileSync(process.argv[2], 'utf8'));
out.write = attempt(() => { fs.writeFileSync('escaped.txt', 'x'); return 'written'; });
const local = (address) => new Promise((resolve) => {
  const server = net.createServer((socket) => socket.end());
  server.on('error', (error) => resolve('denied:' + error.code));
  server.listen(address, () => {
    const client = net.connect(typeof address === 'string' ? address : { host: address.host, port: server.address().port });
    const finish = (value) => { client.destroy(); server.close(() => resolve(value)); };
    client.on('connect', () => finish('connected'));
    client.on('error', (error) => finish('denied:' + error.code));
  });
});
const outbound = () => new Promise((resolve) => {
  const socket = net.connect({ host: '1.1.1.1', port: 80 });
  const finish = (value) => { socket.destroy(); resolve(value); };
  socket.on('connect', () => finish('connected'));
  socket.on('error', (error) => finish('denied:' + error.code));
  setTimeout(() => finish('denied:timeout'), 3000);
});
(async () => {
  out.loopback = await local({ host: '127.0.0.1', port: 0 });
  out.outbound = await outbound();
  if (process.platform === 'darwin') {
    out.worktreeSocket = await local('w.sock');
    out.runSocket = await local(path.join(process.env.TMPDIR, 'r.sock'));
    out.outsideSocket = await local('../outside/o.sock');
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
})();
`;

test('real OS sandbox opens a granted cache, loopback and sockets and nothing else', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sy-grant-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'w');
  const cache = path.join(root, 'home', '.npm', '_cacache');
  for (const directory of [worktree, cache, path.join(root, 'outside')]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(cache, 'entry'), 'cached');
  fs.writeFileSync(path.join(worktree, 'probe.cjs'), GRANT_PROBE);
  const base = { readOnlyPaths: [worktree, path.dirname(process.execPath)], tempRoot: root, worktree };
  const available = usableRunner(base);
  if (available.unavailable) {
    t.skip(`no usable OS sandbox on this host (${available.unavailable}); CI must set SHIPYARD_REQUIRE_OS_SANDBOX=1`);
    return;
  }
  const mac = process.platform === 'darwin';
  const observe = (grant) => {
    const result = createVerificationRunner({ ...base, grant }).run({ id: 'grant', executable: process.execPath,
      argv: [path.join(worktree, 'probe.cjs'), path.join(cache, 'entry')], cwd: worktree,
      timeoutMs: 20_000, maxOutputBytes: 8192 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(worktree, 'escaped.txt')), false);
    return JSON.parse(result.stdout);
  };
  const cached = { cacheRead: [cache], cacheEnv: { npm_config_cache: path.dirname(cache) } };
  const full = observe(grantOf({ ...cached, loopback: true, unixSockets: mac }));
  assert.equal(full.cache, 'cached');
  assert.equal(full.loopback, 'connected');
  assert.match(full.outbound, /^denied:/);
  assert.match(full.write, /^denied:/);
  if (!mac) {
    assert.match(observe(null).cache, /^denied:/);
    return;
  }
  assert.equal(full.worktreeSocket, 'connected');
  assert.equal(full.runSocket, 'connected');
  assert.match(full.outsideSocket, /^denied:/);
  const cacheOnly = observe(grantOf(cached));
  const loopbackOnly = observe(grantOf({ loopback: true }));
  assert.match(cacheOnly.loopback, /^denied:/);
  assert.equal(loopbackOnly.loopback, 'connected');
  for (const out of [cacheOnly, loopbackOnly]) {
    assert.match(out.worktreeSocket, /^denied:/);
    assert.match(out.runSocket, /^denied:/);
  }
});

function temporaryHome(t, prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const previous = process.env.HOME;
  t.after(() => {
    process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  return { root, home, store: path.join(home, '.local', 'state', 'shipyard', 'verification-output') };
}

test('the output bound ends on a whole character', (t) => {
  temporaryHome(t, 'shipyard-bound-');
  for (const lead of [0, 1, 2]) {
    const result = createHostProfileRunner({ maxOutput: 32 }).run({ id: 'bound', executable: process.execPath,
      argv: ['-e', `process.stdout.write('a'.repeat(${lead}) + '\\u20ac'.repeat(100))`], cwd: os.tmpdir() });
    assert.equal(result.stdout, 'a'.repeat(lead) + '\u20ac'.repeat(Math.floor((32 - lead) / 3)));
  }
});

test('every verification profile denies the real path of the kept output store, present or not', (t) => {
  const { root, home, store } = temporaryHome(t, 'shipyard-store-deny-');
  assert.equal(require('../../plugins/delivery-pipeline/scripts/command-runner.cjs').keptOutputRoot(), store);
  const linked = path.join(root, 'linked-home');
  fs.symlinkSync(home, linked);
  process.env.HOME = linked;
  const work = path.join(root, 'w');
  fs.mkdirSync(work);
  const file = path.join(root, 'fake-sandbox.cjs');
  fs.writeFileSync(file, `#!${process.execPath}\nprocess.stdout.write(process.argv[3]);\n`, { mode: 0o755 });
  const profile = () => createVerificationRunner({ backend: { kind: 'sandbox-exec', path: file, digest: 'x' },
    probe: false, readOnlyPaths: [work], tempRoot: root }).run({ id: 'deny', executable: process.execPath, argv: [],
    cwd: work, timeoutMs: 10_000, maxOutputBytes: 65_536 }).stdout;
  const rule = `(deny file-read* file-write* (subpath ${JSON.stringify(store)}))`;
  assert.equal(fs.existsSync(store), false);
  assert.ok(profile().includes(rule));
  fs.mkdirSync(store, { recursive: true });
  assert.ok(profile().includes(rule));
});

test('a sandboxed command cannot read kept output', (t) => {
  const { root, store } = temporaryHome(t, 'shipyard-store-read-');
  fs.mkdirSync(store, { recursive: true, mode: 0o700 });
  const kept = path.join(store, 'entry');
  fs.writeFileSync(kept, 'kept-sentinel', { mode: 0o600 });
  const work = path.join(root, 'w');
  fs.mkdirSync(work);
  const runner = usableRunner({ readOnlyPaths: [work, path.dirname(process.execPath)], tempRoot: root });
  if (runner.unavailable) {
    t.skip(`no usable OS sandbox on this host (${runner.unavailable}); CI must set SHIPYARD_REQUIRE_OS_SANDBOX=1`);
    return;
  }
  const result = runner.run({ id: 'read', executable: process.execPath,
    argv: ['-e', "try { process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8')); } catch (e) { process.stdout.write('denied:' + e.code); }", kept],
    cwd: work, timeoutMs: 20_000, maxOutputBytes: 4096 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^denied:/);
});

const mixed = 'a1B2c3D4'.repeat(5);
const joined = (...parts) => parts.join('');

test('redaction removes URL passwords, forge, provider and cloud key ids and web tokens', () => {
  const secrets = {
    url: joined('https://deploy:', 'p4ssw0rd-url', '@host.example/path'),
    database: joined('postgres://app:', 'db-p4ss@w0rd', '@db.internal:5432/main'),
    anonymous: joined('redis://:', 'r3dis-pass', '@cache:6379'),
    ...Object.fromEntries(['p', 'o', 'u', 's', 'r'].map((kind) => [`gh${kind}`, joined('gh', kind, '_', mixed)])),
    pat: joined('github', '_pat_', mixed, '_', mixed),
    provider: joined('s', 'k-proj-', mixed),
    akia: joined('AK', 'IA', 'ABCDEFGH23456789'),
    asia: joined('AS', 'IA', 'ABCDEFGH23456789'),
    jwt: joined('ey', 'JhbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxIn0.', 'c2lnbmF0dXJl'),
    prefixedJwt: joined('session_', 'ey', 'JhbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxIn0.', 'c2lnbmF0dXJl'),
  };
  const hidden = ['p4ssw0rd-url', 'db-p4ss', 'w0rd@', 'r3dis-pass', mixed, 'ABCDEFGH23456789', 'c2lnbmF0dXJl', 'eyJzdWIi'];
  for (const [name, secret] of Object.entries(secrets)) {
    const out = redact(`before ${secret} after`);
    assert.match(out, /^before .*\[REDACTED\].* after$/, name);
    for (const part of hidden) assert.equal(out.includes(part), false, `${name} kept ${part}`);
  }
  assert.equal(redact(secrets.database), 'postgres://app:[REDACTED]@db.internal:5432/main');
});

test('assignments to KEY, SECRET, TOKEN, PASSWORD, PASSWD and CREDENTIAL names lose their value', () => {
  const value = joined('plain', 'value');
  for (const name of ['AWS_SECRET_ACCESS_KEY', 'aws_secret_access_key', 'API_KEY', 'APIKEY', 'SSH_KEYS', 'apiKey',
    'CLIENT_SECRET', 'NPM_TOKEN', 'DB_PASSWORD', 'MYSQL_PASSWD', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    for (const text of [`${name}=${value}`, `export ${name}="${value} tail"`, `${name} = '${value}'`]) {
      const out = redact(text);
      assert.equal(out.includes(value), false, out);
      assert.match(out, /\[REDACTED\]/, out);
    }
  }
  for (const text of [`AWS_SECRET_ACCESS_KEY: '${value}'`, `"SIGNING_KEY": "${value}"`,
    `msg="NPM_TOKEN=${value}"`]) {
    assert.equal(redact(text).includes(value), false, text);
  }
});

test('a name with key inside an ordinary word keeps a value without both a letter and a digit in 8 characters', () => {
  for (const text of ['MONKEY_COUNT=3', 'MONKEY_COUNT=12345678901', 'KEYBOARD_LAYOUT=dvorak', 'turkey=sandwich',
    'MONKEY_COUNT: 3']) {
    assert.equal(redact(text), text);
  }
  assert.equal(redact(`MONKEY_BUSINESS=${mixed}`), 'MONKEY_BUSINESS=[REDACTED]');
});

test('ordinary text stays readable', () => {
  for (const text of ['https://example.com:8443/a/b?q=1#top', 'http://localhost:3000 then mail a@b.example',
    'git@github.com:acme/app.git', 'test at /w/tests/unit/task-runner-helpers.test.cjs:12:5',
    'a test named keeps the primary key: unchanged', 'risk-assessment-summary', 'expected a == b',
    'eyJ is only a prefix', '-----BEGIN CERTIFICATE-----']) {
    assert.equal(redact(text), text);
  }
});

test('a private key block is removed, to the end of the text when it has no end line', () => {
  const line = (edge, kind) => joined('-----', edge, ' ', kind, 'PRIVATE KEY', '-----');
  for (const kind of ['', 'RSA ', 'OPENSSH ', 'ENCRYPTED ']) {
    const whole = `head\n${line('BEGIN', kind)}\nMIIBODY\n${line('END', kind)}\ntail`;
    assert.equal(redact(whole), 'head\n[REDACTED]\ntail');
    assert.equal(redact(`head\n${line('BEGIN', kind)}\nMIIBODY\nMIIMORE`), 'head\n[REDACTED]');
  }
});

test('a megabyte of adversarial input redacts within 3 seconds', () => {
  const size = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const inputs = ['a.', 'a', 'eyJ', 'eyJ.', '://', 'key', 'KEY_', 'token ', 'sk-', 'ghp_', 'AKIA', '-----BEGIN ',
    'A KEY="', 'password=', 'Bearer '].map(fill);
  inputs.push(`://a:${fill('b')}`, `://a:${fill('@')}`, `token${fill(' ')}`, `KEY=${fill(' ')}`,
    `-----BEGIN PRIVATE KEY-----${fill('-----END ')}`, `-----BEGIN ${fill('A ')}`,
    `-----BEGIN ${fill('PRIVATE KEY ')}`, `-----BEGIN PRIVATE KEY-----${fill('-----END PRIVATE KEY ')}`,
    fill('-eyJ'), fill('.eyJ'), fill('xeyJ.'), fill('\x1b['), fill('\x1b]'), fill('\x1b'));
  for (const input of inputs) {
    const started = process.hrtime.bigint();
    redact(input);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsed < 3000, `${JSON.stringify(input.slice(0, 24))} took ${elapsed}ms`);
  }
});

test('terminal color codes do not hide a secret from redaction', () => {
  const key = joined('s', 'k-', mixed);
  assert.equal(redact(`\x1b[33m${key}\x1b[0m`), '[REDACTED]');
  assert.equal(redact('\x1b[33mDB_PASSWORD\x1b[39m: hunter2value'), 'DB_PASSWORD: [REDACTED]');
  assert.equal(redact('\x1b]8;;https://example.com\x07docs\x1b]8;;\x1b\\ \x1b(Bok'), 'docs ok');
});

test('a URL password is removed when the user name holds an @', () => {
  assert.equal(redact(joined('smtp://bot@corp.example:', 'pass-word', '@host')),
    'smtp://bot@corp.example:[REDACTED]@host');
});

test('eyJ inside a word stays readable unless a JSON payload follows the header', () => {
  for (const text of ['tests/surveyJson.spec.ts failed', 'monkeyJar.test.cjs', 'surveyJson.eyeTest.cjs']) {
    assert.equal(redact(text), text);
  }
  const token = joined('ey', 'JhbGciOiJIUzI1NiJ9.', 'eyJzdWIiOiIxIn0.', 'c2lnbmF0dXJl');
  for (const lead of ['', 'a_', 'a.', 'a-', '%3D', 'surveyJson-']) {
    assert.equal(redact(lead + token), `${lead}[REDACTED]`, lead);
  }
});

test('a diagnostic redacts each stream before it cuts', () => {
  const secret = joined('gh', 'p_', mixed);
  for (const stream of ['stderr', 'stdout']) {
    for (const after of [2010, 2030, 2045]) {
      const out = diagnostic({ status: 1, [stream]: `head ${secret} ${'z'.repeat(after)}` });
      assert.doesNotMatch(out, /a1B2|c3D4|ghp_/, `${stream} ${after}`);
      assert.ok(out.endsWith('z'.repeat(after)));
    }
  }
});

test('one token as long as the largest diagnostic buffer redacts without a stack overflow', () => {
  for (const lead of [joined('s', 'k-'), joined('gh', 'p_')]) {
    assert.equal(redact(lead + 'a'.repeat(8 * 1024 * 1024)), '[REDACTED]');
  }
});

test('authorization and cookie values are redacted whole and the rest of the line stays', () => {
  const basic = joined('dXNl', 'cjpwYXNz');
  const cases = [
    [`Authorization: Basic ${basic}`, 'Authorization: [REDACTED]'],
    [`Authorization: token ${basic}\nnext line`, 'Authorization: [REDACTED]\nnext line'],
    [`Cookie: a=${basic}; b=second-cookie; c="third"`, 'Cookie: [REDACTED]'],
    [`Set-Cookie: sid=${basic}; Path=/; HttpOnly`, 'Set-Cookie: [REDACTED]'],
    [`{"authorization":"Basic ${basic}","status":401}`, '{"authorization":"[REDACTED]","status":401}'],
    [`{"cookie":"a=\\"${basic}\\"; b=two","ok":true}`, '{"cookie":"[REDACTED]","ok":true}'],
    [`curl -H 'Authorization: Basic ${basic}' https://example.com/a`,
      "curl -H 'Authorization: [REDACTED]' https://example.com/a"],
    [`curl -H "Cookie: a=${basic}; b=two" https://example.com/a`,
      'curl -H "Cookie: [REDACTED]" https://example.com/a'],
    [`curl -H 'Authorization: Bearer ${basic}' https://example.com/a`,
      "curl -H 'Authorization: [REDACTED]' https://example.com/a"],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input), expected);
});

test('camelCase colon fields and space-separated secret flags lose their value', () => {
  const value = joined('plain', 'value');
  for (const name of ['secretKey', 'privateKey', 'apiKey', 'accessToken', 'clientSecret', 'dbPassword',
    'SecretAccessKey']) {
    for (const text of [`${name}: ${value}`, `"${name}": "${value}"`, `${name}: '${value}'`]) {
      const out = redact(text);
      assert.equal(out.includes(value), false, text);
      assert.match(out, /\[REDACTED\]/, text);
    }
  }
  for (const flag of ['--password', '--token', '--client-secret', '--api-key', '--db-password']) {
    assert.equal(redact(`run ${flag} ${value} --verbose`), `run ${flag} [REDACTED] --verbose`);
    assert.equal(redact(`run ${flag} "${value} tail" end`), `run ${flag} "[REDACTED]" end`);
    assert.equal(displayCommand('tool', [flag, value, '--verbose']), `tool ${flag} [REDACTED] --verbose`);
  }
  const result = runBounded(process.execPath, ['-e', '', '--', '--token', value], { timeoutMs: 5000 });
  assert.equal(result.args.join(' ').includes(value), false);
  assert.equal(result.command.includes(value), false);
});

test('an escaped JSON password printed by a failing command is absent from its diagnostic', () => {
  const value = joined('plain', 'value');
  const printed = JSON.stringify(JSON.stringify({ password: value }));
  const result = runBounded(process.execPath, ['-e', 'process.stderr.write(process.argv[1]); process.exit(1)', printed],
    { timeoutMs: 5000 });
  assert.equal(result.status, 1);
  assert.equal(diagnostic(result), 'exited 1; stderr: "{\\"password\\":\\"[REDACTED]\\"}"');
  assert.equal(result.command.includes(value), false);
});

const secretValue = joined('plain', 'value');

function assertMasked(cases) {
  for (const [shape, expected] of cases) {
    const input = shape.replaceAll('V', secretValue);
    assert.equal(redact(input), expected, shape);
    assert.equal(displayCommand('tool', [input]), 'tool ' + expected, shape);
  }
}

test('escaped and double-escaped JSON secrets are masked', () => {
  assertMasked([
    [String.raw`{\"password\":\"V\"}`, String.raw`{\"password\":\"[REDACTED]\"}`],
    [String.raw`{\"client_secret\": \"V\"}`, String.raw`{\"client_secret\": \"[REDACTED]\"}`],
    [String.raw`{\"apiKey\":\"V\"}`, String.raw`{\"apiKey\":\"[REDACTED]\"}`],
    [String.raw`{\"authorization\":\"Basic V\"}`, String.raw`{\"authorization\":\"[REDACTED]\"}`],
    [String.raw`{\"set-cookie\":\"sid=V; Path=/\"}`, String.raw`{\"set-cookie\":\"[REDACTED]\"}`],
    [String.raw`{\\\"password\\\":\\\"V\\\"}`, String.raw`{\\\"password\\\":\\\"[REDACTED]\\\"}`],
    [String.raw`{\"secret_key\":\"V\",\"ok\":true}`, String.raw`{\"secret_key\":\"[REDACTED]\",\"ok\":true}`],
    [String.raw`{\"password\":\"V\\\"V\\\\\",\"ok\":true}`, String.raw`{\"password\":\"[REDACTED]\",\"ok\":true}`],
    [String.raw`{\\\"password\\\":\\\"V\\\\\\\"V\\\"}`, String.raw`{\\\"password\\\":\\\"[REDACTED]\\\"}`],
    [String.raw`{\"body\":\"{\\\"password\\\":\\\"V\\\"}\"}`,
      String.raw`{\"body\":\"{\\\"password\\\":\\\"[REDACTED]\\\"}\"}`],
    [String.raw`{\"password\":\"V`, String.raw`{\"password\":\"[REDACTED]`],
    [`${String.raw`{\"password\":\"V`}\nnext line`, `${String.raw`{\"password\":\"[REDACTED]`}\nnext line`],
  ]);
});

test('header pair lists are masked on one line and across lines without a broken quote', () => {
  const pairs = [
    [`[ 'Authorization', 'Basic V' ]`, `[ 'Authorization', '[REDACTED]' ]`],
    [`["x-api-key","V"]`, `["x-api-key","[REDACTED]"]`],
    [`[ 'cookie', 'sid=V' ]`, `[ 'cookie', '[REDACTED]' ]`],
    [`['Proxy-Authorization','Basic V']`, `['Proxy-Authorization','[REDACTED]']`],
  ];
  const lines = (text) => text.replace(/^\[ ?/, '[\n  ').replace(/,(?: )?/, ',\n  ').replace(/ ?\]$/, '\n]');
  assertMasked(pairs);
  assertMasked(pairs.map((pair) => pair.map(lines)));
  assertMasked([
    [`[ 'Host', 'a.example', 'Authorization', 'Basic V', 'Cookie', 'sid=V' ]`,
      `[ 'Host', 'a.example', 'Authorization', '[REDACTED]', 'Cookie', '[REDACTED]' ]`],
    [`[["Set-Cookie", "sid=V; t=\\"V\\""], ["accept", "text/html"]]`,
      `[["Set-Cookie", "[REDACTED]"], ["accept", "text/html"]]`],
  ]);
});

test('the secret-key and credential flags are masked in text and in argument lists', () => {
  for (const flag of ['--secret-key', '--credentials', '--credential']) {
    assert.equal(redact(`run ${flag} ${secretValue} --verbose`), `run ${flag} [REDACTED] --verbose`);
    assert.equal(redact(`run ${flag} "${secretValue} tail" end`), `run ${flag} "[REDACTED]" end`);
    assert.equal(displayCommand('tool', [flag, secretValue, '--verbose']), 'tool ' + flag + ' [REDACTED] --verbose');
  }
});

test('snake and kebab case secret colon fields are masked', () => {
  const names = ['secret_key', 'aws_access_key', 'aws_secret_access_key', 'private_key', 'credentials', 'db_passwd',
    'token_value', 'secret-key'];
  assertMasked([
    ...names.map((name) => [`${name}: V`, `${name}: [REDACTED]`]),
    [`{"secret_key":"V"}`, `{"secret_key":"[REDACTED]"}`],
    [`{"secret-access-key":"V"}`, `{"secret-access-key":"[REDACTED]"}`],
    [`{'secret_key': 'V'}`, `{'secret_key': '[REDACTED]'}`],
    [`secret_key: "V"`, `secret_key: "[REDACTED]"`],
    [`{"private_key":"V\\"V","ok":true}`, `{"private_key":"[REDACTED]","ok":true}`],
    [`app.secret_key: V`, `app.secret_key: [REDACTED]`],
  ]);
});

test('camel-case fields stay masked after a slash, an at sign or a trailing backslash', () => {
  assertMasked([
    ['see /privateKey:12345', 'see /privateKey:[REDACTED]'],
    ['app@dbCredentials:12', 'app@dbCredentials:[REDACTED]'],
    ['privateKey: "V V\\"', 'privateKey: "[REDACTED]"'],
    ["privateKey: 'V V\\'", "privateKey: '[REDACTED]'"],
  ]);
});

test('keys, counts and paths that only look like secrets stay unchanged', () => {
  for (const text of ['primary_key: id', 'sort_key: created_at', 'cache_key: abc', 'key: value', 'token_count: 12',
    'max_tokens: 4096', '--keys-file path', '--credential-helper osxkeychain', 'monkey: banana',
    `['content-type', 'text/plain']`, 'at load (/w/lib/secret-store.js:12:5)', 'src/secrets.py:12: in load',
    'http://secrets.internal:8200/v1/health', String.raw`{\"max_tokens\":\"4096\",\"primary_key\":\"id\"}`]) {
    assert.equal(redact(text), text);
    assert.equal(displayCommand('tool', [text]), 'tool ' + text);
  }
  for (const flags of [['--keys-file', 'path'], ['--credential-helper', 'osxkeychain']]) {
    assert.equal(displayCommand('tool', flags), ['tool', ...flags].join(' '));
  }
});

test('ordinary words holding key or token and plain URLs stay unchanged', () => {
  for (const text of ['primaryKey: userId', 'cacheKey: build-one', 'maxTokens: 4096', 'tokenizer: basic',
    'monkeyPatch: enabled', 'run --token-file path/to/file', 'run --password --verbose', 'run --keyboard dvorak',
    'the token expired and the key is missing', 'http://localhost:3000/@vite/client',
    'https://example.com:443/@scope/package', 'http://[::1]:3000/@vite/client',
    'ssh://git@github.com/acme/app.git', 'https://unpkg.com/pkg@1.0.0/index.js',
    'npm_config_cache npm_lifecycle_event', 'tests/unit/cookie.test.cjs:12:5']) {
    assert.equal(redact(text), text);
  }
  assert.equal(displayCommand('git', ['log', '--format', 'short']), 'git log --format short');
});

test('URL userinfo tokens, slash passwords and package, GitLab and Slack tokens are redacted', () => {
  assert.equal(redact(joined('https://', mixed, '@host.example/path')), 'https://[REDACTED]@host.example/path');
  assert.equal(redact(joined('postgres://app:', 'pa/ss/word', '@db:5432/main')),
    'postgres://app:[REDACTED]@db:5432/main');
  for (const secret of [joined('np', 'm_', mixed), joined('glp', 'at-', mixed), joined('xo', 'xb-', '1234-', mixed),
    joined('xo', 'xp-', mixed)]) {
    assert.equal(redact(`before ${secret} after`), 'before [REDACTED] after');
  }
});

test('the added patterns redact a megabyte of adversarial input within 3 seconds', () => {
  const size = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const inputs = ['cookie:', 'cookie: ', "'cookie: ", '"authorization":"', 'authorization="\\', "'-cookie=", '://a:b/',
    '://a@', '://@', '--a-', '--token ', '--token "', '-token', 'secretKey:', 'aKey', 'Secret', 'npm_', 'glpat-',
    'xoxb-'].map(fill);
  inputs.push(`cookie:${fill(' ')}`, `cookie: "${fill('\\')}`, `'${fill('a')}cookie`, `://${fill('@')}`,
    `://a:b/${fill('@')}`, `://a:${fill('/')}`, `--${fill('a-')}`, `--token${fill(' ')}`, `a${fill('Key')}: x`,
    `${fill('aSecret')}:`);
  inputs.push(...['\\', '\\"', 'a\\":\\"', 'password\\":\\"', 'password\\":\\"x ', 'password\\\\\\":\\\\\\"', '"cookie",',
    "'cookie', '", '"x-api-key","\\', '["authorization",\n', 'secret_key:', 'secret_key: ', 'secret_key: "',
    'secret_key: "\\', 'secret.a:1', '_token_value:', '//secret_key:1', '--secret-key ', '--credentials "'].map(fill));
  inputs.push(`password${fill('\\')}`, `password\\":\\"${fill('\\')}`, `password\\\\\\":\\\\\\"${fill('\\\\\\\\\\"')}`,
    `"cookie"${fill(' ')}`, `"cookie",${fill('\n')}`, `'cookie', '${fill('\\')}`, `secret_key:${fill(' ')}`,
    `secret${fill('_a')}`, `a${fill('-key')}: x`, `${fill('secret.')}:1`, `"${fill('-token')}`);
  for (const input of inputs) {
    const started = process.hrtime.bigint();
    redact(input);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsed < 3000, `${JSON.stringify(input.slice(0, 24))} took ${elapsed}ms`);
  }
});

const openInput = Object.freeze({ writable: '/t/run', denied: ['/s', '/h/w/private/key'], readOnly: ['/h/w'], temporary: '/t',
  scratch: ['/h/w/node_modules/.vite-temp'], worktree: '/h/w',
  writableWorktree: { protectedPaths: ['/h/w/.git', '/h/w/sub/nested/.git', '/h/w/node_modules'],
    protectedLinks: ['/h/w/app/pkg/node_modules'] } });
const openText = (writes, granted) => [
  ...profileHead.slice(0, 5),
  '(deny file-write* (subpath "/h/w"))',
  '(allow file-write* (subpath "/h/w"))',
  ...granted,
  `(deny ${writes} (subpath "/h/w/.git"))`,
  `(deny ${writes} (subpath "/h/w/sub/nested/.git"))`,
  `(deny ${writes} (subpath "/h/w/node_modules"))`,
  `(deny ${writes} (literal "/h/w/app/pkg/node_modules"))`,
  ...['/h', '/h/w', '/h/w/app', '/h/w/app/pkg', '/h/w/private', '/h/w/sub', '/h/w/sub/nested']
    .map((entry) => `(deny ${writes} (literal "${entry}"))`),
  `(allow ${writes} (subpath "/h/w/node_modules/.vite-temp"))`,
  `(deny file-read* ${writes} (subpath "/s"))`,
  `(deny file-read* ${writes} (subpath "/h/w/private/key"))`,
  '(allow file-ioctl (literal "/dev/null"))',
  '',
].join('\n');

test('a writable worktree orders the macOS rules so the protected set and the denied paths win', () => {
  assert.equal(darwinProfile(openInput), openText('file-write*', []));
  const grant = grantOf({ unixSockets: true });
  assert.equal(darwinProfile({ ...openInput, grant }), openText('file-write* file-write-create file-write-unlink',
    socketRules.map((rule) => rule.replaceAll('"/w"', '"/h/w"'))));
});

test('a writable worktree binds the Linux worktree, pins, protected paths, caches and denied paths in order', (t) => {
  const linux = linuxFixture(t);
  const work = linux.input.cwd;
  const at = (name) => path.join(work, name);
  for (const directory of ['sub/nested/.git', 'node_modules/.vite-temp', 'app/pkg', 'private', 'store']) {
    fs.mkdirSync(at(directory), { recursive: true });
  }
  fs.writeFileSync(at('private/key'), 'private-sentinel');
  fs.writeFileSync(at('.git'), 'gitdir: /nonexistent\n');
  fs.symlinkSync('../../store', at('app/pkg/node_modules'));
  const args = linuxArguments({ ...linux.input, worktree: work, denied: [at('private/key')],
    scratch: [at('node_modules/.vite-temp')],
    writableWorktree: { protectedPaths: [at('.git'), at('sub/nested/.git'), at('node_modules'), at('gone/.git')],
      protectedLinks: [at('app/pkg/node_modules')] } });
  const base = linux.expected();
  const split = base.indexOf('--setenv');
  const bound = (flag, names) => names.flatMap((name) => [flag, at(name), at(name)]);
  assert.deepEqual(args, [...base.slice(0, split),
    '--bind', work, work,
    ...bound('--bind', ['app', 'app/pkg', 'private', 'sub', 'sub/nested']),
    ...bound('--ro-bind', ['.git', 'sub/nested/.git', 'node_modules']),
    ...bound('--bind', ['node_modules/.vite-temp']),
    '--ro-bind', '/dev/null', at('private/key'),
    ...base.slice(split)]);
});

test('a read-only root inside a writable worktree stays protected on both backends', (t) => {
  const linux = linuxFixture(t);
  const work = linux.input.cwd;
  const at = (name) => path.join(work, name);
  for (const directory of ['tools/bin', 'vendor/cache']) fs.mkdirSync(at(directory), { recursive: true });
  const input = { ...linux.input, readOnly: [work, at('tools/bin')], worktree: work,
    grant: grantOf({ cacheRead: [at('vendor/cache')] }), writableWorktree: { protectedPaths: [] } };
  const args = linuxArguments(input).join('\n');
  const open = args.indexOf(['--bind', work, work].join('\n'));
  for (const name of ['tools/bin', 'vendor/cache']) {
    assert.ok(args.lastIndexOf(['--ro-bind', at(name), at(name)].join('\n')) > open, name);
  }
  const profile = darwinProfile({ ...input, temporary: '/t', scratch: [] });
  const opened = profile.indexOf(`(allow file-write* (subpath ${JSON.stringify(work)}))`);
  for (const [filter, name] of [['subpath', 'tools/bin'], ['subpath', 'vendor/cache'], ['literal', 'tools'],
    ['literal', 'vendor']]) {
    assert.ok(profile.lastIndexOf(`(deny file-write* (${filter} ${JSON.stringify(at(name))}))`) > opened, name);
  }
});

test('a link or file planted at a Linux bind source in a writable worktree fails the run', (t) => {
  const linux = linuxFixture(t);
  const work = linux.input.cwd;
  const at = (name) => path.join(work, name);
  const build = (protectedPaths, scratch = []) => () => linuxArguments({ ...linux.input, worktree: work, scratch,
    writableWorktree: { protectedPaths: protectedPaths.map(at) } });
  const replaced = (error) => error.code === 'SANDBOX_UNAVAILABLE' && /entry was replaced/.test(error.message);
  fs.symlinkSync(linux.first, at('later'));
  assert.throws(build(['later/.git']), replaced, 'link at a pin');
  fs.symlinkSync(path.join(linux.first, 'absent'), at('gone'));
  assert.throws(build(['gone']), replaced, 'dangling link at a protected path');
  fs.writeFileSync(at('plain'), 'x');
  assert.throws(build(['plain/.git']), replaced, 'file at a pin');
  fs.mkdirSync(path.join(linux.first, '.cache'));
  assert.throws(build([], [at('later/.cache')]), replaced, 'link above a cache folder');
});

function writableFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sy-open-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'holder', 'w');
  fs.mkdirSync(work, { recursive: true });
  const at = (name) => path.join(work, name);
  const write = (name, text = 'original') => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  const read = (name) => fs.readFileSync(at(name), 'utf8');
  return { root, work, at, write, read };
}

test('a writable worktree needs the worktree path and absolute protected paths', () => {
  const backend = { kind: 'bwrap', path: '/nonexistent/bwrap', digest: 'x' };
  for (const options of [
    { writableWorktree: { protectedPaths: [] } },
    { worktree: os.tmpdir(), writableWorktree: {} },
    { worktree: os.tmpdir(), writableWorktree: true },
    { worktree: os.tmpdir(), writableWorktree: { protectedPaths: ['.git'] } },
    { worktree: os.tmpdir(), writableWorktree: { protectedPaths: [], protectedLinks: ['node_modules'] } },
  ]) {
    assert.throws(() => createVerificationRunner({ backend, probe: false, readOnlyPaths: [os.tmpdir()], ...options }),
      (error) => error.code === 'SANDBOX_UNAVAILABLE' && /writable worktree/.test(error.message));
  }
});

test('protected paths are resolved, a link only through its parent, and outside targets get no rule', (t) => {
  const fixture = writableFixture(t);
  const alias = path.join(fixture.root, 'alias');
  const outside = path.join(fixture.root, 'outside');
  fs.symlinkSync(fixture.work, alias);
  fs.mkdirSync(outside);
  fixture.write('.git');
  fixture.write('store/pkg.js');
  fs.mkdirSync(fixture.at('app'));
  fs.symlinkSync('../store', fixture.at('app/node_modules'));
  fs.symlinkSync(outside, fixture.at('out'));
  const file = path.join(fixture.root, 'fake-sandbox.cjs');
  fs.writeFileSync(file, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 });
  const observe = (kind) => {
    const result = createVerificationRunner({ backend: { kind, path: file, digest: 'x' }, probe: false,
      readOnlyPaths: [fixture.work], worktree: alias, tempRoot: fixture.root,
      writableWorktree: { protectedPaths: [path.join(alias, '.git'), path.join(alias, 'later', '.git'), outside,
        fixture.at('out')], protectedLinks: [path.join(alias, 'app', 'node_modules')] } })
      .run({ id: 'resolve', executable: process.execPath, argv: [], cwd: fixture.work, timeoutMs: 10_000,
        maxOutputBytes: 65_536 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const profile = observe('sandbox-exec')[1];
  const rule = (filter, entry) => `(deny file-write* (${filter} ${JSON.stringify(entry)}))`;
  assert.ok(profile.includes(rule('subpath', fixture.at('.git'))), profile);
  assert.ok(profile.includes(rule('subpath', fixture.at('later/.git'))), profile);
  assert.ok(profile.includes(rule('literal', fixture.at('app/node_modules'))), profile);
  assert.ok(profile.includes(rule('literal', fixture.at('out'))), profile);
  for (const absent of [rule('subpath', outside), rule('subpath', fixture.at('store')), JSON.stringify(alias)]) {
    assert.equal(profile.includes(absent), false, absent);
  }
  const args = observe('bwrap').join('\n');
  const bound = (entry) => ['--ro-bind', entry, entry].join('\n');
  assert.ok(args.includes(bound(fixture.at('.git'))), args);
  for (const entry of [fixture.at('later/.git'), outside, fixture.at('app/node_modules')]) {
    assert.equal(args.includes(`\n${entry}\n`), false, entry);
  }
});

const DENIED = /^denied:(EPERM|EACCES|EROFS|EBUSY)$/;
const DENIED_LINK = /^denied:(EPERM|EACCES|EROFS|EBUSY|EXDEV)$/;
const OPEN_PROBE = [
  "const fs = require('node:fs');",
  "const net = require('node:net');",
  "const path = require('node:path');",
  'const out = {};',
  "const attempt = (name, action) => { try { action(); out[name] = 'done'; } catch (e) { out[name] = 'denied:' + e.code; } };",
];
const REPORT = 'process.stdout.write(JSON.stringify(out));';

function openSandbox(t, fixture, options) {
  const runner = usableRunner({ readOnlyPaths: [fixture.work, path.dirname(process.execPath)], tempRoot: fixture.root,
    worktree: fixture.work, runTempRoot: fixture.root, ...options });
  if (runner.unavailable) {
    t.skip(`no usable OS sandbox on this host (${runner.unavailable}); CI must set SHIPYARD_REQUIRE_OS_SANDBOX=1`);
    return null;
  }
  return (...lines) => {
    const result = runner.run({ id: 'open', executable: process.execPath,
      argv: ['-e', [...OPEN_PROBE, ...lines].join('\n')], cwd: fixture.work, timeoutMs: 20_000, maxOutputBytes: 16_384 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
}

test('real OS sandbox keeps the .git pointer and the root of a writable worktree in place', (t) => {
  const fixture = writableFixture(t);
  const pointer = 'gitdir: /nonexistent/pointer\n';
  fixture.write('.git', pointer);
  fixture.write('src/main.js');
  const otherCaseNamesPointer = fs.existsSync(fixture.at('.GIT'));
  const sandbox = openSandbox(t, fixture, { writableWorktree: { protectedPaths: [fixture.at('.git')] } });
  if (!sandbox) return;
  const out = sandbox(
    "attempt('create', () => fs.writeFileSync('new.txt', 'new'));",
    "attempt('edit', () => fs.writeFileSync('src/main.js', 'edited'));",
    "attempt('write', () => fs.writeFileSync('.git', 'gitdir: other'));",
    "attempt('unlink', () => fs.unlinkSync('.git'));",
    "attempt('renameAway', () => fs.renameSync('.git', '.git-moved'));",
    "fs.writeFileSync('other', 'gitdir: other');",
    "attempt('renameOver', () => fs.renameSync('other', '.git'));",
    "attempt('softLink', () => { fs.symlinkSync('.git', 'soft'); fs.writeFileSync('soft', 'gitdir: other'); });",
    "attempt('hardLink', () => { fs.linkSync('.git', 'hard'); fs.writeFileSync('hard', 'gitdir: other'); });",
    "attempt('otherCase', () => fs.writeFileSync('.GIT', 'gitdir: other'));",
    'const root = process.cwd();',
    "attempt('rootRename', () => fs.renameSync(root, root + '-moved'));",
    "attempt('rootRemove', () => fs.rmdirSync(root));",
    "attempt('holderRename', () => fs.renameSync(path.dirname(root), path.dirname(root) + '-moved'));",
    REPORT,
  );
  assert.deepEqual([out.create, out.edit], ['done', 'done']);
  for (const key of ['write', 'unlink', 'renameAway', 'renameOver', 'softLink', 'rootRename', 'rootRemove']) {
    assert.match(out[key], DENIED, key);
  }
  assert.match(out.hardLink, DENIED_LINK);
  if (otherCaseNamesPointer) assert.match(out.otherCase, DENIED);
  if (process.platform === 'darwin') assert.match(out.holderRename, DENIED);
  assert.equal(fixture.read('.git'), pointer);
  assert.equal(fixture.read('new.txt'), 'new');
  assert.equal(fixture.read('src/main.js'), 'edited');
});

test('real OS sandbox holds nested protected entries and writes only the cache folders inside them', (t) => {
  const fixture = writableFixture(t);
  const caches = ['node_modules/.cache', 'node_modules/.vite', 'node_modules/.vite-temp',
    'node_modules/a/node_modules/.cache'];
  const kept = ['sub/nested/.git/config', 'node_modules/pkg/index.js', 'node_modules/a/node_modules/dep/index.js'];
  for (const name of kept) fixture.write(name);
  for (const cache of caches) fixture.write(`${cache}/old`);
  fixture.write('private/key', 'private-sentinel');
  const sandbox = openSandbox(t, fixture, {
    deniedPaths: [fixture.at('private/key')], scratchPaths: caches.map(fixture.at),
    writableWorktree: { protectedPaths: [fixture.at('sub/nested/.git'), fixture.at('node_modules')] },
  });
  if (!sandbox) return;
  const refused = {
    moveParent: "fs.renameSync('sub/nested', 'sub/moved')",
    moveGrandparent: "fs.renameSync('sub', 'moved')",
    nestedWrite: "fs.writeFileSync('sub/nested/.git/config', 'x')",
    nestedCreate: "fs.writeFileSync('sub/nested/.git/added', 'x')",
    modulesMove: "fs.renameSync('node_modules', 'moved-modules')",
    dependencyWrite: "fs.writeFileSync('node_modules/pkg/index.js', 'x')",
    dependencyCreate: "fs.writeFileSync('node_modules/added.js', 'x')",
    deepWrite: "fs.writeFileSync('node_modules/a/node_modules/dep/index.js', 'x')",
    deepCreate: "fs.writeFileSync('node_modules/a/node_modules/added.js', 'x')",
    moveDeniedParent: "fs.renameSync('private', 'exposed')",
  };
  const out = sandbox(
    ...Object.entries(refused).map(([name, code]) => `attempt('${name}', () => ${code});`),
    "attempt('dependencyLink', () => { fs.linkSync('node_modules/pkg/index.js', 'hard'); fs.writeFileSync('hard', 'x'); });",
    "fs.writeFileSync('loose', 'x');",
    "attempt('linkIntoPin', () => fs.linkSync('loose', 'sub/linked'));",
    "attempt('renameIntoPin', () => fs.renameSync('loose', 'sub/loose'));",
    "attempt('madeGit', () => { fs.mkdirSync('made/.git', { recursive: true }); fs.writeFileSync('made/.git/config', 'x'); });",
    "attempt('madeModules', () => { fs.mkdirSync('made/node_modules', { recursive: true });",
    "  fs.writeFileSync('made/node_modules/x.js', 'x'); });",
    "try { out.private = fs.readFileSync('private/key', 'utf8'); } catch (e) { out.private = 'denied:' + e.code; }",
    `for (const cache of ${JSON.stringify(caches)}) {`,
    "  attempt(cache + ':write', () => fs.writeFileSync(cache + '/new', 'x'));",
    "  attempt(cache + ':refill', () => {",
    "    for (const name of fs.readdirSync(cache)) fs.rmSync(cache + '/' + name, { recursive: true });",
    "    fs.writeFileSync(cache + '/again', 'x');",
    '  });',
    "  attempt(cache + ':remove', () => { fs.rmSync(cache + '/again'); fs.rmdirSync(cache); });",
    "  attempt(cache + ':recreate', () => fs.mkdirSync(cache));",
    '}',
    REPORT,
  );
  for (const key of Object.keys(refused)) assert.match(out[key], DENIED, key);
  assert.match(out.dependencyLink, DENIED_LINK);
  if (process.platform === 'darwin') assert.equal(out.renameIntoPin, 'done');
  else assert.deepEqual([out.linkIntoPin, out.renameIntoPin], ['denied:EXDEV', 'denied:EXDEV']);
  assert.deepEqual([out.madeGit, out.madeModules], ['done', 'done']);
  assert.equal(out.private.includes('private-sentinel'), false);
  for (const cache of caches) {
    assert.deepEqual([out[`${cache}:write`], out[`${cache}:refill`]], ['done', 'done'], cache);
    if (process.platform === 'darwin') {
      assert.deepEqual([out[`${cache}:remove`], out[`${cache}:recreate`]], ['done', 'done'], cache);
    } else {
      assert.match(out[`${cache}:remove`], /^denied:(EBUSY|EROFS)$/, cache);
      assert.equal(out[`${cache}:recreate`], 'denied:EEXIST', cache);
    }
    assert.deepEqual(fs.readdirSync(fixture.at(cache)), [], cache);
  }
  for (const name of kept) assert.equal(fixture.read(name), 'original', name);
  assert.equal(fixture.read('private/key'), 'private-sentinel');
  assert.equal(fixture.read('made/.git/config'), 'x');
});

test('real OS sandbox lets only Linux create a missing protected path and change the root mode', (t) => {
  const fixture = writableFixture(t);
  const sandbox = openSandbox(t, fixture, {
    writableWorktree: { protectedPaths: [fixture.at('later/.git'), fixture.at('node_modules')] } });
  if (!sandbox) return;
  const out = sandbox(
    "attempt('parent', () => fs.mkdirSync('later'));",
    "attempt('nested', () => fs.mkdirSync('later/.git'));",
    "attempt('modules', () => fs.mkdirSync('node_modules'));",
    "attempt('rootMode', () => fs.chmodSync('.', 0o755));",
    REPORT,
  );
  if (process.platform === 'darwin') {
    for (const key of ['parent', 'modules', 'rootMode']) assert.match(out[key], DENIED, key);
    for (const name of ['later', 'node_modules']) assert.equal(fs.existsSync(fixture.at(name)), false, name);
  } else {
    assert.deepEqual(out, { parent: 'done', nested: 'done', modules: 'done', rootMode: 'done' });
  }
});

test('real OS sandbox creates and removes no socket node inside a protected path', (t) => {
  const fixture = writableFixture(t);
  fixture.write('.git/config');
  fixture.write('node_modules/pkg/index.js');
  fixture.write('private/key', 'private-sentinel');
  const sandbox = openSandbox(t, fixture, { grant: grantOf({ unixSockets: true }), deniedPaths: [fixture.at('private')],
    writableWorktree: { protectedPaths: [fixture.at('.git'), fixture.at('node_modules')] } });
  if (!sandbox) return;
  require('node:child_process').spawnSync(process.execPath,
    ['-e', "require('node:net').createServer().listen('k.sock', () => process.kill(process.pid, 'SIGKILL'))"],
    { cwd: fixture.at('node_modules'), timeout: 10_000 });
  assert.ok(fs.lstatSync(fixture.at('node_modules/k.sock')).isSocket());
  const out = sandbox(
    'const listen = (name, address) => new Promise((resolve) => {',
    '  const server = net.createServer();',
    "  server.on('error', (e) => { out[name] = 'denied:' + e.code; resolve(); });",
    "  server.listen(address, () => { out[name] = 'done'; server.close(resolve); });",
    '});',
    "attempt('remove', () => fs.unlinkSync('node_modules/k.sock'));",
    "listen('open', 'a.sock').then(() => listen('git', '.git/s.sock'))",
    "  .then(() => listen('modules', 'node_modules/s.sock'))",
    "  .then(() => listen('denied', 'private/s.sock'))",
    `  .then(() => ${REPORT.slice(0, -1)});`,
  );
  assert.equal(out.open, 'done');
  for (const key of ['git', 'modules', 'remove']) assert.match(out[key], DENIED, key);
  if (process.platform === 'darwin') assert.match(out.denied, DENIED);
  assert.ok(fs.lstatSync(fixture.at('node_modules/k.sock')).isSocket());
  for (const name of ['.git/s.sock', 'node_modules/s.sock', 'private/s.sock']) assert.equal(fs.existsSync(fixture.at(name)), false, name);
});

test('real OS sandbox pins the parents of a protected link, and only macOS keeps the link itself', (t) => {
  const fixture = writableFixture(t);
  fixture.write('store/pkg.js');
  fs.mkdirSync(fixture.at('app/pkg'), { recursive: true });
  const links = { node_modules: 'store', 'app/pkg/node_modules': '../../store' };
  for (const [link, target] of Object.entries(links)) fs.symlinkSync(target, fixture.at(link));
  const sandbox = openSandbox(t, fixture, { writableWorktree: { protectedPaths: [fixture.at('store')],
    protectedLinks: Object.keys(links).map(fixture.at) } });
  if (!sandbox) return;
  const out = sandbox(
    "attempt('moveParent', () => fs.renameSync('app/pkg', 'app/moved'));",
    "attempt('moveGrandparent', () => fs.renameSync('app', 'moved'));",
    "attempt('through', () => fs.writeFileSync('node_modules/pkg.js', 'x'));",
    `for (const link of ${JSON.stringify(Object.keys(links))}) {`,
    "  attempt(link + ':rename', () => { fs.renameSync(link, link + '.moved'); fs.renameSync(link + '.moved', link); });",
    "  attempt(link + ':replace', () => { fs.symlinkSync('app', link + '.new'); fs.renameSync(link + '.new', link); });",
    "  attempt(link + ':remove', () => fs.unlinkSync(link));",
    '}',
    REPORT,
  );
  for (const key of ['moveParent', 'moveGrandparent', 'through']) assert.match(out[key], DENIED, key);
  assert.equal(fixture.read('store/pkg.js'), 'original');
  for (const [link, target] of Object.entries(links)) {
    const observed = ['rename', 'replace', 'remove'].map((action) => out[`${link}:${action}`]);
    if (process.platform === 'darwin') {
      for (const result of observed) assert.match(result, DENIED, link);
      assert.equal(fs.readlinkSync(fixture.at(link)), target);
    } else {
      assert.deepEqual(observed, ['done', 'done', 'done'], link);
      assert.throws(() => fs.lstatSync(fixture.at(link)), { code: 'ENOENT' });
    }
  }
});

const CANARIES = Object.freeze({ SHIPYARD_CANARY: 'canary', GITHUB_TOKEN: 'canary-token' });
const KEPT_ENV = Object.freeze({ PATH: process.env.PATH, LANG: 'C', LC_ALL: 'C' });

test('the sandbox environment holds only the allowed, sandbox and grant variables', (t) => {
  const { root } = temporaryHome(t, 'shipyard-env-');
  const work = path.join(root, 'w');
  fs.mkdirSync(work);
  const file = path.join(root, 'fake-sandbox.cjs');
  fs.writeFileSync(file, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 });
  const grant = grantOf({ cacheEnv: { npm_config_cache: root } });
  const result = createVerificationRunner({ backend: { kind: 'bwrap', path: file, digest: 'x' }, probe: false,
    readOnlyPaths: [work], tempRoot: root, env: { ...KEPT_ENV, ...CANARIES }, grant })
    .run({ id: 'env', executable: process.execPath, argv: [], cwd: work, timeoutMs: 10_000, maxOutputBytes: 65_536 });
  const args = JSON.parse(result.stdout);
  const set = args.flatMap((value, index) => (value === '--setenv' ? [args[index + 1]] : []));
  assert.ok(args.includes('--clearenv'));
  assert.deepEqual(set.sort(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'npm_config_cache']);
});

test('real OS sandbox passes no other host variable to a command', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-env-real-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runner = usableRunner({ readOnlyPaths: [root, path.dirname(process.execPath)], tempRoot: root,
    env: { ...KEPT_ENV, ...CANARIES } });
  if (runner.unavailable) { t.skip(runner.unavailable); return; }
  const result = runner.run({ id: 'env', executable: process.execPath,
    argv: ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'],
    cwd: root, timeoutMs: 10_000, maxOutputBytes: 4096 });
  assert.equal(result.status, 0, result.stderr);
  const added = ['__CF_USER_TEXT_ENCODING', 'PWD'];
  assert.deepEqual(JSON.parse(result.stdout).filter((key) => !added.includes(key)).sort(),
    ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR']);
});
