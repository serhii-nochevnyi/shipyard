'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { CODEX_MODEL_IDS } = require('./runtime-adapters.cjs');
const { createDurableRecorder, epicNativeSpawn, recordCodexSpawnRefusal, authorizeGatedCodexSpawn } = require('./dispatch-boundary.cjs');
const { resolveHostEnvironment, launchEnvironment, resolveCodexHome, probeReasonToCode } = require('./runtime-context.cjs');
const { codexPermissionArgs, CACHE_ENV_NAMES } = require('./executor-sandbox.cjs');
const { keptOutputDenyPath } = require('./command-runner.cjs');

const SCHEMA = 'shipyard.codex-runtime-host.v1';
const VERSION = 1;
const STREAM_FORMAT = 'jsonl';
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const REQUIRED_HELP_MARKERS = Object.freeze(['--json', '--model', '--config', '--cd', '--ignore-user-config']);
const NATIVE_SESSION_MAX_BYTES = 128 * 1024 * 1024;
const NATIVE_SESSION_WAIT_MS = 5000;
const REVIEW_AGENT_ROLES = Object.freeze({ 'shipyard-arch-review': 'arch-review',
  'shipyard-arch-review-critical': 'arch-review', 'shipyard-code-review': 'code-review',
  'shipyard-code-review-critical': 'code-review', 'shipyard-integrator': 'integrator' });
const REVIEW_CUSTODY = Object.freeze({ 'shipyard-code-review.toml': 'code_review', 'shipyard-code-review-critical.toml': 'code_review',
  'shipyard-integrator.toml': 'integrator_review', 'shipyard-integrator-critical.toml': 'integrator_review' });
const GSD_ROLES = new Set(['gsd-phase-researcher', 'gsd-planner', 'gsd-plan-checker', ...Object.keys(REVIEW_AGENT_ROLES)]);
const GSD_AGENT_MAX_BYTES = 256 * 1024;
const PERMISSION_PROFILE = 'shipyard-runtime';
const UNAVAILABLE_CODES = new Set([
  'RUNTIME_UNAVAILABLE',
  'RUNTIME_EVIDENCE_MISSING',
  'RUNTIME_EVIDENCE_INVALID',
  'RUNTIME_EVIDENCE_MISMATCH',
]);

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hostError(code, message, details = {}) {
  const error = new Error('codex-runtime-host: ' + message);
  error.name = 'CodexRuntimeHostError';
  error.code = code;
  error.details = details;
  return error;
}

function fail(code, message, details = {}) {
  throw hostError(code, message, details);
}

const nativeSpawnFailures = new WeakMap();

function isNativeSpawnFailure(error, scope, dispatchId) {
  const failure = nativeSpawnFailures.get(error);
  return !!failure && failure.dispatchId === dispatchId && failure.runId === scope.run_id
    && failure.worktree === scope.worktree;
}

function text(value, field, max = 2048) {
  if (typeof value !== 'string' || value.trim() === '' || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('INVALID_INPUT', field + ' must be non-empty text', { field });
  }
  const result = value.trim();
  if (result.length > max) fail('INVALID_INPUT', field + ' exceeds ' + max + ' characters', { field });
  return result;
}

function bounded(value, max = 4096) {
  const result = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return result.length > max ? result.slice(0, max) : result;
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
}

function freeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) freeze(child, seen);
  return Object.freeze(value);
}

function authorityFree(value, field = 'scope', seen = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) fail('INVALID_INPUT', field + ' contains a cycle');
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (key === 'authority' || key === 'host_authority' || key === 'owner_token'
      || key === 'session_token' || key === 'launch_token'
      || /(?:serialized|host)[_-]?authority/i.test(key)) {
      fail('SERIALIZED_AUTHORITY', field + '.' + key + ' cannot cross the runtime host boundary');
    }
    authorityFree(child, field + '.' + key, seen);
  }
  seen.delete(value);
}

function scopeValue(scope, names) {
  for (const name of names) {
    if (scope[name] !== undefined && scope[name] !== null) return scope[name];
  }
  return undefined;
}

function normalizeScope(input = {}) {
  if (!object(input)) fail('INVALID_INPUT', 'run scope must be an object');
  authorityFree(input);
  const runId = text(scopeValue(input, ['run_id', 'runId']), 'run_id', 512);
  const ticket = text(scopeValue(input, ['ticket', 'ticket_id']), 'ticket', 512);
  const worktreeValue = scopeValue(input, ['worktree', 'worktreePath', 'worktree_path']);
  const worktree = text(object(worktreeValue) ? scopeValue(worktreeValue, ['path', 'worktree']) : worktreeValue, 'worktree', 4096);
  const phaseValue = scopeValue(input, ['phase', 'phase_id']);
  const phase = object(phaseValue) ? scopeValue(phaseValue, ['phase', 'id', 'number']) : phaseValue;
  if (!Number.isInteger(Number(phase)) || Number(phase) < 1) fail('INVALID_INPUT', 'phase must be a positive integer');
  const runtime = text(scopeValue(input, ['runtime']) || 'codex', 'runtime', 64);
  const provider = text(scopeValue(input, ['provider']) || 'openai', 'provider', 64);
  if (runtime !== 'codex' || provider !== 'openai') {
    fail('RUNTIME_PROVIDER_MISMATCH', 'Codex runtime scope must use provider openai', { runtime, provider });
  }
  const repository = scopeValue(input, ['repository', 'repository_id']);
  return freeze({
    schema: 'shipyard.codex-run-scope.v1',
    version: 1,
    run_id: runId,
    ticket,
    phase: Number(phase),
    worktree,
    runtime,
    provider,
    ...(repository !== undefined ? { repository: clone(repository) } : {}),
  });
}

function spawnResultText(result) {
  return (result && result.stdout ? result.stdout : '') + '\n'
    + (result && result.stderr ? result.stderr : '');
}

function unavailableProbe(executable, reason, extra = {}) {
  return Object.freeze({
    schema: 'shipyard.codex-runtime-probe.v1',
    version: 1,
    status: 'unavailable',
    executable,
    reason,
    ...extra,
  });
}

function readCapabilities(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (error) {
    fail('RUNTIME_CAPABILITY_MISSING', 'cannot read Codex capability evidence: ' + error.message);
  }
  if (!object(parsed)
      || !Array.isArray(parsed.supportedModels) || !parsed.supportedModels.length
      || !Array.isArray(parsed.supportedEfforts) || !parsed.supportedEfforts.length) {
    fail('RUNTIME_CAPABILITY_MISSING', 'Codex capability evidence must list supportedModels and supportedEfforts');
  }
  if (parsed.supportedSelections !== undefined && !Array.isArray(parsed.supportedSelections)) {
    fail('RUNTIME_CAPABILITY_MISSING', 'Codex supportedSelections must be an array');
  }
  return parsed;
}

function codexHomeOf(env) {
  const merged = { ...process.env, ...(env || {}) };
  delete merged.HOME;
  return path.resolve(resolveCodexHome({ scriptDir: __dirname, env: merged }));
}

function capabilitiesFrom(options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, 'capabilities')
      && options.capabilities !== undefined) {
    if (!object(options.capabilities)) fail('RUNTIME_CAPABILITY_MISSING', 'Codex capabilities must be an object');
    return clone(options.capabilities);
  }
  const explicit = options.capabilitiesFile || process.env.SHIPYARD_CODEX_CAPABILITIES_FILE;
  const installed = resolveHostEnvironment({
    scriptDir: __dirname, runtime: 'codex', env: process.env,
    flags: { capabilitiesFile: options.capabilitiesFile },
  });
  if (installed.mode === 'installed') return clone(installed.capabilities);
  return readCapabilities(explicit || path.join(codexHomeOf(), 'shipyard', 'codex-capabilities.json'));
}

function probeCodexRuntime(options = {}) {
  const executable = typeof options.executable === 'string' && options.executable.trim()
    ? options.executable.trim() : 'codex';
  const runner = options.spawnSync || spawnSync;
  if (typeof runner !== 'function') fail('INVALID_INPUT', 'spawnSync must be a function');
  let capabilities;
  try {
    capabilities = capabilitiesFrom(options);
  } catch (error) {
    if (error && error.code === 'ENV_CONFLICT') throw error;
    return unavailableProbe(executable, 'capability_evidence_missing', { detail: bounded(error.message) });
  }
  let version;
  try {
    version = runner(executable, ['--version'], { encoding: 'utf8', timeout: options.timeoutMs || 10000 });
  } catch (error) {
    return unavailableProbe(executable, 'runtime_missing', { detail: bounded(error.message) });
  }
  if (!version || version.error || version.status !== 0) {
    return unavailableProbe(executable, 'runtime_missing', {
      detail: bounded(spawnResultText(version) || version && version.error && version.error.message),
    });
  }
  let help;
  try {
    help = runner(executable, ['exec', '--help'], { encoding: 'utf8', timeout: options.timeoutMs || 10000 });
  } catch (error) {
    return unavailableProbe(executable, 'capability_help_unavailable', { detail: bounded(error.message) });
  }
  const helpText = spawnResultText(help);
  const missing = REQUIRED_HELP_MARKERS.filter((marker) => !helpText.includes(marker));
  if (!help || help.error || help.status !== 0 || missing.length) {
    return unavailableProbe(executable, 'runtime_capability_missing', {
      detail: bounded(spawnResultText(help) || help && help.error && help.error.message),
      missing,
    });
  }
  const runtimeCapabilities = {
    ...capabilities,
    supportedModels: [...capabilities.supportedModels],
    supportedEfforts: [...capabilities.supportedEfforts],
    observedModel: true,
    observedEffort: true,
    jsonl: true,
    explicitModel: true,
    explicitReasoningEffort: true,
  };
  if (Array.isArray(capabilities.supportedSelections)) {
    runtimeCapabilities.supportedSelections = capabilities.supportedSelections.map(clone);
  }
  return freeze({
    schema: 'shipyard.codex-runtime-probe.v1',
    version: 1,
    status: 'available',
    executable,
    runtime_version: bounded(version.stdout || version.stderr, 256),
    capabilities: runtimeCapabilities,
  });
}

function parseCodexStream(raw) {
  if (typeof raw !== 'string') fail('RUNTIME_EVIDENCE_INVALID', 'Codex JSONL output must be text');
  const records = [];
  const sessions = new Set();
  let turnCount = 0;
  let usageCount = 0;
  let failure = null;
  let notice = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); }
    catch (error) { fail('RUNTIME_EVIDENCE_INVALID', 'Codex output contains invalid JSON: ' + error.message); }
    if (!object(record)) fail('RUNTIME_EVIDENCE_INVALID', 'Codex JSONL records must be objects');
    if (records.length >= 10000) fail('RUNTIME_EVIDENCE_INVALID', 'Codex JSONL output exceeds 10000 records');
    records.push(record);
    if (record.type === 'thread.started' && typeof record.thread_id === 'string' && record.thread_id.trim()) {
      sessions.add(record.thread_id.trim());
    }
    if (record.type === 'turn.completed') {
      turnCount++;
      if (object(record.usage)) {
        usageCount++;
        notice = null;
      }
    }
    if (record.type === 'turn.failed' || record.type === 'error') {
      const message = record.error && record.error.message || record.message || 'Codex turn failed';
      if (record.type === 'turn.failed') failure = message;
      else notice = message;
    }
  }
  if (!records.length) fail('RUNTIME_EVIDENCE_MISSING', 'Codex output contained no JSON records');
  if (!sessions.size) fail('RUNTIME_EVIDENCE_MISSING', 'Codex output did not report a thread identity');
  if (sessions.size > 1) fail('RUNTIME_EVIDENCE_INVALID', 'Codex output reported conflicting thread identities');
  if (!turnCount || !usageCount) fail('RUNTIME_EVIDENCE_MISSING', 'Codex output did not report a completed turn with usage');
  if (failure || notice) fail('RUNTIME_EVIDENCE_INVALID', failure || notice);
  return freeze({
    records: freeze(records),
    session_id: [...sessions][0],
    turns: turnCount,
    usage_records: usageCount,
  });
}

function parseNativeCodexTranscript(raw, expectedSessionId) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > NATIVE_SESSION_MAX_BYTES) {
    fail('RUNTIME_EVIDENCE_INVALID', 'Codex native session transcript is missing or exceeds the size limit');
  }
  const pairs = new Set();
  const models = new Set();
  const efforts = new Set();
  let provider = null;
  let sessionMetaId = null;
  let turnContexts = 0;
  let recordCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (++recordCount > 200000) fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript exceeds the record limit');
    let record;
    try { record = JSON.parse(line); }
    catch (error) { fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript contains invalid JSON: ' + error.message); }
    if (!object(record)) fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript records must be objects');
    if (record.type === 'session_meta') {
      const payload = record.payload;
      if (!object(payload)) fail('RUNTIME_EVIDENCE_INVALID', 'Codex session metadata has no payload');
      const candidateId = typeof payload.id === 'string' ? payload.id : payload.session_id;
      if (typeof candidateId !== 'string' || candidateId !== expectedSessionId) {
        fail('RUNTIME_EVIDENCE_MISMATCH', 'Codex native transcript belongs to a different session', {
          expected: expectedSessionId, observed: candidateId,
        });
      }
      if (sessionMetaId && sessionMetaId !== candidateId) {
        fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript contains conflicting session identities');
      }
      sessionMetaId = candidateId;
      const candidateProvider = payload.model_provider || payload.modelProvider;
      if (typeof candidateProvider === 'string' && candidateProvider.trim()) {
        if (provider && provider !== candidateProvider) fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript contains conflicting providers');
        provider = candidateProvider;
      }
    }
    if (record.type === 'turn_context' && object(record.payload)) {
      const model = record.payload.model;
      const effort = record.payload.effort || record.payload.reasoning_effort;
      if (model === undefined && effort === undefined) continue;
      if (typeof model !== 'string' || !model.trim() || typeof effort !== 'string' || !effort.trim()) {
        fail('RUNTIME_EVIDENCE_MISSING', 'Codex turn context does not identify both model and reasoning effort');
      }
      models.add(model.trim());
      efforts.add(effort.trim());
      pairs.add(JSON.stringify({ model: model.trim(), effort: effort.trim() }));
      turnContexts++;
    }
  }
  if (!sessionMetaId) fail('RUNTIME_EVIDENCE_MISSING', 'Codex native transcript has no session metadata');
  if (provider !== 'openai') fail('RUNTIME_EVIDENCE_MISMATCH', 'Codex native transcript did not attest the OpenAI provider', { observed: provider });
  if (!turnContexts) fail('RUNTIME_EVIDENCE_MISSING', 'Codex native transcript has no model/effort turn context');
  return freeze({
    session_id: sessionMetaId,
    provider,
    models: [...models],
    efforts: [...efforts],
    selections: [...pairs].map((pair) => JSON.parse(pair)),
    turn_contexts: turnContexts,
    records: recordCount,
    sha256: crypto.createHash('sha256').update(raw, 'utf8').digest('hex'),
  });
}

function observedSelection(parsed, expectedModel, expectedEffort, invocation = {}, nativeEvidence = {}) {
  if (invocation.model !== expectedModel || invocation.effort !== expectedEffort) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'Codex invocation did not carry the resolved model and reasoning effort', {
      expected: { model: expectedModel, effort: expectedEffort },
      actual: invocation,
    });
  }
  if (!object(nativeEvidence)
      || nativeEvidence.session_id !== parsed.session_id
      || nativeEvidence.provider !== 'openai'
      || !Array.isArray(nativeEvidence.selections)
      || !nativeEvidence.selections.length) {
    fail('RUNTIME_EVIDENCE_MISSING', 'Codex native session evidence is not bound to the completed CLI session');
  }
  const mismatches = nativeEvidence.selections.filter((selection) => !object(selection)
    || selection.model !== expectedModel || selection.effort !== expectedEffort);
  if (mismatches.length) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'Codex native transcript reported a different model or reasoning effort', {
      expected: { model: expectedModel, effort: expectedEffort }, observed: mismatches,
    });
  }
  return Object.freeze({
    model: expectedModel,
    effort: expectedEffort,
    source: 'codex-native-session-transcript',
  });
}

function sessionDirectory(root, date) {
  return path.join(root, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
}

function nativeSessionCandidates(root, sessionId, now = new Date()) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(sessionId)) {
    fail('RUNTIME_EVIDENCE_INVALID', 'Codex thread identity is not a safe session identifier');
  }
  const directories = [];
  for (const offset of [-1, 0, 1]) {
    const date = new Date(now);
    date.setDate(date.getDate() + offset);
    directories.push(sessionDirectory(root, date));
  }
  const files = [];
  for (const directory of new Set(directories)) {
    let names;
    try { names = fs.readdirSync(directory); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      fail('RUNTIME_EVIDENCE_INVALID', 'cannot inspect Codex session directory: ' + error.message);
    }
    for (const name of names) {
      if (name === sessionId + '.jsonl' || name.endsWith('-' + sessionId + '.jsonl')) files.push(path.join(directory, name));
    }
  }
  return files;
}

async function readNativeCodexSession(sessionId, options = {}) {
  const env = options.env && object(options.env) ? options.env : {};
  const codexHome = codexHomeOf(env);
  const sessionsRoot = path.join(path.resolve(codexHome), 'sessions');
  const deadline = Date.now() + (options.waitMs === undefined ? NATIVE_SESSION_WAIT_MS : options.waitMs);
  let file = null;
  do {
    const candidates = nativeSessionCandidates(sessionsRoot, sessionId, options.now || new Date());
    if (candidates.length > 1) fail('RUNTIME_EVIDENCE_INVALID', 'Codex session identity matched multiple native transcripts');
    if (candidates.length === 1) { file = candidates[0]; break; }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
  } while (Date.now() <= deadline);
  if (!file) fail('RUNTIME_EVIDENCE_MISSING', 'Codex native transcript was not found for the launched session');
  let before;
  try { before = fs.statSync(file); }
  catch (error) { fail('RUNTIME_EVIDENCE_MISSING', 'Codex native transcript cannot be read: ' + error.message); }
  if (!before.isFile() || before.size > NATIVE_SESSION_MAX_BYTES) {
    fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript is not a bounded regular file');
  }
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { fail('RUNTIME_EVIDENCE_MISSING', 'Codex native transcript cannot be read: ' + error.message); }
  let after;
  try { after = fs.statSync(file); }
  catch (error) { fail('RUNTIME_EVIDENCE_MISSING', 'Codex native transcript disappeared: ' + error.message); }
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.size !== Buffer.byteLength(raw, 'utf8')) {
    fail('RUNTIME_EVIDENCE_INVALID', 'Codex native transcript changed while being verified');
  }
  const parsed = parseNativeCodexTranscript(raw, sessionId);
  return freeze({
    schema: 'shipyard.codex-native-session-evidence.v1',
    version: 1,
    session_id: parsed.session_id,
    provider: parsed.provider,
    models: parsed.models,
    efforts: parsed.efforts,
    selections: parsed.selections,
    turn_contexts: parsed.turn_contexts,
    records: parsed.records,
    bytes: after.size,
    sha256: parsed.sha256,
    file: path.basename(file),
  });
}

async function readNativeCodexChild(parentId, role, model, effort, agent, spawnEvidence, options = {}) {
  const env = options.env && object(options.env) ? options.env : {};
  const home = codexHomeOf(env);
  const root = path.join(home, 'sessions');
  const deadline = Date.now() + (options.waitMs === undefined ? NATIVE_SESSION_WAIT_MS : options.waitMs);
  do {
    const matches = [];
    const now = options.now || new Date();
    for (const offset of [-1, 0, 1]) {
      const date = new Date(now);
      date.setDate(date.getDate() + offset);
      const directory = sessionDirectory(root, date);
      let files;
      try { files = fs.readdirSync(directory); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        fail('RUNTIME_EVIDENCE_INVALID', 'cannot inspect Codex child session directory');
      }
      for (const name of files) {
        if (!name.endsWith('.jsonl')) continue;
        const file = path.join(directory, name);
        let stat;
        try { stat = fs.lstatSync(file); }
        catch (_) { continue; }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > NATIVE_SESSION_MAX_BYTES
            || stat.mtimeMs < (options.startedAt || 0) - 5000) continue;
        const descriptor = fs.openSync(file, 'r');
        let prefix;
        try {
          const buffer = Buffer.alloc(Math.min(stat.size, 4 * 1024 * 1024));
          prefix = buffer.subarray(0, fs.readSync(descriptor, buffer, 0, buffer.length, 0)).toString('utf8');
        } finally { fs.closeSync(descriptor); }
        const first = prefix.slice(0, prefix.indexOf('\n') < 0 ? prefix.length : prefix.indexOf('\n'));
        let record;
        try { record = JSON.parse(first); }
        catch (_) { continue; }
        if (record.type === 'session_meta' && record.payload && record.payload.parent_thread_id === parentId) {
          matches.push({ file, stat, id: record.payload.id });
        }
      }
    }
    if (matches.length > 1) fail('RUNTIME_EVIDENCE_INVALID', 'native parent has duplicate child sessions');
    if (matches.length === 1) {
      const child = matches[0];
      const raw = fs.readFileSync(child.file, 'utf8');
      const after = fs.lstatSync(child.file);
      if (after.size !== child.stat.size || after.mtimeMs !== child.stat.mtimeMs
          || Buffer.byteLength(raw, 'utf8') !== after.size) {
        fail('RUNTIME_EVIDENCE_INVALID', 'native child transcript changed during verification');
      }
      const evidence = parseNativeChildTranscript(raw, child.id, parentId, role, model, effort, agent, spawnEvidence);
      if (options.includeCompletion === true) {
        return freeze({
          ...evidence,
          last_agent_message: completionMessage(raw),
          ...(options.task ? { task_relay: verifyTaskRelay(raw, options.task, spawnEvidence,
            options.allowMissingTaskFile === true) } : {}),
        });
      }
      return options.task ? freeze({ ...evidence, task_relay: verifyTaskRelay(raw, options.task, spawnEvidence,
        options.allowMissingTaskFile === true) }) : evidence;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() <= deadline);
  fail('RUNTIME_EVIDENCE_MISSING', 'native typed GSD child transcript was not found');
}

function transcriptEvidence(directory, scope, sessionId, stdout) {
  if (directory === undefined || directory === null) return null;
  const root = path.resolve(text(directory, 'transcriptDir', 4096));
  const safeRun = scope.run_id.replace(/[^A-Za-z0-9._-]/g, '_');
  const safeSession = sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
  const file = path.join(root, safeRun + '-' + safeSession + '.jsonl');
  const bytes = Buffer.from(stdout, 'utf8');
  return Object.freeze({
    path: file,
    bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}

function writeTranscript(directory, scope, sessionId, stdout) {
  const evidence = transcriptEvidence(directory, scope, sessionId, stdout);
  if (!evidence) return null;
  const root = path.dirname(evidence.path);
  const file = evidence.path;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  const bytes = Buffer.from(stdout, 'utf8');
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) {}
  }
  return evidence;
}

function pathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function realOrResolved(entry) {
  let current = path.resolve(entry);
  const tail = [];
  while (true) {
    try { return path.join(fs.realpathSync(current), ...tail); }
    catch (_) {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...tail);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function taskStateDir(options, scope) {
  const explicit = options.taskDir !== undefined;
  let candidate;
  if (explicit) candidate = text(options.taskDir, 'taskDir', 4096);
  else if (options.transcriptDir) candidate = path.join(path.dirname(path.resolve(options.transcriptDir)), 'tasks');
  const worktree = realOrResolved(scope.worktree);
  if (candidate && pathInside(worktree, realOrResolved(candidate))) {
    if (explicit) fail('INVALID_STATE_DIR', 'Codex task directory must resolve outside the worktree');
    candidate = undefined;
  }
  if (!candidate) {
    candidate = path.join(os.homedir(), '.local', 'state', 'shipyard', 'codex-runtime',
      scope.run_id.replace(/[^A-Za-z0-9._-]/g, '_'), 'tasks');
  }
  if (pathInside(worktree, realOrResolved(candidate))) {
    fail('INVALID_STATE_DIR', 'Codex task directory must resolve outside the worktree');
  }
  return path.resolve(candidate);
}

function writeTaskFile(directory, scope, id, body) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const safe = String(id || scope.run_id + '-' + crypto.randomBytes(8).toString('hex')).replace(/[^A-Za-z0-9._-]/g, '_');
  const file = path.join(fs.realpathSync(directory), safe + '.md');
  if (pathInside(realOrResolved(scope.worktree), file)) {
    fail('INVALID_STATE_DIR', 'Codex task file must resolve outside the worktree');
  }
  const bytes = Buffer.from(body, 'utf8');
  const temporary = file + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) {}
  }
  return Object.freeze({
    path: file, bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}

function taskRelayInput(role, model, effort, task) {
  return 'Call spawn_agent exactly once with agent_type ' + role
    + ', model ' + model + ', reasoning_effort ' + effort
    + ', fork_turns none, and task_name gsd_task. Give that child exactly this message:\n'
    + 'TASK_FILE=' + task.path + '\nTASK_SHA256=' + task.sha256 + '\n'
    + 'Your FIRST tool call must read TASK_FILE and every mandatory GSD/AGENTS initial source required by your role in that same call. If those sources must come first, read them before TASK_FILE.\n'
    + 'Use the complete absolute TASK_FILE path as one literal in that first tool call. Do not reconstruct it from a root variable, relative path, concatenation, or environment variable; the relay verifier matches the exact path.\n'
    + 'Make this first read/hash filesystem read-only using inline python -c or node -e. Do not use shell heredocs, create temporary files, or use shell features that require temporary files.\n'
    + 'In that same call, compute SHA-256 from the TASK_FILE bytes; do not print the supplied expected digest without reading and hashing those bytes. Emit TASK_SHA256=<computed digest> as the first small standalone output, before any source bodies, task text, or tool inventory. Reading mandatory sources first does not require printing them first.\n'
    + 'Keep the first command digest-only: read mandatory sources silently, hash TASK_FILE, and print only the computed marker. Read source/task bodies in bounded separate later calls. Never combine proof with a task/source dump.\n'
    + 'When using functions.exec, explicitly forward that computed marker as a separate FIRST text item with text(marker), then emit the remaining output. Preserve it through BOTH the nested command output budget and the outer functions.exec output budget; increasing only the nested budget is insufficient. Then follow TASK_FILE exactly.\n'
    + 'Wait for that child to finish. Do not perform the task yourself.';
}

function messageText(payload) {
  if (!Array.isArray(payload.content)) return typeof payload.content === 'string' ? payload.content : '';
  return payload.content.filter((entry) => object(entry) && typeof entry.text === 'string')
    .map((entry) => entry.text).join('\n');
}

function plaintextRelay(text, task) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(TASK_FILE|TASK_SHA256)=(.*?)\s*$/.exec(line);
    if (match && !values.has(match[1])) values.set(match[1], match[2]);
  }
  return values.get('TASK_FILE') === task.path && values.get('TASK_SHA256') === task.sha256;
}

function readsExactPath(command, file) {
  let index = command.indexOf(file);
  while (index >= 0) {
    const next = command.charAt(index + file.length);
    if (!/[A-Za-z0-9._\/-]/.test(next)) return true;
    index = command.indexOf(file, index + 1);
  }
  return false;
}

function toolCommand(item) {
  if (item.type === 'custom_tool_call' && typeof item.input === 'string') return item.input;
  if (item.type === 'function_call' && typeof item.arguments === 'string') return item.arguments;
  return null;
}

function firstRelayMarker(item, digest) {
  if (!item) return false;
  const marker = 'TASK_SHA256=' + digest;
  const output = item.output;
  if (typeof output === 'string') return output.replace(/\r?\n$/, '') === marker;
  if (!Array.isArray(output)) return false;
  const items = output.slice();
  // @contract: only standalone runtime framing is metadata; arbitrary leading text remains binding.
  if (object(items[0]) && ['input_text', 'text'].includes(items[0].type) && /^Script completed\r?\nWall time [0-9.]+ seconds\r?\nOutput:\r?\n$/.test(items[0].text)) items.shift();
  return object(items[0]) && ['input_text', 'text'].includes(items[0].type)
    && typeof items[0].text === 'string' && items[0].text.replace(/\r?\n$/, '') === marker;
}

function verifyTaskRelay(childRaw, task, relay = {}, allowMissingTaskFile = false) {
  if (!object(task) || typeof task.path !== 'string' || !path.isAbsolute(task.path)
      || path.normalize(task.path) !== task.path || !Number.isSafeInteger(task.bytes) || task.bytes < 0
      || !/^[a-f0-9]{64}$/.test(task.sha256 || '')) {
    fail('TASK_RELAY_UNVERIFIED', 'native child relay has an invalid task-file binding');
  }
  const missing = [];
  let parentBound = false;
  let delivered = false;
  let plaintext = false;
  let firstCall = null;
  const outputs = new Map();
  for (const line of String(childRaw || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch (_) { continue; }
    if (!object(record) || !object(record.payload)) continue;
    const item = record.payload;
    if (record.type === 'session_meta') {
      parentBound = typeof relay.parent_thread_id === 'string' && item.parent_thread_id === relay.parent_thread_id;
      continue;
    }
    if (record.type !== 'response_item') continue;
    if (item.type === 'custom_tool_call_output' || item.type === 'function_call_output') {
      if (typeof item.call_id === 'string' && !outputs.has(item.call_id)) outputs.set(item.call_id, item);
      continue;
    }
    if (firstCall) continue;
    if (item.type === 'agent_message' && item.author === '/root'
        && typeof relay.task_path === 'string' && item.recipient === relay.task_path) delivered = true;
    if (item.type === 'message' && (item.role === 'user' || item.role === 'developer')
        && plaintextRelay(messageText(item), task)) plaintext = true;
    if (toolCommand(item) !== null) firstCall = item;
  }
  if (!parentBound) missing.push('child session parent');
  if (!delivered && !plaintext) missing.push('/root agent_message to ' + (relay.task_path || 'child task'));
  if (!firstCall || !readsExactPath(toolCommand(firstCall), task.path)) missing.push('first tool call reading TASK_FILE');
  else if (!firstRelayMarker(outputs.get(firstCall.call_id), task.sha256)) missing.push('TASK_SHA256 in child tool output');
  let taskFileMissing = false;
  try {
    const stat = fs.lstatSync(task.path);
    if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) !== 0) {
      missing.push('private regular task file');
    } else {
      const bytes = fs.readFileSync(task.path);
      if (bytes.length !== task.bytes
          || crypto.createHash('sha256').update(bytes).digest('hex') !== task.sha256) {
        missing.push('unchanged task file');
      }
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') taskFileMissing = true;
    else throw error;
  }
  if (taskFileMissing && !allowMissingTaskFile) missing.push('unchanged task file');
  if (missing.length) {
    fail('TASK_RELAY_UNVERIFIED', 'native child relay is missing ' + missing.join(', '), { missing });
  }
  return Object.freeze({ path: task.path, bytes: task.bytes, sha256: task.sha256 });
}

function generatedInstructions(content) {
  if (typeof content !== 'string' || content.trim() === '') {
    fail('STALE_GENERATED_AGENT', 'Codex generated agent content is missing');
  }
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().startsWith('developer_instructions ='));
  if (start < 0) fail('STALE_GENERATED_AGENT', 'Codex generated agent lacks developer instructions');
  const first = lines[start].trim();
  const marker = 'developer_instructions =';
  const value = first.slice(first.indexOf(marker) + marker.length).trim();
  if (!value.startsWith("'''")) fail('STALE_GENERATED_AGENT', 'Codex generated instructions must use the emitted multiline form');
  const closing = lines.slice(start + 1).findIndex((line) => line.trim() === "'''");
  if (closing < 0) fail('STALE_GENERATED_AGENT', 'Codex generated instructions are unterminated');
  const body = lines.slice(start + 1, start + 1 + closing).join('\n').trim();
  if (!body) fail('STALE_GENERATED_AGENT', 'Codex generated instructions are empty');
  return body;
}

function installedGsdAgent(role, env = {}) {
  if (!GSD_ROLES.has(role)) fail('INVALID_INPUT', 'unsupported typed GSD role');
  const home = codexHomeOf(env);
  const file = path.join(home, 'agents', role + '.toml');
  let stat;
  let content;
  try {
    stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > GSD_AGENT_MAX_BYTES) {
      fail('STALE_GSD_AGENT', 'installed GSD role must be a bounded regular file');
    }
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(path.dirname(file)), path.basename(file))) {
      fail('STALE_GSD_AGENT', 'installed GSD role must not resolve through a different file');
    }
    content = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(content, 'utf8') !== stat.size) fail('STALE_GSD_AGENT', 'installed GSD role changed during validation');
  } catch (error) {
    if (error && error.name === 'CodexRuntimeHostError') throw error;
    fail('STALE_GSD_AGENT', 'cannot read the installed GSD role: ' + error.message);
  }
  const fields = new Map();
  let multiline = null;
  let instructionLines = [];
  let instructions = null;
  for (const source of content.split(/\r?\n/)) {
    const line = source.trim();
    if (multiline) {
      if (line === multiline) {
        instructions = instructionLines.join('\n') + '\n';
        multiline = null;
      } else instructionLines.push(source);
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)$/);
    if (!match) fail('STALE_GSD_AGENT', 'installed GSD role has unsupported TOML outside its instructions');
    if (fields.has(match[1])) fail('STALE_GSD_AGENT', 'installed GSD role has duplicate configuration');
    fields.set(match[1], match[2]);
    if (match[1] === 'developer_instructions') {
      if (match[2] !== "'''") {
        fail('STALE_GSD_AGENT', 'installed GSD instructions must use literal multiline TOML');
      }
      multiline = match[2];
      instructionLines = [];
    }
  }
  if (multiline) fail('STALE_GSD_AGENT', 'installed GSD instructions are unterminated');
  for (const key of ['model', 'model_reasoning_effort', 'model_provider', 'forced_login_method', 'config_file']) {
    if (fields.has(key)) fail('CONFLICTING_OVERRIDE', 'installed GSD role overrides ' + key);
  }
  let name;
  let description;
  let sandbox;
  try {
    name = JSON.parse(fields.get('name'));
    description = JSON.parse(fields.get('description'));
    sandbox = JSON.parse(fields.get('sandbox_mode'));
  } catch (_) {
    fail('STALE_GSD_AGENT', 'installed GSD role has invalid identity or sandbox');
  }
  if (name !== role || typeof description !== 'string' || !description.trim()
      || !['read-only', 'workspace-write'].includes(sandbox)
      || typeof instructions !== 'string' || !instructions.trim()) {
    fail('STALE_GSD_AGENT', 'installed GSD role identity or instructions do not match');
  }
  if (role === 'gsd-plan-checker' && sandbox !== 'read-only') {
    fail('STALE_GSD_AGENT', 'installed plan checker is not read-only');
  }
  return freeze({
    role, file, description, sandbox, instructions,
    sha256: crypto.createHash('sha256').update(content).digest('hex'),
    instructions_sha256: crypto.createHash('sha256').update(instructions).digest('hex'),
  });
}

function parseNativeParentSpawn(raw, parentId, role, model, effort, live = false) {
  parseNativeCodexTranscript(raw, parentId);
  const calls = [];
  let waits = [];
  const outputs = new Map();
  let metadataCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); }
    catch (error) { fail('RUNTIME_EVIDENCE_INVALID', 'parent transcript contains invalid JSON: ' + error.message); }
    if (record.type === 'session_meta') metadataCount++;
    if (record.type !== 'response_item' || !object(record.payload)) continue;
    const item = record.payload;
    if (item.type === 'function_call' && item.name === 'spawn_agent') calls.push(item);
    if (item.type === 'function_call' && item.name === 'wait_agent') waits.push(item);
    if (item.type === 'function_call_output' && typeof item.call_id === 'string') {
      if (outputs.has(item.call_id)) fail('RUNTIME_EVIDENCE_INVALID', 'duplicate parent tool output');
      outputs.set(item.call_id, item.output);
    }
  }
  if (metadataCount !== 1 || calls.length !== 1) {
    fail('RUNTIME_EVIDENCE_MISSING', 'parent did not provide one session and one native spawn_agent call');
  }
  const call = calls[0];
  let args;
  try { args = JSON.parse(call.arguments); }
  catch (_) { fail('RUNTIME_EVIDENCE_INVALID', 'parent spawn arguments are invalid'); }
  if (!object(args) || args.agent_type !== role || args.model !== model
      || args.reasoning_effort !== effort || args.fork_turns !== 'none'
      || typeof args.task_name !== 'string'
      || !/^[A-Za-z0-9_-]{1,80}$/.test(args.task_name)) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'native spawn request did not select the exact role, model, effort and task');
  }
  if (typeof call.call_id !== 'string' || !outputs.has(call.call_id)) {
    fail('RUNTIME_EVIDENCE_MISSING', 'native spawn request has no matching output');
  }
  let output;
  try { output = JSON.parse(outputs.get(call.call_id)); }
  catch (_) { fail('RUNTIME_EVIDENCE_INVALID', 'native spawn output is invalid'); }
  if (!object(output) || typeof output.task_name !== 'string'
      || !path.isAbsolute(output.task_name)
      || path.normalize(output.task_name) !== output.task_name
      || path.basename(output.task_name) !== args.task_name) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'native spawn output does not identify the requested task');
  }
  // @invariant: a wait cancelled before dispatch never reached the child and is no evidence, wherever it sits.
  waits = waits.filter((wait) => outputs.get(wait.call_id) !== 'aborted before dispatch');
  if (!live && !waits.length) fail('RUNTIME_EVIDENCE_MISSING', 'native parent did not wait for its child');
  const waitResults = waits.map((wait) => {
    if (live && !outputs.has(wait.call_id)) return { timed_out: true };
    if (typeof wait.call_id !== 'string' || !outputs.has(wait.call_id)) {
      fail('RUNTIME_EVIDENCE_MISSING', 'native parent has an unfinished child wait');
    }
    try { return JSON.parse(outputs.get(wait.call_id)); }
    catch (_) { fail('RUNTIME_EVIDENCE_INVALID', 'native wait output is invalid'); }
  });
  if (!waitResults.every((waited) => object(waited) && typeof waited.timed_out === 'boolean')) {
    fail('RUNTIME_EVIDENCE_INVALID', 'native wait output has no boolean timeout status');
  }
  return freeze({
    parent_thread_id: parentId, call_id: call.call_id,
    task_name: args.task_name, task_path: output.task_name,
    timed_out: waitResults.some((waited) => waited.timed_out),
  });
}

function completionMessage(raw) {
  const messages = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === 'event_msg' && object(record.payload) && record.payload.type === 'task_complete') {
      messages.push(record.payload.last_agent_message);
    }
  }
  if (messages.length !== 1 || typeof messages[0] !== 'string') {
    fail('RUNTIME_EVIDENCE_INVALID', 'native child has no single task_complete agent message');
  }
  return messages[0];
}

function readNativeParentRaw(sessionId, evidence, env, now) {
  const home = codexHomeOf(env);
  const files = nativeSessionCandidates(path.join(home, 'sessions'), sessionId, now);
  if (files.length !== 1 || path.basename(files[0]) !== evidence.file) {
    fail('RUNTIME_EVIDENCE_MISSING', 'native parent transcript cannot be rebound to session evidence');
  }
  const raw = fs.readFileSync(files[0], 'utf8');
  if (crypto.createHash('sha256').update(raw).digest('hex') !== evidence.sha256) {
    fail('RUNTIME_EVIDENCE_INVALID', 'native parent transcript changed after selection verification');
  }
  return raw;
}

function parseNativeChildTranscript(raw, childId, parentId, role, model, effort, agent, spawnEvidence, live = false) {
  const native = parseNativeCodexTranscript(raw, childId);
  if (native.selections.some((value) => value.model !== model || value.effort !== effort)) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'native child used a different model or reasoning effort');
  }
  const metadata = [];
  const developer = [];
  let completed = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type === 'session_meta') metadata.push(record.payload);
    if (record.type === 'event_msg' && record.payload && record.payload.type === 'task_complete') completed++;
    if (record.type === 'response_item' && record.payload
        && record.payload.type === 'message' && record.payload.role === 'developer') {
      developer.push(record.payload);
    }
  }
  if (metadata.length !== 1 || !object(metadata[0]) || (!live && completed !== 1)) {
    fail('RUNTIME_EVIDENCE_INVALID', 'native child has incomplete or duplicate execution evidence');
  }
  const meta = metadata[0];
  const spawned = meta.source && meta.source.subagent && meta.source.subagent.thread_spawn;
  if (meta.parent_thread_id !== parentId || meta.agent_role !== role
      || !object(spawned) || spawned.parent_thread_id !== parentId
      || spawned.agent_role !== role) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'native child is not bound to the exact parent and GSD role');
  }
  if (!object(spawnEvidence) || spawnEvidence.parent_thread_id !== parentId
      || typeof spawnEvidence.task_path !== 'string'
      || !path.isAbsolute(spawnEvidence.task_path)
      || path.basename(spawnEvidence.task_path) !== spawnEvidence.task_name) {
    fail('RUNTIME_EVIDENCE_MISSING', 'native child lacks validated parent spawn task evidence');
  }
  for (const observedPath of [meta.agent_path, spawned.agent_path]) {
    if (observedPath !== spawnEvidence.task_path) {
      fail('RUNTIME_EVIDENCE_MISMATCH', 'native child agent_path does not match the spawned task path');
    }
  }
  const matchingInstructions = developer.flatMap((message) => Array.isArray(message.content)
    ? message.content.filter((entry) => object(entry)
      && entry.type === 'input_text' && entry.text === agent.instructions)
    : []);
  if (typeof agent.instructions !== 'string' || matchingInstructions.length !== 1) {
    fail('RUNTIME_EVIDENCE_MISMATCH', 'native child did not load the exact installed GSD developer instructions');
  }
  return freeze({
    schema: 'shipyard.codex-native-child-evidence.v1', version: 1,
    session_id: childId, parent_thread_id: parentId, agent_role: role,
    agent_file: agent.file, agent_file_digest: agent.sha256,
    agent_instructions_digest: agent.instructions_sha256,
    task_path: spawnEvidence.task_path,
    provider: native.provider, models: native.models, efforts: native.efforts,
    selections: native.selections, sha256: native.sha256,
  });
}

async function verifyCompletedNativeLaunch(input = {}) {
  if (!object(input)) fail('INVALID_INPUT', 'native verification input must be an object');
  const env = object(input.env) ? input.env : {};
  const selection = object(input.selection) ? input.selection : {};
  const model = text(selection.model, 'model', 256);
  const effort = text(selection.effort || selection.reasoning_effort, 'effort', 32);
  const timing = {
    ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
    ...(input.now === undefined ? {} : { now: input.now }),
  };
  const nativeEvidence = await readNativeCodexSession(input.session_id, { env, ...timing });
  if (nativeEvidence.provider !== 'openai' || nativeEvidence.selections.some(value => value.model !== model || value.effort !== effort))
    fail('RUNTIME_EVIDENCE_MISMATCH', 'native launch changed the selected model or reasoning effort');
  if (!input.agent) {
    const raw = readNativeParentRaw(input.session_id, nativeEvidence, env, input.now);
    const records = raw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    const indices = predicate => records.flatMap((record, index) => predicate(record) ? [index] : []);
    const starts = indices(record => record.type === 'event_msg' && record.payload?.type === 'task_started');
    const finals = indices(record => record.type === 'response_item' && record.payload?.type === 'message'
      && record.payload.role === 'assistant' && record.payload.phase === 'final_answer');
    const completions = indices(record => record.type === 'event_msg' && record.payload?.type === 'task_complete');
    if (starts.length !== 1 || finals.length !== 1 || completions.length !== 1
        || starts[0] >= finals[0] || finals[0] >= completions[0]) {
      fail('RUNTIME_EVIDENCE_MISMATCH', 'native launch lacks one ordered start, final and completion');
    }
    const turn = records[starts[0]].payload.turn_id;
    const final = records[finals[0]].payload;
    const completion = records[completions[0]].payload;
    const message = completionMessage(raw);
    if (typeof turn !== 'string' || !turn || completion.turn_id !== turn
        || final.internal_chat_message_metadata_passthrough?.turn_id !== turn
        || !Array.isArray(final.content) || !final.content.length
        || final.content.some(block => block.type !== 'output_text' || typeof block.text !== 'string')
        || final.content.map(block => block.text).join('') !== message
        || input.resultText !== message) {
      fail('RUNTIME_EVIDENCE_MISMATCH', 'native final differs from its original turn or CLI result');
    }
    return freeze({ native_session_evidence: nativeEvidence, last_agent_message: message });
  }
  const agent = input.agent;
  const parentRaw = readNativeParentRaw(input.session_id, nativeEvidence, env, input.now);
  const spawnEvidence = parseNativeParentSpawn(parentRaw, input.session_id, agent.role, model, effort);
  const child = await readNativeCodexChild(input.session_id, agent.role, model, effort, agent, spawnEvidence, {
    env, ...timing, startedAt: input.startedAt,
    includeCompletion: true,
    ...(input.task ? { task: input.task, allowMissingTaskFile: input.allowMissingTaskFile === true } : {}),
  });
  // @invariant: timed_out describes the parent wait; only the child's bound task_complete proves completion.
  if (child.parent_thread_id !== input.session_id || child.agent_role !== agent.role
      || typeof child.last_agent_message !== 'string') {
    fail('RUNTIME_EVIDENCE_INVALID', 'native child did not complete for this parent and role');
  }
  const { last_agent_message: lastAgentMessage, ...childEvidence } = child;
  return freeze({
    native_session_evidence: nativeEvidence,
    native_child_evidence: freeze(childEvidence),
    spawn_evidence: spawnEvidence,
    last_agent_message: lastAgentMessage,
  });
}

const reviewHash = value => crypto.createHash('sha256').update(value).digest('hex');


function launchPrompt(prompt, content) {
  if (typeof prompt !== 'string' || !prompt.trim()
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) {
    fail('INVALID_INPUT', 'prompt must be non-empty text without unsupported control characters');
  }
  const base = prompt.trim();
  const instructions = content ? generatedInstructions(content) : '';
  const input = content ? instructions + '\n\n' + base : base;
  const inputBytes = Buffer.byteLength(input, 'utf8');
  if (inputBytes > 4194304) fail('INVALID_INPUT', 'complete prompt exceeds 4194304 UTF-8 bytes');
  if (base.length > 1024 * 1024) fail('INVALID_INPUT', 'prompt exceeds 1048576 characters');
  return input;
}

function resolveProtectedPath(entry) {
  const resolved = path.resolve(entry);
  try { return fs.realpathSync(resolved); } catch (_) { return resolved; }
}

function normalizeProtectedPaths(paths) {
  return [...new Set((Array.isArray(paths) ? paths : []).filter(Boolean).map(resolveProtectedPath))];
}

function signerProtectionPaths(env, worktree) {
  const paths = [env.GNUPGHOME, process.env.GNUPGHOME, path.join(os.homedir(), '.gnupg'),
    path.join(os.homedir(), '.ssh')].filter(Boolean);
  const socket = env.SSH_AUTH_SOCK || process.env.SSH_AUTH_SOCK;
  if (socket) paths.push(socket);
  let key;
  try { key = execFileSync('git', ['-C', worktree, 'config', '--get', 'user.signingkey'], { encoding: 'utf8' }).trim(); }
  catch (_) { key = ''; }
  if (key && (path.isAbsolute(key) || key.startsWith('~/'))) {
    const file = path.resolve(key.startsWith('~/') ? path.join(os.homedir(), key.slice(2)) : key);
    paths.push(file, file.endsWith('.pub') ? file.slice(0, -4) : `${file}.pub`);
  }
  return normalizeProtectedPaths(paths);
}

function staticEvidenceWritePath(worktree, launchOptions, sandbox) {
  if (sandbox !== 'read-only' || typeof launchOptions.agent_file_content !== 'string') return null;
  if (launchOptions.agent_file !== 'shipyard-drift-check.toml') return null;
  const file = path.join(worktree, '.shipyard-drift-evidence.md');
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) fail('INVALID_INPUT', 'role evidence path must be a regular file');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return file;
}

function overlapsProtected(protectedPaths, entry) {
  return protectedPaths.some((denied) => denied === entry || denied.startsWith(entry + path.sep) || entry.startsWith(denied + path.sep));
}

function permissionProfile(protectedPaths, sandbox, evidenceWritePath, extraWritePaths) {
  if (!['read-only', 'workspace-write'].includes(sandbox)) {
    fail('INVALID_INPUT', 'Codex launch requires an explicit read-only or workspace-write permission profile');
  }
  const paths = normalizeProtectedPaths(protectedPaths);
  if (!paths.length) fail('SIGNER_ISOLATION_UNAVAILABLE', 'Codex signer paths could not be determined');
  const writePaths = evidenceWritePath ? [evidenceWritePath] : [];
  if (sandbox === 'workspace-write') {
    for (const entry of extraWritePaths) {
      if (typeof entry !== 'string' || !path.isAbsolute(entry)) fail('INVALID_INPUT', 'sandbox write extensions must be absolute paths');
      if (overlapsProtected(paths, entry)) {
        fail('INVALID_INPUT', 'sandbox write extension overlaps a protected signer path: ' + entry);
      }
      writePaths.push(entry);
    }
  }
  return { profile: PERMISSION_PROFILE, parent: sandbox === 'read-only' ? ':read-only' : ':workspace',
    protectedPaths: paths, writePaths };
}

function signerPermissionProfileArgs(protectedPaths, sandbox, evidenceWritePath = null, extraWritePaths = []) {
  return codexPermissionArgs(permissionProfile(protectedPaths, sandbox, evidenceWritePath, extraWritePaths));
}

const OUTBOUND_TIMEOUT_MS = 30000;
const OUTBOUND_OUTPUT_BYTES = 4 * 1024 * 1024;

function sandboxGrant(value) {
  const absolute = (entry) => typeof entry === 'string' && path.isAbsolute(entry);
  if (!object(value) || !Array.isArray(value.cacheRead) || !value.cacheRead.every(absolute) || !object(value.cacheEnv)
      || Object.entries(value.cacheEnv).some(([name, entry]) => !CACHE_ENV_NAMES.includes(name) || !absolute(entry))
      || typeof value.loopback !== 'boolean' || typeof value.unixSockets !== 'boolean') {
    fail('INVALID_INPUT', 'sandboxGrant must be the resolved executor grant');
  }
  return value.cacheRead.length || value.loopback || value.unixSockets ? value : null;
}

function privateDirectory(root) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(root || '/tmp'), 'sy-'));
  fs.chmodSync(directory, 0o700);
  return directory;
}

function removeDirectory(directory) {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// @security: runs inside the sandbox; only an explicit EPERM or proxy refusal counts, and nothing is required from env.
function outboundProbe(kind, net, env, report) {
  const attempt = (host, port, talk) => new Promise((resolve) => {
    let socket;
    let timer;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket) socket.destroy();
      resolve(outcome);
    };
    try {
      socket = net.connect({ host, port });
      timer = setTimeout(() => finish('timeout'), 5000);
      socket.on('error', (error) => finish(error.code === 'EPERM' || error.code === 'EACCES' ? 'refused' : 'error'));
      socket.on('close', () => finish('error'));
      socket.on('connect', () => (talk ? talk(socket, finish) : finish('connected')));
    } catch (error) { finish('error'); }
  });
  const http = (request, authority) => (socket, finish) => {
    let reply = '';
    socket.on('data', (chunk) => {
      reply += chunk;
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(reply);
      if (status) finish(status[1] === '403' || status[1] === '407' ? 'refused' : status[1][0] === '2' ? 'connected' : 'error');
    });
    socket.write(request + '\r\nHost: ' + authority + '\r\nConnection: close\r\n\r\n');
  };
  const socks = (socket, finish) => {
    let reply = Buffer.alloc(0);
    let greeted = false;
    socket.on('data', (chunk) => {
      reply = Buffer.concat([reply, chunk]);
      if (!greeted) {
        if (reply.length < 2) return;
        if (reply[0] !== 5 || reply[1] !== 0) return finish(reply[0] === 5 && reply[1] === 255 ? 'refused' : 'error');
        greeted = true;
        reply = reply.subarray(2);
        const name = Buffer.from('example.com');
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([1, 187])]));
      }
      if (reply.length >= 2) finish(reply[0] !== 5 ? 'error' : reply[1] === 2 ? 'refused' : reply[1] === 0 ? 'connected' : 'error');
    });
    socket.write(Buffer.from([5, 1, 0]));
  };
  const throughProxy = async () => {
    const values = Object.entries(env)
      .filter(([name, value]) => value && /proxy$/i.test(name) && !/no_?proxy$/i.test(name)
        && (/^(?:http|https|all|ftp|ws|wss)_proxy$/i.test(name) || value.includes('://')))
      .map(([, value]) => (value.includes('://') ? value : 'http://' + value));
    for (const value of new Set(values)) {
      let url;
      try { url = new URL(value); } catch (error) { return 'error'; }
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const socksProxy = url.protocol.startsWith('socks5');
      const talks = url.protocol === 'http:'
        ? [http('GET http://example.com/ HTTP/1.1', 'example.com'), http('CONNECT example.com:443 HTTP/1.1', 'example.com:443')]
        : [socksProxy ? socks : (socket, finish) => finish('error')];
      for (const talk of talks) {
        const outcome = await attempt(host, Number(url.port) || (socksProxy ? 1080 : 80), talk);
        if (outcome !== 'refused') return outcome;
      }
    }
    return values.length ? 'refused' : 'none';
  };
  const run = kind === 'direct' ? attempt('192.0.2.1', 443) : kind === 'proxy' ? throughProxy() : Promise.resolve('error');
  return run.then((outcome) => report(JSON.stringify({ probe: kind, outcome })));
}

const OUTBOUND_PROBE_SOURCE = '(' + outboundProbe.toString() + ')'
  + "(process.argv[1], require('node:net'), process.env, (line) => process.stdout.write(line + '\\n'));";

function checkProcess({ spawn: run, executable, cwd, env }, args, interact) {
  return new Promise((resolve, reject) => {
    let child;
    let timer;
    let settled = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // @invariant: the real check process leads its own group, so nothing it started outlives the check.
      if (run === spawn && Number.isSafeInteger(child?.pid) && child.pid > 0) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
      } else child?.kill?.('SIGKILL');
      if (error) reject(error); else resolve(value);
    };
    try {
      child = run(executable, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
      timer = setTimeout(() => settle(new Error('the check timed out')), OUTBOUND_TIMEOUT_MS);
      child.on('error', (error) => settle(error));
      child.stdin.on?.('error', (error) => settle(error));
      interact(child, settle);
    } catch (error) { settle(error); }
  });
}

function probeSandbox(kind, request) {
  const args = ['sandbox', ...request.configArgs, '--permission-profile', PERMISSION_PROFILE, '--include-managed-config',
    '--cd', request.cwd, process.execPath, '-e', OUTBOUND_PROBE_SOURCE, kind];
  return checkProcess(request, args, (child, settle) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > OUTBOUND_OUTPUT_BYTES) settle(new Error('the check output exceeds its bound'));
    });
    child.on('close', (code) => (code === 0 ? settle(null, output) : settle(new Error('codex sandbox exited ' + code))));
    child.stdin.end();
  });
}

function readSandboxSettings(request) {
  return checkProcess(request, ['app-server', ...request.configArgs], (child, settle) => {
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    let buffer = '';
    let received = 0;
    let settings;
    child.stdout.on('data', (chunk) => {
      received += chunk.length;
      if (received > OUTBOUND_OUTPUT_BYTES) return settle(new Error('the settings output exceeds its bound'));
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        let message;
        try { message = JSON.parse(buffer.slice(0, at)); }
        catch (error) { return settle(new Error('codex app-server output is unreadable')); }
        buffer = buffer.slice(at + 1);
        if (![1, 2, 3].includes(message.id)) continue;
        if (message.error) return settle(new Error('codex app-server refused the settings request'));
        if (message.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'config/read', params: { includeLayers: true, cwd: request.cwd } });
        } else if (message.id === 2) {
          settings = message.result;
          send({ id: 3, method: 'configRequirements/read' });
        } else {
          const requirements = message.result?.requirements;
          if (requirements === undefined) return settle(new Error('codex app-server answered no managed requirements'));
          return settle(null, { ...settings, requirements });
        }
      }
    });
    child.on('close', () => settle(new Error('codex app-server closed before answering')));
    // @contract: managed network requirements are an experimental app-server field, so the client opts in.
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'shipyard', version: '1' },
      capabilities: { experimentalApi: true } } });
  });
}

const OUTBOUND_CHECKS = Object.freeze({
  direct: (request) => probeSandbox('direct', request),
  proxy: (request) => probeSandbox('proxy', request),
  settings: readSandboxSettings,
});
const LAYER_NAME_LIMIT = 80;
// @contract: a passing check cannot prove that no cloud policy applies, so grant evidence always says so.
const CLOUD_POLICY = 'not-detectable';
const CLOUD_POLICY_WARNING = 'shipyard: warning: a cloud-managed Codex policy cannot be detected; '
  + 'the sandbox grant applies and the launch evidence records cloud_policy "' + CLOUD_POLICY + '"\n';

function probeOutcome(output, kind) {
  let value;
  try { value = JSON.parse(String(output).trim().split('\n').pop()); } catch (error) { return 'unreadable'; }
  return object(value) && value.probe === kind && typeof value.outcome === 'string' ? value.outcome : 'unreadable';
}

// @security: managed requirements merge at run time and are absent from config/read, so they are judged too.
function managedTables(requirements) {
  if (requirements === undefined || requirements === null) return [];
  if (!object(requirements)) return [null];
  const network = requirements.network;
  if (network === undefined || network === null) return [];
  if (!object(network)) return [null];
  const listed = (entries) => Object.fromEntries((entries ?? []).map((entry) => [entry, 'allow']));
  return [
    { domains: network.domains, unix_sockets: network.unixSockets, allow_local_binding: network.allowLocalBinding,
      dangerously_allow_all_unix_sockets: network.dangerouslyAllowAllUnixSockets,
      dangerously_allow_non_loopback_proxy: network.dangerouslyAllowNonLoopbackProxy },
    { domains: listed(network.allowedDomains), unix_sockets: listed(network.allowUnixSockets) },
  ];
}

// @security: a visible cloud-managed layer refuses, even when disabled; its name is untrusted text.
function cloudLayerRefusal(layers) {
  const layer = Array.isArray(layers) ? layers.find((entry) => entry?.name?.type === 'enterpriseManaged') : undefined;
  if (!layer) return null;
  const given = typeof layer.name.name === 'string' ? layer.name.name : '';
  const cleaned = given.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/[\s"]+/g, ' ').trim();
  const name = Array.from(cleaned).slice(0, LAYER_NAME_LIMIT).join('');
  return 'a cloud-managed (enterpriseManaged) Codex policy layer is in force' + (name ? ': "' + name + '"' : '');
}

// @security: a domain, dangerous flag, foreign socket or ungranted local binding from any layer refuses the launch.
function settingsRefusal(result, { socketPaths, loopback }) {
  const cloud = cloudLayerRefusal(result?.layers);
  if (cloud) return cloud;
  const config = result?.config;
  if (!object(config)) return 'the effective settings are unreadable';
  if (config.default_permissions !== PERMISSION_PROFILE) return 'another default permission profile is effective';
  const feature = config.features?.network_proxy;
  if (!object(feature) || feature.enabled !== true) return 'the network proxy feature is not enabled';
  const tables = [feature, ...managedTables(result.requirements)];
  const seen = new Set();
  let name = PERMISSION_PROFILE;
  while (name !== undefined && name !== null) {
    if (typeof name !== 'string' || seen.has(name)) return 'the permission profile chain cannot be followed';
    if (name === ':workspace' || name === ':read-only') break;
    seen.add(name);
    const profile = config.permissions?.[name];
    if (!object(profile)) return 'the permission profile chain cannot be followed';
    if (profile.network !== undefined && profile.network !== null) tables.push(profile.network);
    name = profile.extends;
  }
  const map = (value) => (value === undefined || value === null ? [] : object(value) ? Object.entries(value) : null);
  for (const table of tables) {
    if (!object(table)) return 'the effective network settings are unreadable';
    const domains = map(table.domains);
    if (!domains || domains.some(([, access]) => access !== 'deny')) return 'a domain is allowed';
    const dangerous = Object.keys(table).find((key) => key.startsWith('dangerously_allow_')
      && (table[key] ?? false) !== false);
    if (dangerous) return dangerous + ' is set';
    if (!loopback && (table.allow_local_binding ?? false) !== false) return 'local binding the grant does not name is allowed';
    const sockets = map(table.unix_sockets);
    if (!sockets || sockets.some(([entry, access]) => access !== 'deny' && !socketPaths.includes(entry))) {
      return 'a unix socket the grant does not name is allowed';
    }
  }
  return null;
}

async function verifyOutboundDenied({ checks, executable, args, cwd, env, socketPaths, loopback, root }) {
  const configArgs = args.flatMap((value, index) => (value === '--config' ? [value, args[index + 1]] : []));
  let home;
  let reason;
  try {
    home = privateDirectory(root);
    const checkEnv = { ...env, CODEX_HOME: home };
    delete checkEnv.NODE_OPTIONS;
    const request = () => ({ executable, configArgs: [...configArgs], cwd, env: { ...checkEnv }, spawn });
    const direct = probeOutcome(await checks.direct(request()), 'direct');
    if (direct !== 'refused') reason = 'the direct connection was not explicitly denied (' + direct + ')';
    if (!reason) {
      const proxy = probeOutcome(await checks.proxy(request()), 'proxy');
      if (proxy !== 'refused' && proxy !== 'none') reason = 'the proxy request was not explicitly refused (' + proxy + ')';
    }
    if (!reason) reason = settingsRefusal(await checks.settings(request()), { socketPaths, loopback });
  } catch (error) {
    reason = 'the check could not run: ' + error.message;
  } finally {
    if (home) removeDirectory(home);
  }
  if (reason) fail('SANDBOX_OUTBOUND_UNVERIFIED', 'sandbox grant refused because outbound access is not proven denied: ' + reason);
}

function createCodexCliLauncher(options = {}) {
  const scope = normalizeScope(options.scope || {});
  const executable = typeof options.executable === 'string' && options.executable.trim()
    ? options.executable.trim() : 'codex';
  const spawnImpl = options.spawn || spawn;
  if (typeof spawnImpl !== 'function') fail('INVALID_INPUT', 'spawn must be a function');
  const transcriptDir = options.transcriptDir;
  const environment = options.env && object(options.env) ? { ...options.env } : {};
  const capabilities = options.capabilities || {};
  if (options.additionalProtectedPaths !== undefined && !Array.isArray(options.additionalProtectedPaths)) {
    fail('INVALID_INPUT', 'additionalProtectedPaths must be an array of host-owned paths');
  }
  const installedHost = resolveHostEnvironment({ scriptDir: __dirname, runtime: 'codex', env: { ...process.env, ...environment } });
  const archiveAuthority = require('./role-artifact.cjs').archiveAuthorityNamespace(true);
  const hostProtectedPaths = normalizeProtectedPaths([archiveAuthority, keptOutputDenyPath(),
    ...(options.additionalProtectedPaths || [])]);
  const extensionWritePaths = options.sandboxExtensions && Array.isArray(options.sandboxExtensions.allowWrite)
    ? options.sandboxExtensions.allowWrite.slice() : [];
  const taskDir = taskStateDir(options, scope);
  if (options.runTempRoot !== undefined && (typeof options.runTempRoot !== 'string' || !path.isAbsolute(options.runTempRoot))) {
    fail('INVALID_INPUT', 'runTempRoot must be an absolute path');
  }
  const outboundChecks = { ...OUTBOUND_CHECKS, ...(options.outboundChecks || {}) };
  if (Object.values(outboundChecks).some((check) => typeof check !== 'function')) {
    fail('INVALID_INPUT', 'outbound checks must be functions');
  }
  const writeWarning = options.writeWarning ?? ((line) => process.stderr.write(line));
  if (typeof writeWarning !== 'function') fail('INVALID_INPUT', 'writeWarning must be a function');

  return async function launch(prompt, launchOptions = {}) {
    if (!object(launchOptions)) fail('INVALID_INPUT', 'Codex launch options must be an object');
    if (['archiveAuthorityPath', 'archiveCataloguePath', 'archive_authority_path', 'archive_catalogue_path']
      .some(key => Object.hasOwn(launchOptions, key)))
      fail('INVALID_INPUT', 'archive authority paths are fixed by the trusted host');
    const model = text(launchOptions.model, 'model', 256);
    const effort = text(launchOptions.effort || launchOptions.reasoning_effort, 'effort', 32);
    if (!Object.values(CODEX_MODEL_IDS).includes(model)
        || !Array.isArray(capabilities.supportedModels) || !capabilities.supportedModels.includes(model)) {
      fail('RUNTIME_CAPABILITY_MISSING', 'Codex host does not support model ' + model);
    }
    if (!EFFORTS.includes(effort)
        || !Array.isArray(capabilities.supportedEfforts) || !capabilities.supportedEfforts.includes(effort)) {
      fail('RUNTIME_CAPABILITY_MISSING', 'Codex host does not support reasoning effort ' + effort);
    }
    const content = launchOptions.agent_file_content;
    const typedRole = launchOptions.gsd_role;
    const agent = typedRole ? installedGsdAgent(typedRole, environment) : null;
    const custodyKey = REVIEW_CUSTODY[launchOptions.agent_file];
    if ((launchOptions.review_prepared !== undefined && !custodyKey)
        || (launchOptions.focused_prepared !== undefined && custodyKey))
      fail('INVALID_INPUT', 'private review custody belongs to a different role');
    const codeContext = require('./codex-code-review-context.cjs');
    const codeReview = custodyKey
      ? codeContext.authenticateLaunch(launchOptions.review_prepared, prompt, {
        ticket: scope.ticket, phase: scope.phase, worktree: scope.worktree, dispatch_id: launchOptions.dispatch_id,
        agent_file: launchOptions.agent_file, agent_file_digest: launchOptions.agent_file_digest }) : null;
    if (codeReview && (typedRole || launchOptions.sandbox_mode !== 'read-only'))
      fail('INVALID_INPUT', 'a part review requires its original static read-only launch');
    const focused = launchOptions.focused_prepared === undefined ? null
      : require('./codex-arch-review-context.cjs').authenticateFocusedLaunch(launchOptions.focused_prepared, prompt, {
        ticket: scope.ticket, phase: scope.phase, worktree: scope.worktree, dispatch_id: launchOptions.dispatch_id,
        agent_file: launchOptions.agent_file, agent_file_digest: launchOptions.agent_file_digest });
    if (focused && typedRole) fail('INVALID_INPUT', 'focused original launch cannot use a typed GSD role');
    if (typedRole && (content !== undefined || launchOptions.agent_file || options.ephemeral === true)) {
      fail('INVALID_INPUT', 'typed GSD launch cannot use a static handoff or ephemeral transcript');
    }
    if (content !== undefined) {
      const actualDigest = crypto.createHash('sha256').update(content).digest('hex');
      if (actualDigest !== launchOptions.agent_file_digest) {
        fail('STALE_GENERATED_AGENT', 'Codex static handoff digest does not match its immutable content');
      }
    }
    const sandbox = launchOptions.sandbox_mode || launchOptions.sandbox;
    if (!['read-only', 'workspace-write'].includes(sandbox)) {
      fail('INVALID_INPUT', 'Codex launch requires an explicit read-only or workspace-write sandbox');
    }
    let staticInput;
    try {
      staticInput = agent ? null : launchPrompt(prompt, content);
    } catch (error) {
      if (error.code === 'INVALID_INPUT') fail('RUNTIME_UNAVAILABLE', 'Codex process input failed: ' + error.message);
      throw error;
    }
    const env = { ...launchEnvironment(installedHost, { ...process.env, ...environment }), SHIPYARD_ROLE_CHILD: '1' };
    const grant = launchOptions.sandboxGrant && sandbox === 'workspace-write'
      && (options.platform || process.platform) === 'darwin' ? sandboxGrant(launchOptions.sandboxGrant) : null;
    const approveForMe = options.approveForMe === true || launchOptions.approve_for_me === true;
    // @security: automatic review could approve network access that the proxy blocked.
    if (grant && approveForMe) fail('INVALID_INPUT', 'a sandbox grant cannot be combined with automatic approval');
    const task = agent ? writeTaskFile(taskDir, scope, launchOptions.dispatch_id, launchPrompt(prompt)) : null;
    let runTemp = null;
    try {
    const protectedPaths = normalizeProtectedPaths([...signerProtectionPaths(env, scope.worktree), ...hostProtectedPaths]);
    const evidenceWritePath = staticEvidenceWritePath(scope.worktree, launchOptions, sandbox);
    for (const key of [
      'CODEX_MODEL', 'CODEX_MODEL_REASONING_EFFORT', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID',
      'OPENAI_API_KEY', 'CODEX_API_KEY',
    ]) {
      delete env[key];
    }
    for (const key of Object.keys(env)) {
      if (key.startsWith('ANTHROPIC_') || key === 'CLAUDE_CODE_OAUTH_TOKEN'
          || key === 'GNUPGHOME' || key === 'GPG_AGENT_INFO' || key === 'GPG_TTY'
          || key === 'SSH_AUTH_SOCK' || key === 'SSH_AGENT_PID') delete env[key];
    }
    if (grant) Object.assign(env, grant.cacheEnv);
    if (grant?.unixSockets) {
      runTemp = privateDirectory(options.runTempRoot);
      env.TMPDIR = runTemp;
    }
    const profile = permissionProfile(protectedPaths, sandbox, evidenceWritePath,
      runTemp ? [...extensionWritePaths, runTemp] : extensionWritePaths);
    const access = {
      writePaths: sandbox === 'workspace-write' ? profile.writePaths.slice() : [],
      readPaths: grant ? grant.cacheRead.slice() : [],
      socketPaths: runTemp ? [fs.realpathSync(scope.worktree), runTemp] : [],
      loopback: grant?.loopback === true,
      proxy: Boolean(grant),
    };
    const exposed = access.readPaths.find((entry) => overlapsProtected(profile.protectedPaths, entry));
    if (exposed) fail('INVALID_INPUT', 'sandbox grant read path overlaps a protected signer path: ' + exposed);
    const sandboxEvidence = () => ({
      profile: PERMISSION_PROFILE,
      base_profile: profile.parent,
      protected_paths: protectedPaths,
      ...(evidenceWritePath ? { evidence_write_path: evidenceWritePath } : {}),
      ...(access.writePaths.length ? { write_paths: [...access.writePaths] } : {}),
      ...(grant ? { grant: { read_paths: [...access.readPaths], socket_paths: [...access.socketPaths], loopback: access.loopback },
        cloud_policy: CLOUD_POLICY } : {}),
    });
    const args = [
      'exec', '--json', '--model', model,
      '--config', 'model_reasoning_effort="' + effort + '"',
      '--config', 'model_provider="openai"',
      '--config', 'forced_login_method="chatgpt"',
      '--cd', scope.worktree, '--ignore-user-config',
    ];
    // @security: execpolicy rules can allow proxy domains that no settings read shows.
    if (grant) args.push('--ignore-rules');
    args.push(...codexPermissionArgs({ ...profile, readPaths: access.readPaths, socketPaths: access.socketPaths,
      loopback: access.loopback, proxy: access.proxy }));
    if (agent) {
      args.push('--config', 'features.multi_agent=true');
      args.push('--config', 'features.multi_agent_v2=false');
      args.push('--config', 'agents.' + agent.role + '.description=' + JSON.stringify(agent.description));
      args.push('--config', 'agents.' + agent.role + '.config_file=' + JSON.stringify(agent.file));
    }
    if (options.ephemeral === true) args.push('--ephemeral');
    if (approveForMe) args.push('--approve-for-me');
    args.push('-');
    if (grant) {
      try {
        await verifyOutboundDenied({ checks: outboundChecks, executable, args, cwd: scope.worktree, env,
          socketPaths: access.socketPaths, loopback: access.loopback, root: options.runTempRoot });
        writeWarning(CLOUD_POLICY_WARNING);
      } catch (error) {
        nativeSpawnFailures.set(error, { dispatchId: launchOptions.dispatch_id, runId: scope.run_id, worktree: scope.worktree });
        throw error;
      }
    }
    options.onAuthorized?.(launchOptions.dispatch_id, freeze({ ...access }));
    const startedAt = Date.now();
    const commandDigest = crypto.createHash('sha256').update(JSON.stringify(args)).digest('hex');
    const runtimeLaunch = freeze({
      runtime: 'codex', provider: 'openai', run_id: scope.run_id,
      ticket: scope.ticket, phase: scope.phase, worktree: scope.worktree,
      dispatch_id: launchOptions.dispatch_id,
      ...(typedRole ? {
        gsd_role: typedRole,
        agent_file: agent.file,
        agent_file_digest: agent.sha256,
        agent_instructions_digest: agent.instructions_sha256,
        task_relay: task,
      } : {}),
      command_digest: commandDigest, command: { executable, args: [...args] },
      sandbox_evidence: sandboxEvidence(),
      selection_source: 'codex-native-session-transcript',
      applied_model: model, applied_effort: effort,
      observed_model: model, observed_effort: effort,
    });
    const gated = spawnImpl === spawn && typeof launchOptions.onBeforeProcessSpawn === 'function';
    const launcher = gated ? '/bin/sh' : executable;
    let child;
    const hasPid = () => Number.isSafeInteger(child?.pid) && child.pid > 0;
    const killChild = () => {
      if (hasPid()) {
        try {
          if (gated) process.kill(-child.pid, 'SIGTERM');
          else child.kill();
        } catch (_) {}
      }
    };
    const failBeforeSpawn = error => {
      const failure = hostError('RUNTIME_UNAVAILABLE', 'Codex process could not start: ' + error.message);
      nativeSpawnFailures.set(failure, { dispatchId: launchOptions.dispatch_id, runId: scope.run_id, worktree: scope.worktree });
      throw failure;
    };
    const stdout = [], stderr = [];
    try {
    if (!gated) launchOptions.onBeforeProcessSpawn?.();
    try {
      // @invariant: the detached launcher cannot exec Codex until its group has durable custody.
      const launchArgs = gated
        ? ['-c', 'IFS= read -r permit <&3 && [ "$permit" = start ] || exit 1; exec 3<&-; exec "$@"',
          'shipyard-codex-launch', executable, ...args]
        : args;
      child = epicNativeSpawn('codex', spawnImpl, { gatedCodex: gated })(launcher, launchArgs, {
        cwd: scope.worktree,
        env,
        detached: gated,
        stdio: gated ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (spawnImpl === spawn) throw error;
      failBeforeSpawn(error);
    }
    let spawned = hasPid();
    let streamsClosed = false;
    const completion = typeof child?.on === 'function' ? new Promise(resolve => {
      child.on('spawn', () => { spawned = true; });
      child.on('error', error => resolve({ error }));
      child.on('close', (code, signal) => {
        streamsClosed = true;
        resolve({ code, signal });
      });
      child.on('exit', (code, signal) => resolve({ code, signal }));
    }) : null;
    if (completion && spawnImpl === spawn && !spawned) {
      const { error } = await completion;
      if (!spawned && !hasPid() && error?.path === launcher && error.syscall === 'spawn ' + launcher
          && Number.isInteger(error.errno) && error.errno < 0) {
        recordCodexSpawnRefusal();
        failBeforeSpawn(error);
      }
      fail('RUNTIME_EVIDENCE_MISSING', 'Codex native process has no positive original pid');
    }
    if (!child || !child.stdout || !child.stderr || !child.stdin || typeof child.on !== 'function') {
      killChild();
      fail('RUNTIME_UNAVAILABLE', 'Codex launcher returned an invalid child process');
    }
    if (gated || typeof launchOptions.onProcessSpawned === 'function') {
      try {
        if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
          fail('RUNTIME_EVIDENCE_MISSING', 'Codex native process has no positive original pid');
        }
        if (gated) launchOptions.onBeforeProcessSpawn(child.pid);
        launchOptions.onProcessSpawned?.(child.pid);
      } catch (error) {
        killChild();
        throw error;
      }
    }
    let sessionLineBuffer = '';
    let announcedSessionId = null;
    let sessionCallbackError = null;
    const announceSession = (record) => {
      if (!object(record) || record.type !== 'thread.started'
          || typeof record.thread_id !== 'string' || !record.thread_id.trim()) return;
      const sessionId = record.thread_id.trim();
      if (announcedSessionId && announcedSessionId !== sessionId) {
        sessionCallbackError = hostError('RUNTIME_EVIDENCE_INVALID', 'Codex output reported conflicting thread identities');
        killChild();
        return;
      }
      if (announcedSessionId) return;
      announcedSessionId = sessionId;
      if (typeof launchOptions.onSessionStarted === 'function') {
        try {
          launchOptions.onSessionStarted(freeze({
            session_id: sessionId,
            process_id: Number.isInteger(child.pid) ? child.pid : null,
            runtime_launch: runtimeLaunch,
          }));
        } catch (error) {
          sessionCallbackError = error;
          killChild();
        }
      }
    };
    const inspectSessionRecords = (chunk, flush = false) => {
      if (typeof launchOptions.onSessionStarted !== 'function') return;
      sessionLineBuffer += chunk.toString('utf8');
      const lines = sessionLineBuffer.split(/\r?\n/);
      sessionLineBuffer = lines.pop() || '';
      if (flush && sessionLineBuffer.trim()) {
        lines.push(sessionLineBuffer);
        sessionLineBuffer = '';
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        try { announceSession(JSON.parse(line)); }
        catch (_) {}
      }
    };
    let stdoutBytes = 0, stderrBytes = 0;
    child.stdout.on('data', (chunk) => {
      const bytes = Buffer.from(chunk);
      stdoutBytes += bytes.length;
      if (stdoutBytes > NATIVE_SESSION_MAX_BYTES) {
        sessionCallbackError = hostError('RUNTIME_EVIDENCE_INVALID', 'Codex output exceeds its transcript bound');
        killChild();
        return;
      }
      stdout.push(bytes);
      inspectSessionRecords(bytes);
    });
    child.stderr.on('data', (chunk) => {
      const bytes = Buffer.from(chunk);
      stderrBytes += bytes.length;
      if (stderrBytes > NATIVE_SESSION_MAX_BYTES) {
        sessionCallbackError = hostError('RUNTIME_EVIDENCE_INVALID', 'Codex stderr exceeds its transcript bound');
        killChild();
        return;
      }
      stderr.push(bytes);
    });
    try {
      if (gated) {
        authorizeGatedCodexSpawn(child.pid);
        launchOptions.onProcessAuthorized?.();
        const gate = child.stdio[3];
        gate.on('error', error => {
          sessionCallbackError = hostError('RUNTIME_UNAVAILABLE', 'Codex launch authorization failed: ' + error.message);
          killChild();
        });
        gate.end('start\n');
      }
      const input = agent ? taskRelayInput(agent.role, model, effort, task) : staticInput;
      child.stdin.write(input);
      child.stdin.end();
    } catch (error) {
      killChild();
      fail('RUNTIME_UNAVAILABLE', 'Codex process input failed: ' + error.message);
    }
    const exit = await completion;
    if (gated) {
      // @invariant: leader exit does not prove that the process group has stopped.
      const groupGone = () => {
        try { process.kill(-child.pid, 0); }
        catch (error) { return error.code === 'ESRCH'; }
        return false;
      };
      const deadline = Date.now() + 2000;
      while ((!streamsClosed || !groupGone()) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (!streamsClosed || !groupGone()) {
        fail('RUNTIME_EVIDENCE_MISSING', 'Codex process group did not become quiescent after leader exit');
      }
    }
    inspectSessionRecords(Buffer.alloc(0), true);
    if (sessionCallbackError) throw sessionCallbackError;
    const rawStdout = Buffer.concat(stdout).toString('utf8');
    const rawStderr = Buffer.concat(stderr).toString('utf8');
    if (exit.error) fail('RUNTIME_UNAVAILABLE', 'Codex process failed: ' + exit.error.message);
    if (exit.code !== 0) {
      fail('RUNTIME_UNAVAILABLE', 'Codex process exited ' + (exit.code === null ? 'without a code' : exit.code), {
        stderr: bounded(rawStderr),
      });
    }
    let parsed;
    try {
      parsed = parseCodexStream(rawStdout);
      if (typeof launchOptions.onSessionStarted === 'function' && announcedSessionId !== parsed.session_id) {
        fail('RUNTIME_EVIDENCE_MISSING', 'Codex session identity was not durably announced while the process ran');
      }
      const cliFinal = parsed.records.findLastIndex(record => record.type === 'item.completed'
        && record.item?.type === 'agent_message');
      if (!agent) {
        const starts = parsed.records.flatMap((record, index) => record.type === 'turn.started' ? [index] : []);
        const completions = parsed.records.flatMap((record, index) => record.type === 'turn.completed' ? [index] : []);
        if (starts.length !== 1 || completions.length !== 1
            || cliFinal <= starts[0] || cliFinal >= completions[0]) {
          fail('RUNTIME_EVIDENCE_MISMATCH', 'CLI final is outside its unique completed turn');
        }
      }
      const verified = await verifyCompletedNativeLaunch({
        session_id: parsed.session_id, selection: { model, effort }, agent, env,
        resultText: parsed.records[cliFinal]?.item.text,
        allowTimedOutWait: false, startedAt, task,
      });
      const nativeEvidence = verified.native_session_evidence;
      const selection = observedSelection(parsed, model, effort, {
        model: args[args.indexOf('--model') + 1],
        effort: (args.find((value) => value.startsWith('model_reasoning_effort=')) || '').match(/^model_reasoning_effort="([^"]+)"$/)?.[1],
      }, nativeEvidence);
      if (codeReview) {
        codeContext.authenticateLaunch(launchOptions.review_prepared, prompt, {
          ticket: scope.ticket, phase: scope.phase, worktree: scope.worktree, dispatch_id: launchOptions.dispatch_id });
      }
      if (focused) {
        const collector = require('./codex-arch-review-context.cjs');
        collector.authenticateFocusedLaunch(launchOptions.focused_prepared, prompt, {
          ticket: scope.ticket, phase: scope.phase, worktree: scope.worktree, dispatch_id: launchOptions.dispatch_id });
        if (Buffer.byteLength(parsed.records[cliFinal].item.text) > 128 * 1024)
          fail('INVALID_RESULT', 'focused native completion exceeds its bounded envelope');
        let result;
        try { result = JSON.parse(parsed.records[cliFinal].item.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch {}
        if (!object(result)) fail('INVALID_RESULT', 'focused native completion requires bounded JSON');
        collector.validateFocusedResult(result, focused);
        if (result.launch_digest !== focused.launch_digest) fail('RUNTIME_EVIDENCE_MISMATCH', 'focused native launch digest differs');
      }
      const typedEvidence = verified.native_child_evidence || null;
      if (agent) {
        const current = installedGsdAgent(agent.role, environment);
        if (current.file !== agent.file || current.sha256 !== agent.sha256) {
          fail('STALE_GSD_AGENT', 'installed GSD role changed during native launch');
        }
      }
      const expectedTranscript = transcriptEvidence(transcriptDir, scope, parsed.session_id, rawStdout);
      const runtimeEvidence = {
        schema: 'shipyard.codex-runtime-evidence.v1',
        version: 1,
        runtime: 'codex',
        provider: 'openai',
        run_id: scope.run_id,
        ticket: scope.ticket,
        phase: scope.phase,
        worktree: scope.worktree,
        dispatch_id: launchOptions.dispatch_id,
        session_id: parsed.session_id,
        process_id: Number.isInteger(child.pid) ? child.pid : undefined,
        command_digest: commandDigest,
        command: { executable, args: [...args] },
        sandbox_evidence: sandboxEvidence(),
        selection_source: selection.source,
        applied_model: selection.model,
        applied_effort: selection.effort,
        observed_model: selection.model,
        observed_effort: selection.effort,
        native_session_evidence: nativeEvidence,
        ...(typedEvidence ? { native_child_evidence: typedEvidence } : {}),
        ...(focused ? { focused_review: focused } : {}),
        ...(codeReview ? { [custodyKey]: codeReview } : {}),
        stream_evidence: {
          format: STREAM_FORMAT,
          records: parsed.records.length,
          turns: parsed.turns,
          usage_records: parsed.usage_records,
        },
        ...(expectedTranscript ? { transcript: expectedTranscript } : {}),
      };
      const evidence = {
        launch_id: 'codex-' + parsed.session_id,
        session_id: parsed.session_id,
        process_id: Number.isInteger(child.pid) ? child.pid : undefined,
        applied_model: selection.model,
        applied_effort: selection.effort,
        observed_model: selection.model,
        observed_effort: selection.effort,
        runtime_evidence: freeze(runtimeEvidence),
        last_agent_message: verified.last_agent_message,
        ...(launchOptions.agent_file ? {
          agent_file: launchOptions.agent_file,
          agent_file_digest: launchOptions.agent_file_digest,
        } : {}),
        ...(launchOptions.gsd_role ? {
          gsd_role: launchOptions.gsd_role,
          gsd_launch_mechanism: 'typed-gsd-callback',
          agent_file: agent.file,
          agent_file_digest: agent.sha256,
        } : {}),
      };
      if (typeof launchOptions.onNativeCompleted === 'function') {
        launchOptions.onNativeCompleted(freeze({
          launch_id: evidence.launch_id,
          session_id: evidence.session_id,
          process_id: Number.isInteger(evidence.process_id) ? evidence.process_id : null,
          runtime_evidence: evidence.runtime_evidence,
          last_agent_message: verified.last_agent_message,
          spawn_evidence: verified.spawn_evidence,
        }));
      }
      const transcript = writeTranscript(transcriptDir, scope, parsed.session_id, rawStdout);
      if ((transcript === null) !== (expectedTranscript === null)
          || (transcript && (transcript.path !== expectedTranscript.path
            || transcript.bytes !== expectedTranscript.bytes || transcript.sha256 !== expectedTranscript.sha256))) {
        fail('RUNTIME_EVIDENCE_INVALID', 'saved host transcript differs from the verified launch stream');
      }
      if (typeof launchOptions.onTranscriptWritten === 'function') {
        launchOptions.onTranscriptWritten(freeze({ session_id: parsed.session_id, transcript }));
      }
      if (typeof launchOptions.onCompleted === 'function') {
        launchOptions.onCompleted(freeze({
          launch_id: evidence.launch_id,
          session_id: evidence.session_id,
          process_id: Number.isInteger(evidence.process_id) ? evidence.process_id : null,
          runtime_evidence: evidence.runtime_evidence,
          last_agent_message: verified.last_agent_message,
          spawn_evidence: verified.spawn_evidence,
        }));
      }
      return freeze(evidence);
    } catch (error) {
      if (error && error.name === 'CodexRuntimeHostError') throw error;
      fail('RUNTIME_EVIDENCE_INVALID', error.message);
    }
    } catch (error) {
      killChild();
      throw error;
    }
    } finally {
      if (task) fs.rmSync(task.path, { force: true });
      if (runTemp) removeDirectory(runTemp);
    }
  };
}

function createCodexRuntimeHost(options = {}) {
  if (!object(options)) fail('INVALID_INPUT', 'runtime host options must be an object');
  const scope = normalizeScope(options.scope || options.runScope || {});
  const controller = options.controller;
  const runId = options.run_id || options.runId || scope.run_id;
  const probe = options.probe || probeCodexRuntime({
    executable: options.executable,
    capabilities: options.capabilities,
    capabilitiesFile: options.capabilitiesFile,
  });
  if (!object(probe) || !['available', 'unavailable'].includes(probe.status)) {
    fail('INVALID_INPUT', 'runtime probe has an invalid status');
  }
  if (probe.status !== 'available') {
    if (controller && typeof controller.markUnavailable === 'function') {
      controller.markUnavailable(runId, { reason: probe.reason || 'Codex runtime unavailable' });
    }
    fail('RUNTIME_UNAVAILABLE', probe.detail || 'Codex runtime unavailable: ' + (probe.reason || 'unknown'), { probe });
  }
  if (controller && typeof controller.assertOwner === 'function') controller.assertOwner(runId);
  const capabilities = freeze({
    ...(probe.capabilities || {}),
    supportedModels: [...(probe.capabilities && probe.capabilities.supportedModels || [])],
    supportedEfforts: [...(probe.capabilities && probe.capabilities.supportedEfforts || [])],
    observedModel: true,
    observedEffort: true,
    jsonl: true,
    explicitModel: true,
    explicitReasoningEffort: true,
  });
  const recorder = options.recorder || createDurableRecorder(
    options.recorderDir || path.join(scope.worktree, '.planning', 'graph', 'receipts', 'codex'),
  );
  const authorizations = new Map();
  const launcher = createCodexCliLauncher({
    runTempRoot: options.runTempRoot,
    outboundChecks: options.outboundChecks,
    writeWarning: options.writeWarning,
    platform: options.platform,
    onAuthorized: (dispatchId, access) => { if (dispatchId) authorizations.set(dispatchId, access); },
    scope,
    executable: probe.executable || options.executable,
    spawn: options.spawn,
    env: options.env,
    capabilities,
    transcriptDir: options.transcriptDir || path.join(codexHomeOf(options.env), 'shipyard', 'transcripts', reviewHash(scope.worktree)),
    ephemeral: options.ephemeral,
    approveForMe: options.approveForMe,
    additionalProtectedPaths: options.additionalProtectedPaths,
    sandboxExtensions: options.sandboxExtensions,
    taskDir: options.taskDir,
  });
  const assertOwner = () => {
    if (controller && typeof controller.assertOwner === 'function') controller.assertOwner(runId);
  };
  const validateContext = (context) => {
    if (!object(context)) fail('INVALID_INPUT', 'Codex launch context must be an object');
    authorityFree(context, 'launch_context');
    if (context.run_id !== undefined && context.run_id !== runId) {
      fail('SCOPE_MISMATCH', 'Codex launch context belongs to another run');
    }
    if (context.runtime !== undefined && context.runtime !== 'codex') {
      fail('RUNTIME_PROVIDER_MISMATCH', 'Codex launch context has a different runtime');
    }
    if (context.provider !== undefined && context.provider !== 'openai') {
      fail('RUNTIME_PROVIDER_MISMATCH', 'Codex launch context has a different provider');
    }
    if (context.gsd_role !== undefined && context.gsd_launch_mechanism !== 'typed-gsd-callback') {
      fail('INVALID_INPUT', 'typed Codex launch context lacks its launch mechanism');
    }
    if (['input_transport', 'input_bundle', 'input_prepared'].some(key => context[key] !== undefined)) {
      fail('INVALID_INPUT', 'file input transport is no longer supported; the reviewer reads git itself');
    }
    return context;
  };
  const launch = async (selection, context = {}) => {
    assertOwner();
    const input = validateContext(context);
    const prompt = input.prompt || input.task_prompt || input.input;
    try {
      const result = await launcher(prompt, {
        ...selection,
        dispatch_id: input.dispatch_id,
        focused_prepared: input.focused_prepared,
        review_prepared: input.review_prepared,
        sandbox_mode: selection.sandbox_mode || input.sandbox_mode,
        sandboxGrant: input.sandboxGrant,
        gsd_role: input.gsd_role,
        onBeforeProcessSpawn: input.onBeforeProcessSpawn,
        onProcessSpawned: input.onProcessSpawned,
        onProcessAuthorized: input.onProcessAuthorized,
        onSessionStarted: input.onSessionStarted,
        onNativeCompleted: input.onNativeCompleted,
        onTranscriptWritten: input.onTranscriptWritten,
        onCompleted: input.onCompleted,
      });
      assertOwner();
      return result;
    } catch (error) {
      if (controller && UNAVAILABLE_CODES.has(error && error.code)
          && typeof controller.markUnavailable === 'function') {
        controller.markUnavailable(runId, { reason: error.message });
      }
      throw error;
    }
  };
  const host = {
    schema: SCHEMA,
    version: VERSION,
    scope,
    runScope: scope,
    run_id: runId,
    controller,
    runtime_version: probe.runtime_version,
    capabilities,
    recorder,
    requireRuntimeEvidence: true,
    sandboxAuthorization: (dispatchId) => authorizations.get(dispatchId) || null,
    launch: (selection, context) => launch(selection, context),
    launchStatic: (selection, context) => launch(selection, context),
    launchTypedGsd: (selection, context) => launch(selection, context),
  };
  return Object.freeze(host);
}

function parseCliArguments(argv) {
  if (!Array.isArray(argv)) fail('INVALID_INPUT', 'CLI arguments must be an array');
  const values = { capabilityOnly: false };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--capability-only') {
      if (values.capabilityOnly) fail('INVALID_INPUT', '--capability-only may be provided only once');
      values.capabilityOnly = true;
      continue;
    }
    if (flag === '--executable' || flag === '--capabilities-file') {
      const value = argv[++index];
      if (typeof value !== 'string' || !value.trim()) fail('INVALID_INPUT', flag + ' requires a value');
      if (flag === '--executable') values.executable = value;
      else values.capabilitiesFile = value;
      continue;
    }
    fail('INVALID_INPUT', 'unknown CLI argument ' + JSON.stringify(flag));
  }
  if (!values.capabilityOnly) fail('INVALID_INPUT', '--capability-only is required for the capability probe');
  return Object.freeze(values);
}

function emitProbeHint(probe, vars) {
  if (!probe || probe.status !== 'unavailable') return;
  const { formatHint } = require('./refusal-hints.cjs');
  const homes = {};
  for (const key of ['explicit', 'bundle_value']) {
    if (vars && typeof vars[key] === 'string' && vars[key]) homes[key] = vars[key];
  }
  process.stderr.write(formatHint(probeReasonToCode(probe.reason),
    { host: 'codex-delivery-host.cjs', reason: probe.reason, ...homes }) + '\n');
}

if (require.main === module) {
  try {
    const args = parseCliArguments(process.argv.slice(2));
    const probe = probeCodexRuntime(args);
    process.stdout.write(JSON.stringify(probe) + '\n');
    emitProbeHint(probe);
  } catch (error) {
    process.stdout.write(JSON.stringify({
      schema: 'shipyard.codex-runtime-probe.v1',
      version: 1,
      status: 'unavailable',
      reason: error.code || 'probe_failed',
      detail: error.message,
    }) + '\n');
    emitProbeHint({ status: 'unavailable', reason: error.code || 'probe_failed' }, error.vars);
    process.exitCode = 0;
  }
}

module.exports = Object.freeze({
  SCHEMA,
  VERSION,
  STREAM_FORMAT,
  EFFORTS,
  normalizeScope,
  probeCodexRuntime,
  parseCodexStream,
  parseNativeCodexTranscript,
  parseNativeParentSpawn,
  parseNativeChildTranscript,
  installedGsdAgent,
  signerProtectionPaths,
  signerPermissionProfileArgs,
  outboundChecks: OUTBOUND_CHECKS,
  nativeSessionCandidates,
  readNativeCodexSession,
  verifyCompletedNativeLaunch,
  observedSelection,
  writeTranscript,
  writeTaskFile,
  taskRelayInput,
  verifyTaskRelay,
  createCodexCliLauncher,
  isNativeSpawnFailure,
  generatedInstructions,
  createCodexRuntimeHost,
});
