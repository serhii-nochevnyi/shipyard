#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { execFileSync, spawn } = require('node:child_process');
const contract = require('./run-contract.cjs');
const { createPhaseIdentity, createTicketIdentity } = require('./run-scope.cjs');
const { GIT_SCOPE_KEYS, repositoryIdentity } = require('./architecture-target.cjs');
const { normalizeOrigin, REPO_SLUG } = require('./repo-resolve.cjs');
const { validOid } = require('./ticket-pr-match.cjs');
const { assertCanonicalGraph } = require('./plan-delivery.cjs');
const { timeoutFromEnv } = require('./command-runner.cjs');
const { createRunStore, createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey, resourceKey,
  EPIC_SCHEMA, EPIC_CHECKPOINT_SCHEMA, CHECKPOINT_FIELDS } = require('./run-store.cjs');

const SCHEMA = 'shipyard.run-controller.v1';
const VERSION = 1;
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_RETRY_LIMIT = 5;
const DEFAULT_RETRY_BACKOFF_MS = 1000;
const MAX_REASON_LENGTH = 2048;
const SAFE_STATES = new Set(['waiting', 'runtime_unavailable', 'retryable']);
const TERMINAL_STATES = new Set(['completed', 'failed']);
const EPIC_TRANSITIONS = Object.freeze({ legacy: 'draining', draining: 'active', active: 'rollback', rollback: 'legacy' });
const epicScopes = new WeakMap();
const effectTargets = new WeakMap();
const STAGED_ACTIONS = new Set(['ticket-publish', 'aggregate-create', 'aggregate-ready', 'review-fix', 'finalize', 'review-rerequest']);
const RECONCILABLE_PR_ACTIONS = new Set(['merge', 'retarget', 'review-rerequest']);
const AGGREGATE_ACTIONS = new Set(['aggregate-create', 'aggregate-ready']);
const independentRestart = direction => direction === 'activate' || direction === 'resume';
const restartPending = record => record?.restart && record.restart.stage !== 'complete';
const fencedMode = record => record.restart?.direction === 'rollback' ? 'rollback' : 'draining';
const upgradedLegacy = record => record.mode === 'legacy' && record.restart?.stage === 'complete' && !record.requested_mode;
const LEGACY_PUBLICATION = 'legacy-publish';
const LEGACY_PUBLICATION_REVIEW = 'legacy-publish-review';
const LEGACY_PUBLICATION_ACTIONS = new Set([LEGACY_PUBLICATION, LEGACY_PUBLICATION_REVIEW]);
const LEGACY_STATUS = 'architecture-status';
function legacyStatusIntent({ repo, number, head, base, baseOid }, description, retryOf) {
  return 'trailer-' + digest([repo, number, head, base, baseOid, description, ...(retryOf ? [retryOf] : [])]);
}

const legacyLifecycleAction = action => ['ensure', 'refresh', 'cleanup'].includes(action);
const legacyPrActions = new Set(['merge', 'retarget', 'base-repair', 'review-rerequest', 'sentinel-undraft', 'sentinel-rerun']);

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function controllerError(code, message, details = {}) {
  const result = new Error(`run-controller: ${message}`);
  result.name = 'RunControllerError';
  result.code = code;
  result.details = details;
  return result;
}

function refuse(code, message, details = {}) {
  throw controllerError(code, message, details);
}

function safeString(value, field, { whitespace = false, max = 512 } = {}) {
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
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) refuse('INVALID_INPUT', `${field} contains a cyclic value`);
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (key === 'authority' || key === 'host_authority' || key === 'serialized_authority'
      || /(?:serialized|host)[_-]?authority/i.test(key)) {
      refuse('SERIALIZED_AUTHORITY', `${field}.${key} cannot cross the controller boundary`);
    }
    rejectAuthority(child, `${field}.${key}`, seen);
  }
  seen.delete(value);
}

function runIdFrom(value) {
  if (typeof value === 'string') return safeId(value, 'run_id');
  if (object(value)) return safeId(value.run_id || value.runId || value.run && value.run.run_id, 'run_id');
  refuse('MISSING_SCOPE', 'run_id is required');
}

function scopeView(run) {
  return {
    repository: clone(run.repository),
    phase: clone(run.phase),
    ticket: clone(run.ticket),
    worktree: clone(run.worktree),
    runtime: clone(run.runtime),
    dispatch: clone(run.dispatch),
  };
}

function sameScope(left, right) {
  return stable(scopeView(left)) === stable(scopeView(right));
}

function leaseId() {
  return contract.id('lease');
}

function operationInput(input = {}) {
  if (!object(input)) return input;
  const result = clone(input);
  for (const key of ['event_id', 'eventId', 'effect_id', 'effectId', 'idempotency_key', 'idempotencyKey']) delete result[key];
  delete result.revalidate;
  return result;
}

function operationKey(action, runId, input = {}) {
  if (object(input)) {
    const explicit = input.idempotency_key || input.idempotencyKey || input.event_id || input.eventId;
    if (explicit) return safeId(explicit, `${action}.idempotency_key`);
  }
  return safeId(`${action}:${runId}`, `${action}.idempotency_key`);
}

function operationFingerprint(action, input = {}) {
  return digest({ action, input: operationInput(input) });
}

function reasonValue(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return safeString(value, 'reason', { whitespace: true, max: MAX_REASON_LENGTH });
}

function statusFor(record, now) {
  const expired = record.owner.status === 'active' && record.owner.expires_at <= now;
  return {
    schema: 'shipyard.run-status.v1',
    version: VERSION,
    run_id: record.run.run_id,
    state: record.run.state,
    wait_kind: record.run.wait_kind,
    state_revision: record.run.state_revision.value,
    scope: scopeView(record.run),
    owner: {
      owner_id: record.owner.owner_id,
      lease_id: record.owner.lease_id,
      epoch: record.owner.epoch,
      status: expired ? 'expired' : record.owner.status,
      acquired_at: record.owner.acquired_at,
      heartbeat_at: record.owner.heartbeat_at,
      expires_at: record.owner.expires_at,
      expired,
    },
    retry: clone(record.retry),
    checkpoint: clone(record.checkpoint),
    successor: clone(record.successor),
    recoverable: Boolean((record.checkpoint && !record.checkpoint.resumed_at)
      || record.run.state === 'runtime_unavailable' || record.run.state === 'retryable'),
  };
}

function publicResult(record, now, action, applied, idempotent, result = null) {
  const status = statusFor(record, now);
  return Object.freeze({
    schema: 'shipyard.run-controller-result.v1',
    version: VERSION,
    action,
    run_id: record.run.run_id,
    applied: Boolean(applied),
    idempotent: Boolean(idempotent),
    state: record.run.state,
    state_revision: record.run.state_revision.value,
    run: clone(record.run),
    status,
    result: clone(result),
  });
}

function rebindLease(run, ownerId, newLeaseId, now, expiresAt) {
  return contract.normalizeRunContract({
    ...clone(run),
    lease: {
      ...clone(run.lease),
      lease_id: newLeaseId,
      owner_id: ownerId,
      acquired_at: now,
      expires_at: expiresAt,
      state_revision: run.state_revision.value,
    },
  });
}

function normalizeResumeData(input = {}) {
  if (!object(input)) refuse('INVALID_INPUT', 'checkpoint data must be an object');
  rejectAuthority(input, 'checkpoint');
  const allowed = new Set(['head', 'base', 'worktree', 'clean', 'children', 'active_child', 'children_unknown', 'pr', 'checks', 'review', 'payload']);
  const output = {};
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) continue;
    if (['head', 'base', 'worktree', 'pr'].includes(key) && value !== null && value !== undefined) {
      output[key] = safeString(String(value), `checkpoint.${key}`, { whitespace: true, max: 2048 });
    } else if (key === 'children') {
      if (!Array.isArray(value) || value.length > 128) refuse('INVALID_INPUT', 'checkpoint.children must be a bounded array');
      output[key] = value.map((child, index) => safeId(child, `checkpoint.children[${index}]`));
    } else if (key === 'checks' || key === 'review' || key === 'payload') {
      if (!object(value)) refuse('INVALID_INPUT', `checkpoint.${key} must be an object`);
      output[key] = clone(value);
    } else if (key === 'clean' || key === 'active_child' || key === 'children_unknown') {
      if (typeof value !== 'boolean') refuse('INVALID_INPUT', `checkpoint.${key} must be boolean`);
      output[key] = value;
    }
  }
  if (Buffer.byteLength(stable(output), 'utf8') > 16384) refuse('INVALID_INPUT', 'checkpoint data exceeds 16KiB');
  return output;
}

function resumeEvidence(checkpoint, input) {
  const source = typeof input.revalidate === 'function'
    ? input.revalidate(clone(checkpoint && checkpoint.resume_data || {}))
    : input.evidence || input.revalidation;
  if (!object(source)) refuse('REVALIDATION_REQUIRED', 'resume requires live revalidation evidence');
  rejectAuthority(source, 'revalidation');
  if (Buffer.byteLength(stable(source), 'utf8') > 16384) refuse('INVALID_INPUT', 'revalidation evidence exceeds 16KiB');
  if (source.clean !== true) refuse('DIRTY_WORK', 'resume is blocked because owned worktree cleanliness is not proven');
  if (source.children_unknown === true || source.unknown_children === true) refuse('ACTIVE_CHILD_UNKNOWN', 'resume is blocked because child enumeration is unknown');
  if (!Array.isArray(source.children) && source.active_child !== false) refuse('ACTIVE_CHILD_UNKNOWN', 'resume is blocked because child enumeration is missing');
  if (source.active_child === true || Array.isArray(source.children) && source.children.length) refuse('ACTIVE_CHILDREN', 'resume is blocked by an active child');
  if (source.changed_head === true || source.changed_base === true || source.changed_pr_head === true) refuse('LIVE_STATE_STALE', 'resume is blocked because live repository state changed');
  const data = checkpoint && checkpoint.resume_data || {};
  const liveHead = source.head === undefined || source.head === null ? source.pr_head : source.head;
  const liveBase = source.base === undefined || source.base === null ? source.base_ref : source.base;
  if (data.head !== undefined && data.head !== null && (liveHead === undefined || liveHead === null || String(data.head) !== String(liveHead))) {
    refuse('LIVE_STATE_STALE', 'resume is blocked because the PR head differs from the checkpoint');
  }
  if (data.base !== undefined && data.base !== null && (liveBase === undefined || liveBase === null || String(data.base) !== String(liveBase))) {
    refuse('LIVE_STATE_STALE', 'resume is blocked because the base differs from the checkpoint');
  }
  if (data.worktree !== undefined && data.worktree !== null && source.worktree !== undefined && source.worktree !== null
      && String(data.worktree) !== String(source.worktree)) {
    refuse('LIVE_STATE_STALE', 'resume is blocked because the worktree differs from the checkpoint');
  }
  if (data.worktree !== undefined && data.worktree !== null && (source.worktree === undefined || source.worktree === null)) {
    refuse('LIVE_STATE_STALE', 'resume is blocked because the live worktree is not proven');
  }
  return clone(source);
}

function gitFact(cwd, args) {
  const env = { ...process.env };
  for (const key of GIT_SCOPE_KEYS) delete env[key];
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG;
  return execFileSync('git', ['-C', cwd, ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
  }).trim();
}

function executionRepository(worktree) {
  const common = repositoryIdentity(worktree);
  let declared;
  try { declared = gitFact(worktree, ['config', '--local', '--get-all', 'remote.origin.url']); }
  catch (error) {
    if (error.status !== 1) throw error;
    if (gitFact(worktree, ['remote']).split('\n').includes('origin')) {
      refuse('EPIC_REPOSITORY_UNKNOWN', 'origin is not declared in the execution repository');
    }
    return `git:${common}`;
  }
  const origins = new Set([
    ...declared.split('\n'),
    ...gitFact(worktree, ['remote', 'get-url', '--all', 'origin']).split('\n'),
    ...gitFact(worktree, ['remote', 'get-url', '--push', '--all', 'origin']).split('\n'),
  ].map(origin => originIdentity(worktree, origin)));
  if (origins.size !== 1) refuse('EPIC_REPOSITORY_UNKNOWN', 'declared, fetch and push origins resolve to different repositories');
  return origins.values().next().value;
}

function originIdentity(worktree, origin) {
  const slug = normalizeOrigin(origin);
  if (slug) return `github:${slug}`;
  if (origin.startsWith('file://') || origin && !origin.includes(':')) {
    const root = gitFact(worktree, ['rev-parse', '--show-toplevel']);
    const remote = origin.startsWith('file://') ? fileURLToPath(origin) : path.resolve(root, origin);
    return `git:${repositoryIdentity(remote)}`;
  }
  refuse('EPIC_REPOSITORY_UNKNOWN', 'the execution repository origin is unsupported or ambiguous');
}

function canonicalTicket(value) {
  return createTicketIdentity(value).ticket.toUpperCase();
}

function canonicalRef(value, field) {
  const input = safeId(value, field);
  const originPrefix = ['refs/remotes/origin/', 'origin/'].find(prefix => input.startsWith(prefix));
  const ref = originPrefix ? `refs/heads/${input.slice(originPrefix.length)}` : input;
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith('-') || ref.includes('..')
      || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) {
    refuse('INVALID_INPUT', `${field} is not a valid Git ref`);
  }
  return ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
}

function resource(repository, kind, value) {
  return { repository, kind, value };
}

function distinctResources(resources) {
  return [...new Map(resources.map(entry => [resourceKey(entry), entry])).values()]
    .sort((left, right) => resourceKey(left).localeCompare(resourceKey(right)));
}

function intersects(left, right) {
  const keys = new Set(left.map(resourceKey));
  return right.some(entry => keys.has(resourceKey(entry)));
}

function bindEpic({ graphDir, phase: inputPhase, membership } = {}) {
  const graph = fs.realpathSync(safeString(graphDir, 'graphDir', { whitespace: true, max: 2048 }));
  assertCanonicalGraph({ graphDir: graph, source: 'flag' });
  const phase = createPhaseIdentity(inputPhase).phase;
  const identity = { repository: repositoryIdentity(graph), graph_dir: graph, phase };
  const graphPath = path.join(graph, 'tickets.json');
  const stat = fs.lstatSync(graphPath);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) {
    refuse('GRAPH_NOT_CANONICAL', 'graph tickets must be a bounded regular file');
  }
  const board = JSON.parse(fs.readFileSync(graphPath, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
  if (!object(board?.tickets)) refuse('GRAPH_NOT_CANONICAL', 'graph tickets are unavailable');
  const available = new Map();
  for (const [id, row] of Object.entries(board.tickets)) {
    if (!object(row) || !/^\d+$/.test(String(row.phase)) || Number(row.phase) !== phase) continue;
    const ticket = canonicalTicket(id);
    if (available.has(ticket)) refuse('EPIC_MEMBERSHIP_MISMATCH', 'graph has duplicate canonical ticket IDs');
    available.set(ticket, row);
  }
  if (membership !== undefined && !Array.isArray(membership)) refuse('INVALID_INPUT', 'approved membership must be an array');
  const approved = (membership === undefined ? [...available.keys()] : membership.map(canonicalTicket)).sort();
  if (!approved.length || new Set(approved).size !== approved.length || approved.some(id => !available.has(id))) {
    refuse('EPIC_MEMBERSHIP_MISMATCH', 'approved tickets must be unique members of the graph phase');
  }
  let defaultRepo;
  const members = approved.map(ticket => {
    const row = available.get(ticket);
    if (row.repo != null && !REPO_SLUG.test(row.repo)) refuse('EPIC_REPOSITORY_UNKNOWN', 'graph member repository is invalid');
    const repository = row.repo == null ? (defaultRepo ??= executionRepository(graph)) : `github:${row.repo.toLowerCase()}`;
    const branch = canonicalRef(row.branch, 'ticket branch');
    const epic = row.epic == null ? null : canonicalRef(row.epic, 'epic branch');
    return { ticket, repository, branch, epic };
  });
  const binding = Object.freeze({});
  epicScopes.set(binding, { identity, key: epicKey(identity), members, graphDir });
  return binding;
}

function bindEffectTarget({ worktree, ticket, branch, canonicalBranch, ref, pr, managedWorktree, relatedBranches = [] } = {}) {
  const checkout = fs.realpathSync(safeString(worktree, 'worktree', { whitespace: true, max: 2048 }));
  const repository = executionRepository(checkout);
  const resources = [];
  const ticketId = ticket === undefined ? null : canonicalTicket(ticket);
  const branchRef = branch === undefined ? null : canonicalRef(branch, 'branch');
  if (canonicalBranch !== undefined && !branchRef) refuse('INVALID_INPUT', 'branch alias needs its observed branch');
  const affectedRef = ref === undefined ? null : canonicalRef(ref, 'ref');
  const graphBranch = canonicalBranch === undefined ? branchRef || affectedRef : canonicalRef(canonicalBranch, 'canonical branch');
  if (ticketId) resources.push(resource(repository, 'ticket', ticketId));
  if (branchRef) resources.push(resource(repository, 'ref', branchRef), resource(repository, 'ref', graphBranch));
  if (affectedRef) {
    if (typeof ref === 'string' && ref.startsWith('origin/')) refuse('INVALID_INPUT', 'use an exact ref for target ownership');
    if (branchRef && affectedRef !== branchRef && affectedRef !== graphBranch) {
      refuse('EFFECT_TARGET_UNKNOWN', 'the affected ref differs from the verified branch and its alias');
    }
    resources.push(resource(repository, 'ref', affectedRef));
  }
  if (pr !== undefined) {
    const number = typeof pr === 'string' && /^\d+$/.test(pr) ? Number(pr) : pr;
    resources.push(resource(repository, 'pr', integer(number, 'pull request')));
  }
  if (managedWorktree !== undefined) {
    const managed = fs.realpathSync(managedWorktree);
    if (gitFact(managed, ['rev-parse', '--show-toplevel']) !== managed
      || repositoryIdentity(managed) !== repositoryIdentity(checkout)
      || canonicalRef(gitFact(managed, ['symbolic-ref', 'HEAD']), 'managed branch') !== branchRef) {
      refuse('EFFECT_TARGET_UNKNOWN', 'managed worktree does not match the execution checkout and live branch');
    }
    resources.push(resource(repository, 'worktree', managed));
  }
  resources.push(...relatedBranches.map(value => resource(repository, 'ref', canonicalRef(value, 'related branch'))));
  if (!resources.length) refuse('EFFECT_TARGET_UNKNOWN', 'the effect has no verified mutation target');
  const binding = Object.freeze({});
  effectTargets.set(binding, { repository, ticket: ticketId, graphBranch, branch: branchRef,
    resources: distinctResources(resources) });
  return binding;
}

function bindRemotePrTarget({ repo, number, branch, ticket, canonicalBranch = branch, relatedBranches = [] }) {
  if (!REPO_SLUG.test(repo || '')) refuse('EFFECT_TARGET_UNKNOWN', 'the live PR repository is unknown');
  const repository = `github:${repo.toLowerCase()}`;
  const branchRef = canonicalRef(branch, 'live PR branch');
  const graphBranch = canonicalRef(canonicalBranch, 'canonical branch');
  const ticketId = ticket === undefined ? null : canonicalTicket(ticket);
  const resources = distinctResources([
    resource(repository, 'pr', integer(number, 'pull request')),
    resource(repository, 'ref', branchRef), resource(repository, 'ref', graphBranch),
    ...relatedBranches.map(ref => resource(repository, 'ref', canonicalRef(ref, 'related branch'))),
    ...(ticketId ? [resource(repository, 'ticket', ticketId)] : []),
  ]);
  const binding = Object.freeze({});
  effectTargets.set(binding, { repository, ticket: ticketId, branch: branchRef, graphBranch, resources });
  return binding;
}

function bindRemoteRefTarget({ repo, branch, ticket, relatedBranches = [] }) {
  if (!REPO_SLUG.test(repo || '')) refuse('EFFECT_TARGET_UNKNOWN', 'the remote repository is unknown');
  const repository = `github:${repo.toLowerCase()}`;
  const branchRef = canonicalRef(branch, 'remote branch');
  const ticketId = ticket === undefined ? null : canonicalTicket(ticket);
  const binding = Object.freeze({});
  effectTargets.set(binding, { repository, ticket: ticketId, branch: branchRef, graphBranch: branchRef,
    resources: distinctResources([
      resource(repository, 'ref', branchRef),
      ...relatedBranches.map(ref => resource(repository, 'ref', canonicalRef(ref, 'related branch'))),
      ...(ticketId ? [resource(repository, 'ticket', ticketId)] : []),
    ]),
  });
  return binding;
}

function verifiedTarget(binding) {
  const target = effectTargets.get(binding);
  if (!target) refuse('EFFECT_TARGET_UNKNOWN', 'the effect requires a verified live target binding');
  return target;
}

function memberAllowsTarget(members, target) {
  return members.some(member => {
    if (member.repository !== target.repository) return false;
    if (target.ticket) {
      return member.ticket === target.ticket && member.branch === target.graphBranch;
    }
    return member.epic !== null && member.epic === target.graphBranch;
  });
}

function membershipTargets(members) {
  return distinctResources(members.flatMap(({ ticket, repository, branch, epic }) => [
    resource(repository, 'ticket', ticket), resource(repository, 'ref', branch),
    ...(epic ? [resource(repository, 'ref', epic)] : []),
  ]));
}

function checkpointData(value) {
  const seen = new Set();
  function visit(item) {
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || Number.isFinite(item)) return;
    if ((!Array.isArray(item) && (!object(item) || ![Object.prototype, null].includes(Object.getPrototypeOf(item))))
        || seen.has(item)) refuse('INVALID_INPUT', 'epic data must be plain, acyclic JSON');
    seen.add(item);
    for (const child of Array.isArray(item) ? item : Object.values(item)) visit(child);
    seen.delete(item);
  }
  visit(value);
  rejectAuthority(value, 'epic data');
  return clone(value);
}

function viewEpic(scope, record) {
  return {
    identity: clone(scope.identity), mode: record?.mode || 'legacy',
    membership: record ? record.membership.slice() : [],
    owner: record ? clone(record.owner) : null,
    checkpoint: record ? clone(record.checkpoint) : null,
    ...(record?.restart ? { restart: clone(record.restart) } : {}),
  };
}

function guardedPrUnsubmitted(checkpoint, claim) {
  return claim?.status === 'linked' && claim.guarded_pr_start === true
    && ['merge', 'retarget'].includes(claim.operation.action)
    && !claim.runner && !checkpoint.recovery.sentinel_actions?.[claim.intent_id];
}

function guardedPrCanContinue(record, claim) {
  const prior = record.restart?.reconciled?.continuations?.[claim?.intent_id];
  return record.mode === 'active' && !restartPending(record) && guardedPrUnsubmitted(record.checkpoint, claim)
    && Number.isSafeInteger(claim.submission_epoch) && claim.submission_epoch < record.owner.epoch
    && prior?.stage === 'guarded-pr-unsubmitted' && prior.receipt === digest(claim);
}

function outstandingEffects(shared, targets, exceptKey = null) {
  return Object.values(shared.intents).filter(entry => entry.status !== 'settled'
    && (entry.epoch === null || epicKey(entry.identity) !== exceptKey) && intersects(entry.resources, targets));
}

function admitsContinuation(shared, target) {
  return outstandingEffects(shared, target.resources).some(entry => entry.operation.action === 'ticket-publish'
    && entry.epoch !== null && shared.protections[epicKey(entry.identity)]?.legacy_targets);
}

function targetProtection(shared, target, { includeLegacy = false } = {}) {
  const entries = Object.values(shared.protections).filter(entry => includeLegacy || !entry.legacy_targets);
  const known = new Map();
  for (const entry of entries) {
    for (const owned of entry.legacy_targets || entry.targets) {
      if (owned.repository !== target.repository) continue;
      const key = resourceKey(owned);
      if (!known.has(key)) known.set(key, []);
      known.get(key).push(entry);
    }
  }
  const matches = new Set(target.resources.flatMap(entry => known.get(resourceKey(entry)) || []));
  if (matches.size === 1) return { status: 'protected', protection: clone(matches.values().next().value) };
  const ambiguous = !target.graphBranch;
  if (matches.size > 1 || ambiguous && known.size) return { status: 'hold' };
  return { status: 'legacy' };
}

function sameIntent(left, right) {
  return left && right && (left.fingerprint === right.fingerprint
    || STAGED_ACTIONS.has(left.operation.action) && left.fingerprint === right.original_fingerprint
      && stable(left.operation) === stable(right.operation)) && left.epoch === right.epoch
    && left.lease_id === right.lease_id && left.owner_id === right.owner_id;
}

function assertRecoveredPublication(record, scope, shared, details, epoch) {
  const proof = details.predecessor_receipt;
  if (!proof) return;
  const attempt = record.checkpoint.recovery.admission?.attempts[details.attempt];
  const key = intentKey(scope.identity, details.attempt);
  const claim = shared.intents[key];
  const native = attempt?.native_dispatch;
  if (proof.epoch >= epoch || details.owner_epoch !== epoch || attempt?.epoch !== proof.epoch
      || attempt?.status !== 'settled' || attempt.plan !== proof.plan_digest
      || attempt.worktree !== details.worktree || attempt.ticket !== details.ticket
      || attempt.repository !== details.repository || attempt.branch !== details.initial_ref
      || attempt.base?.oid !== details.base_oid || attempt.base?.base !== details.base
      || native?.dispatch_id !== details.dispatch_id || native?.receipt_store !== details.boundary_store
      || native?.receipt_digest !== proof.receipt_digest || native?.quiescent !== true
      || claim?.status !== 'settled' || claim.epoch !== proof.epoch || claim.fingerprint !== attempt.fingerprint
      || claim.settlement?.disposition !== 'applied' || claim.settlement.evidence?.receipt_digest !== proof.receipt_digest
      || digest(record.checkpoint.intents[key]) !== digest(claim)) {
    refuse('EFFECT_HELD', 'the original recovered publication authority changed');
  }
}

function aggregateReadinessReceipt(claim, { legacy = false, keepEmptyProgress = false } = {}) {
  const { runner: _runner, ...stableClaim } = claim;
  if (stableClaim.progress) {
    const { readiness_attempt_epoch: _attempt, ...progress } = stableClaim.progress;
    if (!legacy && progress.ready === 'running') delete progress.ready;
    if (legacy || keepEmptyProgress || Object.keys(progress).length) stableClaim.progress = progress;
    else delete stableClaim.progress;
  }
  return digest(stableClaim);
}

function aggregateReadinessContinuation(record, claim) {
  if (claim?.operation.action !== 'aggregate-ready') return null;
  const { pr, head, baseOid } = claim.operation.details;
  const observation = { intent_id: claim.intent_id, pr, head, base_oid: baseOid };
  if (claim.status === 'settled') {
    const local = record?.checkpoint?.intents?.[intentKey(claim.identity, claim.intent_id)];
    return local?.status === 'linked' && claim.settlement && sameIntent(local, claim) ? observation : null;
  }
  if (claim.status !== 'linked') return null;
  const proof = record?.restart?.reconciled?.continuations?.[claim.intent_id];
  const untouched = proof?.stage === 'untouched';
  if (!untouched && proof?.stage !== 'verified-unapplied-readiness') return null;
  const matches = aggregateReadinessReceipt(claim) === proof.receipt
    || aggregateReadinessReceipt(claim, { legacy: true }) === proof.receipt
    || untouched && aggregateReadinessReceipt(claim, { keepEmptyProgress: true }) === proof.receipt;
  return matches && (untouched || digest(observation) === digest(proof.observation)) ? observation : null;
}

function reviewRequestCanContinue(claim) {
  const settlement = claim?.settlement;
  const proof = settlement?.evidence;
  if (claim?.status !== 'settled' || proof?.reference !== 'review-rerequest-readback'
      || !object(proof.steps) || !Array.isArray(proof.reviewers)) return false;
  if (settlement.disposition === 'not_applied') return proof.reviewers.length === 0;
  if (settlement.disposition !== 'applied' || !proof.reviewers.length) return false;
  if (proof.complete !== undefined) return proof.complete === false;
  const retained = claim.progress?.review?.steps;
  const steps = ['coderabbit', 'request'];
  return steps.some(step => object(proof.steps[step])) && steps.some(step =>
    !object(proof.steps[step]) && !(retained?.[step]?.done === true && retained[step].result === false));
}

function reviewRequestIntent(repo, number, head, predecessor) {
  return 'review-' + digest(predecessor ? [repo.toLowerCase(), number, head, predecessor] : [repo.toLowerCase(), number, head]);
}

function assertNoOrphanEpic(shared, scope) {
  if (shared.protections[scope.key] || Object.values(shared.intents).some(entry =>
    entry.epoch !== null && epicKey(entry.identity) === scope.key)) {
    refuse('EPIC_RECONCILIATION_REQUIRED', 'repository authority contains an epic whose graph record is missing');
  }
}

function writeProtection(shared, scope, record, { allowLegacyEffects = false } = {}) {
  const existing = shared.protections[scope.key];
  if (existing && (existing.epoch > record.owner.epoch
    || existing.epoch === record.owner.epoch && existing.lease_id !== record.owner.lease_id)) {
    refuse('SESSION_FENCED', 'repository protection names a different owner at this or a later epoch');
  }
  const targets = distinctResources([...record.targets, ...(existing?.legacy_targets || existing?.targets || [])]);
  if (Object.entries(shared.protections).some(([key, entry]) => key !== scope.key
      && intersects(entry.legacy_targets || entry.targets, targets))) {
    refuse('EFFECT_HELD', 'another epic protects a target in the approved membership');
  }
  const pending = outstandingEffects(shared, targets, scope.key);
  if (pending.some(entry => !(allowLegacyEffects && entry.epoch === null))) {
    refuse('EFFECT_HELD', 'an outstanding repository effect intersects the approved membership');
  }
  const compatibility = record.mode === 'legacy' ? {
    mode: 'active', legacy_targets: targets,
    targets: [resource('git:' + path.join(scope.identity.graph_dir, 'runs', '.legacy-binding'),
      'ref', 'refs/shipyard/legacy/' + digest(record.identity))],
  } : { mode: record.mode, targets };
  shared.protections[scope.key] = { identity: record.identity, ...compatibility,
    epoch: record.owner.epoch, lease_id: record.owner.lease_id };
}

function createRunController(options = {}) {
  if (!object(options)) refuse('INVALID_INPUT', 'controller options must be an object');
  const clock = options.now || options.clock || (() => Date.now());
  const store = options.store || createRunStore({ ...options, now: clock });
  const ownerId = safeId(options.owner_id || options.ownerId || `owner-${process.pid}-${crypto.randomBytes(6).toString('hex')}`, 'owner_id');
  const leaseTtlMs = Number.isSafeInteger(options.leaseTtlMs) && options.leaseTtlMs > 0 ? options.leaseTtlMs : DEFAULT_LEASE_TTL_MS;
  const retryLimit = Number.isSafeInteger(options.retryLimit) && options.retryLimit > 0 ? options.retryLimit : DEFAULT_RETRY_LIMIT;
  const retryBackoffMs = Number.isSafeInteger(options.retryBackoffMs) && options.retryBackoffMs >= 0 ? options.retryBackoffMs : DEFAULT_RETRY_BACKOFF_MS;
  const authorities = new Map();
  const graphStores = new Map();
  const epicOwners = new WeakMap();
  const newReservations = new Set();
  let effectStore;

  function scopeFor(binding) {
    const scope = epicScopes.get(binding);
    if (!scope) refuse('EPIC_BINDING_REQUIRED', 'a verified graph and phase binding is required');
    return scope;
  }

  function graphStore(scope) {
    if (!graphStores.has(scope.identity.graph_dir)) {
      if (fs.realpathSync(scope.graphDir) !== scope.identity.graph_dir) refuse('SCOPE_MISMATCH', 'the verified graph alias moved');
      graphStores.set(scope.identity.graph_dir, createGraphRunStore(scope.graphDir, { ...options, now: clock }));
    }
    return graphStores.get(scope.identity.graph_dir);
  }

  function effects() {
    effectStore ??= createRepositoryEffectStore({ now: clock, lockWaitMs: options.lockWaitMs });
    return effectStore;
  }

  function epicRecord(state, scope) {
    const entries = Object.values(state.epics || {});
    if (entries.some(({ identity }) => identity.repository !== scope.identity.repository)) {
      refuse('SCOPE_MISMATCH', 'the run store belongs to a different canonical repository');
    }
    return state.epics?.[scope.key] || null;
  }

  function readEpic(binding) {
    const scope = scopeFor(binding);
    const record = epicRecord(graphStore(scope).read(), scope);
    if (!record) assertNoOrphanEpic(effects().read(), scope);
    return viewEpic(scope, record);
  }

  function ownerBinding(binding) {
    const session = epicOwners.get(binding);
    if (!session) refuse('EPIC_OWNER_REQUIRED', 'a process-local epic owner binding is required');
    return session;
  }

  function currentEpic(state, session, now) {
    const record = epicRecord(state, session.scope);
    if (!record || record.owner.owner_id !== session.owner_id || record.owner.lease_id !== session.lease_id
        || record.owner.epoch !== session.epoch) {
      refuse('SESSION_FENCED', 'the epic lease belongs to another owner or epoch');
    }
    if (record.owner.expires_at <= now) refuse('LEASE_EXPIRED', 'the epic lease has expired');
    return record;
  }

  function attachEpic(graphDir, reference, { publication = false } = {}) {
    let verified;
    if (publication) {
      try { verified = typeof reference === 'string' ? JSON.parse(reference) : reference; }
      catch { refuse('EPIC_OWNER_REQUIRED', 'the publication binding is malformed'); }
      const graph = fs.realpathSync(graphDir);
      if (!object(verified) || verified.graph_dir !== graph || verified.repository !== repositoryIdentity(graph)
          || !Number.isSafeInteger(verified.phase) || !Number.isSafeInteger(verified.epoch)
          || typeof verified.lease_id !== 'string') {
        refuse('EPIC_OWNER_REQUIRED', 'the publication binding must name the canonical graph, phase and owner epoch');
      }
    } else {
      verified = require('./front.cjs').authenticateEpicBinding(graphDir, reference);
    }
    const scope = scopeFor(bindEpic({ graphDir, phase: verified.phase }));
    return graphStore(scope).transact((state, now) => {
      const current = epicRecord(state, scope);
      const session = { scope, owner_id: current?.owner.owner_id, lease_id: verified.lease_id, epoch: verified.epoch };
      const record = currentEpic(state, session, now);
      checkProtection(effects().read(), scope, record);
      if (restartPending(record) && record.restart.stage !== 'reconciling') {
        refuse('EFFECT_HELD', 'the restart has closed epic intake');
      }
      if (record.owner.heartbeat_at > now || record.requested_mode || (!publication && record.mode !== 'active')) {
        refuse('EFFECT_HELD', 'the epic does not admit effects through this binding');
      }
      const owner = Object.freeze({ ...clone(scope.identity), lease_id: verified.lease_id, epoch: verified.epoch });
      epicOwners.set(owner, session);
      return owner;
    });
  }

  function withEpicOwner(binding, fn) {
    const session = ownerBinding(binding);
    return graphStore(session.scope).transact((state, now) => fn(currentEpic(state, session, now), session.scope, now));
  }

  function attachRestartOwner(graphDir, reference, { transition, enrollment } = {}) {
    if (!object(enrollment) || !transition) refuse('EPIC_OWNER_REQUIRED', 'a bound enrollment and restart are required');
    const binding = attachEpic(graphDir, reference, { publication: true });
    return withEpicOwner(binding, (record) => {
      if (record.owner.owner_id !== ownerId || record.owner.pid !== process.pid
          || record.restart?.id !== transition || record.restart.stage !== 'complete'
          || digest(record.restart.approval?.approval?.enrollment ?? null) !== digest(enrollment)) {
        refuse('EPIC_OWNER_REQUIRED', 'the completed native restart is not bound to this worker and enrollment');
      }
      return binding;
    });
  }

  function checkReconciliation(scope, record, reason) {
    const proof = typeof options.reconcileEpic === 'function'
      ? options.reconcileEpic({ ...viewEpic(scope, record), reason }) : null;
    if (!object(proof) || proof.owner_quiescent !== true || proof.local_effects_accounted !== true
        || proof.lease_id !== record.owner.lease_id || proof.epoch !== record.owner.epoch
        || !object(proof.evidence) || !Object.keys(proof.evidence).length || typeof proof.then === 'function') {
      refuse('EPIC_RECONCILIATION_REQUIRED', 'the host must establish previous owner and local effect quiescence');
    }
    return { lease_id: proof.lease_id, epoch: proof.epoch, evidence: checkpointData(proof.evidence) };
  }

  function beginEpic(binding, { mode = 'active', targets = [] } = {}) {
    const scope = scopeFor(binding);
    const graph = graphStore(scope);
    if (!['active', 'draining'].includes(mode)) refuse('INVALID_INPUT', 'an epic starts active or draining');
    if (!Array.isArray(targets)) refuse('INVALID_INPUT', 'verified targets must be an array');
    const observed = targets.map(verifiedTarget);
    const before = epicRecord(graph.read(), scope);
    if (before?.restart) refuse('EFFECT_HELD', 'resume this epic through the controlled restart');
    let reconciliation;
    if (before) {
      if (before.owner.expires_at > nowValue(clock)) refuse('EPIC_LEASE_HELD', 'the epic has a live controller');
      reconciliation = checkReconciliation(scope, before, 'takeover');
    }
    const record = graph.transact((state, now) => {
      const current = epicRecord(state, scope);
      if (current && current.owner.expires_at > now) refuse('EPIC_LEASE_HELD', 'the epic has a live controller');
      if (stable(current) !== stable(before)) refuse('EPIC_RECONCILIATION_REQUIRED', 'the epic changed during owner reconciliation');
      if (!current) assertNoOrphanEpic(effects().read(), scope);
      const owner = { owner_id: ownerId, lease_id: leaseId(), epoch: current ? current.owner.epoch + 1 : 0,
        pid: process.pid, acquired_at: now, heartbeat_at: now, expires_at: now + leaseTtlMs,
        ...(reconciliation ? { reconciliation } : {}) };
      const next = current ? { ...current, owner } : {
        schema: EPIC_SCHEMA, version: VERSION, identity: scope.identity, owner,
        mode: 'legacy', requested_mode: mode,
        members: scope.members, membership: scope.members.map(({ ticket }) => ticket),
        targets: membershipTargets(scope.members),
        checkpoint: { schema: EPIC_CHECKPOINT_SCHEMA, version: VERSION,
          ...Object.fromEntries(CHECKPOINT_FIELDS.map(field => [field, {}])) },
      };
      if (observed.some(target => !memberAllowsTarget(next.members, target))) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'target cannot be associated with an approved epic member');
      }
      next.targets = distinctResources([...next.targets, ...observed.flatMap(target => target.resources)]);
      state.epics ??= {};
      state.epics[scope.key] = next;
      return next;
    });
    const owner = Object.freeze({ ...clone(scope.identity), lease_id: record.owner.lease_id, epoch: record.owner.epoch });
    epicOwners.set(owner, { scope, owner_id: ownerId, lease_id: owner.lease_id, epoch: owner.epoch });
    return withEpicOwner(owner, (current) => {
      if (current.requested_mode || current.mode !== 'legacy') {
        effects().transact(shared => {
          if (current.requested_mode) {
            const targets = [...current.targets, ...(shared.protections[scope.key]?.targets || [])];
            const draining = outstandingEffects(shared, targets, scope.key).some(entry => entry.epoch === null);
            current.mode = draining ? 'draining' : current.requested_mode;
            delete current.requested_mode;
          }
          writeProtection(shared, scope, current, { allowLegacyEffects: current.mode !== 'active' });
        });
      }
      return { ...viewEpic(scope, current), binding: owner };
    });
  }

  function updateEpic(binding, update, { closeNativeIntake = false } = {}) {
    if (typeof update !== 'function' || update.constructor.name === 'AsyncFunction') {
      refuse('INVALID_INPUT', 'epic update must be a synchronous callback');
    }
    return withEpicOwner(binding, (record, scope, now) => {
      if (restartPending(record)) refuse('EFFECT_HELD', 'the restart has closed checkpoint intake');
      const checkpoint = clone(record.checkpoint);
      const outcome = update(checkpoint, viewEpic(scope, record));
      if (outcome && typeof outcome.then === 'function') refuse('INVALID_INPUT', 'epic updates must be synchronous');
      if (stable(checkpoint.intents) !== stable(record.checkpoint.intents)) {
        refuse('INVALID_INPUT', 'effect intents can only change through the fenced effect operations');
      }
      record.checkpoint = checkpointData(checkpoint);
      if (closeNativeIntake) {
        const enrollment = record.restart?.approval?.approval?.enrollment;
        const withdrawal = record.checkpoint.recovery?.rollback_authority;
        const coordinator = record.checkpoint.recovery?.coordinator;
        if (record.mode !== 'active' || record.restart?.stage !== 'complete' || !enrollment
            || coordinator?.intake !== false || coordinator.enrollment_id !== enrollment.id
            || !withdrawal?.native_restart || withdrawal.grant_digest !== enrollment.digest
            || withdrawal.integration_oid !== coordinator.integration_oid) {
          refuse('EFFECT_HELD', 'the native intake fence requires the current enrolled owner and withdrawal');
        }
        record.mode = 'rollback';
      }
      record.owner.heartbeat_at = Math.max(record.owner.heartbeat_at, now);
      record.owner.expires_at = Math.max(record.owner.expires_at, now + leaseTtlMs);
      return viewEpic(scope, record);
    });
  }

  function checkProtection(shared, scope, record) {
    const marker = shared.protections[scope.key];
    const mode = restartPending(record) && record.restart.stage !== 'closing' ? fencedMode(record) : record.mode;
    if (!marker || marker.epoch !== record.owner.epoch || marker.lease_id !== record.owner.lease_id
        || (marker.legacy_targets ? 'legacy' : marker.mode) !== mode) {
      refuse('EFFECT_HELD', 'repository protection has not been reconciled with the current epic owner');
    }
    return marker;
  }

  function verifyMergeHandoff(record, scope, parent, child, publication) {
    const shared = effects().read();
    checkProtection(shared, scope, record);
    const id = canonicalTicket(parent);
    const childId = child == null ? null : canonicalTicket(child);
    const handoff = record.checkpoint.handoff[id];
    const source = handoff?.parent;
    const member = record.members.find(row => row.ticket === id);
    if ((!publication && record.mode !== 'active') || !member || handoff?.status !== 'verified' || source?.ticket !== id
        || member.repository !== `github:${handoff.repository}` || member.epic !== `refs/heads/${handoff.epic}`
        || !Number.isSafeInteger(source.number) || source.number < 1 || typeof source.branch !== 'string'
        || !validOid(source.headOid) || !validOid(handoff.landingOid) || !validOid(handoff.targetOid)
        || !handoff.target || handoff.targetRef !== `refs/remotes/origin/${handoff.target}`
        || !object(handoff.children) || !object(handoff.childBases)
        || childId && !Object.hasOwn(handoff.children, childId)) return null;
    const attempts = [{ ...source, intentId: handoff.intentId, formerBase: handoff.target, action: 'merge' }];
    for (const [ticket, row] of Object.entries(handoff.children)) {
      if (!record.membership.includes(ticket) || handoff.childBases[ticket] !== handoff.target) return null;
      if (row?.status === 'absent') continue;
      if (row?.status !== 'verified' || row.observedBase !== handoff.target || !row.intentId) return null;
      attempts.push({ ...row, action: 'retarget' });
    }
    for (const attempt of attempts) {
      const key = intentKey(scope.identity, attempt.intentId);
      const local = record.checkpoint.intents[key];
      const claim = shared.intents[key];
      if (!claim && (!local || local.status === 'settled' && local.settlement.disposition === 'not_applied')) {
        if (attempt.action === 'merge' && handoff.outcome !== 'external') return null;
        continue;
      }
      if (!sameIntent(local, claim) || local.status !== 'settled' || claim.status !== 'settled'
          || claim.settlement.disposition !== 'applied' || claim.operation.action !== attempt.action
          || claim.operation.head !== attempt.headOid || claim.operation.base !== attempt.formerBase
          || !claim.resources.some(target => target.kind === 'pr' && target.repository === member.repository
            && target.value === attempt.number)) return null;
    }
    return clone(handoff);
  }

  function readMergeHandoff(binding, parent, child, { publication = false } = {}) {
    return withEpicOwner(binding, (record, scope) => verifyMergeHandoff(record, scope, parent, child, publication));
  }

  function recordRestartRepair(binding, id, claimFingerprint, previous, observation) {
    return withEpicOwner(binding, (record, scope) => {
      const shared = effects().read();
      checkProtection(shared, scope, record);
      const key = intentKey(scope.identity, id);
      const claim = shared.intents[key];
      const local = record.checkpoint.intents[key];
      const repairs = record.checkpoint.recovery.base_repairs ??= {};
      if (record.restart?.stage !== 'reconciling' || claim?.operation.action !== 'base-repair'
          || !sameIntent(local, claim) || claim.status !== 'linked' || local.status !== 'linked'
          || claim.fingerprint !== claimFingerprint || digest(repairs[id] || null) !== previous
          || observation.adopted_epoch !== null) {
        refuse('EFFECT_HELD', 'the restart has no matching cascade repair observation');
      }
      repairs[id] = checkpointData(observation);
    });
  }

  function setEpicMode(binding, mode) {
    const { scope } = ownerBinding(binding);
    const before = withEpicOwner(binding, clone);
    if (before.restart) refuse('EFFECT_HELD', 'the controlled restart owns this epic mode');
    if (mode !== before.mode && mode !== EPIC_TRANSITIONS[before.mode]) {
      refuse('INVALID_INPUT', 'epic mode transition is unavailable');
    }
    if (mode === before.mode) return viewEpic(scope, before);
    if (mode === 'active' || mode === 'legacy') checkReconciliation(scope, before, mode === 'active' ? 'activate' : 'rollback-complete');
    return withEpicOwner(binding, (record) => {
      if (stable(record) !== stable(before)) refuse('EPIC_RECONCILIATION_REQUIRED', 'the epic changed during mode reconciliation');
      effects().transact(shared => {
        if (mode === 'legacy') {
          const existing = shared.protections[scope.key];
          const pending = Object.values(shared.intents).some(entry => entry.status !== 'settled'
            && (epicKey(entry.identity) === scope.key || intersects(entry.resources, existing?.targets || record.targets)));
          if (pending || Object.values(record.checkpoint.intents).some(entry => entry.status !== 'settled')) {
            refuse('EFFECT_HELD', 'rollback still has effects to reconcile');
          }
          if (existing && (existing.epoch !== record.owner.epoch || existing.lease_id !== record.owner.lease_id)) {
            refuse('SESSION_FENCED', 'rollback protection belongs to another owner or epoch');
          }
          delete shared.protections[scope.key];
        } else {
          writeProtection(shared, scope, { ...record, mode }, { allowLegacyEffects: mode !== 'active' });
        }
      });
      record.mode = mode;
      return viewEpic(scope, record);
    });
  }

  function requestRestart(binding, direction, approval) {
    const scope = scopeFor(binding);
    const graph = graphStore(scope);
    if (!['activate', 'resume', 'rollback', 'bind-legacy'].includes(direction)) refuse('INVALID_INPUT', 'unknown restart direction');
    const from = ['rollback', 'resume'].includes(direction) ? 'active' : 'legacy';
    graph.transact((state, now) => {
      let record = epicRecord(state, scope);
      if (restartPending(record)) {
        if (record.restart.direction !== direction) refuse('EFFECT_HELD', 'another transition has closed intake for this epic');
        return;
      }
      if (record?.restart?.direction === direction && record.mode === (independentRestart(direction) ? 'active' : 'legacy')
          && (direction !== 'resume' || effectProcessPresent(record.owner.pid))
          && (direction !== 'bind-legacy' || record.owner.expires_at > now)) return;
      const withdrawal = record?.checkpoint?.recovery?.rollback_authority;
      const completedEnrollment = record?.restart?.approval?.approval?.enrollment;
      const proposedEnrollment = approval?.approval?.enrollment;
      const fencedWithdrawal = direction === 'rollback' && record?.mode === 'rollback'
        && withdrawal?.native_restart === true && completedEnrollment?.id === proposedEnrollment?.id
        && withdrawal.grant_digest === proposedEnrollment?.digest && withdrawal.integration_oid === proposedEnrollment?.integration_oid;
      if (((record?.mode || 'legacy') !== from && !fencedWithdrawal) || record?.requested_mode) {
        refuse('EFFECT_HELD', 'the epic is in a different mode or has an unresolved activation');
      }
      if (record && stable(record.members) !== stable(scope.members)) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'the phase membership changed since the epic was bound');
      }
      const priorOwner = record ? clone(record.owner) : null;
      if (!record) {
        assertNoOrphanEpic(effects().read(), scope);
        const owner = { owner_id: ownerId, lease_id: leaseId(), epoch: 0,
          pid: process.pid, acquired_at: now, heartbeat_at: now, expires_at: now + leaseTtlMs };
        record = { schema: EPIC_SCHEMA, version: VERSION, identity: scope.identity, owner,
          mode: 'legacy', members: scope.members, membership: scope.members.map(({ ticket }) => ticket),
          targets: membershipTargets(scope.members),
          checkpoint: { schema: EPIC_CHECKPOINT_SCHEMA, version: VERSION,
            ...Object.fromEntries(CHECKPOINT_FIELDS.map(field => [field, {}])) } };
        state.epics ??= {};
        state.epics[scope.key] = record;
      }
      if (record.restart) (record.restart_history ??= []).push(record.restart);
      record.restart = { id: crypto.randomUUID(), direction, stage: 'closing', requested_at: now,
        prior_owner: priorOwner,
        prior_writer: record.coordinator_writer ? clone(record.coordinator_writer) : null,
        prior_checkpoint: clone(record.checkpoint), approval: checkpointData(approval), holds: [] };
    });
    return graph.transact(state => {
      const record = epicRecord(state, scope);
      if (record.restart.stage === 'closing') {
        record.mode = fencedMode(record);
        effects().transact(shared => writeProtection(shared, scope, record, { allowLegacyEffects: true }));
        record.restart.stage = 'draining';
      }
      return viewEpic(scope, record);
    });
  }

  function changeRestart(binding, id, operation) {
    const scope = scopeFor(binding);
    const graph = graphStore(scope);
    return graph.transact((state, now) => {
      const record = epicRecord(state, scope);
      if (!record?.restart || record.restart.id !== id || stable(record.members) !== stable(scope.members)) {
        refuse('EPIC_RECONCILIATION_REQUIRED', 'the restart or its approved members changed');
      }
      return operation({ record, scope, state, now, restart: record.restart });
    });
  }

  function restartHold(binding, id, holds) {
    return changeRestart(binding, id, ({ record, scope, restart }) => {
      if (restart.stage !== 'complete') restart.holds = checkpointData(holds);
      return viewEpic(scope, record);
    });
  }

  function takeRestart(binding, id, { quiescence, ownerPid } = {}) {
    return changeRestart(binding, id, ({ record, scope, restart, now }) => {
      if (!['draining', 'reconciling', 'publishing'].includes(restart.stage)) {
        refuse('EFFECT_HELD', 'the restart has no closed intake to take over');
      }
      if (!object(quiescence) || quiescence.transition !== id || !Number.isSafeInteger(ownerPid) || ownerPid < 2
          || !effectProcessPresent(ownerPid)) {
        refuse('EPIC_RECONCILIATION_REQUIRED', 'a bound quiescence receipt and coordinator PID are required');
      }
      const interrupted = record.owner.pid !== ownerPid && quiescence.interrupted_epoch === record.owner.epoch
        && quiescence.interrupted_lease === record.owner.lease_id;
      const newEpoch = restart.stage === 'draining' || record.owner.expires_at <= now || interrupted;
      if (!newEpoch && record.owner.pid !== ownerPid) refuse('EPIC_LEASE_HELD', 'the restart is held by another coordinator');
      if (newEpoch) {
        const previous = record.owner;
        if (restart.stage === 'draining' && restart.prior_owner && effectProcessPresent(restart.prior_owner.pid)
            || restart.stage !== 'draining' && effectProcessPresent(previous.pid)) {
          refuse('EFFECT_HELD', 'the prior coordinator still exists');
        }
        record.owner = { owner_id: ownerId, lease_id: leaseId(), epoch: previous.epoch + 1,
          pid: ownerPid, acquired_at: now, heartbeat_at: now, expires_at: now + leaseTtlMs,
          reconciliation: { lease_id: previous.lease_id, epoch: previous.epoch, evidence: checkpointData(quiescence) } };
        restart.stage = 'reconciling';
        delete record.coordinator_writer;
        delete restart.publication;
        record.mode = fencedMode(record);
      }
      effects().transact(shared => writeProtection(shared, scope, { ...record, mode: fencedMode(record) }, { allowLegacyEffects: true }));
      restart.quiescence = checkpointData(quiescence);
      restart.holds = [];
      const reference = Object.freeze({ ...clone(scope.identity), lease_id: record.owner.lease_id, epoch: record.owner.epoch });
      epicOwners.set(reference, { scope, owner_id: record.owner.owner_id, ...reference });
      return reference;
    });
  }

  function restartInventory(binding, id) {
    return changeRestart(binding, id, ({ record, scope }) => clone(restartInventoryData(record, scope)));
  }

  function restartReviewObservation(binding, transition, id, expected) {
    return withEpicOwner(binding, (record, scope) => {
      const shared = effects().read();
      checkProtection(shared, scope, record);
      const key = intentKey(scope.identity, id);
      const local = record.checkpoint.intents[key];
      const claim = shared.intents[key];
      const linked = claim?.status === 'linked' && ['prepared', 'linked'].includes(local?.status)
        && Number.isSafeInteger(claim.submitter_pid) && claim.submitter_pid > 1 && claim.submission_epoch === claim.epoch;
      const reserved = local?.status === 'prepared' && claim?.status === 'reserved'
        && claim.submitter_pid === undefined && claim.submission_epoch === undefined
        && claim.review_helper_group === undefined;
      if (record.restart?.id !== transition || record.restart.stage !== 'reconciling'
          || !sameIntent(local, claim) || (!linked && !reserved)
          || claim.operation.action !== 'review-rerequest' || claim.epoch === null
          || Object.hasOwn(claim.operation.details, 'duty') || claim.epoch >= record.owner.epoch
          || digest({ local, claim }) !== expected) {
        refuse('RESTART_EFFECT', 'the reviewer observation lacks its exact restart reservation');
      }
      const prs = claim.resources.filter(item => item.kind === 'pr');
      const { branch, canonical_branch: graphBranch, head, base, details } = claim.operation;
      const { repository, value: number } = prs[0] || {};
      const repo = repository?.slice('github:'.length);
      const target = { repository, ticket: details.ticket, branch, graphBranch, resources: claim.resources };
      const actual = targetProtection(shared, target);
      if (prs.length !== 1 || repository !== 'github:' + repo || !REPO_SLUG.test(repo || '')
          || !validOid(head) || !validOid(details.base_oid) || !base || !branch?.startsWith('refs/heads/')
          || id !== reviewRequestIntent(repo, number, head, details.retry_of)
          || !memberAllowsTarget(record.members, target)
          || actual.status !== 'protected' || epicKey(actual.protection.identity) !== scope.key) {
        refuse('RESTART_EFFECT', 'the reviewer observation lacks an exact protected PR revision');
      }
      return { subject: { repo, number, branch: branch.slice('refs/heads/'.length), head, base, baseOid: details.base_oid },
        review: clone(claim.progress?.review) };
    });
  }

  function legacyStatusRevision(claim) {
    const { operation, intent_id: id } = claim;
    const { repo, pr: number, description, baseline, target_url: targetUrl, retry_of: retryOf } = operation.details;
    const { branch: headRef, canonical_branch: graphRef, head, base: baseOid } = operation;
    const baseRefs = claim.resources.filter(item => item.kind === 'ref' && item.value !== headRef);
    const baseRef = baseRefs[0]?.value;
    const tickets = claim.resources.filter(item => item.kind === 'ticket');
    const marker = typeof targetUrl === 'string' && /[?&]shipyard_status=([^&]+)/.exec(targetUrl)?.[1];
    if (!REPO_SLUG.test(repo || '') || repo !== repo.toLowerCase() || !Number.isSafeInteger(number) || number < 1
        || headRef !== graphRef || !headRef?.startsWith('refs/heads/') || baseRefs.length !== 1
        || !baseRef?.startsWith('refs/heads/') || tickets.length > 1 || !validOid(head) || !validOid(baseOid)
        || typeof description !== 'string' || !description || !marker || !marker.startsWith(id + '-')
        || !/^[a-f0-9]{32}$/.test(marker.slice(id.length + 1))
        || retryOf !== undefined && !/^trailer-[0-9a-f]{64}$/.test(retryOf)
        || baseline !== null && (!Number.isSafeInteger(baseline) || baseline < 1)) {
      refuse('EFFECT_HELD', 'the architecture status lacks an exact PR revision and marker');
    }
    const branch = headRef.slice('refs/heads/'.length), base = baseRef.slice('refs/heads/'.length);
    const subject = { repo, number, branch, head, base, baseOid };
    const target = verifiedTarget(bindRemotePrTarget({ repo, number, branch, ticket: tickets[0]?.value, relatedBranches: [base] }));
    if (id !== legacyStatusIntent(subject, description, retryOf)
        || targetUrl !== `https://github.com/${repo}/pull/${number}/commits/${head}?`
          + new URLSearchParams({ shipyard_status: marker, base: baseOid })
        || stable(claim.resources) !== stable(target.resources)
        || claim.fingerprint !== digest({ operation, resources: claim.resources })) {
      refuse('EFFECT_HELD', 'the architecture status lacks an exact PR revision and marker');
    }
    return { subject, target };
  }

  function checkLegacyStatusPredecessor(record, scope, shared, claim, subject) {
    const details = claim.operation.details;
    if (details.retry_of === undefined) return;
    const previous = shared.intents[intentKey(scope.identity, details.retry_of)];
    const proof = previous?.settlement?.evidence;
    const transition = [record?.restart, ...(record?.restart_history || [])]
      .find(row => row?.id === proof?.restart);
    if (previous?.status !== 'settled' || previous.epoch !== null || previous.lease_id !== null
        || previous.operation.action !== LEGACY_STATUS || previous.operation.details.status_protocol !== 1
        || previous.runner?.submitted !== undefined || previous.settlement.disposition !== 'not_applied'
        || transition?.stage !== 'complete' || transition.quiescence?.transition !== transition.id
        || stable(proof) !== stable({ ...legacyStatusEvidence(previous, null), base_ref: subject.base, restart: transition.id })
        || stable(claim.resources) !== stable(previous.resources)
        || stable(subject) !== stable(legacyStatusRevision(previous).subject)
        || details.description !== previous.operation.details.description) {
      refuse('EFFECT_HELD', 'the renewed architecture status requires its exact unsubmitted restart receipt');
    }
  }

  function withRestartLegacyStatus(binding, transition, id, expected, callback) {
    return withEpicOwner(binding, (record, scope) => effects().transact(shared => {
      const protection = checkProtection(shared, scope, record);
      const key = intentKey(scope.identity, id);
      const local = record.checkpoint.intents[key] ?? null;
      const claim = shared.intents[key] ?? null;
      const operation = claim?.operation;
      const details = operation?.details;
      const runner = claim?.runner;
      const stopped = pid => Number.isSafeInteger(pid) && pid > 1 && !effectProcessPresent(pid);
      if (record.restart?.id !== transition || record.restart.stage !== 'reconciling'
          || record.restart.quiescence?.transition !== transition || protection.legacy_targets
          || local || claim?.status !== 'linked' || claim.epoch !== null || claim.lease_id !== null
          || operation.action !== LEGACY_STATUS || details.status_protocol !== 1
          || digest({ local, claim }) !== expected
          || claim.fingerprint !== digest({ operation, resources: claim.resources })
          || !stopped(details.submitter_pid) || runner && (!stopped(runner.pid)
            || !Number.isSafeInteger(runner.group) || runner.group <= 1 || effectProcessPresent(-runner.group)
            || runner.submitted !== undefined && runner.submitted !== true)) {
        refuse('RESTART_EFFECT', 'the architecture status lacks its exact stopped legacy reservation');
      }
      const { subject, target } = legacyStatusRevision(claim);
      const actual = targetProtection(shared, target);
      if (!memberAllowsTarget(record.members, target)
          || actual.status !== 'protected' || epicKey(actual.protection.identity) !== scope.key) {
        refuse('RESTART_EFFECT', 'the architecture status lacks an exact protected PR revision and marker');
      }
      checkLegacyStatusPredecessor(record, scope, shared, claim, subject);
      return callback(claim, subject);
    }));
  }

  function restartLegacyStatusObservation(binding, transition, id, expected) {
    return withRestartLegacyStatus(binding, transition, id, expected, (claim, subject) => ({
      subject, submitted: claim.runner?.submitted === true, targetUrl: claim.operation.details.target_url,
      baseline: claim.operation.details.baseline, description: claim.operation.details.description,
    }));
  }

  function settleRestartLegacyStatus(binding, transition, id, expected, status) {
    return withRestartLegacyStatus(binding, transition, id, expected, (claim, subject) => {
      const submitted = claim.runner?.submitted === true;
      if (submitted ? !matchesLegacyStatus(claim, status) : status !== null) {
        refuse('RESTART_EFFECT', 'the architecture status readback differs from its guarded submission');
      }
      claim.status = 'settled';
      claim.settlement = { disposition: submitted ? 'applied' : 'not_applied',
        evidence: { ...legacyStatusEvidence(claim, status), base_ref: subject.base, restart: transition } };
    });
  }

  function protectRestartTargets(binding, id, reference, targets) {
    return changeRestart(binding, id, ({ record, scope, restart, now }) => {
      currentEpic({ epics: { [scope.key]: record } }, ownerBinding(reference), now);
      if (restart.stage !== 'reconciling') refuse('EFFECT_HELD', 'the restart is not reconciling');
      const verified = targets.map(verifiedTarget);
      if (verified.some(target => !memberAllowsTarget(record.members, target))) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'an observed PR is outside the restart scope');
      }
      record.targets = distinctResources([...record.targets, ...verified.flatMap(target => target.resources)]);
      effects().transact(shared => writeProtection(shared, scope, record, { allowLegacyEffects: true }));
    });
  }

  function prepareRestartPublication(binding, id, reference, { parks, continuations, observation, inventory }) {
    return changeRestart(binding, id, ({ record, scope, restart, now }) => {
      currentEpic({ epics: { [scope.key]: record } }, ownerBinding(reference), now);
      if (restart.stage !== 'reconciling' || stable(restartInventoryData(record, scope)) !== stable(inventory)) {
        refuse('EFFECT_HELD', 'an epic receipt changed during restart reconciliation');
      }
      record.checkpoint.parks = checkpointData(parks);
      restart.reconciled = checkpointData({ observation, continuations });
      restart.stage = 'publishing';
      if (independentRestart(restart.direction)) record.mode = 'active';
      return viewEpic(scope, record);
    });
  }

  function restartInventoryData(record, scope) {
    const shared = effects().read();
    const targets = checkProtection(shared, scope, record).targets;
    const claims = Object.fromEntries(Object.entries(shared.intents).filter(([, effect]) =>
      epicKey(effect.identity) === scope.key || intersects(effect.resources, targets)));
    const reruns = Object.fromEntries(Object.entries(shared.reruns || {}).filter(([, claim]) =>
      claim.scope ? epicKey(claim.scope) === scope.key : record.membership.includes(claim.ticket)
        || targets.some(target => target.kind === 'pr' && target.repository === 'github:' + claim.repo
          && (target.value === claim.pr || claim.pr_aliases?.includes(target.value)))));
    return { stage: record.restart.stage, checkpoint: record.checkpoint, claims, reruns, targets, members: record.members };
  }

  function recordRestartAttempt(binding, id, reference, selector, before) {
    return changeRestart(binding, id, ({ record, scope, restart, now }) => {
      currentEpic({ epics: { [scope.key]: record } }, ownerBinding(reference), now);
      if (restart.stage !== 'reconciling') refuse('EFFECT_HELD', 'the restart is not reconciling');
      const admission = record.checkpoint.recovery.admission;
      const attempt = admission?.attempts[selector];
      if (!attempt || digest(attempt) !== before) refuse('EFFECT_HELD', 'the admission attempt changed before settlement');
      const key = intentKey(scope.identity, selector);
      const local = record.checkpoint.intents[key];
      const shared = effects().read().intents[key];
      if (local && local.status !== 'settled' || shared && shared.status !== 'settled') {
        refuse('EFFECT_HELD', 'the admission attempt still has a reservation');
      }
      attempt.status = 'settled';
    });
  }

  function recordRestartHandoff(binding, id, reference, parent, before, proof) {
    return changeRestart(binding, id, ({ record, scope, restart, now }) => {
      currentEpic({ epics: { [scope.key]: record } }, ownerBinding(reference), now);
      if (restart.stage !== 'reconciling' || !record.membership.includes(parent)
          || digest(record.checkpoint.handoff[parent] ?? null) !== before || proof.status !== 'verified') {
        refuse('EFFECT_HELD', 'the parent handoff changed during observation');
      }
      record.checkpoint.handoff[parent] = checkpointData(proof);
      if (!verifyMergeHandoff(record, scope, parent, undefined, true)) {
        refuse('EFFECT_HELD', 'the observed landing and retargets disagree with their reservations');
      }
    });
  }

  function recordRestartPublication(binding, id, anchor, { legacyFront } = {}) {
    return changeRestart(binding, id, ({ record, state, scope, restart }) => {
      if (restart.stage !== 'publishing' || !anchor || stable(state.publication_head) !== stable(anchor)) {
        refuse('RESYNC_REQUIRED', 'the rebuilt publication does not match the current graph anchor');
      }
      restart.publication = checkpointData({ anchor, legacyFront: legacyFront || null });
      restart.inventory_digest = digest(restartInventoryData(record, scope));
      restart.holds = [];
      return viewEpic(scope, record);
    });
  }

  function finishRestart(binding, id, verify) {
    const scope = scopeFor(binding);
    const before = changeRestart(binding, id, ({ record, state }) => ({ epic: clone(record), anchor: clone(state.publication_head) }));
    if (before.epic.restart.stage !== 'complete') verify(before.epic.restart, before.anchor);
    return changeRestart(binding, id, ({ record, scope: current, state, restart, now }) => {
      if (restart.stage !== 'complete') {
        if (stable(record) !== stable(before.epic) || stable(state.publication_head) !== stable(before.anchor)
            || restart.stage !== 'publishing' || !restart.publication
            || restart.inventory_digest !== digest(restartInventoryData(record, current))
            || stable(restart.publication.anchor) !== stable(state.publication_head) || record.owner.expires_at <= now) {
          refuse('RESYNC_REQUIRED', 'the verified publication, restart owner or reconciliation changed before completion');
        }
        const mode = independentRestart(restart.direction) ? 'active' : 'legacy';
        effects().transact(shared => writeProtection(shared, scope, { ...record, mode }, { allowLegacyEffects: false }));
        record.mode = mode;
        restart.stage = 'complete';
        restart.completed_at = now;
      }
      if (record.owner.expires_at <= now) refuse('LEASE_EXPIRED', 'the coordinator lease must be renewed under host control');
      return { ...viewEpic(scope, record),
        binding: { ...clone(scope.identity), lease_id: record.owner.lease_id, epoch: record.owner.epoch } };
    });
  }

  async function withEpicWriter(binding, operation, { action } = {}) {
    const writer = crypto.randomUUID();
    withEpicOwner(binding, (record, scope) => {
      checkProtection(effects().read(), scope, record);
      const legacy = record.mode === 'legacy' && record.restart?.stage === 'complete' && legacyLifecycleAction(action);
      if ((!legacy && record.mode !== 'active') || restartPending(record) || record.coordinator_writer) {
        refuse('EFFECT_HELD', 'the coordinator has no free Git writer for this action');
      }
      record.coordinator_writer = { id: writer, coordinator_pid: record.owner.pid, pid: process.pid, ...(legacy ? { action } : {}) };
      record.owner.pid = process.pid;
    });
    try { return await operation(); }
    finally {
      withEpicOwner(binding, record => {
        if (record.coordinator_writer?.id === writer) {
          record.owner.pid = record.coordinator_writer.coordinator_pid;
          delete record.coordinator_writer;
        }
      });
    }
  }

  async function withRestartCleanupWriter(binding, transition, id, operation, { observeUntouched = false } = {}) {
    const stamp = crypto.randomUUID();
    withEpicOwner(binding, (record, scope) => {
      const shared = effects().read();
      checkProtection(shared, scope, record);
      const key = intentKey(scope.identity, id);
      const claim = shared.intents[key];
      const local = record.checkpoint.intents[key];
      const restart = record.restart;
      const previous = restart?.prior_owner;
      const exactLocal = claim?.status === 'linked' && (local?.status === 'linked' && digest(local) === digest(claim)
        || observeUntouched && local?.status === 'prepared' && digest({ ...local, status: 'linked' }) === digest(claim));
      if (restart?.id !== transition || restart.stage !== 'reconciling'
          || restart.quiescence?.transition !== transition || record.coordinator_writer
          || !exactLocal
          || claim.operation.action !== 'cleanup' || !claim.operation.details.cleanup
          || claim.intent_id !== id || epicKey(claim.identity) !== scope.key
          || digest({ operation: claim.operation, resources: claim.resources }) !== claim.fingerprint
          || claim.epoch !== previous?.epoch || claim.lease_id !== previous?.lease_id || claim.owner_id !== previous?.owner_id
          || claim.epoch >= record.owner.epoch) {
        refuse('EFFECT_HELD', 'cleanup does not have the original linked restart reservation');
      }
      record.coordinator_writer = { id: stamp, coordinator_pid: record.owner.pid, pid: process.pid,
        action: 'restart-cleanup', transition, intent_id: id, receipt: digest(claim) };
    });
    try { return await operation(observeUntouched ? undefined : { stamp, transition }); }
    finally {
      withEpicOwner(binding, record => {
        if (record.coordinator_writer?.id === stamp) delete record.coordinator_writer;
      });
    }
  }

  function reconcileRestartCleanupSettlement(binding, transition, id, expected) {
    return withEpicOwner(binding, (record, scope) => effects().transact(shared => {
      checkProtection(shared, scope, record);
      const key = intentKey(scope.identity, id);
      const claim = shared.intents[key];
      const local = record.checkpoint.intents[key];
      const { restart } = record;
      const previous = restart?.prior_owner;
      const untouched = local?.status === 'prepared' && claim?.settlement?.disposition === 'not_applied'
        && claim.settlement.evidence.worktree_unchanged === true && claim.settlement.evidence.restart === transition;
      if (restart?.id !== transition || restart.stage !== 'reconciling'
          || restart.quiescence?.transition !== transition || record.coordinator_writer
          || claim?.status !== 'settled' || !(local?.status === 'linked' || untouched) || digest({ claim, local }) !== expected
          || claim.operation.action !== 'cleanup' || !claim.operation.details.cleanup
          || claim.intent_id !== id || epicKey(claim.identity) !== scope.key
          || claim.epoch !== previous?.epoch || claim.lease_id !== previous?.lease_id || claim.owner_id !== previous?.owner_id
          || claim.epoch >= record.owner.epoch
          || digest({ operation: claim.operation, resources: claim.resources }) !== claim.fingerprint) {
        refuse('EFFECT_HELD', 'cleanup does not have the original settled restart reservation');
      }
      const { settlement, ...retained } = claim;
      if (digest({ ...retained, status: local.status }) !== digest(local)) {
        refuse('EFFECT_HELD', 'the settled cleanup differs from its original graph reservation');
      }
      Object.assign(local, { status: 'settled', settlement: clone(settlement) });
    }));
  }

  function protectEpicTargets(binding, bindings) {
    if (!Array.isArray(bindings) || !bindings.length) refuse('INVALID_INPUT', 'verified targets are required');
    const targets = bindings.map(verifiedTarget);
    return withEpicOwner(binding, (record, scope) => {
      if (restartPending(record) || targets.some(target => !memberAllowsTarget(record.members, target))) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'target cannot be associated with an approved epic member');
      }
      if (record.mode === 'legacy') {
        const shared = effects().read();
        for (const target of targets) assertLegacyPrTarget(record, scope, shared, target);
      }
      record.targets = distinctResources([...record.targets, ...targets.flatMap(target => target.resources)]);
      effects().transact(shared => writeProtection(shared, scope, record, { allowLegacyEffects: record.mode !== 'active' }));
      return viewEpic(scope, record);
    });
  }

  function lookupProtectedTarget(binding, { includeOutstanding = false } = {}) {
    const target = verifiedTarget(binding);
    const shared = effects().read();
    const protection = targetProtection(shared, target);
    if (protection.status === 'legacy' && admitsContinuation(shared, target)) {
      return targetProtection(shared, target, { includeLegacy: true });
    }
    return includeOutstanding && protection.status === 'legacy' && outstandingEffects(shared, target.resources).length
      ? { status: 'hold' } : protection;
  }

  function lookupReviewerTarget({ repo, number, branch, head, base, baseOid, title, body }, publication) {
    const target = verifiedTarget(bindRemotePrTarget({ repo, number, branch, relatedBranches: [base] }));
    const shared = effects().read();
    for (const protection of Object.values(shared.protections)) {
      const ownedTickets = protection.targets.filter(entry => entry.repository === target.repository && entry.kind === 'ticket');
      if (!ownedTickets.length) continue;
      const graphDir = protection.identity.graph_dir;
      const epic = createGraphRunStore(graphDir).read().epics[epicKey(protection.identity)];
      if (!epic || epic.owner.epoch !== protection.epoch || epic.owner.lease_id !== protection.lease_id) {
        return { status: 'hold' };
      }
      const stateFile = path.join(graphDir, 'delivery-state.json');
      let state = {};
      try {
        const stat = fs.lstatSync(stateFile);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) return { status: 'hold' };
        const data = JSON.parse(fs.readFileSync(stateFile, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
        if (!object(data)) return { status: 'hold' };
        state = data.tickets || data;
      } catch (error) {
        if (error.code !== 'ENOENT') return { status: 'hold' };
      }
      const ledger = require('./pr-ledger.cjs').readLedger(graphDir).entries;
      for (const item of ownedTickets) {
        const ticket = item.value;
        const row = state[ticket];
        const entry = ledger[ticket];
        if (row?.pr === number || row?.pr_binding?.number === number
            || entry?.number === number && (!entry.repo || entry.repo.toLowerCase() === repo.toLowerCase())
            || branch.startsWith(`ticket/${ticket}-`) || title?.startsWith(`${ticket}:`)
            || body?.split('\n', 1)[0] === `Ticket: ${ticket}`) target.resources.push(item);
      }
    }
    const result = targetProtection(shared, target);
    if (result.status === 'legacy' && (admitsContinuation(shared, target)
        || Object.values(shared.intents).some(claim => claim.epoch !== null
          && ['review-rerequest', 'review-fix', 'finalize', 'arch-review'].includes(claim.operation.action)
          && (claim.status === 'linked' || claim.progress?.review?.complete
            || claim.operation.action === 'arch-review' && claim.settlement?.disposition === 'applied')
          && claim.operation.base === base && claim.resources.some(item => item.repository === target.repository
            && item.kind === 'pr' && item.value === number)
          && claim.resources.some(item => item.repository === target.repository && item.kind === 'ref' && item.value === target.branch)
          && shared.protections[epicKey(claim.identity)]?.legacy_targets))) {
      return targetProtection(shared, target, { includeLegacy: true });
    }
    if (result.status === 'legacy') {
      const current = publication && shared.intents[intentKey(effectScope(publication.owner).scope.identity, publication.id)];
      const ignoresOwnReservation = current?.status === 'linked' && current.epoch === null
        && LEGACY_PUBLICATION_ACTIONS.has(current.operation.action) && current.runner?.group === process.ppid
        && current.progress?.reinit === 'running' && current.progress.pr === number && current.progress.head === head
        && current.operation.details.repository === target.repository && current.operation.branch === target.branch
        && current.operation.details.base === base && current.operation.details.base_oid === baseOid;
      const observesOwnStatus = publication?.action === LEGACY_STATUS && current?.status === 'linked' && current.epoch === null
        && current.operation.action === LEGACY_STATUS && current.operation.branch === target.branch
        && current.operation.head === head && current.operation.base === baseOid
        && current.operation.details.repo === repo && current.operation.details.pr === number
        && current.resources.some(item => item.repository === target.repository && item.kind === 'pr' && item.value === number)
        && current.resources.some(item => item.repository === target.repository && item.kind === 'ref'
          && item.value === canonicalRef(base, 'status base'));
      if (outstandingEffects(shared, target.resources).some(claim =>
        claim !== current || !(ignoresOwnReservation || observesOwnStatus))) {
        return { status: 'hold' };
      }
    }
    return result;
  }

  function assertTargetOwner(binding, targetBinding) {
    const target = verifiedTarget(targetBinding);
    return withEpicOwner(binding, (record, scope) => {
      const shared = effects().read();
      checkProtection(shared, scope, record);
      const actual = targetProtection(shared, target, { includeLegacy: record.mode === 'legacy' });
      if (actual.status !== 'protected' || epicKey(actual.protection.identity) !== scope.key
          || !memberAllowsTarget(record.members, target)) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'the verified target is outside the current epic owner');
      }
      const view = viewEpic(scope, record);
      if (restartPending(record)) view.mode = fencedMode(record);
      if (view.mode === 'legacy' && !record.requested_mode) {
        const aggregate = !target.ticket && record.members.some(member =>
          member.repository === target.repository && member.epic === target.graphBranch);
        const continuation = Object.values(record.checkpoint.intents).some(intent =>
          intent.operation.action === 'ticket-publish' && intent.operation.details.ticket === target.ticket
          && record.restart?.reconciled?.continuations?.[intent.intent_id]);
        if (aggregate && upgradedLegacy(record) || continuation) view.mode = 'active';
      }
      return view;
    });
  }

  function assertLegacyPrTarget(record, scope, shared, target) {
    checkProtection(shared, scope, record);
    const actual = targetProtection(shared, target, { includeLegacy: true });
    if (record.mode !== 'legacy' || record.restart?.stage !== 'complete' || record.requested_mode
        || !target.ticket || !target.branch || !target.resources.some(item => item.kind === 'pr')
        || !memberAllowsTarget(record.members, target)
        || actual.status !== 'protected' || epicKey(actual.protection.identity) !== scope.key
        || outstandingEffects(shared, target.resources, scope.key).length) {
      refuse('EPIC_MEMBERSHIP_MISMATCH', 'the PR is outside the verified upgraded legacy owner and effect scope');
    }
  }

  function assertPrEffectOwner(binding, targetBinding) {
    const target = verifiedTarget(targetBinding);
    return withEpicOwner(binding, (record, scope) => {
      if (record.mode === 'legacy') assertLegacyPrTarget(record, scope, effects().read(), target);
      else {
        const shared = effects().read();
        checkProtection(shared, scope, record);
        const actual = targetProtection(shared, target);
        if (record.mode !== 'active' || restartPending(record) || record.requested_mode
            || actual.status !== 'protected' || epicKey(actual.protection.identity) !== scope.key
            || !memberAllowsTarget(record.members, target)) {
          refuse('EPIC_MEMBERSHIP_MISMATCH', 'the PR is outside the active owner and effect scope');
        }
      }
      return viewEpic(scope, record);
    });
  }

  function checkLegacyPrEffect(record, scope, shared, effect, target) {
    const { action, details, head, base } = effect.operation;
    const ticket = details.ticket;
    const member = record.members.find(row => row.ticket === ticket);
    const pr = effect.resources.find(item => item.kind === 'pr')?.value;
    assertLegacyPrTarget(record, scope, shared, target || {
      repository: member?.repository, ticket, branch: effect.operation.branch,
      graphBranch: effect.operation.canonical_branch, resources: effect.resources,
    });
    if (!legacyPrActions.has(action) || !validOid(head) || !base || !member
        || !effect.resources.some(item => item.repository === member.repository && item.kind === 'ref'
          && item.value === member.branch) || !pr) {
      refuse('EFFECT_HELD', 'the legacy PR effect has no exact member and observation');
    }
    const handoff = record.checkpoint.handoff;
    if (action === 'merge') {
      const current = handoff[ticket];
      if (current?.intentId !== effect.intent_id || current.parent?.number !== pr
          || current.parent.headOid !== head || current.target !== base || !validOid(details.base_oid)
          || current.sourceBaseOid !== details.base_oid) {
        refuse('EFFECT_HELD', 'the legacy merge has no matching handoff');
      }
    } else if (action === 'retarget') {
      const parent = Object.values(handoff).find(row => row.intentId === details.parentIntentId);
      const child = parent?.children[ticket];
      if (!validOid(parent?.landingOid) || child?.intentId !== effect.intent_id || child.number !== pr
          || child.headOid !== head || child.formerBase !== base || parent.target !== details.destination
          || !validOid(details.base_oid) || child.formerBaseOid && child.formerBaseOid !== details.base_oid
          || !effect.resources.some(item => item.repository === member.repository && item.kind === 'ref'
            && item.value === 'refs/heads/' + details.destination)) {
        refuse('EFFECT_HELD', 'the legacy retarget has no matching landed parent and child');
      }
    } else if (action === 'base-repair') {
      const parent = details.parent && verifyMergeHandoff(record, scope, details.parent, ticket, true);
      const child = parent?.children[ticket];
      if (child?.number !== pr || child.status !== 'verified' || child.headOid !== head
          || child.branch !== details.branch || child.observedBase !== details.base
          || !validOid(base) || !effect.resources.some(item => item.kind === 'worktree' && item.value === details.worktree)) {
        refuse('EFFECT_HELD', 'the legacy cascade repair has no exact retarget and worktree proof');
      }
    } else if (!validOid(details.base_oid)) {
      refuse('EFFECT_HELD', 'the legacy Sentinel action requires its exact live base OID');
    }
  }

  function effectScope(binding) {
    const session = epicOwners.get(binding);
    return { session, scope: session?.scope || scopeFor(binding) };
  }

  function withEffectOwner(binding, fn) {
    const { session, scope } = effectScope(binding);
    return graphStore(scope).transact((state, now) => {
      const record = session ? currentEpic(state, session, now) : epicRecord(state, scope);
      return fn(scope, session ? record : null, record);
    });
  }

  function readEffect(binding, intentId) {
    const { scope } = effectScope(binding);
    const key = intentKey(scope.identity, intentId);
    const record = epicRecord(graphStore(scope).read(), scope);
    return { local: clone(record?.checkpoint.intents[key] || null), claim: clone(effects().read().intents[key] || null) };
  }

  function assertLegacyEffect(binding, id) {
    return withEffectOwner(binding, (scope, record, current) => {
      const shared = effects().read();
      const claim = shared.intents[intentKey(scope.identity, id)];
      if (record || current && current.mode !== 'legacy' || !claim || claim.status !== 'linked'
          || claim.epoch !== null || claim.owner_id !== ownerId
          || Object.values(shared.protections).some(marker => marker.mode !== 'legacy' && intersects(marker.targets, claim.resources))) {
        refuse('EFFECT_HELD', 'the legacy effect is no longer admitted by the repository authority');
      }
    });
  }

  function registerLegacySentinelRunner(binding, id, group) {
    integer(group, 'effect process group');
    return withEffectOwner(binding, (scope, record, current) => effects().transact(shared => {
      const claim = shared.intents[intentKey(scope.identity, id)];
      if (group <= 1 || record || restartPending(current) || current && current.mode !== 'legacy'
          || claim?.status !== 'linked' || claim.epoch !== null || claim.owner_id !== ownerId || claim.runner
          || !['sentinel-undraft', 'sentinel-rerun'].includes(claim.operation.action)
          || claim.operation.details.submitter_pid !== process.pid
          || Object.values(shared.protections).some(marker => marker.mode !== 'legacy' && intersects(marker.targets, claim.resources))) {
        refuse('EFFECT_HELD', 'the Sentinel command lacks its original legacy reservation');
      }
      claim.runner = { pid: process.pid, group };
    }));
  }

  function withLegacyStatusClaim(binding, id, callback) {
    return withEffectOwner(binding, (scope, record, current) => effects().transact(shared => {
      const claim = shared.intents[intentKey(scope.identity, id)];
      if (record || restartPending(current) || current && (current.mode !== 'legacy' || current.requested_mode)
          || claim?.status !== 'linked' || claim.epoch !== null || claim.operation.action !== LEGACY_STATUS
          || claim.operation.details.status_protocol !== 1
          || Object.values(shared.protections).some(marker => !marker.legacy_targets && intersects(marker.targets, claim.resources))) {
        refuse('EFFECT_HELD', 'the original legacy architecture status is no longer admitted');
      }
      if (claim.operation.details.retry_of !== undefined) {
        checkLegacyStatusPredecessor(current, scope, shared, claim, legacyStatusRevision(claim).subject);
      }
      return callback(claim);
    }));
  }

  function legacyStatusRunnerStopped(claim) {
    const pid = claim.runner?.pid ?? claim.operation.details.submitter_pid;
    return Number.isSafeInteger(pid) && pid > 1 && (pid === process.pid || !effectProcessPresent(pid))
      && (!claim.runner || !effectProcessPresent(-claim.runner.group));
  }

  function registerLegacyStatusRunner(binding, id, previous, group) {
    integer(group, 'effect process group');
    return withLegacyStatusClaim(binding, id, claim => {
      if (group <= 1 || digest(claim) !== previous || claim.runner?.submitted || !legacyStatusRunnerStopped(claim)) {
        refuse('EFFECT_HELD', 'the original legacy status runner may have submitted or may still be active');
      }
      claim.runner = { pid: process.pid, group };
    });
  }

  function matchesLegacyStatus(claim, status) {
    const details = claim.operation.details;
    return Number.isSafeInteger(status?.id) && status.id > 0 && status.id !== details.baseline
      && status.context === 'merge-gate' && status.state === 'success'
      && status.description === details.description && status.target_url === details.target_url;
  }

  function legacyStatusEvidence(claim, status) {
    const details = claim.operation.details;
    return { pr: details.pr, head: claim.operation.head, base_oid: claim.operation.base, description: details.description,
      status_id: status?.id ?? null, target_url: details.target_url };
  }

  function settleLegacyStatus(binding, id, previous, status) {
    return withLegacyStatusClaim(binding, id, claim => {
      if (digest(claim) !== previous || claim.runner?.submitted !== true || !legacyStatusRunnerStopped(claim)
          || !matchesLegacyStatus(claim, status)) {
        refuse('EFFECT_HELD', 'the legacy status has no exact confirmed submission');
      }
      claim.status = 'settled';
      claim.settlement = { disposition: 'applied', evidence: legacyStatusEvidence(claim, status) };
    });
  }

  function pendingStagedEffects(binding, targetBinding, actions) {
    const target = verifiedTarget(targetBinding);
    return withEpicOwner(binding, (record, scope) => {
      const shared = effects().read();
      checkProtection(shared, scope, record);
      return clone(Object.entries(shared.intents).filter(([key, entry]) =>
        epicKey(entry.identity) === scope.key && actions.includes(entry.operation.action)
        && intersects(entry.resources, target.resources)
        && (entry.status !== 'settled' || AGGREGATE_ACTIONS.has(entry.operation.action)
          && record.checkpoint.intents[key]?.status === 'linked')).map(([, entry]) => entry));
    });
  }

  function reserveEffect(binding, { intentId, target: targetBinding, action, head, base, details = {}, resumePrepared = false, successor } = {}) {
    const { session, scope } = effectScope(binding);
    const target = verifiedTarget(targetBinding);
    const kind = safeId(action, 'effect action');
    if (kind === 'dispatch' && (!target.ticket || !target.branch)) refuse('EFFECT_TARGET_UNKNOWN', 'dispatch requires a ticket and target branch');
    if (['merge', 'retarget'].includes(kind) && !target.resources.some(({ kind }) => kind === 'pr')) {
      refuse('EFFECT_TARGET_UNKNOWN', 'the PR mutation requires a verified PR number');
    }
    if (['merge', 'retarget'].includes(kind) && (head == null || base == null)) {
      refuse('EFFECT_TARGET_UNKNOWN', 'the PR mutation requires its observed head and base');
    }
    if (!target.resources.some(({ kind }) => ['ref', 'pr', 'worktree'].includes(kind))) {
      refuse('EFFECT_TARGET_UNKNOWN', 'the mutation requires an affected remote or local target');
    }
    if (successor && (!session || kind !== 'ticket-publish')) {
      refuse('INVALID_INPUT', 'only a bound ticket publication can inherit a successor reservation');
    }
    const predecessorKey = successor ? intentKey(scope.identity, successor) : null;
    const id = safeId(intentId, 'intent_id');
    const key = intentKey(scope.identity, id);
    const operation = { action: kind, head: head == null ? null : safeId(head, 'observed head'),
      base: base == null ? null : safeId(base, 'observed base'),
      branch: target.branch, canonical_branch: target.graphBranch, details: checkpointData(details) };
    const entry = {
      identity: scope.identity, intent_id: id, operation, resources: target.resources,
      fingerprint: digest({ operation, resources: target.resources }), owner_id: session?.owner_id ?? ownerId,
      lease_id: session?.lease_id ?? null, epoch: session?.epoch ?? null,
    };
    function reviewPredecessor(record, shared) {
      if (kind !== 'review-rerequest' || operation.details.retry_of === undefined) return null;
      const { retry_of, ...inputs } = operation.details;
      const previousKey = intentKey(scope.identity, retry_of);
      const previous = shared.intents[previousKey];
      const local = record?.checkpoint.intents[previousKey];
      const proof = previous?.settlement?.evidence;
      const pr = target.resources.find(item => item.kind === 'pr');
      const repo = target.repository.slice('github:'.length);
      const previousInputs = { ...previous?.operation.details };
      delete previousInputs.retry_of;
      if (!pr || id !== reviewRequestIntent(repo, pr.value, operation.head, retry_of)
          || !sameIntent(local, previous) || local.status !== 'settled' || previous.status !== 'settled'
          || previous.epoch >= entry.epoch || !reviewRequestCanContinue(previous)
          || proof?.reference !== 'review-rerequest-readback' || !object(proof.steps)
          || !Array.isArray(proof.reviewers) || proof.repo !== repo || proof.pr !== pr.value
          || stable({ ...previous.operation, details: previousInputs }) !== stable({ ...operation, details: inputs })) {
        refuse('EFFECT_HELD', 'the renewed review request requires verified absence on the same PR revision');
      }
      return previous;
    }
    function checkAdmission(record, current) {
      const compatibleAggregate = record && upgradedLegacy(record) && AGGREGATE_ACTIONS.has(kind) && !target.ticket
        && record.members.some(member => member.repository === target.repository && member.epic === target.graphBranch);
      const legacyGit = record?.mode === 'legacy' && record.restart?.stage === 'complete'
        && legacyLifecycleAction(kind) && record.coordinator_writer?.action === kind
        && record.owner.pid === process.pid;
      const legacyPr = record?.mode === 'legacy' && legacyPrActions.has(kind);
      if (legacyPr) checkLegacyPrEffect(record, scope, effects().read(), entry, target);
      if (restartPending(current) || (record ? record.mode !== 'active' && !compatibleAggregate && !legacyGit && !legacyPr : current && current.mode !== 'legacy')) {
        refuse('EFFECT_HELD', 'the graph mode does not admit new effects through this binding');
      }
      if (!memberAllowsTarget(record?.members || scope.members, target)) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'verified target is outside the approved ticket or epic branch');
      }
    }
    if (session) {
      withEffectOwner(binding, (_scope, record, current) => {
        checkAdmission(record, current);
        if (kind === 'ticket-publish' && operation.details.predecessor_receipt) {
          const shared = effects().read();
          assertRecoveredPublication(record, scope, shared, operation.details, entry.epoch);
          if (id !== 'publish-' + successor || successor !== operation.details.attempt
              || record.owner.reconciliation?.epoch !== entry.epoch - 1
              || shared.intents[key] && !record.checkpoint.intents[key]) {
            refuse('EFFECT_HELD', 'first recovered publication has no exact journal identity');
          }
        }
        if (kind === 'review-rerequest' && operation.details.retry_of !== undefined) reviewPredecessor(record, effects().read());
        const existing = record.checkpoint.intents[key];
        if (existing && existing.fingerprint !== entry.fingerprint) refuse('EFFECT_HELD', 'intent ID was already used for a different request');
        if (resumePrepared && (RECONCILABLE_PR_ACTIONS.has(kind) || STAGED_ACTIONS.has(kind)) && existing?.status === 'prepared' && existing.epoch !== entry.epoch) {
          const shared = effects().read();
          checkProtection(shared, scope, record);
          if (!shared.intents[key]) record.checkpoint.intents[key] = { ...entry, status: 'prepared' };
        }
        record.checkpoint.intents[key] ??= { ...entry, status: 'prepared' };
      });
    }
    const result = withEffectOwner(binding, (_scope, record, current) => {
      checkAdmission(record, current);
      const local = record?.checkpoint.intents[key];
      return effects().transact(shared => {
        const marker = record ? checkProtection(shared, scope, record) : null;
        if (!current) assertNoOrphanEpic(shared, scope);
        if (!record && shared.protections[scope.key] && !shared.protections[scope.key].legacy_targets) {
          refuse('EFFECT_HELD', 'repository protection has already closed legacy intake for this epic');
        }
        if (kind === LEGACY_STATUS && !record && operation.details.status_protocol === 1) {
          checkLegacyStatusPredecessor(current, scope, shared, entry, legacyStatusRevision(entry).subject);
        }
        const existing = shared.intents[key];
        if (existing) {
          if ((existing.original_fingerprint || existing.fingerprint) !== entry.fingerprint || record && !sameIntent(local, existing) || !record && existing.epoch !== null) {
            refuse('EFFECT_HELD', 'intent ID was already used for a different request or owner');
          }
          return { created: false, claim: clone(existing) };
        }
        if (record && (!local || local.status !== 'prepared' || local.epoch !== entry.epoch || local.lease_id !== entry.lease_id)) {
          refuse('EFFECT_HELD', 'a prior epic intent needs reconciliation before it can be retried');
        }
        const protection = targetProtection(shared, target, { includeLegacy: Boolean(marker) });
        const predecessor = predecessorKey && shared.intents[predecessorKey];
        if (kind === 'ticket-publish' && operation.details.predecessor_receipt) {
          assertRecoveredPublication(record, scope, shared, operation.details, entry.epoch);
          const attempt = record.checkpoint.recovery.admission.attempts[successor];
          const evidence = require('./dispatch-boundary.cjs').observeNativeDisposition(attempt, scope.graphDir);
          if (evidence?.disposition !== 'applied' || evidence.receipt_digest !== operation.details.predecessor_receipt.receipt_digest) {
            refuse('EFFECT_HELD', 'the original recovered receipt is no longer verified under reservation');
          }
        }
        const priorRequest = reviewPredecessor(record, shared);
        const priorReview = priorRequest?.progress?.review;
        let review;
        if (priorReview) {
          review = { digest: priorReview.digest, steps: {} };
          for (const [step, retained] of Object.entries(priorReview.steps)) {
            const observation = priorRequest.settlement.evidence.steps[step];
            if (observation) review.steps[step] = { ...retained, done: true, result: true, observation };
            else if (retained.done === true && retained.result === false) {
              if (priorRequest.settlement.disposition === 'applied') review.steps[step] = retained;
            } else if (retained.marker) review.steps[step] = { before: retained.before, marker: retained.marker,
              ...(retained.submitted && { submitted: true, tracked: true }) };
          }
        }
        if (successor && (!predecessor || !(predecessor.status === 'linked' || predecessor.settlement?.disposition === 'applied')
            || !sameIntent(record.checkpoint.intents[predecessorKey], predecessor)
            || predecessor.operation.action !== 'create' || predecessor.operation.branch !== target.branch
            || predecessor.resources.some(item => !target.resources.some(candidate => resourceKey(candidate) === resourceKey(item))))) {
          refuse('EFFECT_HELD', 'the publication has no matching successor reservation');
        }
        if (protection.status === 'hold'
            || protection.status === 'protected' && (!marker || epicKey(protection.protection.identity) !== scope.key)
            || outstandingEffects(shared, target.resources).some(other => other !== predecessor)) {
          refuse('EFFECT_HELD', 'the repository target is protected or held by another intent');
        }
        const claim = { ...entry, status: record ? 'reserved' : 'linked', ...(review && { progress: { review } }) };
        shared.intents[key] = claim;
        if (predecessor?.status === 'linked') {
          const settlement = { disposition: 'applied', evidence: { publication: id, dispatch_id: details.dispatch_id } };
          for (const effect of [predecessor, record.checkpoint.intents[predecessorKey]]) {
            Object.assign(effect, { status: 'settled', settlement });
          }
        }
        if (marker) {
          const field = marker.legacy_targets ? 'legacy_targets' : 'targets';
          marker[field] = distinctResources([...marker[field], ...target.resources]);
        }
        return { created: true, claim: clone(claim) };
      });
    });
    if (session && result.created) newReservations.add(key);
    return result;
  }

  function linkEffect(binding, id, { resumeReserved = false, guardedPr = false } = {}) {
    const result = withEpicOwner(binding, (record, scope) => {
      const key = intentKey(scope.identity, id);
      const local = record.checkpoint.intents[key];
      if (!local) refuse('EFFECT_NOT_FOUND', 'the epic has no prepared effect for this intent');
      return effects().transact(shared => {
        checkProtection(shared, scope, record);
        const claim = shared.intents[key];
        if (!sameIntent(local, claim)) refuse('EFFECT_HELD', 'the shared reservation is missing or inconsistent');
        if (claim.status === 'settled') {
          if (STAGED_ACTIONS.has(claim.operation.action)) Object.assign(local, { status: 'settled', settlement: clone(claim.settlement) });
          return { granted: false, claim: clone(claim) };
        }
        const fresh = newReservations.has(key) && claim.epoch === record.owner.epoch && claim.lease_id === record.owner.lease_id;
        const resumable = resumeReserved && RECONCILABLE_PR_ACTIONS.has(claim.operation.action)
          && (claim.operation.action !== 'review-rerequest' || claim.epoch === record.owner.epoch && claim.lease_id === record.owner.lease_id);
        const staged = resumeReserved && STAGED_ACTIONS.has(claim.operation.action);
        const legacyGit = record.mode === 'legacy' && record.restart?.stage === 'complete'
          && legacyLifecycleAction(claim.operation.action) && record.coordinator_writer?.action === claim.operation.action
          && record.owner.pid === process.pid;
        const legacyPr = record.mode === 'legacy' && legacyPrActions.has(claim.operation.action);
        if (legacyPr) checkLegacyPrEffect(record, scope, shared, claim);
        const guarded = guardedPr && record.mode === 'active' && ['merge', 'retarget'].includes(claim.operation.action);
        const continued = guarded && guardedPrCanContinue(record, claim) && ['prepared', 'linked'].includes(local.status);
        const granted = continued || claim.status === 'reserved' && local.status === 'prepared'
          && (staged || !restartPending(record) && (record.mode === 'active' && (fresh || resumable) || legacyGit && fresh
            || legacyPr && (fresh || resumable && claim.epoch === record.owner.epoch && claim.lease_id === record.owner.lease_id)));
        if (granted && resumable) {
          claim.submitter_pid = process.pid;
          claim.submission_epoch = record.owner.epoch;
          if (guarded) claim.guarded_pr_start = true;
        }
        if (granted || claim.status === 'linked') {
          claim.status = 'linked';
          local.status = 'linked';
          record.targets = distinctResources([...record.targets, ...claim.resources]);
          if (staged && claim.operation.action === 'ticket-publish') {
            const predecessorKey = intentKey(scope.identity, claim.operation.details.attempt);
            const predecessor = shared.intents[predecessorKey];
            const original = record.checkpoint.intents[predecessorKey];
            if (!sameIntent(original, predecessor) || predecessor.status !== 'settled'
                || predecessor.settlement.disposition !== 'applied') {
              refuse('EFFECT_HELD', 'the publication reservation has no completed successor handoff');
            }
            Object.assign(original, { status: 'settled', settlement: clone(predecessor.settlement) });
          }
        }
        return { granted, claim: clone(claim) };
      });
    });
    newReservations.delete(intentKey(ownerBinding(binding).scope.identity, id));
    return result;
  }

  function stagedEffect(binding, id, action, callback) {
    if (LEGACY_PUBLICATION_ACTIONS.has(action)) {
      return withEffectOwner(binding, (scope, record, current) => effects().transact(shared => {
        const claim = shared.intents[intentKey(scope.identity, id)];
        const details = claim?.operation.details;
        const member = scope.members.find(row => row.ticket === details?.ticket);
        const resources = claim?.resources || [];
        const targets = [...resources, ...(details?.base && member
          ? [resource(member.repository, 'ref', canonicalRef(details.base, 'publication base'))] : [])];
        if (record || restartPending(current) || current && (current.mode !== 'legacy' || current.requested_mode)
            || claim?.operation.action !== action || claim.epoch !== null || !['linked', 'settled'].includes(claim.status)
            || !member || details.repository !== member.repository || details.initial_ref !== member.branch
            || details.graph_dir !== scope.graphDir || details.phase !== scope.identity.phase
            || !resources.some(item => item.kind === 'worktree' && item.value === details.worktree)
            || Object.values(shared.protections).some(marker => !marker.legacy_targets && intersects(marker.targets, targets))) {
          refuse('EFFECT_HELD', 'the original legacy publication reservation is no longer admitted');
        }
        if (action === LEGACY_PUBLICATION_REVIEW) {
          const { publication, pr, head, ...originalDetails } = details;
          const original = typeof publication === 'string' && shared.intents[intentKey(scope.identity, publication)];
          const proof = original?.settlement?.evidence;
          if (original?.operation.action !== LEGACY_PUBLICATION || original.epoch !== null
              || original.status !== 'settled' || original.settlement?.disposition !== 'applied'
              || digest(original.operation.details) !== digest(originalDetails)
              || !Number.isSafeInteger(pr) || !validOid(head) || proof?.pr !== pr || proof.head !== head
              || proof.ledger !== true || proof.reviewers === true || original.progress?.review?.complete
              || original.discovered_pr !== pr || original.progress?.pr !== pr || original.progress.head !== head
              || id !== action + '-' + digest([publication, pr, head, details.base_oid])
              || claim.operation.head !== head || claim.operation.base !== details.base_oid
              || !resources.some(item => item.repository === member.repository && item.kind === 'pr' && item.value === pr)
              || claim.status === 'linked' && outstandingEffects(shared, resources).some(effect => effect !== claim)) {
            refuse('EFFECT_HELD', 'legacy reviewer recovery has no exact settled publication');
          }
        }
        return callback(claim, {
          mode: 'active', epoch: null,
          bindPr(repository, number) {
            const item = resource(repository, 'pr', integer(number, 'pull request'));
            if (repository !== member.repository || claim.discovered_pr && claim.discovered_pr !== number
                || Object.values(shared.protections).some(marker => !marker.legacy_targets && intersects(marker.targets, [item]))
                || outstandingEffects(shared, [item]).some(effect => effect !== claim)) {
              refuse('EFFECT_HELD', 'the observed PR conflicts with the original legacy publication');
            }
            claim.original_fingerprint ??= claim.fingerprint;
            claim.resources = distinctResources([...resources, item]);
            claim.fingerprint = digest({ resources: claim.resources, operation: claim.operation });
            claim.discovered_pr = number;
          },
          settle(evidence, disposition = 'applied') {
            if (disposition !== 'applied' && !(action === LEGACY_PUBLICATION_REVIEW && disposition === 'not_applied'
                && object(evidence) && stable(evidence) === stable({ retired: true, observed: false }))) {
              refuse('EFFECT_HELD', 'only a retired legacy review request may settle as not applied');
            }
            Object.assign(claim, { status: 'settled', settlement: { disposition, evidence: checkpointData(evidence) } });
          },
        });
      }));
    }
    return withEpicOwner(binding, (record, scope) => {
      const key = intentKey(scope.identity, id);
      return effects().transact(shared => {
        const marker = checkProtection(shared, scope, record);
        const claim = shared.intents[key];
        const local = record.checkpoint.intents[key];
        if (!claim || !sameIntent(local, claim) || !STAGED_ACTIONS.has(action)
            || claim.operation.action !== action || !['linked', 'settled'].includes(claim.status)
            || !['linked', 'settled'].includes(local.status)) {
          refuse('EFFECT_HELD', 'the typed effect lacks a matching linked reservation');
        }
        if (action === 'ticket-publish') assertRecoveredPublication(record, scope, shared, claim.operation.details, claim.epoch);
        const memberReview = ['review-fix', 'finalize'].includes(action);
        const duty = record.checkpoint.recovery.admission?.attempts[id];
        if (memberReview && claim.status === 'linked' && duty?.native_dispatch?.quiescent === true) {
          refuse('EFFECT_HELD', 'the native host has already completed the reviewer duty');
        }
        const update = {
          mode: restartPending(record) ? fencedMode(record)
            : record.mode === 'legacy' && (upgradedLegacy(record) && AGGREGATE_ACTIONS.has(action)
              && record.members.some(member => member.epic === claim.operation.branch
                && claim.resources.some(item => item.repository === member.repository && item.kind === 'ref' && item.value === member.epic))
              || action === 'ticket-publish' && record.restart?.reconciled?.continuations?.[id]
              || legacyReviewerEffect(record, scope, shared, claim)) ? 'active' : record.mode,
          epoch: record.owner.epoch,
          bindPr(repository, number) {
            const item = resource(repository, 'pr', integer(number, 'pull request'));
            const next = distinctResources([...claim.resources, item]);
            const otherEpic = Object.entries(shared.protections).some(([key, protection]) =>
              key !== scope.key && intersects(protection.legacy_targets || protection.targets, [item]));
            if (otherEpic || outstandingEffects(shared, [item]).some(effect => effect !== claim)) {
              refuse('EFFECT_HELD', 'another owner holds the observed pull request');
            }
            const field = marker.legacy_targets ? 'legacy_targets' : 'targets';
            marker[field] = distinctResources([...marker[field], item]);
            record.targets = distinctResources([...record.targets, item]);
            if (claim.discovered_pr && claim.discovered_pr !== number) {
              refuse('EFFECT_HELD', 'the reservation already names a different pull request');
            }
            claim.original_fingerprint ??= claim.fingerprint;
            claim.resources = next;
            claim.fingerprint = digest({ resources: next, operation: claim.operation });
            claim.discovered_pr = number;
          },
          settle(evidence, disposition = 'applied') {
            const settlement = { disposition, evidence: checkpointData(evidence) };
            for (const effect of [claim, local]) Object.assign(effect, { status: 'settled', settlement });
          },
        };
        const result = callback(claim, update);
        // @invariant: native completion requires identical intents, so incomplete reviewer actions stay shared-only.
        if (memberReview && !claim.runner && ![claim.progress?.review, ...Object.values(claim.progress?.review_actions || {})]
          .some(entry => entry && !entry.complete)) {
          if (claim.progress) local.progress = clone(claim.progress);
          delete local.runner;
        }
        return result;
      });
    });
  }

  function legacyReviewerEffect(record, scope, shared, claim) {
    if (record.mode !== 'legacy' || record.restart?.stage !== 'complete' || record.requested_mode
        || !['review-fix', 'finalize', 'review-rerequest'].includes(claim.operation.action)
        || claim.epoch !== record.owner.epoch || claim.lease_id !== record.owner.lease_id) return false;
    if (claim.operation.action === 'review-rerequest') {
      checkLegacyPrEffect(record, scope, shared, claim);
      return true;
    }
    const duty = record.checkpoint.recovery.admission?.attempts[claim.intent_id];
    const member = duty?.member;
    if (duty?.fingerprint !== claim.fingerprint || duty.epoch !== claim.epoch || duty.action !== claim.operation.action
        || !member || !claim.resources.some(item => item.repository === member.repository && item.kind === 'pr'
          && item.value === member.pr)) return false;
    assertLegacyPrTarget(record, scope, shared, {
      repository: member.repository, ticket: member.ticket, branch: claim.operation.branch,
      graphBranch: claim.operation.canonical_branch, resources: claim.resources,
    });
    return true;
  }

  function sentinelReviewBinding({ repo, number, branch, head, base }) {
    const shared = effects().read();
    const id = reviewRequestIntent(repo, number, head);
    const claims = Object.values(shared.intents).filter(entry => entry.intent_id === id && entry.status === 'linked'
      && entry.operation.action === 'review-rerequest' && entry.review_helper_group === process.ppid
      && entry.operation.branch === canonicalRef(branch, 'reviewer branch') && entry.operation.base === base
      && entry.operation.head === head && entry.epoch !== null
      && entry.resources.some(item => item.repository === `github:${repo.toLowerCase()}` && item.kind === 'pr' && item.value === number));
    if (claims.length !== 1) refuse('EFFECT_HELD', 'the reviewer action has no unique inherited Sentinel reservation');
    const [claim] = claims;
    return { ...clone(claim.identity), epoch: claim.epoch, lease_id: claim.lease_id };
  }

  function registerSentinelReviewRunner(binding, id, group) {
    return stagedEffect(binding, id, 'review-rerequest', (claim, context) => {
      if (claim.status !== 'linked' || claim.epoch !== context.epoch || claim.submission_epoch !== context.epoch
          || !Number.isSafeInteger(group) || group <= 1
          || claim.submitter_pid !== process.pid && effectProcessPresent(claim.submitter_pid)
          || claim.review_helper_group && effectProcessPresent(-claim.review_helper_group)
          || claim.runner && (effectProcessPresent(claim.runner.pid) || claim.runner.group && effectProcessPresent(-claim.runner.group))) {
        refuse('EFFECT_HELD', 'the prior review submitter or a descendant is still active, or its reservation was fenced');
      }
      claim.submitter_pid = process.pid;
      claim.review_helper_group = group;
    });
  }

  function reviewerReservation(binding, { id, action, repo, number, branch, head, base, baseOid }) {
    return withEpicOwner(binding, (record, scope) => {
      const shared = effects().read();
      checkProtection(shared, scope, record);
      const repository = `github:${repo.toLowerCase()}`;
      const target = { repository, graphBranch: canonicalRef(branch, 'live reviewer head'),
        resources: [resource(repository, 'pr', number), resource(repository, 'ref', canonicalRef(branch, 'live reviewer head'))] };
      const claim = shared.intents[intentKey(scope.identity, id)];
      const local = record.checkpoint.intents[intentKey(scope.identity, id)];
      const actual = targetProtection(shared, target, { includeLegacy: record.mode === 'legacy'
        && (admitsContinuation(shared, target) || sameIntent(local, claim) && legacyReviewerEffect(record, scope, shared, claim)) });
      if (actual.status !== 'protected' || epicKey(actual.protection.identity) !== scope.key) {
        refuse('EPIC_MEMBERSHIP_MISMATCH', 'the reviewer target does not belong to this epic');
      }
      if (!sameIntent(local, claim) || !claim.resources.some(target => target.kind === 'pr'
          && target.repository === repository && target.value === number)) {
        refuse('EFFECT_HELD', 'the reviewer action has no exact pull request reservation');
      }
      const kind = claim.operation.action;
      if (kind === 'ticket-publish') {
        const { progress, runner, operation } = claim;
        const details = operation.details;
        if (action !== 'reinit' || claim.status !== 'linked' || progress?.reinit !== 'running' || progress.pr !== number
            || progress.ledger !== true || progress.head !== head || details.base !== base || details.base_oid !== baseOid
            || details.branch !== branch || runner?.group !== process.ppid || runner.epoch !== record.owner.epoch) {
          refuse('EFFECT_HELD', 'the publish reservation does not grant reviewer reinit on this head');
        }
      } else if (kind === 'review-rerequest') {
        if (action !== 'reinit' || claim.status !== 'linked' || claim.review_helper_group !== process.ppid
            || id !== reviewRequestIntent(repo, number, head, claim.operation.details.retry_of)
            || claim.epoch !== record.owner.epoch || claim.lease_id !== record.owner.lease_id
            || claim.submission_epoch !== record.owner.epoch || claim.operation.head !== head || claim.operation.base !== base
            || claim.operation.branch !== canonicalRef(branch, 'reviewer branch')
            || claim.operation.details.base_oid !== undefined && claim.operation.details.base_oid !== baseOid
            || record.mode === 'legacy' && claim.operation.details.base_oid !== baseOid) {
          refuse('EFFECT_HELD', 'the Sentinel review reservation does not grant this reinit');
        }
      } else {
        const duty = record.checkpoint.recovery.admission?.attempts[id];
        const member = duty?.member;
        const accepts = kind === 'review-fix' || kind === 'finalize' && ['reinit', 'request'].includes(action);
        if (!accepts || duty?.kind !== 'duty' || duty.action !== kind || !['registered', 'native'].includes(duty.status)
            || duty.fingerprint !== local.fingerprint || duty.epoch !== record.owner.epoch && !claim.progress?.review
              && !claim.progress?.review_actions
            || !record.members.some(entry => entry.ticket === member?.ticket && entry.repository === repository
              && entry.branch === canonicalRef(member.canonical_branch, 'review duty branch'))
            || member.pr !== number || member.repository !== repository || member.head !== branch || member.head_oid !== head
            || member.base !== base || member.base_oid !== baseOid) {
          refuse('EFFECT_HELD', 'the durable member duty does not grant this action on the exact live PR');
        }
      }
      return { kind, mode: record.mode, claim: clone(claim) };
    });
  }

  function acquireEffectRunner(binding, id, action) {
    return stagedEffect(binding, id, action, (claim, context) => {
      const prior = claim.runner;
      if (prior && (effectProcessPresent(prior.pid) || prior.group && effectProcessPresent(-prior.group))) {
        refuse('EFFECT_HELD', 'the prior effect runner or a descendant is still active');
      }
      if (claim.status === 'settled') {
        if (!LEGACY_PUBLICATION_ACTIONS.has(action)) context.settle(claim.settlement.evidence, claim.settlement.disposition);
        return { claim: clone(claim), runner: null };
      }
      const runner = { id: crypto.randomUUID(), pid: process.pid, epoch: context.epoch };
      claim.runner = runner;
      return { claim: clone(claim), runner: runner.id };
    });
  }

  function withEffectRunner(binding, id, action, runner, callback, { mutate = false, child = false } = {}) {
    return stagedEffect(binding, id, action, (claim, context) => {
      if (claim.status !== 'linked' || !claim.runner || claim.runner.epoch !== context.epoch
          || (child ? claim.runner.group !== process.ppid : claim.runner.id !== runner || claim.runner.pid !== process.pid)) {
        refuse('SESSION_FENCED', 'the effect runner changed or has no child grant');
      }
      if (mutate && context.mode !== 'active') refuse('EFFECT_HELD', 'the epic is draining and can only reconcile observations');
      return callback(claim, context);
    });
  }

  function publishRepair(binding, id, { stage, ticket, worktree, base }, result, observed) {
    const action = effectScope(binding).session ? 'ticket-publish' : LEGACY_PUBLICATION;
    return stagedEffect(binding, id, action, (claim, context) => {
      const details = claim.operation.details;
      const repair = claim.progress?.repair;
      if (claim.status !== 'linked' || !repair || repair.stage !== stage || claim.runner?.epoch !== context.epoch
          || !['pre-pr-merge', 'pre-pr-reconcile'].includes(stage)
          || claim.runner.pid !== process.pid && claim.runner.group !== process.ppid
          || details.ticket !== ticket || details.worktree !== worktree || details.base !== base
          || stage === 'pre-pr-merge' && context.mode !== 'active') {
        refuse('EFFECT_HELD', 'the helper has no current publication repair grant for its exact inputs');
      }
      if (observed !== undefined) {
        if (!object(observed) || typeof observed.mutation_started !== 'boolean'
            || observed.head !== undefined && !validOid(observed.head)
            || repair.progress?.mutation_started && !observed.mutation_started
            || observed.mutation_started && stage !== 'pre-pr-merge' && !repair.progress?.mutation_started
            || repair.result) {
          refuse('EFFECT_HELD', 'the helper progress contradicts the reserved repair stage');
        }
        repair.progress = checkpointData({ mutation_started: observed.mutation_started, head: observed.head ?? null });
      }
      if (result !== undefined) {
        if (repair.result && stable(repair.result) !== stable(result)
            || !object(result) || !['applied', 'not_applied'].includes(result.disposition)
            || !validOid(result.head) || result.base !== details.base_oid
            || result.disposition === 'not_applied' && (stage !== 'pre-pr-reconcile' || result.head !== details.initial_head)) {
          refuse('EFFECT_HELD', 'the helper result contradicts the reserved repair');
        }
        repair.result = checkpointData({ disposition: result.disposition, head: result.head, base: result.base });
      }
      return { id, ...clone(details), repair: clone(repair) };
    });
  }

  function authorizeEffectCommand(binding, id, action, runner, { observe = false, continuedReadiness = false } = {}) {
    if (action === LEGACY_STATUS) {
      return withLegacyStatusClaim(binding, id, claim => {
        if (observe || runner !== process.pid || claim.runner?.group !== runner || claim.runner.submitted
            || !effectProcessPresent(claim.runner.pid)) {
          refuse('SESSION_FENCED', 'the legacy architecture status subprocess has no current runner grant');
        }
        claim.runner.submitted = true;
      });
    }
    return stagedEffect(binding, id, action, (claim, context) => {
      if (claim.status !== 'linked' || (!observe && context.mode !== 'active')
          || claim.runner?.id !== runner || claim.runner.epoch !== context.epoch || claim.runner.group !== process.pid) {
        refuse('SESSION_FENCED', 'the effect subprocess has no current runner grant');
      }
      if (continuedReadiness && action === 'aggregate-ready' && !observe) {
        claim.progress.readiness_attempt_epoch = context.epoch;
      }
    });
  }

  function releaseEffectRunner(binding, id, action, runner) {
    return stagedEffect(binding, id, action, (claim, { epoch }) => {
      if (claim.runner?.id === runner && claim.runner.pid === process.pid && claim.runner.epoch === epoch
          && (!claim.runner.group || !effectProcessPresent(-claim.runner.group))) delete claim.runner;
    });
  }

  function settleEffect(binding, id) {
    function reconcile(commit) {
      return withEffectOwner(binding, (scope, record) => {
        const key = intentKey(scope.identity, id);
        return effects().transact(shared => {
          if (record) checkProtection(shared, scope, record);
          const local = record?.checkpoint.intents[key] || null;
          const claim = shared.intents[key] || null;
          if (!local && !claim) refuse('EFFECT_NOT_FOUND', 'no prepared intent or shared reservation exists');
          if (Boolean(record) !== Boolean(local) || claim && (Boolean(record) !== (claim.epoch !== null)
            || local && (!sameIntent(local, claim) || local.status === 'settled' && claim.status !== 'settled'))
            || local?.status === 'linked' && !claim) {
            refuse('EFFECT_HELD', 'shared reservation does not match local intent authority');
          }
          return commit({ local, claim });
        });
      });
    }
    const before = reconcile(clone);
    let settlement = before.claim?.settlement || before.local?.settlement;
    if (!settlement) {
      const observation = typeof options.observeEffect === 'function' ? options.observeEffect(clone(before)) : null;
      if (!object(observation) || observation.owner_quiescent !== true || !object(observation.evidence)
        || !Object.keys(observation.evidence).length || typeof observation.then === 'function'
        || !['applied', 'not_applied'].includes(observation.disposition) || !before.claim && observation.disposition !== 'not_applied') {
        refuse('EFFECT_RECONCILIATION_REQUIRED', 'the host must establish effect quiescence and authoritative disposition');
      }
      settlement = { disposition: observation.disposition, evidence: checkpointData(observation.evidence) };
    }
    const result = reconcile(current => {
      if (stable(current) !== stable(before)) refuse('EFFECT_HELD', 'the reservation changed while its disposition was observed');
      for (const entry of [current.local, current.claim]) {
        if (!entry) continue;
        entry.settlement = settlement;
        entry.status = 'settled';
      }
      return clone(current);
    });
    newReservations.delete(intentKey(effectScope(binding).scope.identity, id));
    return result;
  }

  function authorityFor(runId) {
    const value = authorities.get(runId);
    return value && value.authority;
  }

  function saveAuthority(runId, authority, leaseId, epoch) {
    authorities.set(runId, { authority, lease_id: leaseId, epoch });
    return authority;
  }

  function currentSession(record, now, { allowCheckpointed = false } = {}) {
    const session = authorities.get(record.run.run_id);
    if (!session) refuse('HOST_AUTHORITY_REQUIRED', 'the controller has no process-local host authority for this run');
    contract.assertHostAuthority(session.authority, { run_id: record.run.run_id, owner_id: record.owner.owner_id });
    if (session.lease_id !== record.owner.lease_id || session.epoch !== record.owner.epoch || record.owner.owner_id !== ownerId) {
      refuse('SESSION_FENCED', 'the run lease belongs to another owner or epoch');
    }
    if (record.owner.status === 'active' && record.owner.expires_at <= now) {
      refuse('LEASE_EXPIRED', 'the run lease has expired');
    }
    if (!allowCheckpointed && record.owner.status !== 'active') {
      refuse('SESSION_FENCED', `the run owner is ${record.owner.status}`);
    }
    return session;
  }

  function remember(record, key, action, input, result) {
    const fingerprint = operationFingerprint(action, input);
    const existing = record.idempotency[key];
    if (existing) {
      if (existing.fingerprint !== fingerprint || existing.action !== action) {
        refuse('DUPLICATE_EVENT', `idempotency key ${key} was already used for another operation`);
      }
      return { hit: true, fingerprint, result: clone(existing.result) };
    }
    return { hit: false, fingerprint, result: clone(result) };
  }

  function recordOperation(record, key, action, fingerprint, result, now) {
    record.idempotency[key] = {
      action,
      fingerprint,
      revision: record.run.state_revision.value,
      result: clone(result),
    };
    const keys = Object.keys(record.idempotency);
    if (keys.length > 512) delete record.idempotency[keys[0]];
    record.history.push({ event: action, run_id: record.run.run_id, revision: record.run.state_revision.value, at: now, key });
    if (record.history.length > 512) record.history = record.history.slice(-512);
  }

  function finish(runId, action, applied, idempotent, result) {
    const record = store.get(runId);
    if (!record) refuse('RUN_NOT_FOUND', `run ${runId} does not exist`);
    return publicResult(record, nowValue(clock), action, applied, idempotent, result);
  }

  function ownedOperation(runIdInput, action, input, mutator, { allowCheckpointed = false } = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForOperation = object(input) ? input : {};
    const key = operationKey(action, runId, optionsForOperation);
    let applied = false;
    let idempotent = false;
    let result = null;
    store.transaction(runId, (record, now) => {
      const remembered = remember(record, key, action, optionsForOperation, null);
      if (remembered.hit) {
        idempotent = true;
        result = remembered.result;
        return;
      }
      currentSession(record, now, { allowCheckpointed });
      result = mutator(record, now, authorityFor(runId));
      recordOperation(record, key, action, remembered.fingerprint, result, now);
      applied = true;
    });
    return finish(runId, action, applied, idempotent, result);
  }

  function begin(input = {}, optionsForBegin = {}) {
    const source = input && input.run ? input.run : input;
    const beginOptions = object(optionsForBegin) ? optionsForBegin : {};
    rejectAuthority(beginOptions, 'begin');
    const initial = contract.normalizeRunContract(source);
    const runId = initial.run_id;
    if (TERMINAL_STATES.has(initial.state)) refuse('RUN_TERMINAL', `cannot begin a ${initial.state} run`);
    const key = safeId(
      beginOptions.idempotency_key || beginOptions.idempotencyKey || beginOptions.event_id || beginOptions.eventId
        || `begin:${runId}:${ownerId}`,
      'begin.idempotency_key',
    );
    const fingerprint = operationFingerprint('begin', beginOptions);
    const now = nowValue(clock);
    const nextLeaseId = leaseId();
    const authority = contract.createHostAuthority({ run_id: runId, owner_id: ownerId });
    let applied = false;
    let idempotent = false;
    let result = null;
    store.transact((state, timestamp) => {
      const existing = state.runs[runId];
      if (existing) {
        if (!sameScope(existing.run, initial)) refuse('SCOPE_MISMATCH', 'begin scope differs from the persisted run scope');
        const remembered = remember(existing, key, 'begin', optionsForBegin, null);
        if (remembered.hit && existing.owner.status === 'active' && existing.owner.expires_at > timestamp) {
          if (existing.owner.owner_id !== ownerId) refuse('RUN_LEASE_HELD', `run ${runId} is owned by ${existing.owner.owner_id}`);
          const current = authorities.get(runId);
          if (!current || current.lease_id !== existing.owner.lease_id || current.epoch !== existing.owner.epoch) {
            refuse('HOST_AUTHORITY_REQUIRED', 'the active run owner cannot be reconstructed from serialized state');
          }
          idempotent = true;
          result = remembered.result;
          return;
        }
        if (existing.owner.status === 'active' && existing.owner.expires_at > timestamp) {
          refuse('RUN_LEASE_HELD', `run ${runId} is owned by ${existing.owner.owner_id}`);
        }
        if (TERMINAL_STATES.has(existing.run.state)) refuse('RUN_TERMINAL', `cannot begin a ${existing.run.state} run`);
        if (existing.run.state === 'human_checkpoint' || existing.checkpoint && !existing.checkpoint.resumed_at) {
          refuse('CHECKPOINT_REQUIRED', 'a checkpointed run must resume through live revalidation');
        }
        const rebound = rebindLease(existing.run, ownerId, nextLeaseId, timestamp, timestamp + leaseTtlMs);
        existing.run = rebound;
        existing.owner = {
          owner_id: ownerId, lease_id: nextLeaseId, epoch: existing.owner.epoch + 1,
          acquired_at: timestamp, heartbeat_at: timestamp, expires_at: timestamp + leaseTtlMs, status: 'active',
        };
        saveAuthority(runId, authority, nextLeaseId, existing.owner.epoch);
        if (existing.run.state === 'created') {
          const started = contract.applyEvent(existing.run, {
            event_id: `begin:${runId}:${ownerId}`,
            effect_id: key,
            expected_revision: existing.run.state_revision.value,
            to: 'running',
          }, authority);
          existing.run = started.contract;
        }
        recordOperation(existing, key, 'begin', fingerprint, { lease_id: nextLeaseId, epoch: existing.owner.epoch }, timestamp);
        applied = true;
        result = { lease_id: nextLeaseId, epoch: existing.owner.epoch };
        return;
      }
      const prepared = rebindLease(initial, ownerId, nextLeaseId, timestamp, timestamp + leaseTtlMs);
      const record = {
        schema: 'shipyard.run-record.v1', version: 1, run: prepared,
        owner: {
          owner_id: ownerId, lease_id: nextLeaseId, epoch: 0,
          acquired_at: timestamp, heartbeat_at: timestamp, expires_at: timestamp + leaseTtlMs, status: 'active',
        },
        retry: { attempts: 0, max_attempts: retryLimit, backoff_ms: retryBackoffMs, next_at: null, capability_recheck_at: null, last_reason: null, state: null, condition: null, exhausted: false },
        checkpoint: null, successor: null, idempotency: {}, history: [],
      };
      saveAuthority(runId, authority, nextLeaseId, 0);
      if (record.run.state === 'created') {
        const started = contract.applyEvent(record.run, {
          event_id: `begin:${runId}:${ownerId}`,
          effect_id: key,
          expected_revision: record.run.state_revision.value,
          to: 'running',
        }, authority);
        record.run = started.contract;
      }
      recordOperation(record, key, 'begin', fingerprint, { lease_id: nextLeaseId, epoch: 0 }, timestamp);
      state.runs[runId] = record;
      applied = true;
      result = { lease_id: nextLeaseId, epoch: 0 };
    });
    if (!applied && idempotent && !authorities.has(runId)) {
      const record = store.get(runId);
      if (record && record.owner.owner_id === ownerId && record.owner.status === 'active' && record.owner.expires_at > now) {
        saveAuthority(runId, contract.createHostAuthority({ run_id: runId, owner_id: ownerId }), record.owner.lease_id, record.owner.epoch);
      }
    }
    return finish(runId, 'begin', applied, idempotent, result);
  }

  function start(runIdInput, optionsForStart = {}) {
    const runId = runIdFrom(runIdInput);
    const startOptions = object(optionsForStart) ? optionsForStart : {};
    rejectAuthority(startOptions, 'start');
    return ownedOperation(runId, 'start', startOptions, (record, now, authority) => {
      if (record.run.state === 'running') return { state: 'running', already_running: true };
      const event = contract.applyEvent(record.run, {
        event_id: startOptions.event_id || `start:${runId}`,
        effect_id: startOptions.effect_id || null,
        expected_revision: record.run.state_revision.value,
        to: 'running',
      }, authority);
      record.run = event.contract;
      return { state: record.run.state };
    });
  }

  function heartbeat(runIdInput) {
    const runId = runIdFrom(runIdInput);
    let result;
    store.transaction(runId, (record, now) => {
      currentSession(record, now);
      record.owner.heartbeat_at = now;
      record.owner.expires_at = now + leaseTtlMs;
      result = { renewed: true, run_id: runId, expires_at: record.owner.expires_at };
    });
    return finish(runId, 'heartbeat', true, false, result);
  }

  function release(runIdInput, reason = 'owner released the run') {
    const runId = runIdFrom(runIdInput);
    let result;
    store.transaction(runId, (record, now) => {
      currentSession(record, now, { allowCheckpointed: true });
      if (record.owner.status === 'released') { result = { released: true }; return; }
      record.owner.status = 'released';
      record.owner.expires_at = now;
      record.history.push({ event: 'release', run_id: runId, revision: record.run.state_revision.value, at: now, reason: reasonValue(reason, 'owner released the run') });
      result = { released: true };
    });
    authorities.delete(runId);
    return finish(runId, 'release', true, false, result);
  }

  function wait(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForWait = object(input) ? input : {};
    const waitKind = safeId(optionsForWait.wait_kind || optionsForWait.waitKind || optionsForWait.kind, 'wait_kind');
    if (!contract.WAIT_KINDS.includes(waitKind)) refuse('INVALID_INPUT', `wait_kind ${waitKind} is not supported`);
    const wakeId = optionsForWait.wake_id || optionsForWait.wakeId || contract.id('wake');
    const dueAt = optionsForWait.due_at === undefined ? nowValue(clock) : integer(optionsForWait.due_at, 'due_at', { zero: true });
    const condition = reasonValue(optionsForWait.condition || optionsForWait.reason, `${waitKind}-ready`);
    return ownedOperation(runId, 'wait', optionsForWait, (record, now, authority) => {
      const event = contract.applyEvent(record.run, {
        event_id: optionsForWait.event_id || optionsForWait.eventId || `wait:${runId}`,
        effect_id: optionsForWait.effect_id || optionsForWait.effectId || null,
        expected_revision: record.run.state_revision.value,
        to: 'waiting', wait_kind: waitKind, wake_id: wakeId, reason: condition,
      }, authority);
      record.run = contract.normalizeRunContract({
        ...clone(event.contract),
        wake: { ...clone(event.contract.wake), due_at: dueAt, condition },
      });
      return { wake_id: wakeId, due_at: dueAt, condition };
    });
  }

  function wake(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForWake = object(input) ? input : {};
    return ownedOperation(runId, 'wake', optionsForWake, (record, now, authority) => {
      if (record.run.wake && optionsForWake.wake_id && record.run.wake.wake_id !== optionsForWake.wake_id) {
        refuse('SCOPE_MISMATCH', 'wake belongs to another run condition');
      }
      if (record.retry.exhausted && optionsForWake.force !== true) {
        refuse('RETRY_EXHAUSTED', 'the retry budget is exhausted');
      }
      if (record.retry.next_at !== null && record.retry.next_at > now && optionsForWake.force !== true) {
        refuse('RETRY_NOT_DUE', `retry is not due until ${record.retry.next_at}`, { next_at: record.retry.next_at });
      }
      const event = contract.applyEvent(record.run, {
        event_id: optionsForWake.event_id || optionsForWake.eventId || `wake:${runId}`,
        effect_id: optionsForWake.effect_id || optionsForWake.effectId || null,
        expected_revision: record.run.state_revision.value,
        to: 'running',
        reason: optionsForWake.reason === undefined ? null : reasonValue(optionsForWake.reason, null),
      }, authority);
      record.run = event.contract;
      record.retry.next_at = null;
      record.retry.capability_recheck_at = null;
      record.retry.condition = null;
      record.retry.state = null;
      return { woken: true };
    });
  }

  function retry(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForRetry = object(input) ? input : {};
    const target = optionsForRetry.target_state || optionsForRetry.state
      || (optionsForRetry.runtime_unavailable === true || optionsForRetry.host_unavailable === true ? 'runtime_unavailable' : 'retryable');
    if (!SAFE_STATES.has(target) || target === 'waiting') refuse('INVALID_INPUT', `retry target ${target} is not supported`);
    const reason = reasonValue(optionsForRetry.reason, target === 'runtime_unavailable' ? 'runtime unavailable' : 'retryable host failure');
    const delay = optionsForRetry.delay_ms === undefined ? retryBackoffMs : integer(optionsForRetry.delay_ms, 'delay_ms', { zero: true });
    const recheckDelay = optionsForRetry.capability_recheck_ms === undefined ? delay : integer(optionsForRetry.capability_recheck_ms, 'capability_recheck_ms', { zero: true });
    return ownedOperation(runId, 'retry', optionsForRetry, (record, now, authority) => {
      if (record.run.state === target) {
        record.retry.last_reason = reason;
        record.retry.condition = `retry-at:${record.retry.next_at === null ? now : record.retry.next_at}`;
        return { scheduled: true, already_in_state: true, target_state: target, next_at: record.retry.next_at };
      }
      const attempts = record.retry.attempts + 1;
      const exhausted = attempts >= record.retry.max_attempts;
      const nextAt = exhausted ? null : now + delay;
      const event = contract.applyEvent(record.run, {
        event_id: optionsForRetry.event_id || optionsForRetry.eventId || `retry:${runId}`,
        effect_id: optionsForRetry.effect_id || optionsForRetry.effectId || null,
        expected_revision: record.run.state_revision.value,
        to: target,
        reason,
      }, authority);
      record.run = event.contract;
      record.retry = {
        ...record.retry,
        attempts,
        next_at: nextAt,
        capability_recheck_at: exhausted ? null : now + recheckDelay,
        last_reason: reason,
        state: target,
        condition: exhausted ? 'retry-cap-exhausted' : `retry-at:${nextAt}`,
        exhausted,
      };
      return { scheduled: true, target_state: target, attempts, next_at: nextAt, exhausted };
    });
  }

  function markUnavailable(runIdInput, input = {}) {
    return retry(runIdInput, { ...(object(input) ? input : {}), target_state: 'runtime_unavailable', runtime_unavailable: true });
  }

  function checkpoint(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForCheckpoint = object(input) ? input : {};
    const data = normalizeResumeData(optionsForCheckpoint.resume_data || optionsForCheckpoint.resumeData || optionsForCheckpoint);
    const checkpointId = optionsForCheckpoint.checkpoint_id || optionsForCheckpoint.checkpointId || contract.id('checkpoint');
    const checkpointDigest = optionsForCheckpoint.digest || digest({ run_id: runId, data });
    return ownedOperation(runId, 'checkpoint', optionsForCheckpoint, (record, now, authority) => {
      const event = contract.applyEvent(record.run, {
        event_id: optionsForCheckpoint.event_id || optionsForCheckpoint.eventId || `checkpoint:${runId}`,
        effect_id: optionsForCheckpoint.effect_id || optionsForCheckpoint.effectId || null,
        expected_revision: record.run.state_revision.value,
        to: 'human_checkpoint', checkpoint_id: checkpointId,
      }, authority);
      record.run = contract.normalizeRunContract({
        ...clone(event.contract),
        checkpoint: { ...clone(event.contract.checkpoint), digest: checkpointDigest },
      });
      record.owner.status = 'checkpointed';
      record.owner.expires_at = now;
      record.checkpoint = {
        schema: 'shipyard.run-checkpoint.v1', version: 1, checkpoint_id: checkpointId,
        run_id: runId, state_revision: record.run.state_revision.value, digest: checkpointDigest,
        resume_data: data, acknowledged: false, acknowledged_at: null, successor_id: null, resumed_at: null,
      };
      record.successor = null;
      return { checkpoint_id: checkpointId, state_revision: record.run.state_revision.value };
    });
  }

  function acknowledge(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForAck = object(input) ? input : {};
    return ownedOperation(runId, 'acknowledge', optionsForAck, (record, now) => {
      if (!record.checkpoint || record.run.state !== 'human_checkpoint') refuse('NO_CHECKPOINT', 'no human checkpoint is available');
      if (!record.checkpoint.acknowledged) {
        const successorId = optionsForAck.successor_id || optionsForAck.successorId || contract.id('successor');
        record.checkpoint.acknowledged = true;
        record.checkpoint.acknowledged_at = now;
        record.checkpoint.successor_id = successorId;
        record.successor = {
          schema: 'shipyard.run-successor.v1', version: 1, successor_id: successorId,
          run_id: optionsForAck.successor_run_id || optionsForAck.successorRunId || contract.id('run'),
          owner_id: optionsForAck.owner_id || optionsForAck.ownerId || null,
          status: 'acknowledged', created_at: now, acknowledged_at: now, resumed_at: null,
          state_revision: record.run.state_revision.value,
        };
      }
      return { checkpoint_id: record.checkpoint.checkpoint_id, successor_id: record.checkpoint.successor_id, acknowledged: true };
    }, { allowCheckpointed: true });
  }

  function prepareSuccessor(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForSuccessor = object(input) ? input : {};
    const key = operationKey('prepare-successor', runId, optionsForSuccessor);
    const fingerprint = operationFingerprint('prepare-successor', optionsForSuccessor);
    let applied = false;
    let idempotent = false;
    let result = null;
    store.transaction(runId, (record, now) => {
      const remembered = remember(record, key, 'prepare-successor', optionsForSuccessor, null);
      if (remembered.hit) { idempotent = true; result = remembered.result; return; }
      if (!record.checkpoint || record.run.state !== 'human_checkpoint') refuse('NO_CHECKPOINT', 'no human checkpoint is available');
      if (record.successor && record.successor.status !== 'cancelled') {
        if (optionsForSuccessor.successor_id && record.successor.successor_id !== optionsForSuccessor.successor_id) refuse('SUCCESSOR_EXISTS', 'another successor is already prepared');
        result = { successor_id: record.successor.successor_id, status: record.successor.status };
        recordOperation(record, key, 'prepare-successor', fingerprint, result, now);
        applied = true;
        return;
      }
      const successorId = optionsForSuccessor.successor_id || optionsForSuccessor.successorId || contract.id('successor');
      const successorRunId = optionsForSuccessor.successor_run_id || optionsForSuccessor.successorRunId || contract.id('run');
      record.successor = {
        schema: 'shipyard.run-successor.v1', version: 1, successor_id: successorId,
        run_id: successorRunId, owner_id: optionsForSuccessor.owner_id || optionsForSuccessor.ownerId || ownerId,
        status: 'prepared', created_at: now, acknowledged_at: null, resumed_at: null,
        state_revision: record.run.state_revision.value,
      };
      record.checkpoint.successor_id = successorId;
      result = { successor_id: successorId, successor_run_id: successorRunId, status: 'prepared' };
      recordOperation(record, key, 'prepare-successor', fingerprint, result, now);
      applied = true;
    });
    return finish(runId, 'prepare-successor', applied, idempotent, result);
  }

  function resume(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForResume = object(input) ? input : {};
    const key = safeId(
      optionsForResume.idempotency_key || optionsForResume.idempotencyKey || optionsForResume.event_id || optionsForResume.eventId
        || `resume:${runId}:${ownerId}`,
      'resume.idempotency_key',
    );
    const fingerprint = operationFingerprint('resume', optionsForResume);
    let applied = false;
    let idempotent = false;
    let result = null;
    let newAuthority = null;
    store.transaction(runId, (record, now) => {
      const remembered = remember(record, key, 'resume', optionsForResume, null);
      if (remembered.hit) { idempotent = true; result = remembered.result; return; }
      if (!record.checkpoint || record.run.state !== 'human_checkpoint') refuse('NO_CHECKPOINT', 'no human checkpoint is available');
      const evidence = resumeEvidence(record.checkpoint, optionsForResume);
      if (record.successor && record.successor.status === 'resumed') {
        if (record.successor.owner_id !== ownerId) refuse('RUN_LEASE_HELD', 'the checkpoint already resumed under another owner');
        result = { resumed: true, successor_id: record.successor.successor_id, evidence };
        recordOperation(record, key, 'resume', fingerprint, result, now);
        applied = true;
        return;
      }
      if (record.owner.status === 'active' && record.owner.expires_at > now) {
        const current = authorities.get(runId);
        if (record.owner.owner_id !== ownerId || !current || current.lease_id !== record.owner.lease_id || current.epoch !== record.owner.epoch) {
          refuse('RUN_LEASE_HELD', `run ${runId} is still owned by ${record.owner.owner_id}`);
        }
      }
      const successorId = optionsForResume.successor_id || optionsForResume.successorId
        || record.successor && record.successor.successor_id || contract.id('successor');
      if (record.successor && record.successor.status !== 'cancelled' && record.successor.successor_id !== successorId) {
        refuse('SUCCESSOR_EXISTS', 'another successor is already prepared');
      }
      const newLeaseId = leaseId();
      const successorRunId = record.successor && record.successor.run_id
        || optionsForResume.successor_run_id || optionsForResume.successorRunId || contract.id('run');
      newAuthority = contract.createHostAuthority({ run_id: runId, owner_id: ownerId });
      const rebound = rebindLease(record.run, ownerId, newLeaseId, now, now + leaseTtlMs);
      const resumed = contract.applyEvent(rebound, {
        event_id: optionsForResume.event_id || optionsForResume.eventId || `resume:${runId}`,
        effect_id: optionsForResume.effect_id || optionsForResume.effectId || null,
        expected_revision: rebound.state_revision.value,
        to: 'running',
      }, newAuthority);
      record.run = resumed.contract;
      record.owner = {
        owner_id: ownerId, lease_id: newLeaseId, epoch: record.owner.epoch + 1,
        acquired_at: now, heartbeat_at: now, expires_at: now + leaseTtlMs, status: 'active',
      };
      record.checkpoint.acknowledged = true;
      record.checkpoint.acknowledged_at = record.checkpoint.acknowledged_at || now;
      record.checkpoint.resumed_at = now;
      record.successor = {
        schema: 'shipyard.run-successor.v1', version: 1, successor_id: successorId,
        run_id: successorRunId, owner_id: ownerId, status: 'resumed',
        created_at: record.successor ? record.successor.created_at : now,
        acknowledged_at: record.checkpoint.acknowledged_at, resumed_at: now,
        state_revision: record.run.state_revision.value,
      };
      recordOperation(record, key, 'resume', fingerprint, { resumed: true, successor_id: successorId, evidence }, now);
      result = { resumed: true, successor_id: successorId, evidence };
      applied = true;
    });
    if (newAuthority) saveAuthority(runId, newAuthority, store.get(runId).owner.lease_id, store.get(runId).owner.epoch);
    return finish(runId, 'resume', applied, idempotent, result);
  }

  function complete(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForComplete = object(input) ? input : {};
    return ownedOperation(runId, 'complete', optionsForComplete, (record, now, authority) => {
      const event = contract.applyEvent(record.run, {
        event_id: optionsForComplete.event_id || optionsForComplete.eventId || `complete:${runId}`,
        effect_id: optionsForComplete.effect_id || optionsForComplete.effectId || null,
        expected_revision: record.run.state_revision.value,
        to: 'completed', reason: optionsForComplete.reason === undefined ? null : reasonValue(optionsForComplete.reason, null),
      }, authority);
      record.run = event.contract;
      record.owner.status = 'completed';
      record.owner.expires_at = now;
      return { completed: true };
    });
  }

  function fail(runIdInput, input = {}) {
    const runId = runIdFrom(runIdInput);
    const optionsForFail = object(input) ? input : {};
    return ownedOperation(runId, 'fail', optionsForFail, (record, now, authority) => {
      const event = contract.applyEvent(record.run, {
        event_id: optionsForFail.event_id || optionsForFail.eventId || `fail:${runId}`,
        effect_id: optionsForFail.effect_id || optionsForFail.effectId || null,
        expected_revision: record.run.state_revision.value,
        to: 'failed', reason: reasonValue(optionsForFail.reason, 'run failed'),
      }, authority);
      record.run = event.contract;
      record.owner.status = 'failed';
      record.owner.expires_at = now;
      return { failed: true };
    });
  }

  function status(runIdInput) {
    const runId = runIdFrom(runIdInput);
    const record = store.get(runId);
    if (!record) return null;
    return Object.freeze(statusFor(record, nowValue(clock)));
  }

  function authority(runIdInput) {
    const runId = runIdFrom(runIdInput);
    return authorityFor(runId) || null;
  }

  function assertOwner(runIdInput, { allowCheckpointed = false } = {}) {
    const runId = runIdFrom(runIdInput);
    const record = store.get(runId);
    if (!record) refuse('RUN_NOT_FOUND', `run ${runId} does not exist`);
    currentSession(record, nowValue(clock), { allowCheckpointed });
    return true;
  }

  function recoverExpired() {
    return store.reapExpired(nowValue(clock));
  }

  return Object.freeze({
    schema: SCHEMA,
    version: VERSION,
    owner_id: ownerId,
    store,
    readEpic,
    beginEpic,
    attachEpic,
    attachRestartOwner,
    requestRestart,
    restartHold,
    takeRestart,
    restartInventory,
    restartReviewObservation,
    restartLegacyStatusObservation,
    settleRestartLegacyStatus,
    protectRestartTargets,
    recordRestartAttempt,
    recordRestartHandoff,
    prepareRestartPublication,
    recordRestartPublication,
    finishRestart,
    withEpicWriter,
    withRestartCleanupWriter,
    updateEpic,
    readMergeHandoff,
    recordRestartRepair,
    setEpicMode,
    protectEpicTargets,
    lookupProtectedTarget,
    lookupReviewerTarget,
    assertTargetOwner,
    assertPrEffectOwner,
    assertLegacyEffect,
    registerLegacySentinelRunner,
    registerLegacyStatusRunner,
    settleLegacyStatus,
    stagedEffect,
    reviewerReservation,
    registerSentinelReviewRunner,
    sentinelReviewBinding,
    pendingStagedEffects,
    acquireEffectRunner,
    withEffectRunner,
    releaseEffectRunner,
    authorizeEffectCommand,
    readPublishRepair: publishRepair,
    recordPublishRepair: publishRepair,
    recordPublishRepairProgress: (binding, id, subject, progress) => publishRepair(binding, id, subject, undefined, progress),
    readEffect,
    reserveEffect,
    linkEffect,
    settleEffect,
    reconcileRestartCleanupSettlement,
    begin,
    start,
    heartbeat,
    release,
    wait,
    wake,
    retry,
    markUnavailable,
    runtimeUnavailable: markUnavailable,
    checkpoint,
    acknowledge,
    prepareSuccessor,
    resume,
    complete,
    fail,
    status,
    authority,
    assertOwner,
    recoverExpired,
  });
}

function effectProcessPresent(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function effectGroupAbsent(group) {
  try { process.kill(-group, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

function runEffectCommand(file, args, { cwd, env, authorize, grant,
  deadline = file === 'gh' ? Date.now() + timeoutFromEnv('SHIPYARD_GH_TIMEOUT_MS', 60_000, 5 * 60_000) : null } = {}) {
  const timeoutError = () => Object.assign(new Error('effect command deadline reached; reconcile the reserved effect'),
    { code: 'ETIMEDOUT' });
  if (deadline !== null && (!Number.isSafeInteger(deadline) || deadline <= Date.now())) {
    return Promise.reject(timeoutError());
  }
  // @contract: the detached group waits for durable registration and stays observable after the dispatcher exits.
  const worker = `
    process.once('disconnect', () => process.exit(1));
    process.once('message', ({ file, args, grant, deadline }) => {
      const { spawn } = require('node:child_process');
      const start = () => {
        if (grant) {
          try {
            const controller = require(${JSON.stringify(__filename)}).createRunController();
            const binding = ${JSON.stringify([...LEGACY_PUBLICATION_ACTIONS, LEGACY_STATUS])}.includes(grant.action)
              ? require(${JSON.stringify(__filename)}).bindEpic({ graphDir: grant.graphDir, phase: grant.phase,
                ...(grant.ticket && { membership: [grant.ticket] }) })
              : controller.attachEpic(grant.graphDir, grant.reference, { publication: true });
            if (grant.readyPin || grant.publicationPin) {
              const dispatcher = require(${JSON.stringify(require.resolve('./deliver-dispatch.cjs'))});
              if (grant.readyPin) dispatcher.verifyAggregateSubmission(grant.readyPin);
              if (grant.publicationPin) dispatcher.verifyPublicationSubmission(grant, process.cwd());
            }
            if (deadline !== null && Date.now() >= deadline) process.exit(1);
            controller.authorizeEffectCommand(binding, grant.id, grant.action, grant.runner,
              { observe: grant.observe, continuedReadiness: grant.readyPin?.continuedReadiness });
          } catch (error) {
            console.error(error.message);
            process.exit(1);
          }
        }
        if (deadline !== null && Date.now() >= deadline) process.exit(1);
        process.removeAllListeners('disconnect');
        const command = spawn(file, args, { stdio: 'inherit' });
        command.once('error', error => console.error(error.message));
        command.once('close', status => {
          process.exitCode = status ?? 1;
          if (process.connected) process.disconnect();
        });
      };
      if (deadline === null) return start();
      require(${JSON.stringify(require.resolve('./command-runner.cjs'))}).armGroupDeadline(process.pid, deadline).then(start).catch(error => {
        console.error(error.message);
        process.exit(1);
      });
    });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', worker], { detached: true, cwd, env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const chunks = { stdout: [], stderr: [] };
    const limit = 16 * 1024 * 1024;
    let size = 0;
    let failure;
    let timer;
    let cleanup;
    let groupPoll;
    let closed = false;
    let groupGone = false;
    let finished = false;
    const groupPresent = () => {
      if (!groupGone && child.pid) groupGone = effectGroupAbsent(child.pid);
      return Boolean(child.pid && !groupGone);
    };
    const finish = (status, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(cleanup);
      clearTimeout(groupPoll);
      const stdout = Buffer.concat(chunks.stdout).toString('utf8');
      const stderr = Buffer.concat(chunks.stderr).toString('utf8');
      const quiescent = closed && !groupPresent();
      if (failure || status !== 0 || !quiescent) {
        reject(Object.assign(failure || new Error('effect command did not finish cleanly'),
          { status, signal, stdout, stderr, group: child.pid, quiescent }));
      } else {
        resolve(stdout);
      }
    };
    const expire = () => {
      failure = timeoutError();
      try { if (groupPresent()) process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') failure.cause = error; }
      // @contract: cleanup bounds the wait while any surviving group keeps the effect reserved.
      cleanup = setTimeout(() => {
        if (child.connected) child.disconnect();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(null, child.signalCode);
      }, 200);
    };
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', chunk => {
        size += chunk.length;
        if (size <= limit) chunks[stream].push(chunk);
        else failure ||= new Error('effect command exceeded its output bound');
      });
    }
    child.on('error', error => { failure ||= error; });
    child.once('exit', groupPresent);
    const settleClosed = (status, signal) => {
      const expired = deadline !== null && Date.now() >= deadline;
      if (expired && failure?.code !== 'ETIMEDOUT') failure = timeoutError();
      if (deadline === null || !groupPresent()) finish(status, signal);
      else if (!expired) groupPoll = setTimeout(settleClosed, 25, status, signal);
    };
    child.once('close', (status, signal) => {
      closed = true;
      settleClosed(status, signal);
    });
    try {
      if (!child.pid) throw new Error('effect command supervisor failed to start');
      authorize(child.pid);
      if (deadline !== null && Date.now() >= deadline) throw timeoutError();
      child.send({ file, args, grant, deadline }, error => { if (error) failure ||= error; });
    } catch (error) {
      failure = error;
      if (child.connected) child.disconnect();
    }
    if (deadline !== null) timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
  });
}

module.exports = Object.freeze({
  SCHEMA,
  VERSION,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_RETRY_LIMIT,
  DEFAULT_RETRY_BACKOFF_MS,
  createRunController,
  bindEpic,
  bindEffectTarget,
  bindRemotePrTarget,
  bindRemoteRefTarget,
  canonicalRef,
  effectProcessPresent,
  runEffectCommand,
  aggregateReadinessContinuation, aggregateReadinessReceipt, guardedPrCanContinue, guardedPrUnsubmitted,
  reviewRequestCanContinue, reviewRequestIntent, legacyStatusIntent,
  statusFor,
  resumeEvidence,
  digest,
});
