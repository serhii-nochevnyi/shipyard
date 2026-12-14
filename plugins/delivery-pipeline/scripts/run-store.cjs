#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { withLock, writeAtomic } = require('./lock.cjs');
const contract = require('./run-contract.cjs');

const SCHEMA = 'shipyard.run-store.v1';
const RECORD_SCHEMA = 'shipyard.run-record.v1';
const VERSION = 1;
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_RETRY_LIMIT = 5;
const DEFAULT_RETRY_BACKOFF_MS = 1000;
const MAX_HISTORY = 512;
const MAX_IDEMPOTENCY = 512;
const EPIC_SCHEMA = 'shipyard.epic-record.v1';
const EPIC_CHECKPOINT_SCHEMA = 'shipyard.epic-checkpoint.v1';
const PUBLICATION_HEAD_SCHEMA = 'shipyard.publication-head.v1';
const EFFECT_SCHEMA = 'shipyard.repository-effects.v1';
const EPIC_MODES = Object.freeze(['legacy', 'draining', 'active', 'rollback']);
const CHECKPOINT_FIELDS = Object.freeze(['recovery', 'parks', 'wait', 'handoff', 'successor', 'intents']);
const FORBIDDEN_KEYS = new Set([
  'authority', 'host_authority', 'serialized_authority', 'owner_token', 'session_token',
  'launch_token', 'token', 'inherited_model', 'inherited_effort', 'parent_session',
  'parent_session_id',
]);

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function error(code, message, details = {}) {
  const result = new Error(`run-store: ${message}`);
  result.name = 'RunStoreError';
  result.code = code;
  result.details = details;
  return result;
}

function refuse(code, message, details = {}) {
  throw error(code, message, details);
}

function safeString(value, field, { whitespace = false, max = 2048 } = {}) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    refuse('INVALID_INPUT', `${field} must be a non-empty safe string`, { field });
  }
  const result = value.trim();
  if (!whitespace && /\s/.test(result)) refuse('INVALID_INPUT', `${field} must not contain whitespace`, { field });
  if (result.length > max) refuse('INVALID_INPUT', `${field} exceeds ${max} characters`, { field });
  return result;
}

function safeId(value, field) {
  return safeString(value, field, { whitespace: false, max: 512 });
}

function integer(value, field, { zero = false } = {}) {
  if (!Number.isSafeInteger(value) || (zero ? value < 0 : value < 1)) {
    refuse('INVALID_INPUT', `${field} must be a ${zero ? 'non-negative' : 'positive'} integer`, { field, value });
  }
  return value;
}

function timestamp(value, field) {
  if (value === null || value === undefined) return null;
  return integer(value, field, { zero: true });
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function stable(value) {
  return JSON.stringify(canonical(value));
}

function digest(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
}

function nowValue(clock) {
  const value = typeof clock === 'function' ? clock() : Date.now();
  if (!Number.isSafeInteger(value) || value < 0) refuse('INVALID_INPUT', 'clock must return a non-negative safe integer');
  return value;
}

function rejectAuthority(value, field = 'value', seen = new Set()) {
  if (!value || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') refuse('SERIALIZED_AUTHORITY', `${field} cannot contain executable values`);
    return;
  }
  if (seen.has(value)) refuse('INVALID_INPUT', `${field} contains a cyclic value`);
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || /(?:serialized|host)[_-]?authority/i.test(key)) {
      refuse('SERIALIZED_AUTHORITY', `${field}.${key} cannot be persisted`, { field, key });
    }
    rejectAuthority(child, `${field}.${key}`, seen);
  }
  seen.delete(value);
}

function emptyStore() {
  return { schema: SCHEMA, version: VERSION, generation: 0, updated_at: null, runs: {} };
}

function normalizeRetry(input = {}) {
  if (!object(input)) refuse('INVALID_INPUT', 'retry metadata must be an object');
  rejectAuthority(input, 'retry');
  const attempts = integer(input.attempts === undefined ? 0 : input.attempts, 'retry.attempts', { zero: true });
  const max_attempts = integer(input.max_attempts === undefined ? DEFAULT_RETRY_LIMIT : input.max_attempts);
  const backoff_ms = integer(input.backoff_ms === undefined ? DEFAULT_RETRY_BACKOFF_MS : input.backoff_ms, 'retry.backoff_ms', { zero: true });
  const next_at = timestamp(input.next_at, 'retry.next_at');
  const capability_recheck_at = timestamp(input.capability_recheck_at, 'retry.capability_recheck_at');
  const last_reason = input.last_reason === null || input.last_reason === undefined
    ? null : safeString(input.last_reason, 'retry.last_reason', { whitespace: true });
  const state = input.state === null || input.state === undefined ? null : safeId(input.state, 'retry.state');
  const condition = input.condition === null || input.condition === undefined
    ? null : safeString(input.condition, 'retry.condition', { whitespace: true });
  return {
    attempts,
    max_attempts,
    backoff_ms,
    next_at,
    capability_recheck_at,
    last_reason,
    state,
    condition,
    exhausted: input.exhausted === true,
  };
}

function normalizeOwner(input, run) {
  if (!object(input)) refuse('INVALID_INPUT', 'run owner metadata is required');
  rejectAuthority(input, 'owner');
  const owner_id = safeId(input.owner_id || input.ownerId, 'owner.owner_id');
  const lease_id = safeId(input.lease_id || input.leaseId, 'owner.lease_id');
  const epoch = integer(input.epoch === undefined ? 0 : input.epoch, 'owner.epoch', { zero: true });
  const acquired_at = integer(input.acquired_at, 'owner.acquired_at', { zero: true });
  const heartbeat_at = integer(input.heartbeat_at, 'owner.heartbeat_at', { zero: true });
  const expires_at = integer(input.expires_at, 'owner.expires_at', { zero: true });
  const status = safeId(input.status || 'active', 'owner.status');
  if (!['active', 'checkpointed', 'expired', 'released', 'completed', 'failed'].includes(status)) {
    refuse('INVALID_INPUT', `owner.status ${status} is invalid`);
  }
  if (run.lease.owner_id !== owner_id || run.lease.lease_id !== lease_id) {
    refuse('SCOPE_MISMATCH', 'owner metadata does not match the run lease');
  }
  if (run.lease.state_revision !== run.state_revision.value) {
    refuse('STALE_REVISION', 'run lease revision does not match the run revision');
  }
  return { owner_id, lease_id, epoch, acquired_at, heartbeat_at, expires_at, status };
}

function normalizeCheckpoint(input, run) {
  if (input === null || input === undefined) return null;
  if (!object(input)) refuse('INVALID_INPUT', 'run checkpoint metadata must be an object');
  rejectAuthority(input, 'checkpoint');
  const checkpoint_id = safeId(input.checkpoint_id || input.checkpointId, 'checkpoint.checkpoint_id');
  const run_id = safeId(input.run_id || input.runId, 'checkpoint.run_id');
  if (run_id !== run.run_id) refuse('SCOPE_MISMATCH', 'checkpoint belongs to another run');
  const state_revision = integer(input.state_revision, 'checkpoint.state_revision', { zero: true });
  if (state_revision > run.state_revision.value) refuse('STALE_REVISION', 'checkpoint is ahead of the run');
  const resume_data = input.resume_data === undefined ? {} : input.resume_data;
  rejectAuthority(resume_data, 'checkpoint.resume_data');
  if (!object(resume_data)) refuse('INVALID_INPUT', 'checkpoint.resume_data must be an object');
  if (Buffer.byteLength(stable(resume_data), 'utf8') > 16384) refuse('INVALID_INPUT', 'checkpoint.resume_data exceeds 16KiB');
  const successor_id = input.successor_id === null || input.successor_id === undefined
    ? null : safeId(input.successor_id, 'checkpoint.successor_id');
  return {
    schema: 'shipyard.run-checkpoint.v1',
    version: VERSION,
    checkpoint_id,
    run_id,
    state_revision,
    digest: input.digest === null || input.digest === undefined ? null : safeString(input.digest, 'checkpoint.digest'),
    resume_data: clone(resume_data),
    acknowledged: input.acknowledged === true,
    acknowledged_at: timestamp(input.acknowledged_at, 'checkpoint.acknowledged_at'),
    successor_id,
    resumed_at: timestamp(input.resumed_at, 'checkpoint.resumed_at'),
  };
}

function normalizeSuccessor(input, run) {
  if (input === null || input === undefined) return null;
  if (!object(input)) refuse('INVALID_INPUT', 'successor metadata must be an object');
  rejectAuthority(input, 'successor');
  const successor_id = safeId(input.successor_id || input.successorId, 'successor.successor_id');
  const run_id = safeId(input.run_id || input.runId, 'successor.run_id');
  const owner_id = input.owner_id === null || input.owner_id === undefined ? null : safeId(input.owner_id, 'successor.owner_id');
  const status = safeId(input.status || 'prepared', 'successor.status');
  if (!['prepared', 'acknowledged', 'resumed', 'cancelled'].includes(status)) refuse('INVALID_INPUT', 'successor.status is invalid');
  return {
    schema: 'shipyard.run-successor.v1',
    version: VERSION,
    successor_id,
    run_id,
    owner_id,
    status,
    created_at: integer(input.created_at, 'successor.created_at', { zero: true }),
    acknowledged_at: timestamp(input.acknowledged_at, 'successor.acknowledged_at'),
    resumed_at: timestamp(input.resumed_at, 'successor.resumed_at'),
    state_revision: integer(input.state_revision === undefined ? run.state_revision.value : input.state_revision, 'successor.state_revision', { zero: true }),
  };
}

function normalizeIdempotency(input = {}) {
  if (!object(input)) refuse('INVALID_INPUT', 'idempotency metadata must be an object');
  rejectAuthority(input, 'idempotency');
  const entries = Object.entries(input);
  if (entries.length > MAX_IDEMPOTENCY) refuse('INVALID_INPUT', 'idempotency metadata exceeds its bound');
  return Object.fromEntries(entries.map(([key, value]) => {
    const id = safeId(key, 'idempotency.key');
    if (!object(value)) refuse('INVALID_INPUT', 'idempotency entries must be objects');
    return [id, {
      action: safeId(value.action, 'idempotency.action'),
      fingerprint: safeString(value.fingerprint, 'idempotency.fingerprint'),
      revision: integer(value.revision, 'idempotency.revision', { zero: true }),
      result: clone(value.result === undefined ? null : value.result),
    }];
  }));
}

function normalizeHistory(input = []) {
  if (!Array.isArray(input)) refuse('INVALID_INPUT', 'run history must be an array');
  if (input.length > MAX_HISTORY) refuse('INVALID_INPUT', 'run history exceeds its bound');
  return input.map((entry) => {
    if (!object(entry)) refuse('INVALID_INPUT', 'run history entries must be objects');
    rejectAuthority(entry, 'history');
    return clone(entry);
  });
}

function normalizeRecord(input) {
  if (!object(input)) refuse('INVALID_INPUT', 'run record must be an object');
  rejectAuthority(input, 'record');
  const run = contract.normalizeRunContract(input.run || input.contract);
  if (!run) refuse('MISSING_SCOPE', 'run record requires a run contract');
  const owner = normalizeOwner(input.owner, run);
  const retry = normalizeRetry(input.retry);
  const checkpoint = normalizeCheckpoint(input.checkpoint, run);
  const successor = normalizeSuccessor(input.successor, run);
  if (checkpoint && checkpoint.successor_id && (!successor || successor.successor_id !== checkpoint.successor_id)) {
    refuse('SCOPE_MISMATCH', 'checkpoint successor does not match the successor record');
  }
  return {
    schema: RECORD_SCHEMA,
    version: VERSION,
    run,
    owner,
    retry,
    checkpoint,
    successor,
    idempotency: normalizeIdempotency(input.idempotency),
    history: normalizeHistory(input.history),
  };
}

const RETIRED_POLICY_VERSIONS = new Set(['adr-014.v6', 'adr-014.v7', 'adr-014.v8']);

function absolute(value, field) {
  const result = contract.normalizeWorktreeIdentity(value).path;
  if (value !== result) refuse('INVALID_STORE', `${field} is not a canonical path`);
  return result;
}

function sha256(value, field) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    refuse('INVALID_STORE', `${field} must identify a SHA-256 digest`);
  }
  return value;
}

function versioned(input, schema) {
  if (!object(input) || input.schema !== schema || input.version !== VERSION) {
    refuse('INVALID_STORE', `${schema} has an unknown schema`);
  }
}

function normalizeEpicIdentity(input) {
  if (!object(input)) refuse('INVALID_STORE', 'epic identity is missing');
  const phase = integer(input.phase, 'epic.phase');
  return { repository: absolute(input.repository, 'epic.repository'), graph_dir: absolute(input.graph_dir, 'epic.graph_dir'), phase };
}

function epicKey(identity) {
  return digest(normalizeEpicIdentity(identity));
}

function resourceKey(resource) {
  return stable([resource.repository, resource.kind, resource.value]);
}

function validateResources(resources) {
  if (!Array.isArray(resources) || !resources.length) refuse('INVALID_STORE', 'target resources are missing');
  const keys = new Set();
  for (const resource of resources) {
    if (!object(resource)) refuse('INVALID_STORE', 'unknown target resource');
    const repository = resource.repository;
    if (typeof repository !== 'string' || !/^(?:github:[a-z0-9._-]+\/[a-z0-9._-]+|git:\/[^\u0000-\u001f\u007f]+)$/.test(repository)) {
      refuse('INVALID_STORE', 'target resource repository is unknown');
    }
    const value = resource.value;
    switch (resource.kind) {
      case 'ticket':
        if (contract.normalizeTicketIdentity(value).ticket.toUpperCase() !== value) refuse('INVALID_STORE', 'ticket key is not canonical');
        break;
      case 'ref':
        if (typeof value !== 'string' || !value.startsWith('refs/')) refuse('INVALID_STORE', 'ref key is not canonical');
        safeId(value, 'ref');
        break;
      case 'pr':
        integer(value, 'pull request');
        break;
      case 'worktree':
        absolute(value, 'managed worktree');
        break;
      default:
        refuse('INVALID_STORE', 'unknown target resource kind');
    }
    const key = resourceKey(resource);
    if (keys.has(key)) refuse('INVALID_STORE', 'duplicate target resource');
    keys.add(key);
  }
}

function validateEffect(entry, key, local = false) {
  if (!object(entry) || intentKey(entry.identity, entry.intent_id) !== key
      || !(local ? ['prepared', 'linked', 'settled'] : ['reserved', 'linked', 'settled']).includes(entry.status)) {
    refuse('INVALID_STORE', 'effect intent is inconsistent');
  }
  if (entry.epoch !== null || entry.lease_id !== null) {
    integer(entry.epoch, 'effect.epoch', { zero: true });
    safeId(entry.lease_id, 'effect.lease_id');
  } else if (local) {
    refuse('INVALID_STORE', 'local intent has no epic owner');
  }
  safeId(entry.owner_id, 'effect.owner_id');
  validateResources(entry.resources);
  if (!object(entry.operation)) refuse('INVALID_STORE', 'effect observation is missing');
  safeId(entry.operation.action, 'effect.action');
  if (entry.fingerprint !== digest({ resources: entry.resources, operation: entry.operation })) {
    refuse('INVALID_STORE', 'effect fingerprint is inconsistent');
  }
  if (entry.status === 'settled' && (!object(entry.settlement)
      || !['applied', 'not_applied'].includes(entry.settlement.disposition) || !object(entry.settlement.evidence)
      || !Object.keys(entry.settlement.evidence).length)) {
    refuse('INVALID_STORE', 'settled effect has no disposition evidence');
  }
  if (entry.status !== 'settled' && Object.hasOwn(entry, 'settlement')) {
    refuse('INVALID_STORE', 'unsettled effect contains a disposition');
  }
}

function intentKey(identity, id) {
  return digest([epicKey(identity), safeId(id, 'intent_id')]);
}

function validateEpic(record, key) {
  versioned(record, EPIC_SCHEMA);
  rejectAuthority(record, 'epic');
  if (epicKey(record.identity) !== key || !EPIC_MODES.includes(record.mode)) refuse('INVALID_STORE', 'epic record identity or mode is inconsistent');
  if (Object.hasOwn(record, 'requested_mode') && (record.mode !== 'legacy' || !['active', 'draining'].includes(record.requested_mode))) {
    refuse('INVALID_STORE', 'epic activation request is inconsistent');
  }
  const owner = record.owner;
  if (!object(owner)) refuse('INVALID_STORE', 'epic owner is unknown');
  safeId(owner.owner_id, 'epic.owner_id');
  safeId(owner.lease_id, 'epic.lease_id');
  integer(owner.epoch, 'epic.epoch', { zero: true });
  integer(owner.pid, 'epic.pid');
  integer(owner.acquired_at, 'epic.acquired_at', { zero: true });
  integer(owner.heartbeat_at, 'epic.heartbeat_at', { zero: true });
  integer(owner.expires_at, 'epic.expires_at', { zero: true });
  if (owner.acquired_at > owner.heartbeat_at || owner.heartbeat_at >= owner.expires_at) {
    refuse('INVALID_STORE', 'epic owner timeline is inconsistent');
  }
  if (owner.epoch > 0) {
    const proof = owner.reconciliation;
    if (!object(proof) || proof.epoch !== owner.epoch - 1 || !object(proof.evidence) || !Object.keys(proof.evidence).length) {
      refuse('INVALID_STORE', 'epic owner continuity has no reconciliation evidence');
    }
    if (safeId(proof.lease_id, 'prior epic lease_id') === owner.lease_id) {
      refuse('INVALID_STORE', 'epic takeover reused its prior lease');
    }
  }
  if (!Array.isArray(record.membership) || !record.membership.length
      || new Set(record.membership).size !== record.membership.length) {
    refuse('INVALID_STORE', 'epic membership is missing or ambiguous');
  }
  validateResources(record.targets);
  const tickets = new Set(record.targets.filter(({ kind }) => kind === 'ticket').map(({ value }) => value));
  if (tickets.size !== record.membership.length || record.membership.some((id) => !tickets.has(id))) {
    refuse('INVALID_STORE', 'epic target tickets differ from approved membership');
  }
  if (!Array.isArray(record.members) || record.members.length !== record.membership.length) {
    refuse('INVALID_STORE', 'approved member targets are missing');
  }
  const keys = new Set(record.targets.map(resourceKey));
  for (const [index, member] of record.members.entries()) {
    if (!object(member) || member.ticket !== record.membership[index] || ![
      { repository: member.repository, kind: 'ticket', value: member.ticket },
      { repository: member.repository, kind: 'ref', value: member.branch },
      ...(member.epic === null ? [] : [{ repository: member.repository, kind: 'ref', value: member.epic }]),
    ].every(entry => keys.has(resourceKey(entry)))) {
      refuse('INVALID_STORE', 'approved member identity contradicts its protected targets');
    }
  }
  const checkpoint = record.checkpoint;
  versioned(checkpoint, EPIC_CHECKPOINT_SCHEMA);
  if (CHECKPOINT_FIELDS.some((field) => !object(checkpoint[field]))
      || Object.keys(checkpoint).some((field) => !['schema', 'version', ...CHECKPOINT_FIELDS].includes(field))) {
    refuse('INVALID_STORE', 'epic checkpoint fields are malformed');
  }
  for (const id of Object.keys(checkpoint.parks)) {
    if (!tickets.has(id)) refuse('EPIC_MEMBERSHIP_MISMATCH', 'park belongs to an unapproved ticket');
  }
  for (const [intent, entry] of Object.entries(checkpoint.intents)) {
    validateEffect(entry, intent, true);
    if (epicKey(entry.identity) !== key || entry.epoch > owner.epoch) {
      refuse('INVALID_STORE', 'checkpoint intent belongs to another epic or a later epoch');
    }
  }
}

function normalizePublicationHead(head) {
  versioned(head, PUBLICATION_HEAD_SCHEMA);
  return {
    schema: PUBLICATION_HEAD_SCHEMA,
    version: VERSION,
    graph_dir: absolute(head.graph_dir, 'publication_head.graph_dir'),
    metadata_digest: sha256(head.metadata_digest, 'publication_head.metadata_digest'),
  };
}

function normalizeStore(input, { dropRetiredPolicy = false } = {}) {
  if (!object(input) || input.schema !== SCHEMA || input.version !== VERSION || !object(input.runs)) {
    refuse('INVALID_STORE', 'run store has an unknown schema');
  }
  const generation = integer(input.generation === undefined ? 0 : input.generation, 'store.generation', { zero: true });
  const runs = {};
  for (const [runId, value] of Object.entries(input.runs)) {
    let record;
    try { record = normalizeRecord(value); }
    catch (error) {
      const recorded = object(value) && object(value.run || value.contract) ? (value.run || value.contract).dispatch : null;
      if (dropRetiredPolicy && error.code === 'UNSUPPORTED_POLICY_VERSION' && object(recorded)
          && RETIRED_POLICY_VERSIONS.has(recorded.policy_version)) continue;
      throw error;
    }
    if (record.run.run_id !== runId) refuse('SCOPE_MISMATCH', 'run store key does not match run_id');
    runs[runId] = record;
  }
  const state = {
    schema: SCHEMA,
    version: VERSION,
    generation,
    updated_at: input.updated_at === null || input.updated_at === undefined ? null : safeString(input.updated_at, 'store.updated_at', { whitespace: true }),
    runs,
  };
  if (Object.hasOwn(input, 'epics')) {
    if (!object(input.epics)) refuse('INVALID_STORE', 'epic collection is malformed');
    for (const [key, record] of Object.entries(input.epics)) validateEpic(record, key);
    state.epics = clone(input.epics);
  }
  if (Object.hasOwn(input, 'publication_head')) state.publication_head = normalizePublicationHead(input.publication_head);
  return state;
}

function stateFile({ storeFile, lockDir, lockName, clock, waitMs, empty, normalize, validatePaths = () => {} }) {
  function readState() {
    validatePaths();
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8')); }
    catch (cause) {
      if (cause.code === 'ENOENT') return empty();
      refuse('INVALID_STORE', `store is not readable JSON: ${cause.message}`);
    }
    return normalize(parsed, { dropRetiredPolicy: true });
  }

  function transact(fn) {
    if (typeof fn !== 'function' || fn.constructor.name === 'AsyncFunction') {
      refuse('INVALID_INPUT', 'store transaction needs a synchronous callback');
    }
    validatePaths();
    return withLock(lockDir, lockName, () => {
      const state = readState();
      const before = stable(state);
      const now = nowValue(clock);
      const value = fn(state, now);
      if (value && typeof value.then === 'function') refuse('INVALID_INPUT', 'store transactions must be synchronous');
      const normalized = normalize(state);
      if (stable(normalized) !== before) {
        normalized.generation = integer(normalized.generation + 1, 'store.generation');
        normalized.updated_at = new Date(now).toISOString();
        validatePaths();
        writeAtomic(storeFile, `${JSON.stringify(normalized, null, 2)}\n`);
      }
      return value;
    }, { label: 'run-store', waitMs });
  }

  return { readState, transact };
}

function createRunStore(options = {}) {
  if (!object(options)) refuse('INVALID_INPUT', 'run store options must be an object');
  const storeDir = path.resolve(options.storeDir || (options.storeFile ? path.dirname(options.storeFile) : path.join(require('./graph-dir.cjs').resolveGraphDir().dir, 'runs')));
  const storeFile = path.resolve(options.storeFile || path.join(storeDir, 'runs.json'));
  const lockDir = path.resolve(options.lockDir || path.join(storeDir, '.locks'));
  const clock = options.now || options.clock || (() => Date.now());
  const waitMs = Number.isSafeInteger(options.lockWaitMs) && options.lockWaitMs > 0 ? options.lockWaitMs : 5000;
  const { readState, transact } = stateFile({
    storeFile, lockDir, lockName: 'runs', clock, waitMs, empty: emptyStore, normalize: normalizeStore,
  });

  function transaction(runId, fn, optionsForTransaction = {}) {
    const id = safeId(runId, 'run_id');
    if (typeof fn !== 'function') refuse('INVALID_INPUT', 'run transaction needs a callback');
    return transact((state, now) => {
      const record = state.runs[id];
      if (!record) refuse('RUN_NOT_FOUND', `run ${id} does not exist`);
      const expected = optionsForTransaction.expected_revision;
      if (expected !== undefined && record.run.state_revision.value !== expected) {
        refuse('STALE_REVISION', `expected revision ${expected}, current revision ${record.run.state_revision.value}`, {
          expected_revision: expected, current_revision: record.run.state_revision.value,
        });
      }
      return fn(record, now, state);
    });
  }

  function create(record) {
    const normalized = normalizeRecord(record);
    return transact((state) => {
      const existing = state.runs[normalized.run.run_id];
      if (existing) return { created: false, record: clone(existing) };
      state.runs[normalized.run.run_id] = normalized;
      return { created: true, record: clone(normalized) };
    });
  }

  function get(runId) {
    const id = safeId(runId, 'run_id');
    const state = readState();
    return state.runs[id] ? clone(state.runs[id]) : null;
  }

  function list() {
    return Object.values(readState().runs).map(clone);
  }

  function read() {
    return clone(readState());
  }

  function reapExpired(now = nowValue(clock)) {
    return transact((state) => {
      const expired = [];
      for (const record of Object.values(state.runs)) {
        if (record.owner.status === 'active' && record.owner.expires_at <= now) {
          record.owner.status = 'expired';
          record.history.push({ event: 'lease-expired', run_id: record.run.run_id, epoch: record.owner.epoch, at: now });
          if (record.history.length > MAX_HISTORY) record.history = record.history.slice(-MAX_HISTORY);
          expired.push(record.run.run_id);
        }
      }
      return expired;
    });
  }

  return Object.freeze({
    schema: SCHEMA,
    version: VERSION,
    storeDir,
    storeFile,
    lockDir,
    now: () => nowValue(clock),
    read,
    get,
    list,
    create,
    transact,
    transaction,
    reapExpired,
  });
}

function pathEntry(file, directory, required = false) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT' && !required) return;
    throw error;
  }
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    refuse('INVALID_STORE', `store path has an unexpected type or alias: ${file}`);
  }
}

function createGraphRunStore(graphDir, options = {}) {
  const graph = fs.realpathSync(graphDir);
  require('./plan-delivery.cjs').assertCanonicalGraph({ graphDir: graph });
  pathEntry(path.join(graph, 'tickets.json'), false, true);
  const storeDir = path.join(graph, 'runs');
  const storeFile = path.join(storeDir, 'runs.json');
  const lockDir = path.join(storeDir, '.locks');
  for (const [name, canonicalPath] of Object.entries({ storeDir, storeFile, lockDir })) {
    if (options[name] === undefined) continue;
    const relative = path.relative(path.resolve(graphDir), path.resolve(options[name]));
    let selected = path.resolve(options[name]);
    while (true) {
      try {
        const real = fs.realpathSync(selected);
        selected = path.join(real, path.relative(selected, path.resolve(options[name])));
        break;
      } catch (error) {
        const parent = path.dirname(selected);
        if (error.code !== 'ENOENT' || parent === selected) throw error;
        selected = parent;
      }
    }
    if (path.resolve(graph, relative) !== canonicalPath && selected !== canonicalPath) {
      refuse('EPIC_STORE_MISMATCH', `${name} conflicts with the canonical graph runs store`);
    }
  }
  if (options.store !== undefined) refuse('EPIC_STORE_MISMATCH', 'injected run stores cannot supply epic authority');

  function normalize(state, config) {
    const normalized = normalizeStore(state, config);
    if (Object.values(normalized.epics || {}).some(({ identity }) => identity.graph_dir !== graph)
      || normalized.publication_head && normalized.publication_head.graph_dir !== graph) {
      refuse('SCOPE_MISMATCH', 'epic record or publication head belongs to another graph');
    }
    return normalized;
  }
  const { readState, transact } = stateFile({
    storeFile, lockDir, lockName: 'runs', clock: options.now || options.clock, waitMs: options.lockWaitMs || 5000,
    empty: emptyStore, normalize,
    validatePaths() {
      if (fs.realpathSync(graph) !== graph) refuse('EPIC_STORE_MISMATCH', 'canonical graph path moved');
      pathEntry(storeDir, true);
      pathEntry(lockDir, true);
      pathEntry(storeFile, false);
    },
  });

  // The publisher holds tracker-record and state while replacing metadata and
  // advancing the head. The digest covers the metadata file's physical identity.
  function compareAndSetPublicationHead(expected, next) {
    const predecessor = expected === null ? null : normalizePublicationHead(expected);
    const head = normalizePublicationHead(next);
    if (head.graph_dir !== graph || predecessor && predecessor.graph_dir !== graph) {
      refuse('SCOPE_MISMATCH', 'publication head belongs to another graph');
    }
    return transact((state) => {
      if (stable(state.publication_head || null) !== stable(predecessor)) return false;
      pathEntry(path.join(graph, 'delivery-state-meta.json'), false);
      const identity = require('./tracker-record.cjs').metadataIdentity(graph);
      if (!identity || identity === 'missing' || digest(identity) !== head.metadata_digest) {
        refuse('PUBLICATION_METADATA_MISMATCH', 'the proposed head does not match the committed graph metadata');
      }
      state.publication_head = head;
      return true;
    });
  }

  return Object.freeze({
    read: readState,
    transact,
    readPublicationHead: () => readState().publication_head || null,
    compareAndSetPublicationHead,
  });
}

function normalizeEffects(state) {
  versioned(state, EFFECT_SCHEMA);
  rejectAuthority(state, 'repository effects');
  integer(state.generation, 'effects.generation', { zero: true });
  if (!object(state.protections) || !object(state.intents)) refuse('INVALID_STORE', 'repository effect collections are missing');
  for (const [key, record] of Object.entries(state.protections)) {
    if (!object(record) || epicKey(record.identity) !== key || !EPIC_MODES.includes(record.mode)
        || record.mode === 'legacy') refuse('INVALID_STORE', 'protected epic identity or mode is inconsistent');
    validateResources(record.targets);
    integer(record.epoch, 'protection.epoch', { zero: true });
    safeId(record.lease_id, 'protection.lease_id');
  }
  const reserved = new Set();
  for (const [key, entry] of Object.entries(state.intents)) {
    validateEffect(entry, key);
    if (entry.status === 'settled') continue;
    for (const resource of entry.resources) {
      const key = resourceKey(resource);
      if (reserved.has(key)) refuse('INVALID_STORE', 'competing repository intents hold the same resource');
      reserved.add(key);
    }
  }
  return clone(state);
}

function createRepositoryEffectStore({ now, lockWaitMs = 5000 } = {}) {
  // The native executor sandbox protects this host state root. Request, runtime
  // and graph settings cannot select an alternative repository authority.
  const home = fs.realpathSync(os.userInfo().homedir);
  const directories = ['.local', 'state', 'shipyard', 'delivery-effects']
    .map((_, index, parts) => path.join(home, ...parts.slice(0, index + 1)));
  const directory = directories.at(-1);
  const storeFile = path.join(directory, 'effects.json');
  const { readState, transact } = stateFile({
    storeFile, lockDir: directory, lockName: 'repository-effects', clock: now, waitMs: lockWaitMs,
    empty: () => ({ schema: EFFECT_SCHEMA, version: VERSION, generation: 0, updated_at: null, protections: {}, intents: {} }),
    normalize: normalizeEffects,
    validatePaths() {
      for (const dir of directories) pathEntry(dir, true);
      pathEntry(storeFile, false);
    },
  });
  return Object.freeze({ read: readState, transact });
}

module.exports = Object.freeze({
  SCHEMA,
  RECORD_SCHEMA,
  VERSION,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_RETRY_LIMIT,
  DEFAULT_RETRY_BACKOFF_MS,
  MAX_HISTORY,
  MAX_IDEMPOTENCY,
  EPIC_SCHEMA,
  EPIC_CHECKPOINT_SCHEMA,
  EPIC_MODES,
  PUBLICATION_HEAD_SCHEMA,
  CHECKPOINT_FIELDS,
  createRunStore,
  createGraphRunStore,
  createRepositoryEffectStore,
  epicKey,
  intentKey,
  resourceKey,
  normalizeRecord,
  normalizeStore,
  digest,
});
