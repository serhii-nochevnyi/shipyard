'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  diagnostic,
  redact,
  runBounded,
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
const {
  createVerificationRunner,
  createHostProfileRunner,
  selectSandboxBackend,
} = require('../../plugins/delivery-pipeline/scripts/command-runner.cjs');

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
