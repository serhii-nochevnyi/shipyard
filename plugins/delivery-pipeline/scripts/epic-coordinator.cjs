#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { GIT_SCOPE_KEYS, repositoryIdentity, resolveIntegrationBranch } = require('./architecture-target.cjs');
const { runIteration } = require('./epic-runner.cjs');
const runtime = require('./epic-runtime.cjs');

const CONFIG = '.planning/config.json';
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const OID = /^[a-f0-9]{40}$/;
const SHA = /^[a-f0-9]{64}$/;
const LIMIT = 1024 * 1024;
const MAX_LEASE_MS = 15 * 60_000;
const AUTHORITY_TIMEOUT_MS = 15_000;
const OWNER_PREFIX = 'epic-coordinator-v1-';
const PROCESS_OWNER = /^epic-coordinator-v1-([1-9][0-9]*)-([a-f0-9]{64})$/;
const APPROVAL_DENIALS = new Set(['approval_withdrawn', 'approval_expired', 'approval_scope_mismatch', 'approval_invalid',
  'approval_moved', 'approval_policy_mismatch', 'approval_installation_mismatch', 'integration_unprotected',
  'integration_override_invalid', 'github_repository_mismatch', 'controller_membership_mismatch', 'graph_repository_mismatch',
  'canonical_graph_required']);

const { object, digest, readRegular, hold, refusal } = runtime;
const safeId = value => typeof value === 'string' && ID.test(value)
  && !['__proto__', 'constructor', 'prototype'].includes(value);
const boundedInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function command(file, argv, options = {}) {
  const { deadline = Date.now() + AUTHORITY_TIMEOUT_MS, cwd, env, maxBuffer = LIMIT } = options;
  const timeout = Math.min(AUTHORITY_TIMEOUT_MS, deadline - Date.now());
  if (timeout <= 0) throw new Error('deadline');
  return execFileSync(file, argv, { timeout, maxBuffer, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitEnvironment() {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  for (const key of Object.keys(env)) {
    if (GIT_SCOPE_KEYS.includes(key) || /^GIT_(?:CONFIG(?:_|$)|OBJECT_DIRECTORY$|ALTERNATE_OBJECT_DIRECTORIES$|NAMESPACE$)/.test(key)) {
      delete env[key];
    }
  }
  return env;
}

function git(root, args, deadline, maxBuffer) {
  return command('git', ['-C', root, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args],
    { deadline, maxBuffer, env: gitEnvironment() });
}

function localIdentity(root, deadline) {
  return repositoryIdentity(root, { execFileSync: (program, args) =>
    command(program, args, { deadline, env: gitEnvironment(), maxBuffer: 8192 }) });
}

function originIdentity(root, deadline) {
  const read = args => git(root, args, deadline, 8192).toString().trimEnd();
  const url = read(['config', '--local', '--get-all', 'remote.origin.url']);
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?$/i.exec(url);
  if (!match || read(['remote', 'get-url', '--all', 'origin']) !== url
      || read(['remote', 'get-url', '--push', '--all', 'origin']) !== url) {
    throw refusal('repository_identity', 'canonical_origin_unverified', 'verify_origin');
  }
  for (const key of ['remotes.origin', 'remote.origin.vcs']) {
    try { read(['config', '--get-all', key]); }
    catch (error) {
      if (error.status === 1 && !error.stderr?.length) continue;
      throw error;
    }
    throw refusal('repository_identity', 'canonical_origin_unverified', 'verify_origin');
  }
  return match[1].toLowerCase();
}

function resolveScope(graphDir, phase, { cwd, deadline } = {}) {
  try {
    const graph = fs.realpathSync(graphDir);
    const root = path.dirname(path.dirname(graph));
    if (graph !== path.join(root, '.planning', 'graph')
        || fs.realpathSync(git(root, ['rev-parse', '--show-toplevel'], deadline).toString().trimEnd()) !== root) {
      throw refusal('epic_scope', 'canonical_graph_required', 'select_canonical_graph');
    }
    const common = localIdentity(root, deadline);
    if (cwd && localIdentity(cwd, deadline) !== common) {
      throw refusal('epic_scope', 'graph_repository_mismatch', 'select_canonical_graph');
    }
    const repository = originIdentity(root, deadline);
    const board = JSON.parse(readRegular(path.join(graph, 'tickets.json'), 8 * LIMIT));
    if (!object(board?.tickets)) throw new Error('tickets');
    const entries = Object.entries(board.tickets).filter(([, row]) => object(row) && /^\d+$/.test(String(row.phase))
      && Number(row.phase) === phase).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    if (!entries.length || entries.some(([id, row]) => !/^T-\d+-\d+$/.test(id)
        || (row.repo != null && (typeof row.repo !== 'string' || row.repo.toLowerCase() !== repository)))) {
      throw refusal('epic_scope', 'canonical_phase_members_unverified', 'select_complete_single_repository_phase');
    }
    return {
      scope: { repository_id: 'git-common:' + digest(common), graph_dir: graph, phase },
      repository, common, root, members: entries.map(([id]) => id), members_sha256: digest(entries),
      tickets: Object.fromEntries(entries),
    };
  } catch (error) {
    if (error.epicHold) throw error;
    throw refusal('epic_scope', 'canonical_scope_unreadable', 'verify_canonical_graph_and_origin');
  }
}

function github(endpoint, { root, deadline }) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com' };
  delete env.GH_REPO;
  return JSON.parse(command('gh', ['api', '--hostname', 'github.com', endpoint], { cwd: root, deadline, env }));
}

function configAt(root, oid, deadline) {
  function read(args) { return git(root, args, deadline, LIMIT).toString(); }
  let resolved;
  try { resolved = read(['rev-parse', '--verify', oid + '^{commit}']).trimEnd(); }
  catch {
    throw refusal('protected_approval', 'integration_object_missing', 'refresh_canonical_ref_in_delivery_preflight', { oid });
  }
  if (resolved !== oid) throw refusal('protected_approval', 'integration_commit_mismatch', 'refresh_canonical_ref_in_delivery_preflight');
  try {
    const entry = /^(100644|100755) blob ([a-f0-9]{40})[ \t]+([0-9]+)\t\.planning\/config\.json\0$/
      .exec(read(['ls-tree', '-z', '-l', oid, '--', CONFIG]));
    if (!entry || !boundedInt(Number(entry[3]), 1, LIMIT)) throw new Error('config blob');
    const bytes = git(root, ['show', oid + ':' + CONFIG], deadline, LIMIT);
    if (bytes.length !== Number(entry[3])) throw new Error('config size');
    const config = JSON.parse(bytes);
    if (!object(config)) throw new Error('config object');
    return config;
  } catch {
    throw refusal('protected_approval', 'protected_config_unreadable', 'verify_regular_committed_config_at_current_oid');
  }
}

function readProtectedConfig(info, readRemote, deadline) {
  const { root, repository } = info;
  const prefix = 'repos/' + repository;
  const get = endpoint => {
    try { return readRemote(endpoint, { root, deadline }); }
    catch { throw refusal('remote', 'github_approval_read_unavailable', 'verify_authenticated_repository_branch_and_rules'); }
  };
  const remote = get(prefix);
  if (remote?.full_name?.toLowerCase() !== repository || typeof remote.default_branch !== 'string') {
    throw refusal('remote', 'github_repository_mismatch', 'verify_authenticated_repository_identity');
  }
  function protectedRef(branch) {
    const ref = encodeURIComponent(branch);
    const branchInfo = get(prefix + '/branches/' + ref);
    const rules = get(prefix + '/rules/branches/' + ref);
    if (branchInfo?.name !== branch || !Array.isArray(rules) || !OID.test(branchInfo.commit?.sha || '')) {
      throw refusal('protected_approval', 'integration_ref_unverified', 'verify_authenticated_branch_and_rules');
    }
    if (branchInfo.protected !== true) throw refusal('protected_approval', 'integration_unprotected', 'protect_integration_ref');
    return branchInfo.commit.sha;
  }
  let defaultBranch, branch;
  function branchFrom(config, defaultBranch) {
    return resolveIntegrationBranch({ config, defaultBranch, exec: () => { throw new Error('no implicit remote lookup'); } });
  }
  try {
    defaultBranch = branchFrom({}, remote.default_branch);
    if (defaultBranch !== remote.default_branch) throw new Error('default branch');
  } catch { throw refusal('protected_approval', 'integration_ref_unverified', 'verify_authenticated_default_branch'); }
  const rootOid = protectedRef(defaultBranch);
  const rootConfig = configAt(root, rootOid, deadline);
  try { branch = branchFrom(rootConfig, defaultBranch); }
  catch { throw refusal('protected_approval', 'integration_override_invalid', 'verify_protected_default_branch_config'); }
  const integrationOid = branch === defaultBranch ? rootOid : protectedRef(branch);
  const config = branch === defaultBranch ? rootConfig : configAt(root, integrationOid, deadline);
  const confirmedRepo = get(prefix);
  if (confirmedRepo?.full_name?.toLowerCase() !== repository || confirmedRepo.default_branch !== defaultBranch
      || protectedRef(branch) !== integrationOid || (branch !== defaultBranch && protectedRef(defaultBranch) !== rootOid)) {
    throw refusal('protected_approval', 'integration_ref_moved', 'reread_protected_approval');
  }
  return { branch, integrationOid, config };
}

function fetchIntegration(root, oid, deadline) {
  if (!OID.test(oid || '')) throw new Error('integration object');
  git(root, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', 'origin', oid], deadline);
}

function approvalMonitor({ read, fetch, windowMs, now = Date.now }) {
  let unreadableSince = null;
  return deadline => {
    const denied = read(deadline);
    if (!denied) {
      unreadableSince = null;
      return { kind: 'current' };
    }
    unreadableSince ??= now();
    if (APPROVAL_DENIALS.has(denied.reason) || now() - unreadableSince >= windowMs) return { kind: 'withdrawn', denied };
    if (denied.reason !== 'integration_object_missing') return { kind: 'unreadable', denied };
    try {
      fetch(denied.oid, deadline);
      return { kind: 'unreadable', denied, fetched: true };
    } catch { return { kind: 'unreadable', denied, fetched: false }; }
  };
}

function effectivePolicy(config) {
  const { ship, ...rest } = config;
  if (!object(ship)) return rest;
  const { epic_enrollments, ...shipPolicy } = ship;
  return Object.keys(shipPolicy).length ? { ...rest, ship: shipPolicy } : rest;
}

function authenticate(info, enrollmentId, dependencies, deadline) {
  const source = readProtectedConfig(info, dependencies.github, deadline);
  return enrollmentGrant(info, enrollmentId, dependencies, deadline, source);
}

function enrollmentGrant(info, enrollmentId, dependencies, deadline, source, settlementOnly = false) {
  const entries = source.config.ship?.epic_enrollments;
  const approval = object(entries) && Object.hasOwn(entries, enrollmentId) ? entries[enrollmentId] : null;
  if (approval == null || approval?.enabled === false) {
    throw refusal('protected_approval', 'approval_withdrawn', 'read_current_protected_enrollment');
  }
  if (!object(approval) || approval.runtime !== 'codex' || approval.repository !== info.repository
      || approval.repository_id !== info.scope.repository_id || approval.graph_dir !== info.scope.graph_dir
      || approval.phase !== info.scope.phase || JSON.stringify(approval.members) !== JSON.stringify(info.members)
      || approval.members_sha256 !== info.members_sha256) {
    throw refusal('protected_approval', 'approval_scope_mismatch', 'review_canonical_phase_members');
  }
  if (!boundedInt(approval.expires_at, 1, Number.MAX_SAFE_INTEGER)
      || !boundedInt(approval.startup_timeout_ms, 100, 120_000)
      || !boundedInt(approval.poll_ms, 50, 60_000)
      || !boundedInt(approval.retry_timeout_ms, 100, 240_000)
      || !boundedInt(approval.grace_ms, 0, 120_000)
      || !safeId(approval.operator) || !safeId(approval.abort_authority)
      || !OID.test(approval.source_oid || '') || !SHA.test(approval.package_sha256 || '')
      || !SHA.test(approval.installed_bundle_sha256 || '')) {
    throw refusal('protected_approval', 'approval_invalid', 'review_enrollment_identity_and_limits');
  }
  if (!settlementOnly && approval.expires_at <= Date.now()) throw refusal('protected_approval', 'approval_expired', 'review_enrollment_expiry');
  const policy = runtime.policyIdentity();
  const protectedPolicy = effectivePolicy(source.config);
  let localPolicy = protectedPolicy;
  try {
    if (!settlementOnly) localPolicy = effectivePolicy(JSON.parse(readRegular(path.join(info.root, CONFIG), LIMIT)));
  }
  catch { throw refusal('delivery_policy', 'local_policy_unreadable', 'refresh_canonical_delivery_policy'); }
  if (approval.policy_version !== policy.policy_version || approval.policy_hash !== policy.policy_hash
      || digest(localPolicy) !== digest(protectedPolicy)) {
    throw refusal('delivery_policy', 'approval_policy_mismatch', 'refresh_canonical_delivery_policy');
  }

  const installation = dependencies.installedIdentity();
  if (installation.installed_bundle_sha256 !== approval.installed_bundle_sha256
      || (installation.source_oid && installation.source_oid !== approval.source_oid)
      || (installation.package_sha256 && installation.package_sha256 !== approval.package_sha256)) {
    throw refusal('installed_bundle', 'approval_installation_mismatch', 'qualify_exact_installed_bundle');
  }
  if ((!settlementOnly && approval.expires_at <= Date.now()) || deadline <= Date.now()) {
    throw refusal('protected_approval', 'approval_observation_expired', 'read_current_protected_enrollment');
  }
  return {
    ...source, approval, digest: digest({ approval, branch: source.branch, policy: localPolicy }),
    enrollmentId,
  };
}

function parseArgs(argv, allowWorker = false) {
  const [verb, ...args] = argv;
  const worker = allowWorker && verb === '_worker';
  const accepted = new Set(['--graph-dir', '--phase', ...(verb === 'status' ? [] : ['--enrollment-id']),
    ...(worker ? ['--lifecycle', '--expected-grant', '--startup-until'] : [])]);
  const values = {};
  const request = () => refusal('ingress', 'invalid_coordinator_arguments', 'select_verb_graph_phase_and_enrollment');
  if (!(worker || ['probe', 'start', 'status', 'resume'].includes(verb))) throw request();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    if (!accepted.delete(flag) || !value || value.startsWith('--') || /[\x00-\x1f\x7f]/.test(value)) throw request();
    values[flag] = value;
  }
  const phase = Number(values['--phase']);
  if (accepted.size || !/^\d+$/.test(values['--phase']) || !boundedInt(phase, 1, Number.MAX_SAFE_INTEGER)
      || (verb !== 'status' && !safeId(values['--enrollment-id']))) throw request();
  const startupUntil = Number(values['--startup-until']);
  if (worker && (!['start', 'resume'].includes(values['--lifecycle']) || !SHA.test(values['--expected-grant'])
      || !boundedInt(startupUntil, 1, Number.MAX_SAFE_INTEGER))) throw request();
  return { verb, graphDir: values['--graph-dir'], phase, enrollmentId: values['--enrollment-id'],
    lifecycle: values['--lifecycle'], expectedGrant: values['--expected-grant'], startupUntil };
}

function processIdentity(pid) {
  try {
    const value = command('ps', ['-p', String(pid), '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart='],
      { deadline: Date.now() + 1000, maxBuffer: 1024, env: { ...process.env, LC_ALL: 'C' } }).toString().trim();
    const match = /^(\d+)\s+(\d+)\s+(\S.*)$/.exec(value);
    if (match && Number(match[1]) === pid && Number(match[2]) === pid) return { pid, group: pid, started: match[3] };
  } catch {}
  return null;
}

function present(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function processOwnerId(identity, pid) {
  if (!identity || identity.pid !== pid || identity.group !== pid
      || typeof identity.started !== 'string' || !identity.started) return null;
  return OWNER_PREFIX + pid + '-' + digest(identity.started);
}

function coordinatorRecovery(view) {
  const row = view.checkpoint?.recovery?.coordinator;
  const owner = view.owner;
  const id = processOwnerId(row?.process, owner.pid);
  if (id && (!String(owner.owner_id).startsWith(OWNER_PREFIX) || id === owner.owner_id)) return row;
  return null;
}

function ownerDisposition(view, identify) {
  if (!view?.owner) return 'absent';
  const { owner } = view;
  if (!boundedInt(owner.pid, 2, Number.MAX_SAFE_INTEGER)) return 'unknown';
  const leaseIdentity = PROCESS_OWNER.exec(owner.owner_id || '');
  const recorded = String(owner.owner_id).startsWith(OWNER_PREFIX)
    ? (leaseIdentity?.[1] === String(owner.pid) ? owner.owner_id : null)
    : processOwnerId(coordinatorRecovery(view)?.process, owner.pid);
  if (!recorded) return 'unknown';
  if (!present(owner.pid) && !present(-owner.pid)) return 'dead';
  if (processOwnerId(identify(owner.pid), owner.pid) !== recorded) return 'unknown';
  return owner.expires_at > Date.now() ? 'live' : 'expired_live';
}

function outcomeFor(view, identify) {
  if (!view?.owner) return { kind: 'idle' };
  const row = coordinatorRecovery(view);
  const state = ownerDisposition(view, identify);
  return {
    kind: 'status', mode: view.mode, owner: { pid: view.owner.pid, epoch: view.owner.epoch, state, expires_at: view.owner.expires_at },
    ...(row && { enrollment_id: row.enrollment_id, grant_digest: row.grant_digest, integration_oid: row.integration_oid,
      ready: row.ready === true, intake: row.intake === true, outcome: safeOutcome(row.outcome) }),
  };
}

function makeController(info, dependencies, options) {
  return dependencies.controller(info, options);
}

function requireView(view, info) {
  const identity = view?.identity;
  if (!identity || identity.repository !== info.common || identity.graph_dir !== info.scope.graph_dir
      || identity.phase !== info.scope.phase || (view.owner && !Array.isArray(view.membership))) {
    throw refusal('epic_controller', 'epic_controller_incompatible', 'verify_installed_controller_scope');
  }
  if (view.owner && JSON.stringify(view.membership) !== JSON.stringify(info.members)) {
    throw refusal('epic_scope', 'controller_membership_mismatch', 'reconcile_existing_epic_membership');
  }
  return view;
}

function readView(controller, info) {
  return requireView(controller.read(), info);
}

function attachment(view, grant, identify) {
  const status = outcomeFor(view, identify);
  if (status.owner?.state === 'live' && status.ready && status.grant_digest === grant.digest
      && status.enrollment_id === grant.enrollmentId && status.mode === 'active') return status;
  return null;
}

function rollbackGrant(info, view, request, dependencies, deadline) {
  const nativeRollback = view.restart?.direction === 'rollback' && view.restart.stage !== 'complete';
  const row = nativeRollback ? view.restart.prior_checkpoint?.recovery?.coordinator : view.owner && coordinatorRecovery(view);
  const rollback = view.checkpoint?.recovery?.rollback_authority;
  const unverified = () => refusal('cutover', 'rollback_authority_unverified', 'verify_original_scoped_rollback_authority');
  if ((view.mode !== 'rollback' && !(view.mode === 'active' && rollback?.native_restart === true)) || !row || row.intake !== false
      || row.enrollment_id !== request.enrollmentId || digest(row.scope ?? null) !== digest(info.scope)
      || rollback?.grant_digest !== row.grant_digest || rollback?.integration_oid !== row.integration_oid
      || !SHA.test(rollback?.grant_digest || '') || !OID.test(rollback?.integration_oid || '')
      || typeof rollback.branch !== 'string' || !safeId(rollback.reason)
      || !boundedInt(rollback.stopped_at, 1, Date.now()) || !Number.isSafeInteger(rollback.deadline)
      || Math.min(rollback.deadline, deadline) <= Date.now()) throw unverified();
  const disposition = ownerDisposition(view, dependencies.identifyProcess);
  if (disposition !== 'dead') {
    throw refusal('epic_owner', 'predecessor_not_quiescent', 'prove_previous_group_quiescent');
  }
  const until = Math.min(rollback.deadline, deadline);
  const config = configAt(info.root, rollback.integration_oid, until);
  const grant = enrollmentGrant(info, request.enrollmentId, dependencies, until,
    { branch: rollback.branch, integrationOid: rollback.integration_oid, config }, true);
  if (grant.digest !== rollback.grant_digest || rollback.deadline !== rollback.stopped_at + grant.approval.grace_ms
      || (rollback.native_restart && !path.isAbsolute(grant.approval.cutover_evidence_path || ''))) {
    throw unverified();
  }
  return { ...grant, rollback };
}

function completedNativeRollback(view, info, enrollmentId) {
  const restart = view.restart;
  if (view.mode !== 'legacy' || restart?.direction !== 'rollback' || restart.stage !== 'complete') return null;
  const enrollment = restart.approval?.approval?.enrollment;
  const recovery = restart.prior_checkpoint?.recovery;
  const authority = recovery?.rollback_authority;
  const owner = recovery?.coordinator;
  if (enrollment?.id !== enrollmentId || owner?.enrollment_id !== enrollmentId || owner.intake !== false
      || digest(owner.scope ?? null) !== digest(info.scope) || authority?.native_restart !== true
      || authority.grant_digest !== enrollment.digest || authority.integration_oid !== enrollment.integration_oid
      || owner.grant_digest !== enrollment.digest || owner.integration_oid !== enrollment.integration_oid
      || !safeId(authority.reason)) return null;
  return { kind: 'withdrawn', reason: authority.reason };
}

function safeOutcome(result) {
  if (!result) return null;
  const { kind, capability, reason, next_observation, next_observation_at, evidence_needed, action, attempt, landing_oid } = result;
  const label = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,95}$/.test(value) ? value : undefined;
  const defined = row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined));
  return defined({ kind: label(kind), capability: label(capability), reason: label(reason), next_observation: label(next_observation),
    next_observation_at: Number.isSafeInteger(next_observation_at) ? next_observation_at : undefined,
    evidence_needed: label(evidence_needed),
    ...(action && { action: defined({ kind: label(action.kind), ticket: safeId(action.ticket) ? action.ticket : undefined,
      pr: Number.isSafeInteger(action.pr) ? action.pr : undefined, head: OID.test(action.head || '') ? action.head : undefined,
      base: OID.test(action.base || '') ? action.base : undefined,
      base_ref: typeof action.base_ref === 'string' && /^[a-zA-Z0-9/_.-]{1,256}$/.test(action.base_ref) ? action.base_ref : undefined,
      intent_id: safeId(action.attempt?.intent_id ?? action.intent_id) ? action.attempt?.intent_id ?? action.intent_id : undefined,
      attempt_id: safeId(action.attempt?.attempt_id ?? action.attempt_id) ? action.attempt?.attempt_id ?? action.attempt_id : undefined }) }),
    attempt: safeId(attempt) ? attempt : undefined, landing_oid: OID.test(landing_oid || '') ? landing_oid : undefined });
}

function readNativeEvidence(authority, direction, deadline, grace, initial = false) {
  let evidence;
  try { evidence = authority.readEvidence(direction); }
  catch {
    if (!initial) return null;
    throw refusal('cutover', 'native_restart_evidence_unavailable', 'verify_host_restart_inventory');
  }
  if (!boundedInt(evidence.deadline_at, 1, deadline) || !boundedInt(evidence.grace_ms, 1, 30_000)
      || evidence.grace_ms > grace || evidence.deadline_at <= Date.now()
      || (initial && evidence.deadline_at - evidence.grace_ms <= Date.now())) {
    if (!initial) return null;
    throw refusal('cutover', 'native_restart_deadline_unverified', 'verify_original_restart_deadline');
  }
  return evidence;
}

async function completeNativeRestart({ native, controller, info, ownerId, identify, direction, deadline, upperBound, grace, pollMs, reauthorize }) {
  const before = native.restart.status();
  const verifyClaim = () => {
    reauthorize();
    if (processOwnerId(identify(process.pid), process.pid) !== ownerId) {
      throw refusal('epic_owner', 'worker_process_identity_unverified', 'verify_detached_process_group');
    }
  };
  verifyClaim();
  const pending = before.restart?.stage && before.restart.stage !== 'complete' ? before
    : native.restart.request(direction, readNativeEvidence(native, direction, upperBound, grace, true));
  if (pending.restart.direction !== direction) {
    throw refusal('cutover', 'native_restart_direction_changed', 'verify_original_restart_transition');
  }
  const id = pending.restart.id;
  const originalDeadline = pending.restart.approval.deadline_at;
  let resync = false;
  while (Date.now() < Math.min(deadline, originalDeadline)) {
    verifyClaim();
    const evidence = readNativeEvidence(native, direction, Math.min(upperBound, originalDeadline), grace);
    if (evidence?.transition === id && evidence.deadline_at === originalDeadline) {
      const current = native.restart.status();
      if (current.restart?.id === id && current.restart.stage === 'complete' && current.owner?.pid !== process.pid) {
        throw refusal('epic_owner', 'lease_held', 'attach_to_current_owner');
      }
      const ownsPublication = current.owner?.pid === process.pid && current.owner.owner_id === ownerId
        && current.restart?.stage === 'publishing' && current.restart.publication && current.restart.holds.length === 0;
      const rebuilt = !resync && ownsPublication ? current : await native.restart.reconcile(evidence);
      if (rebuilt.restart.publication && rebuilt.restart.holds.length === 0) {
        verifyClaim();
        const fresh = readNativeEvidence(native, direction, Math.min(upperBound, originalDeadline), grace);
        if (fresh?.transition === id && fresh.deadline_at === originalDeadline) {
          try {
            const completed = requireView(native.restart.complete(fresh), info);
            const binding = controller.attachRestart(completed.binding, { transition: id, enrollment: native.enrollment });
            return { ...completed, binding };
          } catch (error) {
            if (!['RESTART_QUIESCENCE', 'RESTART_EVIDENCE', 'RESYNC_REQUIRED', 'GIT_CONTROL_BUSY'].includes(error.code)) throw error;
            resync = error.code === 'RESYNC_REQUIRED';
          }
        }
      }
      if (rebuilt.restart.holds.some(item => !['RESTART_QUIESCENCE', 'RESTART_EVIDENCE', 'RESTART_BUSY', 'GIT_CONTROL_BUSY'].includes(item.code))) {
        throw refusal('cutover', 'native_restart_reconciliation_held', 'inspect_native_restart_status');
      }
    }
    await delay(Math.max(0, Math.min(pollMs, deadline - Date.now(), originalDeadline - Date.now())));
  }
  throw refusal('cutover', 'native_restart_inventory_pending', 'publish_fresh_host_restart_inventory');
}

async function worker(request, info, grant, dependencies) {
  const { scope } = info;
  const limits = grant.approval;
  const identity = dependencies.identifyProcess(process.pid);
  const ownerId = processOwnerId(identity, process.pid);
  if (!ownerId) throw refusal('epic_owner', 'worker_process_identity_unverified', 'verify_detached_process_group');
  const leaseTtlMs = Math.min(MAX_LEASE_MS, 2 * limits.retry_timeout_ms + 2 * limits.poll_ms + 2 * AUTHORITY_TIMEOUT_MS);
  let proof;
  const controller = makeController(info, dependencies, {
    ownerId,
    leaseTtlMs,
    reconcileEpic(view) {
      if (!proof || Date.now() >= proof.deadline || view.owner.epoch !== proof.epoch
          || view.owner.lease_id !== proof.lease_id || view.reason !== proof.reason || view.mode !== proof.mode
          || digest(view.checkpoint) !== proof.checkpoint_sha256
          || (view.reason === 'takeover' && (view.owner.expires_at > Date.now()
            || ownerDisposition(view, dependencies.identifyProcess) !== 'dead'))) return null;
      return proof;
    },
  });
  const initial = readView(controller, info);
  const actual = dependencies.runtime(info, controller, grant);
  const native = actual.nativeRestart?.(grant, ownerId, leaseTtlMs);
  const interruptedRestart = native && request.lifecycle === 'resume' && initial.restart?.stage !== 'complete' && initial.restart?.id;
  const afterRollback = native && initial.mode === 'legacy' && initial.restart?.stage === 'complete';
  const prior = ownerDisposition(initial, dependencies.identifyProcess);
  if (initial.owner) {
    if (prior === 'live') return hold('epic_owner', 'lease_held', 'attach_to_current_owner');
    if ((!afterRollback && request.lifecycle !== 'resume') || prior !== 'dead') {
      return hold('epic_owner', prior === 'dead' ? 'resume_required' : 'predecessor_not_quiescent', 'prove_previous_group_quiescent');
    }
    if (!grant.rollback && !interruptedRestart && initial.owner.expires_at > Date.now()) {
      return hold('epic_owner', 'predecessor_lease_unexpired', 'wait_for_lease_expiry');
    }
  } else if (request.lifecycle === 'resume') {
    return hold('epic_owner', 'no_retained_owner', 'start_enrolled_epic');
  }

  const startup = Math.min(request.startupUntil, Date.now() + limits.startup_timeout_ms, grant.rollback?.deadline ?? limits.expires_at);
  function proofFor(view, inventory, deadline) {
    return {
      owner_quiescent: true, local_effects_accounted: true, lease_id: view.owner.lease_id,
      epoch: view.owner.epoch, mode: view.mode, reason: inventory.reason,
      checkpoint_sha256: digest(view.checkpoint), deadline, evidence: inventory.evidence,
    };
  }
  function confirmInventory(view, inventory, reason, deadline) {
    const current = readView(controller, info);
    if (current.mode !== view.mode || current.owner?.lease_id !== view.owner?.lease_id
        || current.owner?.epoch !== view.owner?.epoch || digest(current.checkpoint) !== digest(view.checkpoint)) {
      throw refusal('cutover', 'cutover_inventory_changed', 'reinventory_local_and_shared_effects');
    }
    return runtime.requireInventory(inventory, info, current, reason, deadline);
  }
  function currentApproval(deadline) {
    const currentInfo = resolveScope(scope.graph_dir, scope.phase, { cwd: info.root, deadline });
    const current = authenticate(currentInfo, request.enrollmentId, dependencies, deadline);
    if (current.digest !== grant.digest) throw refusal('protected_approval', 'approval_moved', 'explicitly_review_changed_approval');
    return current;
  }
  function confirmCutoverApproval(observed) {
    const current = currentApproval(startup);
    if (current.integrationOid !== observed.integrationOid) {
      throw refusal('protected_approval', 'integration_ref_moved', 'reread_protected_approval');
    }
    return current;
  }
  let approval = grant;
  let acquired;
  if (native) {
    const retained = initial.restart?.stage !== 'complete' && initial.restart?.direction;
    const direction = grant.rollback ? 'rollback' : retained || (initial.mode === 'active' ? 'resume' : 'activate');
    acquired = await completeNativeRestart({ native, controller, info, ownerId, identify: dependencies.identifyProcess,
      direction, deadline: startup, upperBound: grant.rollback?.deadline ?? limits.expires_at, grace: limits.grace_ms,
      pollMs: limits.poll_ms, reauthorize() {
        if (!grant.rollback) approval = confirmCutoverApproval(approval);
        else if (Date.now() >= grant.rollback.deadline)
          throw refusal('cutover', 'rollback_deadline_expired', 'verify_existing_rollback_and_settlement_authority');
      },
    });
  } else {
    const reason = initial.owner ? 'takeover' : 'start';
    const cutover = await actual.inventory({ view: initial, grant, reason, deadline: startup });
    approval = grant.rollback ? rollbackGrant(info, readView(controller, info), request, dependencies, startup) : confirmCutoverApproval(grant);
    confirmInventory(initial, cutover, reason, startup);
    if (initial.owner) {
      if (ownerDisposition(initial, dependencies.identifyProcess) !== 'dead') {
        throw refusal('epic_owner', 'predecessor_not_quiescent', 'verify_previous_process_group');
      }
      proof = proofFor(initial, cutover, startup);
    }
    acquired = requireView(controller.begin({ mode: 'draining', targets: cutover.targets }), info);
  }
  const binding = acquired.binding;
  const owner = acquired.owner;
  if (!object(binding) || binding.graph_dir !== scope.graph_dir || binding.repository !== info.common || binding.phase !== scope.phase
      || !owner || binding.lease_id !== owner.lease_id || binding.epoch !== owner.epoch
      || owner.pid !== process.pid || owner.owner_id !== ownerId) {
    throw refusal('epic_controller', 'epic_binding_unverified', 'verify_current_controller_binding');
  }
  const epoch = binding.epoch;
  let readiness = false;
  let intake = false;
  let rollbackAuthority = grant.rollback ?? null;
  const renewal = (outcome, rollbackComplete = false, closeNativeIntake = false) => controller.update(binding, checkpoint => {
    checkpoint.recovery.coordinator = {
      enrollment_id: request.enrollmentId, grant_digest: grant.digest, integration_oid: approval.integrationOid,
      scope, process: identity, ready: readiness, intake, outcome: safeOutcome(outcome),
    };
    if (rollbackComplete) delete checkpoint.recovery.rollback_authority;
    else if (rollbackAuthority) checkpoint.recovery.rollback_authority = rollbackAuthority;
  }, { closeNativeIntake });
  const readCurrentApproval = deadline => {
    try {
      approval = currentApproval(deadline);
      return null;
    } catch (error) {
      intake = false;
      return error.epicHold || hold('protected_approval', 'approval_authority_unreadable', 'read_current_protected_enrollment');
    }
  };

  async function completeRollback() {
    const deadline = rollbackAuthority.deadline;
    while (Date.now() < deadline) {
      try {
        const view = readView(controller, info);
        if (view.mode !== 'rollback' || view.owner?.epoch !== epoch || view.owner.lease_id !== binding.lease_id
            || digest(view.checkpoint?.recovery?.rollback_authority ?? null) !== digest(rollbackAuthority)) {
          throw refusal('cutover', 'rollback_authority_unverified', 'verify_original_scoped_rollback_authority');
        }
        const observationDeadline = Math.min(deadline, Date.now() + limits.retry_timeout_ms);
        const completed = await actual.inventory({ view, binding, grant: approval, reason: 'rollback-complete', deadline: observationDeadline });
        confirmInventory(view, completed, 'rollback-complete', observationDeadline);
        proof = proofFor(view, completed, observationDeadline);
        controller.setMode(binding, 'legacy');
        readiness = false;
        const outcome = { kind: 'withdrawn', reason: rollbackAuthority.reason };
        renewal(outcome, true);
        return outcome;
      } catch (error) {
        const outcome = error.epicHold;
        if (outcome?.capability !== 'cutover' || !['cutover_observation_unavailable', 'cutover_inventory_unverified',
          'cutover_inventory_changed'].includes(outcome.reason)) throw error;
        renewal(outcome);
        const next = Math.min(deadline, Date.now() + limits.poll_ms);
        if (next > Date.now()) await actual.wait({ binding, deadline: next });
      }
    }
    throw refusal('cutover', 'rollback_deadline_expired', 'verify_existing_rollback_and_settlement_authority');
  }

  try {
    if (rollbackAuthority) {
      if (native) {
        const outcome = { kind: 'withdrawn', reason: rollbackAuthority.reason };
        renewal(outcome, true);
        return outcome;
      }
      renewal({ kind: 'waiting', reason: 'rollback_completion_pending' });
      return await completeRollback();
    }
    if (!native) {
      renewal({ kind: 'waiting', reason: 'cutover_pending' });
      let draining = readView(controller, info);
      if (draining.mode === 'legacy') {
        approval = currentApproval(startup);
        controller.setMode(binding, 'draining');
        draining = readView(controller, info);
      }
      if (!['active', 'draining'].includes(draining.mode)) {
        throw refusal('cutover', 'cutover_mode_unavailable', 'finish_existing_rollback');
      }
      const activation = await actual.inventory({ view: draining, binding, grant: approval, reason: 'activate', deadline: startup });
      approval = confirmCutoverApproval(approval);
      confirmInventory(draining, activation, 'activate', startup);
      if (draining.mode !== 'active') {
        proof = proofFor(draining, activation, startup);
        controller.setMode(binding, 'active');
      }
    }
    readiness = true;
    renewal({ kind: 'waiting', reason: 'scoped_refresh_pending' });

    let stoppedAt = null;
    let approvalHold = null;
    let approvalPaused = null;
    const closeIntake = denied => {
      stoppedAt = Date.now();
      approvalHold = denied;
      rollbackAuthority = { grant_digest: approval.digest, integration_oid: approval.integrationOid, branch: approval.branch,
        stopped_at: stoppedAt, deadline: stoppedAt + limits.grace_ms, reason: denied.reason,
        ...(native && { native_restart: true }) };
      renewal(denied, false, Boolean(native));
    };
    const observeApproval = approvalMonitor({ read: readCurrentApproval, windowMs: limits.retry_timeout_ms,
      fetch: (oid, until) => dependencies.fetchIntegration(info.root, oid, until) });
    const checkApproval = deadline => {
      const observed = observeApproval(deadline);
      approvalPaused = observed.kind === 'unreadable' ? observed.denied : null;
      if (observed.kind === 'withdrawn') closeIntake(observed.denied);
      return observed.kind === 'current';
    };
    let wakeCursor = null;
    while (true) {
      const now = Date.now();
      if (stoppedAt === null) checkApproval(now + AUTHORITY_TIMEOUT_MS);
      const deadline = Math.min(Date.now() + limits.retry_timeout_ms,
        stoppedAt === null ? limits.expires_at : stoppedAt + limits.grace_ms);
      if (deadline <= Date.now()) {
        if (stoppedAt === null) continue;
        return approvalHold;
      }
      if (stoppedAt !== null && native) {
        const rollback = actual.nativeRestart(approval, ownerId, leaseTtlMs);
        rollback.restart.request('rollback', readNativeEvidence(rollback, 'rollback', rollbackAuthority.deadline, limits.grace_ms, true));
        return hold('cutover', 'native_rollback_requested', 'resume_after_predecessor_exits');
      }
      const loop = actual.iteration({
        binding, deadline, intake: stoppedAt === null && !approvalPaused,
        authorizeNew: () => {
          if (stoppedAt !== null || approvalPaused || !intake) return false;
          return checkApproval(Math.min(deadline, Date.now() + AUTHORITY_TIMEOUT_MS));
        },
      });
      const snapshotHold = await loop.prepare();
      intake = stoppedAt === null && !approvalPaused && !snapshotHold;
      const outcome = snapshotHold || loop.outcome(await runIteration({ kind: 'epic', scope, epoch,
        deadline, poll_ms: limits.poll_ms, wakes: loop.wakes }, loop.ports));
      if (stoppedAt !== null) {
        if (native) continue;
        const settlement = await loop.drain(outcome, approval);
        if (settlement?.ready) {
          const active = readView(controller, info);
          runtime.requireInventory(settlement.inventory, info, active, 'rollback', deadline);
          readiness = false;
          controller.setMode(binding, 'rollback');
          return await completeRollback();
        }
        renewal(settlement?.hold || outcome || approvalHold);
      } else {
        renewal(approvalPaused || outcome);
        if (outcome.kind === 'complete') return outcome;
      }
      wakeCursor = loop.cursor ?? wakeCursor;
      const next = Math.min(outcome.next_observation_at || Infinity, Date.now() + limits.poll_ms,
        stoppedAt === null ? limits.expires_at : stoppedAt + limits.grace_ms);
      if (next > Date.now()) await actual.wait({ binding, cursor: wakeCursor, deadline: next });
    }
  } catch (error) {
    intake = false;
    const outcome = error.epicHold || hold('epic_controller', 'owner_operation_refused', 'inspect_retained_owner_and_effects');
    try { renewal(outcome); } catch { }
    return outcome;
  }
}

async function client(request, info, grant, dependencies, controller) {
  const prior = readView(controller, info);
  const identify = dependencies.identifyProcess;
  const state = ownerDisposition(prior, identify);
  const attached = attachment(prior, grant, identify);
  if (attached) return request.verb === 'resume'
    ? hold('epic_owner', 'predecessor_not_quiescent', 'verify_previous_process_group', { owner: attached.owner })
    : { ...attached, kind: 'attached' };
  const native = path.isAbsolute(grant.approval.cutover_evidence_path || '');
  const interruptedRestart = native && request.verb === 'resume' && prior.restart?.stage !== 'complete' && prior.restart?.id;
  const afterRollback = native && prior.mode === 'legacy' && prior.restart?.stage === 'complete';
  if (prior.owner && state === 'dead' && request.verb === 'start' && !afterRollback) {
    return hold('epic_owner', 'resume_required', 'explicitly_resume_after_quiescence');
  }
  if (prior.owner && state === 'dead' && prior.owner.expires_at > Date.now() && !grant.rollback && !interruptedRestart) {
    return hold('epic_owner', 'predecessor_lease_unexpired', 'wait_for_lease_expiry');
  }
  if (prior.owner && (state === 'expired_live' || (state === 'unknown'
      && (prior.checkpoint?.recovery?.coordinator || prior.owner.expires_at <= Date.now())))) {
    return hold('epic_owner', 'predecessor_not_quiescent', 'verify_previous_process_group');
  }
  if (request.verb === 'resume' && !prior.owner) return hold('epic_owner', 'no_retained_owner', 'start_enrolled_epic');

  const startupUntil = Math.min(Date.now() + grant.approval.startup_timeout_ms, grant.rollback?.deadline ?? grant.approval.expires_at);
  let child;
  let earlyHold;
  if (!prior.owner || state === 'dead') {
    child = spawn(process.execPath, [dependencies.entry, '_worker', '--graph-dir', info.scope.graph_dir,
      '--phase', String(info.scope.phase), '--enrollment-id', request.enrollmentId, '--lifecycle', request.verb,
      '--expected-grant', grant.digest, '--startup-until', String(startupUntil)], {
      cwd: info.root, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      env: runtime.workerEnvironment(),
    });
    child.on('error', () => { earlyHold = hold('epic_owner', 'worker_spawn_unavailable', 'verify_detached_host_spawn'); });
    let response = '';
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', chunk => {
      if (response.length + chunk.length > 4096) return child.stdio[3].destroy();
      response += chunk;
      if (!response.endsWith('\n')) return;
      try {
        const reported = safeOutcome(JSON.parse(response));
        if (reported?.kind === 'hold' && reported.reason !== 'lease_held') earlyHold = reported;
      } catch { }
    });
    child.stdio[3].on('error', () => {});
    child.unref();
  }
  try {
    while (Date.now() < startupUntil) {
      const view = readView(controller, info);
      const staleInventory = earlyHold?.reason === 'cutover_inventory_changed';
      if (staleInventory && request.verb === 'resume') return earlyHold;
      const winner = attachment(view, grant, identify);
      if (winner) {
        if (child?.pid === winner.owner.pid) return { ...winner, kind: 'started' };
        if (request.verb === 'start') return { ...winner, kind: 'attached' };
        return hold('epic_owner', 'predecessor_not_quiescent', 'verify_previous_process_group', { owner: winner.owner });
      }
      const row = view.owner && coordinatorRecovery(view);
      if (grant.rollback && view.owner?.pid === child?.pid && row?.grant_digest === grant.digest
          && view.mode === 'legacy' && row.outcome?.kind === 'withdrawn') return safeOutcome(row.outcome);
      if (row && view.owner?.pid === child?.pid && row.intake === false && row.outcome?.kind === 'hold') {
        if (!grant.rollback || ownerDisposition(view, identify) === 'dead') {
          return { ...safeOutcome(row.outcome), owner: outcomeFor(view, identify).owner };
        }
      }
      if (earlyHold && !staleInventory) return earlyHold;
      if (!earlyHold && row?.ready && row.grant_digest !== grant.digest) {
        return hold('epic_owner', 'owner_grant_mismatch', 'inspect_current_enrolled_owner');
      }
      await delay(Math.min(50, Math.max(1, startupUntil - Date.now())));
    }
    return earlyHold || hold('epic_owner', 'owner_readiness_unconfirmed', 'inspect_scoped_status');
  } finally {
    child?.stdio[3].destroy();
  }
}

async function main(argv, options = {}) {
  const dependencies = {
    github, installedIdentity: runtime.installedIdentity, controller: runtime.controllerFor,
    runtime: runtime.productionRuntime, identifyProcess: processIdentity, entry: __filename, fetchIntegration, ...options,
  };
  let info;
  let request;
  try {
    request = parseArgs(argv, true);
    const deadline = request.verb === '_worker' ? request.startupUntil : Date.now() + AUTHORITY_TIMEOUT_MS;
    info = resolveScope(request.graphDir, request.phase, { cwd: process.cwd(), deadline });
    const controller = makeController(info, dependencies, {});
    if (request.verb === 'status') return { scope: info.scope, ...outcomeFor(readView(controller, info), dependencies.identifyProcess) };
    const prior = request.verb === 'resume' || request.lifecycle === 'resume' ? readView(controller, info) : null;
    if (request.verb === 'resume') {
      const completed = completedNativeRollback(prior, info, request.enrollmentId);
      if (completed) return { scope: info.scope, ...completed };
    }
    const pendingRollback = prior?.mode === 'rollback' || (prior?.mode === 'active'
      && prior.checkpoint?.recovery?.rollback_authority?.native_restart === true);
    const grant = pendingRollback ? rollbackGrant(info, prior, request, dependencies, deadline)
      : authenticate(info, request.enrollmentId, dependencies, deadline);
    if (request.verb === '_worker') {
      if (grant.digest !== request.expectedGrant || Date.now() >= deadline) {
        throw refusal('protected_approval', 'startup_approval_changed', 'reprobe_current_enrollment');
      }
      return { scope: info.scope, ...await worker(request, info, grant, dependencies) };
    }
    const actual = dependencies.runtime(info, controller, grant);
    const capabilities = actual.probe();
    const blocked = Object.values(capabilities).find(value => value.blocks_start && value.state !== 'proven');
    const authority = { scope: info.scope, enrollment_id: request.enrollmentId, integration_oid: grant.integrationOid,
      integration_branch: grant.branch, capabilities };
    if (request.verb === 'probe' || blocked) return { ...authority, ...(blocked
      ? hold(blocked.capability, blocked.reason, blocked.next_observation) : { kind: 'supported' }) };
    return { ...authority, ...await client(request, info, grant, dependencies, controller) };
  } catch (error) {
    if (request?.verb === 'probe' && info && error.epicHold?.reason === 'epic_controller_unavailable') {
      return { scope: info.scope, ...error.epicHold, capabilities: runtime.inspectCapabilities() };
    }
    return { ...(info && { scope: info.scope }), ...(error.epicHold || hold('epic_controller',
      error.code === 'EPIC_LEASE_HELD' ? 'lease_held' : 'coordinator_operation_refused', 'inspect_scoped_status')) };
  }
}

async function cli(argv, options) {
  const value = await main(argv, options);
  if (argv[0] === '_worker') {
    try { fs.writeSync(3, JSON.stringify(safeOutcome(value)) + '\n'); }
    catch { }
  } else process.stdout.write(JSON.stringify(value) + '\n');
  process.exitCode = value.kind === 'hold' ? 2 : 0;
}

module.exports = Object.freeze({ cli, resolveScope, completeNativeRestart, completedNativeRollback, approvalMonitor });
if (require.main === module) void cli(process.argv.slice(2));
