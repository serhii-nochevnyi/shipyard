'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { preparePackageManager } = require('./verification-package-manager.cjs');

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_DIAGNOSTIC_BYTES = 2048;

function integer(value, fallback, maximum) {
  if (!Number.isSafeInteger(value) || value < 1) return fallback;
  return Math.min(value, maximum);
}

function timeoutFromEnv(name, fallback = DEFAULT_TIMEOUT_MS, maximum = 10 * 60 * 1000) {
  const value = Number(process.env[name]);
  return integer(value, fallback, maximum);
}

function tail(value, limit = DEFAULT_DIAGNOSTIC_BYTES) {
  const text = String(value || '').trim();
  return text.length > limit ? `…${text.slice(-limit)}` : text;
}

const TERMINAL_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g;
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----|$)/g;
const URL_PASSWORD = /(:\/\/[^\s/?#:"]*:)[^\s/?#"]+@/g;
const ASSIGNMENT = /(?<![\w.-])(?=[\w.-]*?(?:key|secret|token|passw(?:or)?d|credential))([\w.-]+)(["']?[ \t]*=(?![=>])[ \t]*)("[^"\n]*"|'[^'\n]*'|["']?[^\s"']+)/gi;
const ENV_FIELD = /(?<![\w.-])(?=[A-Z0-9_]*?(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL))([A-Z][A-Z0-9_]*)(["']?[ \t]*:[ \t]*)("[^"\n]*"|'[^'\n]*'|["']?[^\s"':,][^\s"',]*)/g;
const FORGE_TOKEN = /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{6}[A-Za-z0-9_]*/g;
const PROVIDER_KEY = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*/g;
const CLOUD_KEY_ID = /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g;
const DOTTED_RUN = /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+/g;
const HEADER_QUOTED = [
  /((?:authorization|cookie)["']?[ \t]*[:=][ \t]*")(?=[^"\n])[^"\\\n]*(?:\\.[^"\\\n]*)*/gi,
  /((?:authorization|cookie)["']?[ \t]*[:=][ \t]*')(?=[^'\n])[^'\\\n]*(?:\\.[^'\\\n]*)*/gi,
  /("[\w-]*(?:authorization|cookie)[ \t]*[:=][ \t]*)(?![:="' \t\n])[^"\\\n]*(?:\\.[^"\\\n]*)*/gi,
  /('[\w-]*(?:authorization|cookie)[ \t]*[:=][ \t]*)(?![:="' \t\n])[^'\\\n]*(?:\\.[^'\\\n]*)*/gi,
];
const HEADER_PAIR = [
  /((["'])[\w-]*?(?:authorization|cookie|api[-_]?key|[-_](?:token|secret))\2\s*,\s*")(?=[^"\n])[^"\\\n]*(?:\\.[^"\\\n]*)*/gi,
  /((["'])[\w-]*?(?:authorization|cookie|api[-_]?key|[-_](?:token|secret))\2\s*,\s*')(?=[^'\n])[^'\\\n]*(?:\\.[^'\\\n]*)*/gi,
];
const HEADER_BARE = /((?:authorization|cookie)["']?[ \t]*[:=][ \t]*)(?![:="' \t\n]|\[REDACTED\]["'])[^\n]+/gi;
// @security: the bounded tail keeps repeated URLs linear; digits before the first slash are a port.
const URL_SLASH_PASSWORD = /(:\/\/[^\s/?#:"[]*:)(?!\d{1,5}\/)[^\s?#"@/]+\/[^\s?#"]{0,512}@/g;
const URL_TOKEN = /(:\/\/)(?!git@)[^\s/?#:"'<>]+@(?=[^\s/?#"'@]*(?:[/?#\s"']|$))/g;
const SECRET_FLAG_NAME = '--[\\w-]*?(?:password|passwd|token|secret|api[-_]?key|(?:access|private|secret)[-_]?key|credentials?|authorization|cookie)';
const SECRET_FLAG = new RegExp(`^${SECRET_FLAG_NAME}$`, 'i');
const FLAG_VALUE = new RegExp(`((?<![\\w-])${SECRET_FLAG_NAME}(?![\\w-])[ \\t]+)(?!--)("[^"\\n]*"|'[^'\\n]*'|[^\\s"']+)`, 'gi');
const COLON_FIELD = /(?<![\w.-])(?=[\w.-]*?(?:key|secret|token|passw|credential))([\w.-]+)(["']?[ \t]*:[ \t]*)("[^"\\\n]*(?:\\.[^"\\\n]*)*"|'[^'\\\n]*(?:\\.[^'\\\n]*)*'|"[^"\n]*"|'[^'\n]*'|["']?[^\s"':,][^\s"',]*)/gi;
const SECRET_WORDS = /(?:^|[_.-])(?:(?:secret|passw(?:or)?d|credential)s?(?=[_.-]|\d*$)|(?:api|access|secret|private|auth|client|signing|encryption)[_.-]?keys?\d*$|token(?:[_.-]value)?\d*$)/i;
const SOURCE_POSITION = /^\d+(?::\d+)*\)?:?(?:[/?#]|$)/;
const CAMEL_SECRET = /(?:api|access|secret|private|auth|client|signing|encryption)Keys?$|[a-z0-9]Token$|(?:[Ss]ecret|[Pp]assw(?:or)?d|[Cc]redential)s?(?=[A-Z]|$)/;
const PACKAGE_TOKEN = /(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{30}[A-Za-z0-9]*|glpat-[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*|xox[abeoprs]-[A-Za-z0-9-]{8}[A-Za-z0-9-]*)/g;

// @security: a name holding "key" only inside a word hides values of 8 or more characters with letters and digits.
function redactAssignment(match, name, separator, value) {
  const segments = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[_.-]+/);
  const named = /secret|token|passw(?:or)?d|credential/i.test(name)
    || segments.some((part) => /^(?:api|access|secret|private|auth|client|signing|encryption)?keys?\d*$/i.test(part));
  const quote = /^["']/.test(value) ? value[0] : '';
  const bare = value.slice(quote.length, quote && value.endsWith(quote) ? -1 : undefined);
  if (!named && !(bare.length >= 8 && /[A-Za-z]/.test(bare) && /\d/.test(bare))) return match;
  return `${name}${separator}${quote}[REDACTED]${quote && value.endsWith(quote) ? quote : ''}`;
}

function isCamelSecret(name) {
  return /[a-z][A-Z]/.test(name) && CAMEL_SECRET.test(name);
}

function isSecretName(name) {
  return SECRET_WORDS.test(name) || isCamelSecret(name);
}

// @contract: a number glued by a colon to a file name or a URL host is a position or a port, not a secret.
function redactColonField(match, name, separator, value, offset, text) {
  if (!isSecretName(name)) return match;
  if (separator === ':' && SOURCE_POSITION.test(value)
    && (name.includes('.') || (/[/@]/.test(text[offset - 1] || '') && !isCamelSecret(name)))) return match;
  const quote = /^["']/.test(value) ? value[0] : '';
  return `${name}${separator}${quote}[REDACTED]${quote && value.endsWith(quote) ? quote : ''}`;
}

function redactFlagValue(match, flag, value) {
  const quote = /^["']/.test(value) ? value[0] : '';
  return `${flag}${quote}[REDACTED]${quote}`;
}

// @contract: eyJ glued to a word starts a token only when the next segment also begins with eyJ.
function redactWebToken(run) {
  if (!run.includes('eyJ')) return run;
  const parts = run.split('.');
  const separated = /(?<![A-Za-z0-9])eyJ/;
  const index = parts.findIndex((part, at) => at + 2 < parts.length
    && (separated.test(part) || (part.includes('eyJ') && parts[at + 1].startsWith('eyJ'))));
  if (index < 0) return run;
  const found = parts[index].search(separated);
  const start = found >= 0 ? found : parts[index].indexOf('eyJ');
  return [...parts.slice(0, index), `${parts[index].slice(0, start)}[REDACTED]`].join('.');
}

const ESCAPED_FIELD = /(?<![\w.-])([\w.-]+)(\\+)(["'])[ \t]*:[ \t]*\2\3/g;
const ESCAPED_NAME = /(?:authorization|cookie|api[-_]?key|token|password|secret)$/i;

// @contract: a quote closes an escaped value only at the opener's escaping depth or a shallower one.
function escapedValueEnd(text, start, depth, quote) {
  let slashes = 0;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (char === '\n') return at;
    if (char === quote && (slashes < depth || slashes % (2 * depth + 2) === depth)) return at - Math.min(slashes, depth);
    slashes = char === '\\' ? slashes + 1 : 0;
  }
  return text.length;
}

function redactEscapedFields(text) {
  let out = '';
  let copied = 0;
  ESCAPED_FIELD.lastIndex = 0;
  for (let found = ESCAPED_FIELD.exec(text); found; found = ESCAPED_FIELD.exec(text)) {
    const [, name, slashes, quote] = found;
    if (!ESCAPED_NAME.test(name) && !isSecretName(name)) continue;
    const start = ESCAPED_FIELD.lastIndex;
    const end = escapedValueEnd(text, start, slashes.length, quote);
    if (end > start) {
      out += `${text.slice(copied, start)}[REDACTED]`;
      copied = end;
      ESCAPED_FIELD.lastIndex = end;
    }
  }
  return out + text.slice(copied);
}

// @security: removes control characters before redaction so that none can split a secret; line breaks stay boundaries.
function plainText(value) {
  return String(value || '')
    .replace(TERMINAL_ESCAPE, '')
    .replace(/\r\n?|[\u000b\u000c]/g, '\n')
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, '');
}

// @security: every pattern here must stay linear on large untrusted text.
function redact(value) {
  const headers = [...HEADER_PAIR, ...HEADER_QUOTED, HEADER_BARE].reduce((text, pattern) => text.replace(pattern, '$1[REDACTED]'),
    redactEscapedFields(String(value || '').replace(TERMINAL_ESCAPE, '').replace(PRIVATE_KEY_BLOCK, '[REDACTED]')));
  return headers
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/((?:--?|["']?)(?:api[_-]?key|token|password|secret|authorization|cookie)["']?\s*[=:]\s*["']?)[^\s,"']+/gi, '$1[REDACTED]')
    .replace(/(["']?(?:api[_-]?key|token|password|secret|authorization|cookie)["']?\s*[:=]\s*["'])[^"']+/gi, '$1[REDACTED]')
    .replace(URL_SLASH_PASSWORD, '$1[REDACTED]@')
    .replace(URL_PASSWORD, '$1[REDACTED]@')
    .replace(URL_TOKEN, '$1[REDACTED]@')
    .replace(FLAG_VALUE, redactFlagValue)
    .replace(ASSIGNMENT, redactAssignment)
    .replace(ENV_FIELD, redactAssignment)
    .replace(COLON_FIELD, redactColonField)
    .replace(PACKAGE_TOKEN, '[REDACTED]')
    .replace(FORGE_TOKEN, '[REDACTED]')
    .replace(PROVIDER_KEY, '[REDACTED]')
    .replace(CLOUD_KEY_ID, '[REDACTED]')
    .replace(DOTTED_RUN, redactWebToken);
}

// @security: a secret flag and its value arrive as two elements, so the pair is matched across them.
function redactArgv(values) {
  return values.map((value, at) => (at > 0 && SECRET_FLAG.test(String(values[at - 1]))
    && !String(value).startsWith('--') ? '[REDACTED]' : redact(value)));
}

function displayCommand(file, args = []) {
  return redactArgv([file, ...args]).join(' ');
}

function runBounded(file, args = [], options = {}) {
  const timeoutMs = integer(options.timeoutMs, DEFAULT_TIMEOUT_MS, options.maxTimeoutMs || 10 * 60 * 1000);
  const maxBuffer = integer(options.maxBuffer, DEFAULT_MAX_BUFFER_BYTES, 256 * 1024 * 1024);
  const started = process.hrtime.bigint();
  let result;
  try {
    const { timeoutMs: _timeout, maxBuffer: _buffer, ...spawnOptions } = options;
    result = spawnSync(file, args, {
      ...spawnOptions,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer,
      stdio: spawnOptions.stdio || ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    result = { status: null, signal: null, stdout: '', stderr: '', error };
  }
  const elapsedMilliseconds = Number(process.hrtime.bigint() - started) / 1e6;
  const error = result.error || null;
  return {
    command: displayCommand(file, args),
    file,
    args: redactArgv([file, ...args]).slice(1),
    status: result.status === undefined ? null : result.status,
    signal: result.signal || null,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error,
    errorCode: error && error.code ? error.code : null,
    timedOut: Boolean(error && error.code === 'ETIMEDOUT'),
    elapsedMilliseconds: Math.round(elapsedMilliseconds),
    timeoutMs,
  };
}

function deadlineError(stage) {
  return Object.assign(new Error(`deadline reached during ${stage}`), { code: 'ETIMEDOUT' });
}

function remainingDeadlineMs(deadline, limit = Infinity) {
  return Math.max(0, Math.min(limit, Math.floor(deadline - Date.now())));
}

function withDeadlineLock(dir, name, deadline, fn, options = {}) {
  const { acquire, withLock } = require('./lock.cjs');
  if (!Number.isFinite(deadline)) return withLock(dir, name, fn, options);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const until = Math.min(deadline, Date.now() + (options.waitMs ?? 60_000));
  while (remainingDeadlineMs(until)) {
    const handle = acquire(dir, name, { ...options, waitMs: 0 });
    if (handle) {
      try {
        if (Date.now() >= until) throw deadlineError(name);
        return fn();
      } finally {
        handle.release();
      }
    }
    Atomics.wait(pause, 0, 0, Math.min(20, remainingDeadlineMs(until)));
  }
  throw deadlineError(name);
}

function groupAbsent(group) {
  if (!Number.isSafeInteger(group) || group <= 1) return false;
  return processAbsent(-group);
}

function processAbsent(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

// @invariant: the watchdog survives both the waiter and the guarded process group.
function armGroupDeadline(group, deadline) {
  if (!Number.isSafeInteger(group) || group <= 1 || !Number.isSafeInteger(deadline) || deadline <= Date.now()) {
    return Promise.reject(deadlineError('process group registration'));
  }
  const monitor = `
    const [group, deadline] = process.argv.slice(1).map(Number);
    const processAbsent = ${processAbsent.toString()};
    const groupAbsent = ${groupAbsent.toString()};
    const poll = () => {
      if (groupAbsent(group)) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        try { process.kill(-group, 'SIGKILL'); } catch {}
        return;
      }
      setTimeout(poll, Math.min(50, remaining));
    };
    poll();
    process.send('armed', () => { if (process.connected) process.disconnect(); });
  `;
  return new Promise((resolve, reject) => {
    const watchdog = spawn(process.execPath, ['-e', monitor, String(group), String(deadline)],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    watchdog.once('error', reject);
    watchdog.once('disconnect', () => reject(new Error('process group deadline monitor disconnected before arming')));
    watchdog.once('message', message => {
      if (message !== 'armed') return;
      watchdog.unref();
      resolve();
    });
  });
}

function scopedGroupFile(dir) {
  return path.join(dir, 'scoped-child.json');
}

function readScopedGroup(dir) {
  try {
    const owner = JSON.parse(fs.readFileSync(scopedGroupFile(dir), 'utf8'));
    if (!Number.isSafeInteger(owner?.group) || owner.group <= 1
        || !Number.isSafeInteger(owner.supervisor) || owner.supervisor <= 1) {
      throw new Error('invalid scoped child owner');
    }
    return owner;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function scopedChildActive(dir) {
  const owner = readScopedGroup(dir);
  return owner !== null && (owner.uncertain || !groupAbsent(owner.group)
    || owner.supervising !== false && !processAbsent(owner.supervisor));
}

function isScopedChild(dir) {
  return readScopedGroup(dir)?.group === process.pid;
}

async function runScoped(file, args = [], options = {}) {
  const { cwd, env, guardDir, captureProgress } = options;
  const deadline = Math.min(options.deadline, Date.now() + (options.timeoutMs ?? Infinity));
  const timeoutMs = remainingDeadlineMs(deadline);
  const started = process.hrtime.bigint();
  const command = displayCommand(file, args);
  const maxBuffer = integer(options.maxBuffer, DEFAULT_MAX_BUFFER_BYTES, 256 * 1024 * 1024);
  let child;
  let owner;
  let error;
  let status = null;
  let signal = null;
  let stdout = '';
  let stderr = '';
  let progress = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let progressBytes = 0;
  let closed = false;
  let quiescent = true;
  let stopSignal;
  const interrupt = (sig) => { stopSignal ||= sig; };
  const capture = (stream, append) => {
    stream.setEncoding('utf8');
    stream.on('data', append);
  };
  const start = () => {
    if (!Number.isFinite(deadline) || remainingDeadlineMs(deadline) <= 100) throw deadlineError(command);
    if (guardDir && scopedChildActive(guardDir)) {
      throw Object.assign(new Error('a scoped child may still be active'), { code: 'CHILD_NON_QUIESCENT' });
    }
    const stdio = captureProgress ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];
    child = spawn('/bin/sh', ['-c', 'IFS= read -r start && exec "$@"', 'shipyard', file, ...args],
      { cwd, env, detached: true, stdio });
    child.once('error', (cause) => { error ||= cause; });
    child.once('close', (code, sig) => {
      status = code;
      signal = sig;
      closed = true;
    });
    child.stdin.on('error', () => {});
    capture(child.stdout, (chunk) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes <= maxBuffer) stdout += chunk;
    });
    capture(child.stderr, (chunk) => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes <= maxBuffer) stderr += chunk;
    });
    if (captureProgress) capture(child.stdio[3], (chunk) => {
      progressBytes += Buffer.byteLength(chunk);
      if (progressBytes <= maxBuffer) progress += chunk;
    });
    if (guardDir && child.pid) {
      owner = { group: child.pid, supervisor: process.pid, token: crypto.randomUUID() };
      require('./lock.cjs').writeAtomic(scopedGroupFile(guardDir), JSON.stringify(owner) + '\n');
    }
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    if (guardDir && Number.isFinite(deadline)) withDeadlineLock(guardDir, 'scoped-child', deadline - 100, start);
    else start();
    if (child.pid) await armGroupDeadline(child.pid, deadline);
    if (stopSignal) throw Object.assign(new Error(`interrupted by ${stopSignal}`), { code: 'EINTR' });
    if (remainingDeadlineMs(deadline) <= 100) throw deadlineError(command);
    child.stdin.end('start\n');
  } catch (cause) {
    error = cause;
    child?.stdin.destroy();
  }
  try {
    let terminateAt = null;
    let killed = false;
    while (child) {
      const now = Date.now();
      if (now >= deadline - 100) error ||= deadlineError(command);
      if (stopSignal) error ||= Object.assign(new Error(`interrupted by ${stopSignal}`), { code: 'EINTR' });
      if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer || progressBytes > maxBuffer) {
        error ||= Object.assign(new Error('scoped child exceeded its output limit'), { code: 'ENOBUFS' });
      }
      if (closed && (!child.pid || groupAbsent(child.pid))) break;
      const signalGroup = (sig) => {
        if (!child.pid) return;
        try { process.kill(-child.pid, sig); }
        catch (cause) { if (cause.code !== 'ESRCH') error ||= cause; }
      };
      if (now >= deadline) {
        signalGroup('SIGKILL');
        quiescent = false;
        break;
      }
      if (error && terminateAt === null) {
        signalGroup('SIGTERM');
        terminateAt = Math.min(now + 50, deadline - 25);
      } else if (terminateAt !== null && now >= terminateAt && !killed) {
        signalGroup('SIGKILL');
        killed = true;
      }
      await delay(Math.min(10, Math.max(1, deadline - now)));
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    if (!quiescent) {
      if (owner) {
        const hold = { ...owner, supervising: false, uncertain: groupAbsent(owner.group) && !closed };
        require('./lock.cjs').writeAtomic(scopedGroupFile(guardDir), JSON.stringify(hold) + '\n');
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdio[3]?.destroy();
      child.unref();
    } else if (owner) {
      const { acquire } = require('./lock.cjs');
      const latch = acquire(guardDir, 'scoped-child', { waitMs: 0 });
      try {
        if (latch && readScopedGroup(guardDir)?.token === owner.token) fs.unlinkSync(scopedGroupFile(guardDir));
      } finally { latch?.release(); }
    }
  }
  if (error?.code === 'CHILD_NON_QUIESCENT') quiescent = false;
  return { command, status, signal, stdout, stderr, progress, error: error ?? null, errorCode: error?.code ?? null,
    timedOut: error?.code === 'ETIMEDOUT', quiescent, group: child?.pid ?? null, timeoutMs,
    elapsedMilliseconds: Math.round(Number(process.hrtime.bigint() - started) / 1e6) };
}

function diagnostic(result, limit = DEFAULT_DIAGNOSTIC_BYTES) {
  if (!result) return 'command did not return a result';
  const parts = [];
  if (result.quiescent === false) parts.push('child process group is non-quiescent');
  if (result.timedOut) parts.push(`timed out after ${result.timeoutMs}ms`);
  else if (result.error) parts.push(redact(result.error.message || String(result.error)));
  else if (result.status !== 0) parts.push(`exited ${result.status}${result.signal ? ` (${result.signal})` : ''}`);
  const stderr = tail(redact(result.stderr), limit);
  const stdout = tail(redact(result.stdout), limit);
  if (stderr) parts.push(`stderr: ${stderr}`);
  if (stdout && !stderr) parts.push(`stdout: ${stdout}`);
  return parts.join('; ') || 'completed successfully';
}

function runChecked(file, args = [], options = {}) {
  const result = runBounded(file, args, options);
  if (result.error || result.status !== 0) {
    const error = new Error(`${result.command} failed: ${diagnostic(result)}`);
    error.code = result.timedOut ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED';
    error.result = result;
    throw error;
  }
  return result;
}

const SANDBOX_CANDIDATES = Object.freeze({
  darwin: Object.freeze(['/usr/bin/sandbox-exec']),
  linux: Object.freeze(['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap']),
});
const LINUX_SYSTEM_PATHS = Object.freeze(['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']);
const MAX_VERIFICATION_OUTPUT_BYTES = 1024 * 1024;

function sandboxError(code, message) {
  const error = new Error(`verification runner: ${message}`);
  error.code = code;
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function realOrResolved(file) {
  try { return fs.realpathSync(file); } catch (_) { return path.resolve(file); }
}

// @contract: one store of failed output serves every run, worktree and runtime of the account.
function keptOutputRoot() {
  return path.join(os.homedir(), '.local', 'state', 'shipyard', 'verification-output');
}

function throughClosestAncestor(file) {
  const rest = [];
  for (let current = path.resolve(file); ; current = path.dirname(current)) {
    try { return path.join(fs.realpathSync(current), ...rest); }
    catch (_) {
      if (path.dirname(current) === current) return path.resolve(file);
      rest.unshift(path.basename(current));
    }
  }
}

function isWithin(entry, root) {
  return entry === root || entry.startsWith(root + path.sep);
}

function ancestorDirectories(entry) {
  const found = [];
  for (let current = path.dirname(entry); current !== path.dirname(current); current = path.dirname(current)) {
    found.push(current);
  }
  return found;
}

// @security: the worktree rule follows the read-only rules, so read-only roots inside the worktree are protected again.
function protectNestedReadOnly(worktree, writableWorktree, readOnly) {
  if (!writableWorktree) return null;
  const nested = readOnly.filter((entry) => entry.startsWith(worktree + path.sep));
  return { protectedPaths: [...new Set([...writableWorktree.protectedPaths, ...nested])],
    protectedLinks: writableWorktree.protectedLinks || [] };
}

// @security: a link or file an earlier command planted at a bind source fails the run.
function bindable(entry, expected) {
  let stat;
  try { stat = fs.lstatSync(entry); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!expected(stat)) throw sandboxError('SANDBOX_UNAVAILABLE', `writable worktree entry was replaced: ${entry}`);
  return true;
}

// @security: moving a directory above a protected or denied entry would move the entry out from under its rule.
function pinnedDirectories(worktree, { protectedPaths, protectedLinks = [] }, denied) {
  const entries = [worktree, ...protectedPaths, ...protectedLinks, ...denied.filter((entry) => isWithin(entry, worktree))];
  return [...new Set([worktree, ...entries.flatMap(ancestorDirectories)])].sort();
}

// @security: an outside path keeps the read-only rules; a protected link is resolved through its parent only.
function resolveWritableWorktree(option, worktree) {
  if (!option) return null;
  const { protectedPaths, protectedLinks = [] } = option;
  const absolute = (list) => Array.isArray(list) && list.every((entry) => typeof entry === 'string' && path.isAbsolute(entry));
  if (!worktree || !absolute(protectedPaths) || !absolute(protectedLinks)) {
    throw sandboxError('SANDBOX_UNAVAILABLE', 'a writable worktree needs the worktree path and absolute protected paths');
  }
  const inside = (entries) => Object.freeze([...new Set(entries)].filter((entry) => isWithin(entry, worktree)));
  const unfollowed = (entry) => path.join(throughClosestAncestor(path.dirname(entry)), path.basename(entry));
  const isLink = (entry) => fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  // @security: a protected path that is itself a link also gets the link rules, wherever it leads.
  const links = [...protectedLinks.map(unfollowed), ...protectedPaths.map(unfollowed).filter(isLink)];
  return Object.freeze({
    protectedPaths: inside(protectedPaths.map((entry) => throughClosestAncestor(entry))),
    protectedLinks: inside(links),
  });
}

// @contract: the deny path of the kept output store, which may not exist yet.
function keptOutputDenyPath() {
  return throughClosestAncestor(keptOutputRoot());
}

function selectSandboxBackend(options = {}) {
  const platform = options.platform || process.platform;
  const kind = platform === 'darwin' ? 'sandbox-exec' : platform === 'linux' ? 'bwrap' : null;
  const candidates = options.candidates || SANDBOX_CANDIDATES[platform] || [];
  if (!kind || !candidates.length) {
    throw sandboxError('SANDBOX_UNAVAILABLE', `no supported OS sandbox backend for ${platform}; run verification on macOS or Linux with bwrap`);
  }
  for (const candidate of candidates) {
    let real;
    try {
      real = fs.realpathSync(candidate);
      const stat = fs.statSync(real);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
    } catch (_) { continue; }
    return Object.freeze({ kind, path: real, digest: sha256(fs.readFileSync(real)) });
  }
  throw sandboxError('SANDBOX_UNAVAILABLE', `${kind} is not installed; install it on the verification host`);
}

function sbplString(value) {
  return JSON.stringify(value);
}

// @security: in the worktree a socket grant creates and unlinks socket vnodes only, never another file type.
function darwinGrantRules(grant, worktree, writable) {
  const rules = [];
  if (grant?.loopback) {
    rules.push('(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))');
  }
  if (grant?.unixSockets) {
    const under = (side) => [worktree, writable].map((entry) => `(${side} unix-socket (subpath ${sbplString(entry)}))`).join(' ');
    rules.push(`(allow network-bind ${under('local')})`, `(allow network-inbound ${under('local')})`,
      `(allow network-outbound ${under('remote')})`,
      `(allow file-write-create file-write-unlink (require-all (subpath ${sbplString(worktree)}) (vnode-type SOCKET)))`);
  }
  return rules;
}

function darwinProfile({ writable, denied, readOnly, temporary, scratch = [], grant = null, worktree = null,
  writableWorktree = null }) {
  const temporaryPaths = [...new Set([temporary, '/private/tmp', '/tmp'])];
  // @security: the socket grant names two write operations, so protected denies and cache allows name them too.
  const writes = writableWorktree && grant?.unixSockets ? 'file-write* file-write-create file-write-unlink' : 'file-write*';
  const rule = (action, filter) => (entry) => `(${action} ${writes} (${filter} ${sbplString(entry)}))`;
  const caches = scratch.map(rule('allow', 'subpath'));
  const granted = darwinGrantRules(grant, worktree, writable);
  const open = protectNestedReadOnly(worktree, writableWorktree, [...readOnly, ...(grant?.cacheRead || [])]);
  // @contract: macOS also refuses creating a missing pinned directory and changing root metadata; Linux allows both.
  const workspace = open ? [
    `(allow file-write* (subpath ${sbplString(worktree)}))`,
    ...granted,
    ...open.protectedPaths.map(rule('deny', 'subpath')),
    ...open.protectedLinks.map(rule('deny', 'literal')),
    ...pinnedDirectories(worktree, open, denied).map(rule('deny', 'literal')),
    ...caches,
  ] : [...caches, ...granted];
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork signal sysctl-read mach-lookup ipc-posix-shm iokit-open)',
    '(allow file-read*)',
    `(allow file-write* ${[writable, ...temporaryPaths].map((entry) => `(subpath ${sbplString(entry)})`).join(' ')} (literal "/dev/null"))`,
    ...readOnly.map((entry) => `(deny file-write* (subpath ${sbplString(entry)}))`),
    ...workspace,
    ...denied.map((entry) => `(deny file-read* ${writes} (subpath ${sbplString(entry)}))`),
    '(allow file-ioctl (literal "/dev/null"))',
    '',
  ].join('\n');
}

function linuxArguments({ readOnly, writable, denied, cwd, env, scratch = [], grant = null, worktree = null,
  writableWorktree = null }) {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv'];
  const mounted = [];
  for (const entry of [...LINUX_SYSTEM_PATHS, ...readOnly, ...(grant?.cacheRead || [])]) {
    if (!fs.existsSync(entry) || mounted.includes(entry)) continue;
    mounted.push(entry);
    args.push('--ro-bind', entry, entry);
  }
  args.push('--dev', '/dev', '--proc', '/proc', '--bind', writable, writable);
  const open = protectNestedReadOnly(worktree, writableWorktree, [...readOnly, ...(grant?.cacheRead || [])]);
  if (open) {
    args.push('--bind', worktree, worktree);
    mounted.push(worktree);
    // @security: a self-bound directory is a mount point, which cannot be renamed or removed.
    // @contract: each such mount also makes rename and hard link across its boundary fail with EXDEV.
    for (const entry of pinnedDirectories(worktree, open, denied)) {
      if (entry.startsWith(worktree + path.sep) && bindable(entry, (stat) => stat.isDirectory())) {
        args.push('--bind', entry, entry);
      }
    }
    // @contract: a missing protected path is not bound, so Linux lets a command create it; macOS refuses.
    for (const entry of open.protectedPaths) {
      if (bindable(entry, (stat) => !stat.isSymbolicLink())) args.push('--ro-bind', entry, entry);
    }
  }
  for (const entry of scratch) {
    if (open && isWithin(entry, worktree) && realOrResolved(entry) !== entry) {
      throw sandboxError('SANDBOX_UNAVAILABLE', `writable worktree entry was replaced: ${entry}`);
    }
    args.push('--bind', entry, entry);
  }
  for (const entry of denied) {
    if (!mounted.some((root) => entry === root || entry.startsWith(root + path.sep))) continue;
    let stat;
    try { stat = fs.statSync(entry); } catch (_) { continue; }
    if (stat.isDirectory()) args.push('--tmpfs', entry);
    else args.push('--ro-bind', '/dev/null', entry);
  }
  for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
  args.push('--chdir', cwd, '--');
  return args;
}

function verificationSpec(spec) {
  const valid = spec && typeof spec === 'object' && !Array.isArray(spec)
    && typeof spec.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(spec.id)
    && typeof spec.executable === 'string' && path.isAbsolute(spec.executable)
    && Array.isArray(spec.argv) && spec.argv.every((value) => typeof value === 'string' && !value.includes('\0'))
    && typeof spec.cwd === 'string' && path.isAbsolute(spec.cwd)
    && Number.isSafeInteger(spec.timeoutMs) && spec.timeoutMs > 0 && spec.timeoutMs <= 3600_000
    && Number.isSafeInteger(spec.maxOutputBytes) && spec.maxOutputBytes > 0
    && spec.maxOutputBytes <= MAX_VERIFICATION_OUTPUT_BYTES;
  if (!valid) throw sandboxError('VERIFICATION_SPEC_UNSUPPORTED', 'verification spec needs id, absolute executable/cwd, argv, timeoutMs and maxOutputBytes');
  return Object.freeze({ id: spec.id, executable: spec.executable, argv: Object.freeze([...spec.argv]),
    cwd: spec.cwd, timeoutMs: spec.timeoutMs, maxOutputBytes: spec.maxOutputBytes });
}

function bounded(text, limit) {
  const buffer = Buffer.from(text || '', 'utf8');
  if (buffer.length <= limit) return buffer.toString('utf8');
  let end = limit;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

function createVerificationRunner(options = {}) {
  const backend = options.backend || selectSandboxBackend(options);
  if (!backend || !['sandbox-exec', 'bwrap'].includes(backend.kind) || !path.isAbsolute(backend.path || '')) {
    throw sandboxError('SANDBOX_UNAVAILABLE', 'verification runner requires a host-approved OS sandbox backend');
  }
  const readOnly = [...new Set((options.readOnlyPaths || []).map(realOrResolved))];
  // @security: no sandboxed command reads kept output, also when the store does not exist yet.
  const denied = [...new Set([...(options.deniedPaths || []).map(realOrResolved),
    keptOutputDenyPath()])];
  const allow = new Set(options.envAllowlist || ['PATH', 'LANG', 'LC_ALL']);
  const sourceEnv = options.env || process.env;
  const tempRoot = realOrResolved(options.tempRoot || os.tmpdir());
  const grant = options.grant || null;
  const worktree = options.worktree ? realOrResolved(options.worktree) : null;
  const writableWorktree = resolveWritableWorktree(options.writableWorktree, worktree);
  const sockets = Boolean(grant?.unixSockets);
  if (sockets && !worktree) throw sandboxError('SANDBOX_UNAVAILABLE', 'a socket grant needs the worktree path');
  // @invariant: a socket grant moves the one run directory to a short root so socket paths stay within the limit.
  const runRoot = sockets ? realOrResolved(options.runTempRoot || '/tmp') : tempRoot;
  // @security: scratch is a real directory inside a read-only root and outside every denied path.
  const scratch = [...new Set((options.scratchPaths || []).map((entry) => path.resolve(entry)))].filter((entry) => {
    let real;
    try { real = fs.realpathSync(entry); } catch (_) { return false; }
    return real === entry && fs.lstatSync(entry).isDirectory() && readOnly.some((root) => entry.startsWith(root + path.sep))
      && !denied.some((root) => entry === root || entry.startsWith(root + path.sep) || root.startsWith(entry + path.sep));
  });

  function run(rawSpec) {
    const spec = verificationSpec(rawSpec);
    const cwd = realOrResolved(spec.cwd);
    if (!readOnly.some((root) => cwd === root || cwd.startsWith(root + path.sep))) {
      throw sandboxError('VERIFICATION_SPEC_UNSUPPORTED', 'verification cwd must be inside a read-only mounted path');
    }
    const manager = preparePackageManager(spec, sourceEnv, readOnly);
    const commandReadOnly = [...readOnly, ...(manager?.readOnly || [])];
    const writable = fs.realpathSync(fs.mkdtempSync(path.join(runRoot, sockets ? 'sy-' : 'shipyard-verify-')));
    try {
      const env = {};
      for (const key of allow) if (typeof sourceEnv[key] === 'string') env[key] = sourceEnv[key];
      env.TMPDIR = writable;
      env.HOME = writable;
      Object.assign(env, grant?.cacheEnv, manager?.env);
      let file;
      let args;
      let profile;
      if (backend.kind === 'sandbox-exec') {
        profile = darwinProfile({ writable, denied, readOnly: commandReadOnly, temporary: tempRoot, scratch,
          grant, worktree, writableWorktree });
        file = backend.path;
        args = ['-p', profile, spec.executable, ...spec.argv];
      } else {
        const prefix = linuxArguments({ readOnly: commandReadOnly, writable, denied, cwd, env, scratch, grant,
          worktree, writableWorktree });
        profile = prefix.join('\0');
        file = backend.path;
        args = [...prefix, spec.executable, ...spec.argv];
      }
      if (manager) {
        const probeArgs = [...args.slice(0, args.length - spec.argv.length), ...manager.probeArgv];
        const probe = runBounded(file, probeArgs, { cwd, env: backend.kind === 'sandbox-exec' ? env : {},
          timeoutMs: 10000, maxBuffer: 4096 });
        if (probe.status !== 0 || probe.error || probe.stdout.trim() !== manager.version)
          throw sandboxError('VERIFICATION_ENVIRONMENT_UNAVAILABLE', 'pinned pnpm ' + manager.version
            + ' cannot start offline in the verification sandbox: ' + diagnostic(probe));
      }
      const result = runBounded(file, args, {
        cwd, env: backend.kind === 'sandbox-exec' ? env : {}, timeoutMs: spec.timeoutMs,
        maxTimeoutMs: 3600_000,
        maxBuffer: spec.maxOutputBytes * 4,
      });
      const stdout = bounded(result.stdout, spec.maxOutputBytes);
      const stderr = bounded(result.stderr, spec.maxOutputBytes);
      return Object.freeze({
        id: spec.id,
        spec_sha256: sha256(JSON.stringify(spec)),
        status: result.status,
        signal: result.signal,
        error_code: result.errorCode,
        timed_out: result.timedOut,
        stdout,
        stderr,
        stdout_sha256: sha256(stdout),
        stderr_sha256: sha256(stderr),
        backend: Object.freeze({ kind: backend.kind, path: backend.path, digest: backend.digest }),
        profile_sha256: sha256(profile),
      });
    } finally {
      fs.rmSync(writable, { recursive: true, force: true });
    }
  }

  if (options.probe !== false) {
    const probe = run({ id: 'sandbox-probe', executable: process.execPath, argv: ['-e', ''],
      cwd: readOnly[0] || tempRoot, timeoutMs: 10_000, maxOutputBytes: 4096 });
    if (probe.status !== 0 || probe.error_code || probe.timed_out) {
      throw sandboxError('SANDBOX_UNAVAILABLE', `${backend.kind} cannot apply a profile here (${tail(redact(probe.stderr), 200) || probe.error_code || probe.status}); run verification on a host that permits it`);
    }
  }
  return Object.freeze({ backend, run });
}

function createHostProfileRunner(options = {}) {
  const timeoutMs = integer(options.timeoutMs, DEFAULT_TIMEOUT_MS, 3600_000);
  const maxOutput = integer(options.maxOutput, MAX_VERIFICATION_OUTPUT_BYTES, MAX_VERIFICATION_OUTPUT_BYTES);
  const allowed = new Set(options.envAllowList || ['PATH', 'LANG', 'LC_ALL']);
  const source = options.env || process.env;
  const env = Object.fromEntries([...allowed].filter((key) => typeof source[key] === 'string')
    .map((key) => [key, source[key]]));
  return Object.freeze({ run(spec) {
    if (!spec || typeof spec.executable !== 'string' || !path.isAbsolute(spec.executable)
        || !Array.isArray(spec.argv) || spec.argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
        || typeof spec.cwd !== 'string' || !path.isAbsolute(spec.cwd)) {
      throw sandboxError('VERIFICATION_SPEC_UNSUPPORTED', 'host profile requires absolute executable/cwd and argv');
    }
    const result = runBounded(spec.executable, spec.argv, {
      cwd: spec.cwd, env, timeoutMs: Math.min(spec.timeoutMs || timeoutMs, timeoutMs),
      maxTimeoutMs: 3600_000, maxBuffer: maxOutput,
    });
    const stdout = bounded(result.stdout, maxOutput);
    const stderr = bounded(result.stderr, maxOutput);
    return Object.freeze({ id: spec.id, status: result.status, signal: result.signal,
      error_code: result.errorCode, timed_out: result.timedOut,
      stdout, stderr, stdout_sha256: sha256(stdout), stderr_sha256: sha256(stderr),
      backend: Object.freeze({ kind: 'host' }), profile_sha256: null });
  } });
}

module.exports = {
  SANDBOX_CANDIDATES,
  selectSandboxBackend,
  createVerificationRunner,
  createHostProfileRunner,
  keptOutputRoot,
  keptOutputDenyPath,
  darwinProfile,
  linuxArguments,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  diagnostic,
  deadlineError,
  displayCommand,
  redact,
  plainText,
  runBounded,
  armGroupDeadline,
  runScoped,
  isScopedChild,
  scopedChildActive,
  remainingDeadlineMs,
  withDeadlineLock,
  runChecked,
  tail,
  timeoutFromEnv,
};
