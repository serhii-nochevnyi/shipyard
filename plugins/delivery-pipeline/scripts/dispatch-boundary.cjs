#!/usr/bin/env node
'use strict';

// The only launch boundary for routed delivery.  Runtime adapters are injected
// rather than imported here: this keeps the policy testable without a Claude or
// Codex host and makes a missing adapter a refusal instead of an implicit
// session/CLI fallback.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { execFileSync, spawn } = require('node:child_process');
const defaultPolicy = require('./model-policy.cjs');
const canonicalPolicy = require('./model-policy-internal.cjs');
const canonicalResolveDispatch = canonicalPolicy.resolveDispatch;
const canonicalValidateResolution = canonicalPolicy.validateResolution;
const canonicalStableStringify = canonicalPolicy.stableStringify;
const { resolveTaskLevel } = require('./pipeline-config.cjs');
const modelCapability = require('./model-capability.cjs');
const { matchesModelObservation } = require('./runtime-adapters.cjs');
const { PHASE_SUBJECT, PHASE_SUBJECT_ROLES, PHASE_ONLY_ROLES } = require('./architecture-target.cjs');
const {
  capabilityForBoundary,
  createSessionHandoff,
  currentSessionHandoff,
  isOwnerCapability,
} = require('./session-handoff.cjs');

const OBSERVATION_UNKNOWN = 'unknown';
const CLAIM_TTL_MS = 60 * 60 * 1000;
const CLAIM_HEARTBEAT_MS = Math.max(1000, Math.floor(CLAIM_TTL_MS / 3));
const CLAIM_LOCK_TTL_MS = Math.max(1000, Math.floor(CLAIM_TTL_MS / 3));
const RECEIPT_MUTATION_WAIT_MS = 2000;
const RECEIPT_MUTATION_RETRY_MS = 10;
const RECORDER_AUTHORITY = Symbol('adr-014-dispatch-boundary-recorder-authority');
const DURABLE_RECORDERS = new WeakSet();
const IN_PROCESS_RECORDERS = new WeakSet();
const DURABLE_ENVELOPE_FORMAT = 'adr-014.durable-boundary.v1';
const AUTHORITY_KEY_BYTES = 32;
// Policy resolution must distinguish an actual durable receipt from a caller's
// JSON lookalike.  Only this module can add a value to the set; the exported
// predicate deliberately exposes verification but no way to mint membership.
const BOUNDARY_VERIFIED_RECEIPTS = new WeakSet();
const epicLaunch = new AsyncLocalStorage();
const epicAuthorities = new WeakSet();
const EPIC_NATIVE_ROLES = new Set(['executor', 'pr-sentinel', 'ci-fix', 'review-fix', 'arch-review']);
const EPIC_SELECTOR = /^(successor|guard|duty)-([a-f0-9-]{36})$/;

function nativeGraphDocument(graphDir, name) {
  const file = path.join(graphDir, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) {
    refuse('GRAPH_UNAVAILABLE', 'native admission requires a bounded graph document');
  }
  return JSON.parse(fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
}

function nativeTarget({ worktree, ticket, graphDir, phase }) {
  const { repoRootOf } = require('./graph-dir.cjs');
  const root = repoRootOf(worktree);
  const candidates = new Set([graphDir, root && path.join(root, '.planning', 'graph')].filter(Boolean));
  const { normalizeTicketId } = require('./phase-dependencies.cjs');
  const id = typeof ticket === 'string' && /^T-\d+-\d+$/i.test(ticket) ? normalizeTicketId(ticket) : null;
  const phaseNumber = Number(/^0*(\d+)(?:-|$)/.exec(String(phase))?.[1]);
  const { bindEffectTarget, createRunController } = require('./run-controller.cjs');
  const { createRepositoryEffectStore } = require('./run-store.cjs');
  const controller = createRunController();
  let declared = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(path.join(candidate, 'tickets.json'))) continue;
    const graph = fs.realpathSync(candidate);
    const { graphEpicRecords } = require('./front.cjs');
    const records = graphEpicRecords(graph);
    const record = records.find(epic => (epic.requested_mode || epic.mode !== 'legacy')
      && (id ? epic.membership.includes(id) : phaseNumber === epic.identity.phase));
    if (record) declared = record.identity.graph_dir;
    if (!id && records.some(epic => epic.mode === 'legacy' && epic.restart?.stage === 'complete'
        && epic.identity.phase === phaseNumber)) declared = graph;
    if (!root || !id) continue;
    const row = nativeGraphDocument(graph, 'tickets.json').tickets?.[id];
    if (!row?.branch) continue;
    const file = path.join(graph, 'delivery-state.json');
    const state = fs.existsSync(file) ? nativeGraphDocument(graph, 'delivery-state.json') : {};
    const board = (state.tickets || state)[id];
    const target = bindEffectTarget({ worktree: root, ticket: id,
      branch: board?.pr_binding?.branch || board?.pr_branch || row.branch, canonicalBranch: row.branch,
      ...(Number.isSafeInteger(board?.pr) ? { pr: board.pr } : {}) });
    const result = controller.lookupProtectedTarget(target, { includeOutstanding: true });
    if (!result.protection && require('./epic-admission.cjs').hasUpgradedLegacyPr(records, id, board)
        && (result.status === 'legacy' || controller.lookupProtectedTarget(target).status === 'legacy')) {
      return { status: 'legacy-duty', graphDir: graph };
    }
    if (result.status !== 'legacy') return { ...result, graphDir: result.protection?.identity.graph_dir || graph };
  }
  if (root && worktree) {
    const env = { ...process.env };
    for (const key of require('./architecture-target.cjs').GIT_SCOPE_KEYS) delete env[key];
    let branch;
    try { branch = execFileSync('git', ['-C', worktree, 'symbolic-ref', '--quiet', 'HEAD'],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim(); }
    catch (error) { if (error.status !== 1) throw error; }
    if (branch || id) {
      const result = controller.lookupProtectedTarget(bindEffectTarget({ worktree,
        ...(id ? { ticket: id } : {}), ...(branch ? { branch } : {}) }), { includeOutstanding: true });
      if (result.status !== 'legacy') return { ...result, graphDir: result.protection?.identity.graph_dir };
    }
    const common = require('./architecture-target.cjs').repositoryIdentity(root);
    const protects = Object.values(createRepositoryEffectStore().read().protections)
      .filter(marker => marker.identity.repository === common && marker.targets.some(target =>
        target.kind === 'ticket' && target.value === id || target.kind === 'ref' && target.value === branch));
    if (protects.length) return { status: 'hold', graphDir: protects.length === 1 ? protects[0].identity.graph_dir : undefined };
  }
  return declared ? { status: 'hold', graphDir: declared } : { status: 'legacy' };
}

function nativeRole(role) {
  return typeof role === 'string' && EPIC_NATIVE_ROLES.has(role.trim());
}

function ciPreflightEvidence(entry, result) {
  const outcome = result?.ci_outcome;
  if (entry?.kind !== 'duty' || entry.action !== 'ci-fix' || entry.native_dispatch || entry.runtime
      || !['already_observed', 'base_refresh', 'escalate', 'flake', 'flake_candidate', 'plan_defect', 'shared_cause', 'unknown_signature'].includes(result?.status)
      || !isObject(outcome) || result.status !== outcome.outcome || Object.keys(result).length !== 2
      || outcome.head !== entry.member.head_oid || outcome.pr !== entry.member.pr || outcome.repo !== entry.member.slug
      || outcome.outcome === 'base_refresh' && (outcome.base !== entry.member.base || outcome.base_head !== entry.member.base_oid)) return null;
  return require('./run-store.cjs').digest({ attempt: entry.attempt, epoch: entry.epoch, fingerprint: entry.fingerprint, result });
}

function consumeEpicAdmission(subject, options = {}) {
  const { role, runtime, ticket, phase, worktree, plan, recoveryDispatchId } = subject;
  if (!nativeRole(role) || role === 'arch-review' && (ticket?.startsWith('phase=') || !ticket && phase)) return null;
  const env = { ...process.env, ...options.env };
  const graphHint = subject.graphDir || env.SHIPYARD_GRAPH_DIR;
  const target = nativeTarget({ worktree, ticket, graphDir: graphHint, phase });
  if (env.SHIPYARD_EPIC_ATTEMPT && subject.duty && env.SHIPYARD_EPIC_ATTEMPT !== subject.duty) {
    refuse('NATIVE_ADMISSION_REQUIRED', 'native request combines different attempt selectors');
  }
  let selector = env.SHIPYARD_EPIC_ATTEMPT || subject.duty;
  const kind = role === 'executor' ? 'successor' : role === 'pr-sentinel' ? 'guard' : 'duty';
  const authenticate = kind === 'successor' ? require('./front.cjs').authenticateEpicBinding
    : require('./front.cjs').authenticateEpicObserver;
  if (recoveryDispatchId && target.status !== 'legacy' && !selector) {
    const graph = target.graphDir || graphHint;
    const owner = authenticate(graph, env.SHIPYARD_EPIC_BINDING);
    const { createGraphRunStore, epicKey } = require('./run-store.cjs');
    const record = createGraphRunStore(graph).read().epics[epicKey(owner)];
    const matches = Object.values(record.checkpoint.recovery.admission?.attempts || {}).filter(item =>
      item.native_dispatch?.dispatch_id === recoveryDispatchId);
    if (matches.length !== 1) refuse('RECONCILE_REQUIRED', 'recovery does not name one original native dispatch');
    selector = matches[0].attempt;
  }
  if (!selector && target.status === 'legacy') return null;
  const match = EPIC_SELECTOR.exec(selector || '');
  if (!match || match[1] !== kind || target.status === 'legacy') {
    refuse('NATIVE_ADMISSION_REQUIRED', 'the native role requires the current epic attempt for its actual target');
  }
  const graphDir = fs.realpathSync(target.graphDir || graphHint);
  const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey, digest } = require('./run-store.cjs');
  const store = createGraphRunStore(graphDir);
  const admission = require('./epic-admission.cjs');
  const keyOf = epic => epicKey(epic.identity);
  const detached = kind !== 'duty' && !recoveryDispatchId;
  const belongs = record => {
    const entry = record.checkpoint.recovery.admission?.attempts[selector];
    return entry && entry.kind === kind && (detached ? entry.detached_pid === process.pid && entry.dispatched === 'linked' : true);
  };
  const deadline = Date.now() + 1000;
  let records;
  do {
    records = Object.values(store.read().epics || {}).filter(belongs);
    if (records.length || !detached || Date.now() >= deadline) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  } while (true);
  if (records.length !== 1) refuse('NATIVE_ADMISSION_REQUIRED', 'the native selector is missing its durable dispatch linkage');
  const [record] = records;
  const entry = record.checkpoint.recovery.admission.attempts[selector];
  const binding = { ...record.identity, epoch: record.owner.epoch, lease_id: record.owner.lease_id };
  if (record.mode === 'legacy' && (subject.graphDir && fs.realpathSync(subject.graphDir) !== graphDir
      || recoveryDispatchId && (target.status !== 'legacy-duty' || kind !== 'duty'))) {
    refuse('NATIVE_ADMISSION_REQUIRED', 'the declared graph differs from the native target');
  }
  const authorityEnv = { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding), SHIPYARD_GRAPH_DIR: graphDir };
  const inputs = { graphDir, ticket: entry.ticket, runtime, worktree, action: role,
    [kind === 'successor' ? 'claim' : kind]: selector };
  const settings = { ...options, env: authorityEnv };
  const parent = entry.parent && record.checkpoint.recovery.admission.attempts[entry.parent];
  if (phase != null && Number(/^0*(\d+)/.exec(String(phase))?.[1]) !== record.identity.phase
      || (ticket && ticket !== entry.ticket) || (kind === 'successor' && plan && entry.plan !== plan)
      || (kind === 'duty' && entry.action !== role)
      || (kind === 'guard' && fs.realpathSync(worktree) !== path.resolve(graphDir, '../..'))
      || (kind === 'duty' ? (parent ? parent.runtime || parent.native_dispatch?.runtime : entry.native_runtime) !== runtime
        : entry.runtime !== runtime)) {
    refuse('NATIVE_ADMISSION_REQUIRED', 'attempt ticket, phase, PLAN, runtime or worktree differs from the native request');
  }
  if ((kind === 'duty' || recoveryDispatchId) && digest(binding) !==
      digest(authenticate(graphDir, env.SHIPYARD_EPIC_BINDING))) {
    refuse('SESSION_FENCED', 'the duty does not belong to the supplied epic owner');
  }
  const effects = createRepositoryEffectStore({ now: options.now });
  const dispatchId = 'dispatch-' + match[2];
  const check = (facts, now, stages) => {
    const epic = facts.epics?.[keyOf(record)];
    const current = epic?.checkpoint.recovery.admission?.attempts[selector];
    const shared = effects.read();
    const protection = shared.protections[keyOf(record)];
    const effect = shared.intents[intentKey(binding, selector)];
    if (!current || !stages.includes(current.status) || current.fingerprint !== entry.fingerprint
        || current.epoch !== binding.epoch || epic.owner.epoch !== binding.epoch || epic.owner.lease_id !== binding.lease_id
        || epic.owner.expires_at <= now || epic.owner.heartbeat_at > now
        || !admission.guardOwnerMode(epic, binding, protection) || kind === 'successor' && epic.mode !== 'active'
        || epic.mode === 'legacy' && target.protection && !target.protection.legacy_targets
        || effect?.status !== 'linked' || effect.epoch !== binding.epoch || effect.fingerprint !== entry.fingerprint
        || effect.lease_id !== binding.lease_id
        || digest(effect) !== digest(epic.checkpoint.intents[intentKey(binding, selector)])) {
      refuse('SESSION_FENCED', 'native attempt or repository owner changed');
    }
    if (epic.mode === 'legacy') admission.checkGuardTargets({ key: keyOf(record) }, { record: epic }, shared,
      kind === 'guard' ? current.members : [current.member]);
    if (parent) {
      const parentEffect = shared.intents[intentKey(binding, entry.parent)];
      const parentNow = epic.checkpoint.recovery.admission.attempts[entry.parent];
      if (parentNow?.epoch !== binding.epoch || parentNow.fingerprint !== parent.fingerprint
          || parentEffect?.status !== 'linked' || parentEffect.epoch !== binding.epoch
          || parentEffect.lease_id !== binding.lease_id || parentEffect.fingerprint !== parent.fingerprint
          || digest(parentEffect) !== digest(epic.checkpoint.intents[intentKey(binding, entry.parent)])) {
        refuse('SESSION_FENCED', 'parent guard changed');
      }
    }
    if (current.status === 'native' && (!current.runtime
        || !epicCapacity(authorityEnv, graphDir, options.now).hasAttempt(selector, entry.fingerprint).reserved)) {
      refuse('CAPACITY_HELD', 'the native attempt no longer holds its shared capacity slot');
    }
    return current;
  };
  const fence = (stages, fn = () => {}) => store.transact((facts, now) => fn(check(facts, now, stages), now, facts));
  const inspect = () => {
    fence([kind === 'successor' ? 'prepared' : 'registered']);
    if (kind === 'successor') return admission.inspectNative(inputs, { ...settings, native: true });
    if (kind === 'guard') return admission.verifyGuard(inputs, { ...settings, native: true });
    return admission.verifyDuty({ ...inputs, duty: selector }, settings);
  };
  const liveSuccessor = ({ originalHead = true } = {}) => {
    const graph = nativeGraphDocument(graphDir, 'tickets.json');
    const row = graph.tickets[entry.ticket];
    const planFile = path.resolve(graphDir, '../..', row?.plan || '');
    const stat = fs.lstatSync(planFile);
    if (row?.branch !== entry.branch.slice('refs/heads/'.length)
        || !planFile.startsWith(path.resolve(graphDir, '../..') + path.sep) || !stat.isFile() || stat.nlink !== 1
        || stat.size > 8 * 1024 * 1024 || fs.realpathSync(planFile) !== planFile
        || crypto.createHash('sha256').update(fs.readFileSync(planFile)).digest('hex') !== entry.plan) {
      refuse('CANDIDATE_CHANGED', 'the original successor branch or PLAN changed');
    }
    const repo = admission.repositoryAndRoot(worktree, authorityEnv);
    const run = args => execFileSync('git', args, { cwd: worktree, env: authorityEnv,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, maxBuffer: 1024 * 1024 }).trim();
    const ref = 'refs/heads/' + entry.base.base;
    if (repo.root !== entry.worktree || repo.common !== entry.checkout.common || repo.repository !== entry.repository
        || run(['symbolic-ref', 'HEAD']) !== entry.branch || originalHead && run(['rev-parse', 'HEAD']) !== entry.head
        || run(['rev-parse', '--verify', entry.base.ref + '^{commit}']) !== entry.base.oid
        || run(['ls-remote', '--exit-code', '--refs', 'origin', ref]) !== entry.base.oid + '\t' + ref) {
      refuse('BASE_MOVED', 'the native worktree or remote base differs from the prepared successor');
    }
    const proof = entry.base.proof?.carrier || entry.base.proof;
    if (proof) {
      const current = options.observePr
        ? options.observePr(entry.checkout.slug, proof.number, entry.checkout.root)
        : JSON.parse(execFileSync('gh', ['pr', 'view', String(proof.number), '--repo', entry.checkout.slug, '--json',
          'number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository'], {
          cwd: entry.checkout.root, env: authorityEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
        }));
      const board = nativeGraphDocument(graphDir, 'delivery-state.json');
      const parent = (board.tickets || board)[proof.ticket];
      if (current?.number !== proof.number || current.state !== 'OPEN' || current.isCrossRepository !== false
          || current.headRefName !== proof.branch || current.headRefOid !== entry.base.oid
          || current.baseRefName !== parent?.pr_base || current.baseRefOid !== parent?.pr_base_sha) {
        refuse('BASE_MOVED', 'the live PR carrying the prepared base changed');
      }
    }
  };
  const checked = recoveryDispatchId ? kind === 'duty' ? entry.member : entry : inspect();
  let started;
  let recorder;
  const link = Object.freeze({ attempt: selector, epoch: binding.epoch, graph_dir: graphDir,
    ticket: entry.ticket, runtime, role, fingerprint: entry.fingerprint, capacity_id: selector,
    controller_dispatch_id: entry.dispatch_id || null, dispatch_id: dispatchId });
  if (recoveryDispatchId) {
    const native = entry.native_dispatch;
    if (dispatchId !== recoveryDispatchId || !native?.receipt_store || native.spawn_started !== true
        || ![native.host_pid, native.child_pid].every(pid => Number.isSafeInteger(pid) && pid > 1)
        || Object.keys(link).some(key => native[key] !== link[key]) || !nativeQuiescent(entry)) {
      refuse('RECONCILE_REQUIRED', 'recovery requires the original native host and process group to be quiescent');
    }
    fence(['native']);
    recorder = createDurableRecorder(native.receipt_store);
  }
  const finishParentHandback = () => {
    if (parent?.status !== 'handed-back') return;
    const current = store.read().epics[keyOf(record)].checkpoint.recovery.admission.attempts;
    if (parent.native_dispatch.pending_duties.every(duty => current[duty.duty]?.status === 'settled')) {
      admission.reconcileAttempt({ graphDir, guard: parent.attempt }, {
        ...settings, observeReceipt: proof => proof.entry?.native_dispatch?.quiescent === true
          ? { attempt: parent.attempt, disposition: 'applied', quiescent: true,
            receipt_digest: parent.native_dispatch.receipt_digest } : null,
      });
    }
  };
  const assertNativeStopped = native => {
    const { effectProcessPresent } = require('./run-controller.cjs');
    if (native.child_pid && effectProcessPresent(-native.child_pid)) {
      refuse('RECONCILE_REQUIRED', 'native descendants are still running');
    }
    if (Object.values(native.mutations || {}).some(step => step.state === 'starting')) {
      refuse('RECONCILE_REQUIRED', 'an original repair mutation still needs independent reconciliation');
    }
  };
  const reconcileApplied = receiptDigest => {
    admission.reconcileAttempt(inputs, { ...settings, observeReceipt: proof => {
      if (proof.entry?.native_dispatch?.receipt_digest !== receiptDigest) return null;
      return { attempt: selector, disposition: 'applied', quiescent: true, receipt_digest: receiptDigest };
    } });
    finishParentHandback();
  };
  const authority = Object.freeze({
    binding, graphDir, kind, entry: deepFreeze(snapshot(entry)), checked: deepFreeze(snapshot(checked)),
    dispatchId, ticket: entry.ticket, link, env: authorityEnv, inspect, fence,
    start(record, dispatch, context) {
      if (recoveryDispatchId || started || !isDurableRecorder(record) || dispatch.runtime !== runtime || dispatch.role !== role
          || dispatch.dispatch_id !== dispatchId || fs.realpathSync(context.worktreePath || worktree) !== worktree
          || (context.subject_kind !== 'round' && context.ticket !== entry.ticket)
          || (context.subject_kind === 'round' && !(kind === 'guard' && runtime === 'claude'))) {
        refuse('NATIVE_ADMISSION_REQUIRED', 'native resolution does not match the durable attempt');
      }
      if (kind === 'successor') admission.consumeNative(inputs, settings);
      else if (kind === 'guard') admission.consumeGuard(inputs, settings);
      else {
        const capacity = epicCapacity(authorityEnv, graphDir, options.now);
        fence(['registered'], current => {
          if (current.native_dispatch) refuse('RECONCILE_REQUIRED', 'the duty has a pending native dispatch');
          const slot = capacity.reserveAttempt({ attempt: selector, fingerprint: entry.fingerprint, role });
          if (!slot.admitted || !slot.created || slot.coverage !== 'shared') {
            refuse('CAPACITY_HELD', 'the current duty needs its own shared capacity slot');
          }
          current.runtime = runtime;
        });
        admission.consumeDuty(inputs, settings);
      }
      started = true;
      recorder = record;
      const group = processGroup();
      fence(['native'], current => {
        current.native_dispatch = { ...link, receipt_store: record.storeDir, host_pid: process.pid,
          ...(group ? { host_group: group } : {}) };
      });
    },
    beforeSpawn(gatedCodex) {
      if (kind === 'successor') liveSuccessor();
      else if (kind === 'guard') admission.verifyGuard(inputs, { ...settings, native: true });
      else authority.liveRepair();
      fence(['native'], (current, now, facts) => {
        if (!started || current.native_dispatch?.host_pid !== process.pid
            || current.native_dispatch.dispatch_id !== dispatchId
            || digest(recorder.getReservation(dispatchId)?.epic || null) !== digest(link)) {
          refuse('RECONCILE_REQUIRED', 'native process lacks its authenticated receipt reservation');
        }
        if (current.native_dispatch.spawn_started || current.native_dispatch.spawn_refused)
          refuse('RECONCILE_REQUIRED', 'native process already has a launch observation');
        if (kind === 'successor') {
          const events = require('./wait-events.cjs');
          const published = events.readPublishedUnlocked(graphDir);
          const lineage = published.observation?.admission;
          if (!published.ok || !events.matchesPublicationHead(graphDir, facts.publication_head)
              || current.tracker.state !== 'consumed' || current.tracker.expires_at <= now
              || lineage?.reset_epoch !== entry.reset_epoch || lineage.candidates?.[entry.ticket]?.revision !== entry.revision
              || lineage.candidates[entry.ticket].digest !== entry.digest) {
            refuse('TRACKER_REQUIRED', 'the native tracker observation or its committed candidate changed');
          }
        }
        current.native_dispatch.spawn_started = true;
        if (gatedCodex && runtime === 'codex' && role === 'ci-fix') {
          current.native_dispatch.spawn_authorized = false;
        }
      });
    },
    child(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) return;
      fence(['native'], current => { current.native_dispatch.child_pid = pid; });
    },
    authorizeCodexSpawn(pid) {
      if (runtime !== 'codex' || role !== 'ci-fix') return;
      authority.liveRepair();
      fence(['native'], current => {
        const native = current.native_dispatch;
        if (native.host_pid !== process.pid || native.child_pid !== pid || !native.spawn_started
            || native.spawn_authorized !== false) {
          refuse('RECONCILE_REQUIRED', 'the Codex launcher lacks its original gated reservation');
        }
        native.spawn_authorized = true;
      });
    },
    codexSpawnRefused() {
      if (runtime !== 'codex' || role !== 'ci-fix') return;
      fence(['native'], current => {
        const native = current.native_dispatch;
        if (!native.spawn_started || native.child_pid)
          refuse('RECONCILE_REQUIRED', 'the failed spawn does not match the reserved native launch');
        native.spawn_started = false;
        native.spawn_refused = true;
      });
    },
    receipt() {
      const current = recorder?.getVerifiedRecord(dispatchId);
      if (!current || digest(current.epic || null) !== digest(link)
          || digest(recorder.getReservation(dispatchId)?.epic || null) !== digest(link)
          || entry.native_dispatch?.receipt_digest && entry.native_dispatch.receipt_digest !== digest(current)) {
        refuse('MISSING_RECEIPT', 'the native receipt does not authenticate its epic attempt and capacity');
      }
      return current;
    },
    receiptDirectory: () => recorder?.storeDir,
    beginRepairRecovery() {
      if (!recoveryDispatchId || kind !== 'duty') refuse('NATIVE_ADMISSION_REQUIRED', 'repair recovery requires its original native duty');
      authority.receipt();
      const group = processGroup();
      fence(['native'], current => {
        if (!nativeQuiescent(current)) refuse('RECONCILE_REQUIRED', 'another native repair process is still active');
        current.native_dispatch.recovery = { pid: process.pid, ...(group ? { group } : {}) };
      });
      return () => {
        store.transact(facts => {
          const epic = facts.epics[keyOf(record)];
          if (epic?.owner.epoch !== binding.epoch || epic.owner.lease_id !== binding.lease_id) return;
          const current = epic.checkpoint.recovery.admission?.attempts[selector];
          const native = current?.native_dispatch;
          if (current?.epoch === binding.epoch && native?.dispatch_id === dispatchId
              && native.recovery?.pid === process.pid
              && !Object.values(native.mutations || {}).some(step => step.state === 'starting')) delete native.recovery;
        });
      };
    },
    liveSuccessor,
    liveRepair(head = checked.head_oid, stages = ['native']) {
      const member = kind === 'duty' ? checked : null;
      if (!member) refuse('GUARD_DUTY_REFUSED', 'repair requires its exact member duty');
      const actual = admission.repositoryAndRoot(worktree, authorityEnv);
      const live = options.observePr
        ? options.observePr(member.slug, member.pr, worktree)
        : require('./base-merge.cjs').livePull(worktree, member.slug, member.pr);
      const remote = live.head?.ref === undefined
        ? { state: live.state, head: live.headRefName, oid: live.headRefOid, base: live.baseRefName, baseOid: live.baseRefOid }
        : { state: live.state.toUpperCase(), head: live.head.ref, oid: live.head.sha, base: live.base.ref, baseOid: live.base.sha };
      if (live.number !== member.pr || actual.root !== entry.worktree || actual.common !== member.common || actual.repository !== member.repository
          || execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: worktree, env: authorityEnv,
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim() !== 'refs/heads/' + member.head
          || (live.isCrossRepository ?? (live.head?.repo?.full_name?.toLowerCase() !== member.slug.toLowerCase()
            || live.base?.repo?.full_name?.toLowerCase() !== member.slug.toLowerCase())) !== false
          || remote.state !== 'OPEN' || remote.head !== member.head || remote.oid !== head
          || remote.base !== member.base || remote.baseOid !== member.base_oid) {
        refuse('GUARD_CHANGED', 'the repair checkout or live PR no longer matches the durable duty');
      }
      if (stages.includes('settled')) {
        const epic = store.read().epics[keyOf(record)];
        const durable = epic?.checkpoint.recovery.admission?.attempts[selector];
        const shared = effects.read();
        const key = intentKey(binding, selector);
        const effect = shared.intents[key];
        const now = options.now?.() ?? Date.now();
        if (!admission.guardOwnerMode(epic, binding, shared.protections[keyOf(record)])
            || epic.owner.expires_at <= now || epic.owner.heartbeat_at > now
            || durable?.status !== 'settled' || durable.epoch !== binding.epoch
            || effect?.status !== 'settled' || effect.epoch !== binding.epoch || effect.lease_id !== binding.lease_id
            || effect.fingerprint !== durable.fingerprint || digest(effect) !== digest(epic.checkpoint.intents[key])
            || durable.native_dispatch?.receipt_digest !== digest(authority.receipt())) {
          refuse('SESSION_FENCED', 'the original repair no longer admits its reviewer handoff');
        }
        if (epic.mode === 'legacy') admission.checkGuardTargets({ key: keyOf(record) }, { record: epic }, shared, [member]);
      } else fence(stages);
      return member;
    },
    mutate(stage, observe, fn) {
      authority.receipt();
      const observed = observe();
      fence(['native'], current => {
        current.native_dispatch.mutations ||= {};
        if (Object.hasOwn(current.native_dispatch.mutations, stage)) {
          refuse('RECONCILE_REQUIRED', 'the existing repair stage requires reconciliation');
        }
        current.native_dispatch.mutations[stage] = { state: 'starting', subject: observed ?? null };
      });
      observe();
      const finish = result => {
        fence(['native'], current => { current.native_dispatch.mutations[stage].state = 'observed'; });
        return result;
      };
      const result = fn();
      return result && typeof result.then === 'function' ? result.then(finish) : finish(result);
    },
    mutateRepair(stage, expectedHead, fn) {
      return authority.mutate(stage, () => {
        authority.liveRepair(expectedHead);
        return expectedHead;
      }, fn);
    },
    confirmMutation(stage, observe) {
      authority.receipt();
      const evidence = observe();
      fence(['native'], current => {
        const step = current.native_dispatch.mutations?.[stage];
        if (step) {
          step.state = 'observed';
          step.evidence = evidence;
        }
      });
    },
    linkMutationProcess(stage, group) {
      fence(['native'], current => {
        const step = current.native_dispatch.mutations?.[stage];
        if (step?.state !== 'starting' || step.group || !Number.isSafeInteger(group) || group <= 0) {
          refuse('RECONCILE_REQUIRED', 'the native duty runner has no matching reserved stage');
        }
        step.group = group;
      });
    },
    beginCiPreflight() {
      if (started || kind !== 'duty' || role !== 'ci-fix' || runtime !== 'codex') {
        refuse('RECONCILE_REQUIRED', 'only an unstarted Codex CI duty can begin preflight');
      }
      inspect();
      fence(['registered'], current => {
        if (current.ci_preflight_pid !== undefined) refuse('RECONCILE_REQUIRED', 'the original CI preflight is already bound');
        current.ci_preflight_pid = process.pid;
      });
    },
    completeCiPreflight(result) {
      if (started || kind !== 'duty' || role !== 'ci-fix' || runtime !== 'codex') {
        refuse('RECONCILE_REQUIRED', 'only an unstarted Codex CI duty can finish at preflight');
      }
      inspect();
      const proof = fence(['registered'], current => current.ci_preflight_pid === process.pid
        ? ciPreflightEvidence(current, result) : null);
      if (!proof) refuse('RECONCILE_REQUIRED', 'CI preflight result does not match the reserved duty');
      admission.reconcileAttempt(inputs, { ...settings, observeReceipt({ entry: current }) {
        return ciPreflightEvidence(current, result) === proof
          ? { attempt: selector, disposition: 'not_applied', quiescent: true, receipt_digest: proof } : null;
      } });
      finishParentHandback();
    },
    complete(result, pending = []) {
      const currentReceipt = authority.receipt();
      fence(['native'], current => {
        const native = current.native_dispatch;
        assertNativeStopped(native);
        native.result_digest = digest(result);
        native.receipt_digest = digest(currentReceipt);
        native.pending_duties = pending;
        native.quiescent = true;
      });
      if (pending.length && kind === 'guard') {
        fence(['native'], current => {
          current.runtime = null;
          current.status = 'handed-back';
        });
        const released = epicCapacity(authorityEnv, graphDir, options.now).releaseAttempt(selector, entry.fingerprint);
        if (released.coverage !== 'shared' || released.reason) refuse('CAPACITY_HELD', 'guard capacity needs recovery');
        return;
      }
      reconcileApplied(digest(currentReceipt));
    },
    // @security: records no result digest, so no reader takes a settled finding for a committed result.
    completeWithFinding({ findings, head, tree }) {
      if (kind === 'guard' || !Array.isArray(findings) || !findings.length
          || ![head, tree].every(oid => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid || ''))) {
        refuse('RECONCILE_REQUIRED', 'a comment finding needs its attempt, findings, head and scoped tree');
      }
      const receiptDigest = digest(authority.receipt());
      const settled = fence(['native'], (current, _now, facts) => {
        const native = current.native_dispatch;
        assertNativeStopped(native);
        if (admission.commentRetryUsed(facts.epics[keyOf(record)].checkpoint.recovery.admission.attempts, current)) return false;
        current.comment_finding = { findings: structuredClone(findings), head, tree };
        native.receipt_digest = receiptDigest;
        native.quiescent = true;
        return true;
      });
      if (settled) reconcileApplied(receiptDigest);
      return settled;
    },
  });
  epicAuthorities.add(authority);
  if (recoveryDispatchId) authority.receipt();
  return authority;
}

function unchangedNativeSubject(entry, options, env) {
  const { repositoryAndRoot } = require('./epic-admission.cjs');
  if (entry.kind === 'successor') {
    const checkout = repositoryAndRoot(entry.worktree, env);
    if (checkout.common !== entry.checkout.common || checkout.repository !== entry.repository) return false;
    const git = args => execFileSync('git', args, { cwd: checkout.root, env, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).trim();
    return git(['symbolic-ref', 'HEAD']) === entry.branch && git(['rev-parse', 'HEAD']) === entry.head
      && git(['status', '--porcelain=v1', '--untracked-files=all']) === ''
      && git(['ls-remote', '--exit-code', '--refs', 'origin', 'refs/heads/' + entry.base.base]) ===
        entry.base.oid + '\trefs/heads/' + entry.base.base;
  }
  const members = entry.kind === 'guard' ? entry.members : [entry.member];
  if (entry.kind === 'duty') {
    const checkout = repositoryAndRoot(entry.worktree, env);
    if (checkout.common !== entry.member.common || checkout.repository !== entry.member.repository) return false;
    const git = args => execFileSync('git', args, { cwd: checkout.root, env, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim();
    if (git(['symbolic-ref', 'HEAD']) !== 'refs/heads/' + entry.member.head
        || git(['rev-parse', 'HEAD']) !== entry.member.head_oid
        || git(['status', '--porcelain=v1', '--untracked-files=all'])) return false;
  }
  return members.every(member => {
    const live = options.observePr ? options.observePr(member.slug, member.pr, member.checkout)
      : require('./base-merge.cjs').livePull(member.checkout, member.slug, member.pr);
    return live.number === member.pr && String(live.state).toUpperCase() === 'OPEN'
      && (live.head?.ref || live.headRefName) === member.head && (live.head?.sha || live.headRefOid) === member.head_oid
      && (live.base?.ref || live.baseRefName) === member.base && (live.base?.sha || live.baseRefOid) === member.base_oid;
  });
}

function withEpicAdmission(authority, run) {
  if (authority && !epicAuthorities.has(authority)) refuse('NATIVE_ADMISSION_REQUIRED', 'invalid native host authority');
  return epicLaunch.run(authority, run);
}

function isEpicAdmission(authority) {
  return epicAuthorities.has(authority);
}

function epicCapacity(env, graphDir, now) {
  const { config, valid } = require('./pipeline-config.cjs').loadConfig(path.resolve(graphDir, '../..'));
  if (!valid || !env.SHIPYARD_CAPACITY_STORE || !env.SHIPYARD_CAPACITY_PROVIDER
      || !(env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE || env.SHIPYARD_ACCOUNT_SCOPE)) {
    refuse('CAPACITY_HELD', 'the native duty needs the configured shared pool');
  }
  return require('./capacity-lease.cjs').createCapacityCoordinator({ storeDir: env.SHIPYARD_CAPACITY_STORE,
    provider: env.SHIPYARD_CAPACITY_PROVIDER, accountScope: env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE || env.SHIPYARD_ACCOUNT_SCOPE,
    projectId: graphDir, max: config.max_concurrent_agents, now });
}

const NATIVE_GUARD_DUTIES = new Set(['ci-fix', 'review-fix', 'arch-review']);
const GUARD_ACTIONS = new Set([...NATIVE_GUARD_DUTIES, 'base-merge', 'undraft', 'merge', 'rerun', 'retarget']);

async function guardNativeResult(epic, admitted, evidence, options) {
  const { graphDir } = epic;
  const { createGraphRunStore, epicKey } = require('./run-store.cjs');
  const storedDuty = () => createGraphRunStore(graphDir).read().epics[epicKey(epic.binding)]
    ?.checkpoint.recovery.admission.attempts[admitted.duty];
  const entry = storedDuty();
  const capacity = epicCapacity(epic.env, graphDir, options.now).snapshot();
  if (!entry?.worktree || capacity.coverage !== 'shared' || capacity.free < 1
      || (entry.action !== 'arch-review' && evidence === undefined)) return null;
  const settledFinding = () => {
    const duty = storedDuty();
    return duty?.status === 'settled' && Boolean(duty.comment_finding);
  };
  const env = { ...epic.env, SHIPYARD_EPIC_DUTY: admitted.duty };
  delete env.SHIPYARD_EPIC_ATTEMPT;
  const runtime = epic.link.runtime;
  const input = { graphDir, ticket: admitted.ticket, duty: admitted.duty, action: admitted.action, worktree: entry.worktree };
  const observe = () => {
    const member = require('./epic-admission.cjs').verifyDuty(input, { ...options, env });
    return { ticket: member.ticket, pr: member.pr, head: member.head_oid, base: member.base_oid };
  };
  const args = [admitted.action, admitted.ticket, '--runtime', runtime, '--graph', graphDir,
    '--duty', admitted.duty, '--pr', String(entry.member.pr),
    ...(evidence ? [admitted.action === 'ci-fix' ? '--failure-file' : '--review-file', evidence] : [])];
  const request = require('./deliver-dispatch.cjs').build(args, { ...options, env, cwd: entry.worktree, graphDir });
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'shipyard-guard-duty-'));
  try {
    const file = path.join(directory, 'request.json');
    fs.writeFileSync(file, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
    const workflow = runtime === 'claude' && admitted.action !== 'arch-review';
    const script = path.join(__dirname, runtime === 'codex' ? 'codex-delivery-host.cjs' :
      workflow ? 'claude-delivery-host.cjs' : 'claude-role-host.cjs');
    const stage = 'native-' + admitted.duty;
    let response;
    let recoveredBeforeLaunch = false;
    try {
      response = await epic.mutate(stage, observe, async () => {
        try {
          const stdout = await require('./run-controller.cjs').runEffectCommand(process.execPath, [script,
            ...(workflow ? ['--workflow', 'fix-round', '--request-file', file] : ['--args-file', file])], {
            cwd: entry.worktree, env, authorize(group) { epic.linkMutationProcess(stage, group); },
          });
          const result = JSON.parse(stdout.trim().split('\n').at(-1));
          const current = storedDuty();
          if (admitted.action === 'ci-fix' && result?.ci_outcome
              && result.status === result.ci_outcome.outcome && current?.status === 'registered'
              && !current.native_dispatch && !current.runtime) return { ci_outcome: result.ci_outcome };
          return result;
        } catch (error) {
          if (settledFinding()) return null;
          const current = storedDuty();
          if (current?.status === 'registered' && !current.native_dispatch && !current.runtime
              && /shared capacity slot/.test(String(error.stderr || error.message))) return null;
          if (runtime === 'codex' && admitted.action === 'ci-fix' && error.quiescent === true
              && current?.kind === 'duty' && current.parent === epic.link.attempt && current.ticket === admitted.ticket
              && current.action === admitted.action && current.epoch === epic.binding.epoch
              && current.ci_preflight_pid !== undefined
              && observeNativeDisposition(current, graphDir, { ...options, env })?.disposition === 'not_applied') {
            reconcileEpicNative({ graphDir, attempt: admitted.duty }, { ...options, env });
            recoveredBeforeLaunch = true;
            return null;
          }
          throw error;
        }
      });
    } catch (error) {
      if (storedDuty()?.status !== 'settled') throw error;
      refuse('RECONCILE_REQUIRED', 'the completed duty lacks its bounded host result');
    }
    if (settledFinding()) return { retry: true };
    if (recoveredBeforeLaunch) return { status: 'interrupted_before_native_result', preflight: true };
    if (response === null) return null;
    const row = Array.isArray(response) && response.length === 1 ? response[0] : response;
    const current = storedDuty();
    if (admitted.action === 'ci-fix' && row?.ci_outcome && current?.status === 'registered'
        && !current.native_dispatch && !current.runtime) return { handback: row.ci_outcome };
    const proof = runtime === 'codex' && current?.status === 'settled' && ciPreflightEvidence(current, row);
    if (proof) {
      const { digest, createRepositoryEffectStore, intentKey } = require('./run-store.cjs');
      const board = createGraphRunStore(graphDir).read().epics[epicKey(epic.binding)];
      const key = intentKey(epic.binding, admitted.duty);
      const local = board?.checkpoint.intents[key];
      const shared = createRepositoryEffectStore().read().intents[key];
      if (current.epoch !== epic.binding.epoch || current.parent !== epic.link.attempt
          || local?.status !== 'settled' || local.fingerprint !== current.fingerprint
          || local.settlement?.disposition !== 'not_applied' || local.settlement?.evidence.receipt_digest !== proof
          || digest(local) !== digest(shared ?? null)) {
        refuse('RECONCILE_REQUIRED', 'CI preflight lacks its authenticated no-launch settlement');
      }
      return { status: row.status, preflight: true };
    }
    const receipt = current?.status === 'settled' && current.native_dispatch ? createDurableRecorder(current.native_dispatch.receipt_store)
      .getVerifiedRecord(current.native_dispatch.dispatch_id) : null;
    if (!isObject(row) || receipt?.epic?.attempt !== admitted.duty || receipt.epic.runtime !== runtime
        || receipt.epic.role !== admitted.action || receipt.epic.epoch !== epic.binding.epoch) {
      refuse('RECONCILE_REQUIRED', 'the nested host has no authenticated completed native duty');
    }
    return { receipt: receipt.dispatch_id, status: row.status || row.result?.outcome || 'complete' };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

async function applyGuardRequests(epic, requests = [], options = {}) {
  const { members } = epic.checked;
  const pending = [];
  const performed = [];
  const refused = [];
  if (!Array.isArray(requests) || requests.length > members.length) refuse('GUARD_DUTY_REFUSED', 'invalid guard duty request count');
  const items = new Map();
  for (const request of requests) {
    if (!isObject(request) || Object.keys(request).some(field => !['duty', 'ticket', 'evidence'].includes(field))
        || !members.some(member => member.ticket === request.ticket)
        || !GUARD_ACTIONS.has(request.duty) || items.has(request.ticket)
        || request.evidence !== undefined && (!['ci-fix', 'review-fix'].includes(request.duty)
          || typeof request.evidence !== 'string' || request.evidence.length > 1024 || path.isAbsolute(request.evidence)
          || request.evidence.split('/').includes('..') || /[\u0000-\u001f]/.test(request.evidence))) {
      refuse('GUARD_DUTY_REFUSED', 'each requested action needs one current guard member');
    }
    items.set(request.ticket, request);
  }
  epic.receipt();
  const { assertGuardDuty, guardAdmit, verifyGuardMember } = require('./epic-admission.cjs');
  for (const member of members) {
    const ticket = member.ticket;
    const { duty, evidence } = items.get(ticket) || {};
    if (!duty) {
      refused.push({ ticket, duty: 'wait-human', status: 'refused', reason: 'No action requested for this member' });
      continue;
    }
    try {
      const guard = epic.link.attempt;
      const input = { graphDir: epic.graphDir, guard, ticket, runtime: epic.link.runtime };
      const settings = { ...options, env: epic.env };
      const observe = () => {
        const current = verifyGuardMember(input, settings);
        if (canonicalStableStringify(current) !== canonicalStableStringify(member))
          refuse('GUARD_CHANGED', 'the selected guard member differs from the original native admission');
        return current;
      };
      if (NATIVE_GUARD_DUTIES.has(duty)) {
        // @invariant: refusing an incompatible authenticated duty must not reserve a child.
        assertGuardDuty(duty, member);
        const admit = stage => epic.mutate(stage, observe, () => guardAdmit({ ...input, action: duty }, settings));
        let admitted = admit(ticket + '-' + duty);
        let nested = await guardNativeResult(epic, admitted, evidence, options);
        if (nested?.retry) {
          admitted = admit(ticket + '-' + duty + '-retry');
          nested = await guardNativeResult(epic, admitted, evidence, options);
        }
        if (nested && !nested.handback) {
          performed.push({ ticket, duty, status: 'complete', duty_id: admitted.duty,
            ...(nested.preflight && { outcome: nested.status }) });
          continue;
        }
        pending.push(nested?.handback ? { ...admitted, ci_outcome: nested.handback } : admitted);
        performed.push({ ticket, duty, status: 'handed-back', duty_id: admitted.duty });
      } else {
        const result = epic.mutate(ticket + '-' + duty, observe, () =>
          JSON.parse((options.execGuardCommand || execFileSync)(process.execPath,
          [path.join(__dirname, 'sentinel.cjs'), 'act', ticket, '--graph', epic.graphDir,
            '--guard', guard, '--action', duty, '--runtime', epic.link.runtime, '--json'],
          { cwd: path.resolve(epic.graphDir, '../..'), env: epic.env, encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 128 * 1024 })));
        const confirmed = result?.applied === true || result?.confirmed === true || result?.pushed === true
          || result?.merged === true || duty === 'retarget' && result?.status === 'verified';
        if (!confirmed) {
          refuse('GUARD_DUTY_REFUSED', 'the host could not verify the requested action');
        }
        performed.push({ ticket, duty, status: 'complete' });
      }
    } catch (error) {
      refused.push({ ticket, duty, status: 'refused', reason: String(error.message || error).slice(0, 400) });
    }
  }
  return { outcome: refused.length ? 'blocked' : 'clear',
    blocking_count: refused.length, finding_count: performed.length + refused.length,
    performed, refused, pending_duties: pending };
}

function processGroup() {
  try {
    const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim());
    if (Number.isSafeInteger(group) && group > 0) return group;
  } catch {}
  return null;
}

function nativeQuiescent(entry) {
  const native = entry.native_dispatch;
  const { effectProcessPresent } = require('./run-controller.cjs');
  const live = pid => Number.isSafeInteger(pid) && pid !== 0 && effectProcessPresent(pid);
  const mutations = Object.values(native?.mutations || {});
  const starting = mutations.some(step => step.state === 'starting');
  const group = native?.recovery ? native.recovery.group : native?.host_group;
  const unidentifiedAuthorizedLaunch = native?.spawn_started && !native.child_pid && native.spawn_authorized !== false;
  return entry.dispatched !== 'starting' && !unidentifiedAuthorizedLaunch && !(starting && !group)
    && ![entry.ci_preflight_pid, native?.host_pid, entry.detached_pid, -entry.detached_pid, native?.child_pid, -native?.child_pid,
      native?.recovery?.pid, ...mutations.map(step => -step.group),
      ...(starting ? [-native.host_group, -native.recovery?.group] : [])].some(live);
}

function observeNativeDisposition(entry, graphDir, options = {}) {
  if (!nativeQuiescent(entry)) return null;
  const { digest } = require('./run-store.cjs');
  const attempt = entry.attempt;
  const native = entry.native_dispatch;
  if (native?.spawn_started !== true) {
    return { attempt, disposition: 'not_applied', quiescent: true, receipt_digest: digest(entry) };
  }
  const recorder = createDurableRecorder(native.receipt_store);
  const record = recorder.getVerifiedRecord(native.dispatch_id);
  if (native.spawn_authorized === false) {
    if (record || recorder.getReservation(native.dispatch_id)?.recorded || native.receipt_digest
        || native.result_digest || Object.keys(native.mutations || {}).length) return null;
    return { attempt, disposition: 'not_applied', quiescent: true, receipt_digest: digest(entry) };
  }
  if (!record && entry.kind === 'duty' && entry.action === 'ci-fix' && native.runtime === 'codex'
      && !native.receipt_digest && !native.result_digest && !Object.keys(native.mutations || {}).length
      && require('./codex-delivery-host.cjs').observeAbandonedCiDuty(entry, graphDir, options)) {
    return { attempt, disposition: 'not_applied', quiescent: true, receipt_digest: digest(entry) };
  }
  if (!record || record.epic?.attempt !== attempt || record.epic.epoch !== entry.epoch
      || record.epic.graph_dir !== graphDir || record.epic.capacity_id !== attempt
      || record.epic.ticket !== entry.ticket || record.epic.dispatch_id !== native.dispatch_id
      || record.epic.fingerprint !== entry.fingerprint
      || digest(record.epic) !== digest(recorder.getReservation(native.dispatch_id)?.epic || null)
      || native.receipt_digest && native.receipt_digest !== digest(record)
      || Object.values(native.mutations || {}).some(step => step.state !== 'observed')) return null;
  if (!native.result_digest && (Object.keys(native.mutations || {}).length
      || !unchangedNativeSubject(entry, options, { ...process.env, ...options.env }))) return null;
  return { attempt, disposition: 'applied', quiescent: true, receipt_digest: digest(record) };
}

function stoppedGuardCiStages(entry, graphDir, binding, options = {}, recoverChild) {
  if (!nativeQuiescent(entry)) return null;
  const native = entry.native_dispatch;
  if (entry.kind !== 'guard' || entry.status !== 'native' || native?.spawn_started !== true) return null;
  const starting = Object.entries(native.mutations || {}).filter(([, step]) => step.state === 'starting');
  if (!starting.length) return null;
  const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey, digest } = require('./run-store.cjs');
  const store = createGraphRunStore(graphDir);
  const recorder = createDurableRecorder(native.receipt_store);
  const verified = recorder.getVerifiedRecord(native.dispatch_id);
  const link = verified?.epic;
  if (link?.attempt !== entry.attempt || link.epoch !== entry.epoch || link.graph_dir !== graphDir
      || link.capacity_id !== entry.attempt || link.ticket !== entry.ticket || link.dispatch_id !== native.dispatch_id
      || link.fingerprint !== entry.fingerprint || digest(link) !== digest(recorder.getReservation(native.dispatch_id)?.epic || null)
      || native.receipt_digest && native.receipt_digest !== digest(verified)) return null;
  const mutations = structuredClone(native.mutations);
  const current = () => store.read().epics[epicKey(binding)];
  const released = {};
  for (const [stage, step] of starting) {
    const id = stage.startsWith('native-') && stage.slice('native-'.length);
    const duty = id && current().checkpoint.recovery.admission.attempts[id];
    const member = duty?.member;
    if (duty?.kind !== 'duty' || duty.attempt !== id || duty.parent !== entry.attempt || duty.action !== 'ci-fix'
        || duty.epoch !== entry.epoch || member?.ticket !== duty.ticket || step.subject?.ticket !== duty.ticket
        || step.subject.pr !== member.pr || step.subject.head !== member.head_oid || step.subject.base !== member.base_oid
        || !nativeQuiescent(duty)) return null;
    if (duty.status !== 'settled' && recoverChild) {
      if (observeNativeDisposition(duty, graphDir, options)?.disposition !== 'not_applied') return null;
      recoverChild(id);
    }
    // @invariant: Restart settles the effect journals before it finalizes admission attempts.
    const key = intentKey(binding, id);
    const local = current().checkpoint.intents[key];
    const shared = createRepositoryEffectStore().read().intents[key];
    if (local?.status !== 'settled' || local.fingerprint !== duty.fingerprint || local.settlement?.disposition !== 'not_applied'
        || local.operation.details.parent !== entry.attempt || digest(local) !== digest(shared ?? null)) return null;
    if (recoverChild && duty.status === 'settled') recoverChild(id);
    released[id] = digest(local.settlement);
    mutations[stage] = { ...step, state: 'observed', evidence: { duty: id, disposition: 'not_applied', proof: released[id] } };
  }
  const receipt_digest = digest(verified);
  return { attempt: entry.attempt, disposition: 'applied', quiescent: true, receipt_digest,
    recovered_guard: { ...native, mutations, receipt_digest, quiescent: true,
      result_digest: digest({ receipt_digest, released }), pending_duties: native.pending_duties || [] } };
}

function reconcileEpicNative({ graphDir, attempt }, options = {}) {
  const env = { ...process.env, ...options.env };
  const { authenticateEpicBinding, authenticateEpicObserver } = require('./front.cjs');
  const { createGraphRunStore, epicKey, digest } = require('./run-store.cjs');
  const { reconcileAttempt } = require('./epic-admission.cjs');
  const match = EPIC_SELECTOR.exec(attempt || '');
  if (!match) refuse('ATTEMPT_UNKNOWN', 'recovery needs an exact native attempt');
  const authenticate = match[1] === 'successor' ? authenticateEpicBinding : authenticateEpicObserver;
  const binding = authenticate(graphDir, env.SHIPYARD_EPIC_BINDING);
  const store = createGraphRunStore(binding.graph_dir);
  const epic = store.read().epics[epicKey(binding)];
  const entry = epic?.checkpoint.recovery.admission?.attempts[attempt];
  if (!entry || entry.kind !== match[1]) refuse('ATTEMPT_UNKNOWN', 'the canonical graph has no matching attempt');
  const native = entry.native_dispatch;
  if (!nativeQuiescent(entry)) {
    refuse('RECONCILE_REQUIRED', 'native launch or descendant process status is uncertain');
  }
  const selector = entry.kind === 'successor' ? 'claim' : entry.kind;
  const recovery = { graphDir: binding.graph_dir, binding, ticket: entry.ticket, dispatchId: native?.dispatch_id,
    predecessorEpoch: entry.epoch };
  if (entry.status === 'handed-back') {
    const record = createDurableRecorder(native.receipt_store).getVerifiedRecord(native.dispatch_id);
    if (!native.quiescent || !record || native.receipt_digest !== digest(record)) {
      refuse('RECONCILE_REQUIRED', 'the guard handback lacks its authenticated native result');
    }
    const issued = epic.checkpoint.recovery.admission.attempts;
    for (const pending of native.pending_duties) {
      const duty = issued[pending.duty];
      if (duty?.kind !== 'duty' || duty.action !== 'ci-fix'
          || duty.parent !== attempt || duty.ticket !== pending.ticket || pending.action !== duty.action
          || duty.epoch !== entry.epoch || duty.ci_preflight_pid === undefined || !nativeQuiescent(duty)) continue;
      try { reconcileEpicNative({ graphDir, attempt: duty.attempt }, options); }
      catch (error) { if (error.code !== 'RECONCILE_REQUIRED') throw error; }
    }
    const current = store.read().epics[epicKey(binding)].checkpoint.recovery.admission.attempts;
    if (native.pending_duties.some(duty => current[duty.duty]?.status !== 'settled')) {
      const released = epicCapacity(env, binding.graph_dir, options.now).releaseAttempt(attempt, entry.fingerprint);
      if (released.coverage !== 'shared' || released.reason) refuse('CAPACITY_HELD', 'guard capacity needs recovery');
      return { ...recovery, attempt, status: 'handed-back' };
    }
  }
  const guard = stoppedGuardCiStages(entry, binding.graph_dir, binding, { ...options, env },
    id => reconcileEpicNative({ graphDir, attempt: id }, options));
  const recovered = reconcileAttempt({ graphDir: binding.graph_dir, [selector]: attempt }, { ...options, env,
    observeReceipt({ entry: current }) {
      return digest(current) === digest(entry) ? guard || observeNativeDisposition(entry, binding.graph_dir, options) : null;
    },
  });
  return { ...recovered, ...recovery };
}

function recordCodexSpawnRefusal() {
  const epic = epicLaunch.getStore();
  if (isEpicAdmission(epic)) epic.codexSpawnRefused();
}

function authorizeGatedCodexSpawn(pid) {
  const epic = epicLaunch.getStore();
  if (isEpicAdmission(epic)) epic.authorizeCodexSpawn(pid);
}

function epicNativeSpawn(runtime, run = spawn, { gatedCodex = false } = {}) {
  return (executable, args, options) => {
    const epic = epicLaunch.getStore();
    if (!epic) return run(executable, args, options);
    if (!isEpicAdmission(epic)) {
      assertLegacyNative(epic);
      return run(executable, args, options);
    }
    if (fs.realpathSync(options.cwd) !== (epic.kind === 'guard' ? path.resolve(epic.graphDir, '../..') : epic.entry.worktree)) {
      refuse('NATIVE_ADMISSION_REQUIRED', 'native adapter changed its admitted working directory');
    }
    const protectedPaths = epicProtectedPaths(epic, options.cwd);
    const childEnv = { ...options.env };
    for (const key of Object.keys(childEnv)) {
      if (/^(SHIPYARD_(?:EPIC|CAPACITY|ACCOUNT_SCOPE|GRAPH_DIR)|GH_|GITHUB_|SSH_|GIT_(?:ASKPASS|CONFIG|SSH|CREDENTIAL)|GNUPG|GPG_|NODE_OPTIONS)/.test(key)) {
        delete childEnv[key];
      }
    }
    let restricted = args;
    if (runtime === 'claude') {
      const at = flag => {
        const index = args.indexOf(flag) + 1;
        if (!index || !args[index]) refuse('RUNTIME_CAPABILITY_MISSING', 'Claude cannot enforce the native scope');
        return index;
      };
      const settings = JSON.parse(args[at('--settings')]);
      if (!settings.sandbox?.enabled || !settings.sandbox.failIfUnavailable || !args.includes('--strict-mcp-config')) {
        refuse('RUNTIME_CAPABILITY_MISSING', 'Claude sandbox enforcement is unavailable');
      }
      const executor = epic.kind === 'successor';
      const fixer = epic.kind === 'duty' && epic.link.role !== 'arch-review';
      settings.sandbox.allowUnsandboxedCommands = false;
      settings.sandbox.filesystem.allowWrite = executor || fixer ? [options.cwd] : [];
      settings.sandbox.filesystem.denyRead.push(...protectedPaths.filter(Boolean));
      settings.sandbox.filesystem.denyWrite.push(...protectedPaths.filter(Boolean));
      if (!executor) {
        settings.sandbox.network = { allowedDomains: [] };
        settings.permissions.allow = [];
        settings.permissions.deny.push('Bash', 'WebFetch', 'WebSearch', 'Agent', 'Task');
        if (fixer) {
          const files = repairScopeFiles(epic.graphDir, epic.ticket);
          for (const file of [...files, '.shipyard-repair-evidence.md']) {
            for (const tool of ['Edit', 'Write']) {
              settings.permissions.allow.push(`${tool}(//${path.join(options.cwd, file).replace(/^\/+/, '')})`);
            }
          }
        }
        for (const file of protectedPaths.filter(Boolean)) {
          for (const tool of ['Read', 'Glob', 'Grep', 'Edit', 'Write']) {
            settings.permissions.deny.push(`${tool}(//${file.replace(/^\/+/, '')}/**)`);
          }
        }
      }
      restricted = [...args];
      restricted[at('--settings')] = JSON.stringify(settings);
      if (!executor) {
        restricted[at('--tools')] = fixer ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep';
        restricted[at('--allowedTools')] = 'Read,Glob,Grep';
      }
    } else {
      if (!args.includes('--ignore-user-config') || args.includes('--approve-for-me')
          || !args.some(arg => arg === 'default_permissions="shipyard-runtime"')
          || !args.some(arg => arg.startsWith('permissions.shipyard-runtime.filesystem='))) {
        refuse('RUNTIME_CAPABILITY_MISSING', 'Codex cannot enforce the protected native sandbox');
      }
    }
    epic.beforeSpawn(gatedCodex);
    const child = run(executable, restricted, { ...options, detached: true, env: childEnv });
    try { epic.child(child?.pid); }
    catch (error) {
      child?.kill?.();
      throw error;
    }
    return child;
  };
}

function assertLegacyNative(subject) {
  if (nativeTarget(subject).status !== 'legacy') {
    refuse('NATIVE_ADMISSION_REQUIRED', 'native target now requires its current epic authority');
  }
}

function epicProtectedPaths(epic, worktree) {
  const home = require('node:os').userInfo().homedir;
  return [...new Set([epic.graphDir, path.join(worktree, '.planning', 'graph'), epic.env.SHIPYARD_CAPACITY_STORE,
    epic.receiptDirectory(), path.join(home, '.ssh'), path.join(home, '.gitconfig'),
    path.join(home, '.local', 'state', 'shipyard', 'delivery-effects'), path.join(home, '.git-credentials'),
    path.join(home, '.config', 'gh'), path.join(home, '.config', 'git', 'credentials'),
    epic.env.GH_CONFIG_DIR, epic.env.XDG_CONFIG_HOME && path.join(epic.env.XDG_CONFIG_HOME, 'gh'),
  ].filter(Boolean))];
}

// GSD's decomposition callbacks are a narrower contract than the logical
// research/decomposition policy roles.  The coordinator supplies the exact
// typed role, while the runtime host proves that it actually used the typed
// callback.  A context field alone is intentionally insufficient evidence.
const GSD_TYPED_ROLES = Object.freeze({
  research: Object.freeze(['gsd-phase-researcher']),
  decomposition: Object.freeze(['gsd-planner', 'gsd-plan-checker']),
});
const GSD_LAUNCH_MECHANISM = 'typed-gsd-callback';

function validateGsdRole(resolution) {
  if (!isObject(resolution) || resolution.gsd_role === undefined) return undefined;
  const role = resolution.gsd_role;
  const allowed = GSD_TYPED_ROLES[resolution.role];
  if (typeof role !== 'string' || role.trim() === '' || !allowed || !allowed.includes(role)) {
    refuse('INVALID_RESOLUTION', `GSD typed role ${JSON.stringify(role)} is not valid for ${resolution && resolution.role}`, {
      role: resolution && resolution.role,
      gsd_role: role,
      allowed: allowed || [],
    });
  }
  return role;
}

function gsdRoleFromInput(input, resolution) {
  if (Object.prototype.hasOwnProperty.call(input, 'gsdRole')) {
    refuse('UNSUPPORTED_SELECTION', 'gsdRole is not part of the ADR-014 resolver interface; use gsd_role');
  }
  if (!Object.prototype.hasOwnProperty.call(input, 'gsd_role')) return undefined;
  if (typeof input.gsd_role !== 'string' || input.gsd_role.trim() === '') {
    refuse('INVALID_INPUT', 'gsd_role must be a non-empty typed GSD role');
  }
  return validateGsdRole({ ...resolution, gsd_role: input.gsd_role });
}

function markBoundaryVerifiedReceipt(receipt) {
  if (isObject(receipt)) BOUNDARY_VERIFIED_RECEIPTS.add(receipt);
  return receipt;
}

function isBoundaryVerifiedReceipt(receipt) {
  return isObject(receipt) && BOUNDARY_VERIFIED_RECEIPTS.has(receipt);
}

// The durable recorder is a trust root for repair receipts. Expose only a
// predicate, never the private WeakSet, so adapters and hosts can reject
// frozen structural lookalikes before a workflow is evaluated.
function isDurableRecorder(recorder) {
  return !!recorder && (typeof recorder === 'function' || typeof recorder === 'object')
    && DURABLE_RECORDERS.has(recorder);
}

// A recorder is the durable owner of dispatch identity. Explicit recorder
// injection remains supported for small in-process callers, so this table
// supplies instance/process uniqueness for that opt-in contract. Adapter
// telemetry hooks are never promoted into a trust root. Production callers
// that cross a process boundary must use a recorder object with
// reserve/record/read methods (createDurableRecorder below is the bundled
// implementation).
const SHARED_RECORDER_STATES = new WeakMap();

function sharedRecorderState(recorder) {
  if (!recorder || (typeof recorder !== 'function' && typeof recorder !== 'object')) return null;
  let state = SHARED_RECORDER_STATES.get(recorder);
  if (!state) {
    state = {
      reserved: new Set(),
      records: new Map(),
      latest: new Map(),
      claims: new Map(),
      consumed: new Set(),
    };
    SHARED_RECORDER_STATES.set(recorder, state);
  }
  return state;
}

function recorderMethod(recorder, names) {
  for (const name of names) {
    if (recorder && typeof recorder[name] === 'function') return { fn: recorder[name], receiver: recorder, name };
  }
  return null;
}

function affirmative(value, field) {
  return value === true || Boolean(value && typeof value === 'object' && value[field] === true);
}

function keyDigest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    refuse('RECORD_FAILED', `durable dispatch store could not be read: ${error.message}`, { file });
  }
}

function fsyncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
  }
}

function atomicCreateBuffer(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(16).toString('hex')}.tmp`;
  let fd;
  let tempCreated = false;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    tempCreated = true;
    fs.writeFileSync(fd, value);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Unlike rename, link never replaces an existing destination. Publish only
    // the complete, synced inode while retaining exclusive reservation semantics.
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      if (error && error.code === 'EEXIST') return false;
      throw error;
    }
    fsyncDirectory(path.dirname(file));
    return true;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
    // A crash may leave an orphan temp, but never a partially written final.
    if (tempCreated) {
      try { fs.unlinkSync(temp); } catch (_) { /* best effort */ }
    }
  }
}

function atomicCreateJson(file, value) {
  return atomicCreateBuffer(file, Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'));
}

function atomicReplaceJson(file, value) {
  const temp = `${file}.${process.pid}.${keyDigest(`${Date.now()}-${Math.random()}`)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(temp, file);
    fsyncDirectory(path.dirname(file));
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
    try { fs.unlinkSync(temp); } catch (_) { /* absent after rename */ }
  }
}

function authorityKeyPath(root) {
  return path.join(path.dirname(root), `.shipyard-dispatch-authority-${keyDigest(root)}.key`);
}

function loadAuthorityKey(root) {
  const file = authorityKeyPath(root);
  const candidate = crypto.randomBytes(AUTHORITY_KEY_BYTES);
  atomicCreateBuffer(file, candidate);
  let stat;
  let key;
  try {
    stat = fs.lstatSync(file);
    key = fs.readFileSync(file);
  } catch (error) {
    refuse('RECORD_FAILED', `durable dispatch authority key could not be read: ${error.message}`, { file });
  }
  if (!stat.isFile() || key.length !== AUTHORITY_KEY_BYTES || (stat.mode & 0o077) !== 0) {
    refuse('RECORD_FAILED', 'durable dispatch authority key is invalid or too broadly accessible', { file });
  }
  return key;
}

function durableEnvelope(payload, key) {
  const serialized = canonicalStableStringify(payload);
  const mac = crypto.createHmac('sha256', key).update(serialized).digest('hex');
  return {
    format: DURABLE_ENVELOPE_FORMAT,
    payload,
    integrity: { algorithm: 'hmac-sha256', mac },
  };
}

function durablePayload(raw, key) {
  if (!isObject(raw) || raw.format !== DURABLE_ENVELOPE_FORMAT) return null;
  if (!isObject(raw.payload) || !isObject(raw.integrity)
      || raw.integrity.algorithm !== 'hmac-sha256'
      || typeof raw.integrity.mac !== 'string'
      || !/^[a-f0-9]{64}$/.test(raw.integrity.mac)) return null;
  const expected = crypto.createHmac('sha256', key)
    .update(canonicalStableStringify(raw.payload))
    .digest('hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  const actualBytes = Buffer.from(raw.integrity.mac, 'hex');
  return crypto.timingSafeEqual(expectedBytes, actualBytes) ? raw.payload : null;
}

function readDurableFile(file, key) {
  const raw = readJsonFile(file);
  if (!raw) return null;
  if (isObject(raw) && raw.format === DURABLE_ENVELOPE_FORMAT) {
    const payload = durablePayload(raw, key);
    return payload
      ? { payload, authenticated: true, legacy: false }
      : { payload: null, authenticated: false, legacy: false };
  }
  // Plain records are retained as readable legacy/recovery data, but are never
  // accepted by getVerifiedRecord as repair authority.
  return { payload: raw, authenticated: false, legacy: true };
}

// A small file-backed recorder for callers that need uniqueness and receipt
// provenance across boundary instances or Node processes.  Reservation files
// use exclusive hard-link installation, so two processes cannot both win an id.
// Records and latest-by-role pointers are written atomically and contain the
// finalized boundary receipt, never pre-proof application evidence. Trusted
// record writes require a module-private boundary capability. Receipt claims
// are leases with bounded stale-owner recovery, so a crashed repair cannot burn
// a predecessor forever while two live contenders still cannot take it twice.
function createDurableRecorder(storeDir) {
  if (typeof storeDir !== 'string' || storeDir.trim() === '') {
    throw boundaryError('INVALID_INPUT', 'durable recorder storeDir must be a non-empty path');
  }
  const root = path.resolve(storeDir);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const authorityKey = loadAuthorityKey(root);
  const seal = (payload) => durableEnvelope(payload, authorityKey);
  const readStored = (filePath) => readDurableFile(filePath, authorityKey);
  const readAuthenticated = (filePath) => {
    const stored = readStored(filePath);
    return stored && stored.authenticated ? stored.payload : null;
  };
  const file = (prefix, value) => path.join(root, `${prefix}-${keyDigest(value)}.json`);
  const reservationFile = (dispatchId) => file('reservation', dispatchId);
  const recordFile = (dispatchId) => file('record', dispatchId);
  const latestFile = (runtime, role) => file('latest', `${runtime}:${role}`);
  const consumedFile = (dispatchId) => file('consumed', dispatchId);
  const repairCommitFile = (dispatchId) => file('repair-commit', dispatchId);
  const claimFile = (dispatchId) => file('claim', dispatchId);
  const claimLockFile = (dispatchId) => file('claim-recovery', dispatchId);
  const receiptMutationLockFile = path.join(root, 'receipt-mutation.lock.json');
  const rollbackHistoryFile = (dispatchId) => file('rollback-history', dispatchId);
  const finalizedPredecessor = (dispatchId, receipt) => {
    const visited = new Set();
    let cursor = dispatchId;
    while (cursor !== null) {
      if (visited.has(cursor)) throw boundaryError('RECORD_FAILED', 'cyclic receipt rollback history');
      visited.add(cursor);
      const history = readAuthenticated(rollbackHistoryFile(cursor));
      if (!history || history.dispatch_id !== cursor || history.runtime !== receipt.runtime
          || history.role !== receipt.role
          || (history.previous_dispatch_id !== null && typeof history.previous_dispatch_id !== 'string')) {
        throw boundaryError('RECORD_FAILED', 'receipt rollback history is unavailable or invalid');
      }
      cursor = history.previous_dispatch_id;
      if (cursor === null) return null;
      const previous = readAuthenticated(recordFile(cursor));
      if (previous && previous.dispatch_id === cursor
          && previous.receipt?.runtime === receipt.runtime && previous.receipt?.role === receipt.role
          && Array.isArray(previous.trace)
          && previous.trace.some((stage) => stage.stage === 'receipt' && stage.status === 'passed')) return previous;
    }
    return null;
  };
  const newFenceToken = () => typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  const claimPayload = (dispatchId, consumerId, generation, token = newFenceToken()) => {
    const now = Date.now();
    return {
      dispatch_id: dispatchId,
      consumer_id: consumerId,
      generation,
      claim_token: token,
      owner_pid: process.pid,
      claimed_at: new Date(now).toISOString(),
      lease_expires_at: new Date(now + CLAIM_TTL_MS).toISOString(),
    };
  };
  const claimLockPayload = (dispatchId, purpose) => {
    const now = Date.now();
    return {
      dispatch_id: dispatchId,
      purpose,
      // Projection and receipt mutation own their fenced sections through
      // synchronous commits. Those callbacks cannot heartbeat while the event
      // loop is blocked, so a live owner must not become stale at the TTL.
      fenced_until_release: purpose === 'projection' || purpose === 'receipt-mutation',
      lock_token: newFenceToken(),
      owner_pid: process.pid,
      acquired_at: new Date(now).toISOString(),
      lease_expires_at: new Date(now + CLAIM_LOCK_TTL_MS).toISOString(),
    };
  };
  const claimIsStale = (claim) => {
    const leaseExpiresAt = claim && typeof claim.lease_expires_at === 'string'
      ? Date.parse(claim.lease_expires_at)
      : claim && typeof claim.claimed_at === 'string'
        ? Date.parse(claim.claimed_at) + CLAIM_TTL_MS
        : NaN;
    return !Number.isFinite(leaseExpiresAt) || Date.now() >= leaseExpiresAt;
  };
  const releaseClaimFile = (filePath) => {
    try { fs.unlinkSync(filePath); } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  };
  const lockOwnerIsAlive = (lock) => {
    if (!lock || lock.fenced_until_release !== true) return false;
    const pid = Number(lock.owner_pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(error && error.code === 'EPERM');
    }
  };
  const lockIsStale = (lock) => {
    if (lockOwnerIsAlive(lock)) return false;
    const leaseExpiresAt = lock && typeof lock.lease_expires_at === 'string'
      ? Date.parse(lock.lease_expires_at)
      : lock && typeof lock.acquired_at === 'string'
        ? Date.parse(lock.acquired_at) + CLAIM_LOCK_TTL_MS
        : NaN;
    return !Number.isFinite(leaseExpiresAt) || Date.now() >= leaseExpiresAt;
  };
  const receiptMutationLockIsStale = (lock) => {
    if (!lock || lock.purpose !== 'receipt-mutation' || lock.fenced_until_release !== true
        || typeof lock.lock_token !== 'string' || lock.lock_token === '') return false;
    const pid = lock.owner_pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return Boolean(error && error.code === 'ESRCH');
    }
  };
  const readLockRecord = (filePath) => {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
    let value = null;
    try { value = JSON.parse(raw); } catch (_) { /* each lock namespace decides whether malformed state is recoverable */ }
    return { raw, value };
  };
  const lockIdentity = (record) => record && typeof record.raw === 'string'
    ? keyDigest(record.raw)
    : null;
  const sweepTransitionMarkers = (lock, markerTtlMs = CLAIM_LOCK_TTL_MS) => {
    const prefix = `${path.basename(lock)}.stale-`;
    let entries = [];
    try { entries = fs.readdirSync(path.dirname(lock)); } catch (_) { return; }
    for (const name of entries) {
      if (!name.startsWith(prefix)) continue;
      const marker = path.join(path.dirname(lock), name);
      try {
        if (Date.now() - fs.statSync(marker).mtimeMs < markerTtlMs) continue;
        fs.rmSync(marker, { recursive: true, force: true });
      } catch (_) { /* raced with the claimant */ }
    }
  };
  const restoreMovedLock = (dead, lock) => {
    try {
      fs.linkSync(dead, lock);
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
    }
    // If the link succeeded, or a new owner already occupies the name, the
    // displaced inode is no longer needed in the transition marker.
    if (fs.existsSync(lock)) releaseClaimFile(dead);
  };
  const removeClaimIfFence = (dispatchId, fence) => {
    const claimPath = claimFile(dispatchId);
    const observed = readLockRecord(claimPath);
    if (!observed || !sameClaimFence(observed.value, fence)) return false;
    const retired = `${claimPath}.${process.pid}.${keyDigest(`${Date.now()}-${Math.random()}`)}.retired`;
    let moved = false;
    let removed = false;
    try {
      fs.renameSync(claimPath, retired);
      moved = true;
      const displaced = readLockRecord(retired);
      if (!displaced || displaced.raw !== observed.raw) return false;
      releaseClaimFile(retired);
      removed = true;
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT' && !moved) return false;
      throw error;
    } finally {
      if (moved && !removed && fs.existsSync(retired) && !fs.existsSync(claimPath)) {
        restoreMovedLock(retired, claimPath);
      }
      if (fs.existsSync(retired) && fs.existsSync(claimPath)) releaseClaimFile(retired);
    }
  };
  const acquireClaimLock = (dispatchId, purpose, options = {}) => {
    const lock = options.lockPath || claimLockFile(dispatchId);
    const isStale = options.isStale || lockIsStale;
    const markerTtlMs = options.markerTtlMs || CLAIM_LOCK_TTL_MS;
    const candidate = claimLockPayload(dispatchId, purpose);
    if (atomicCreateJson(lock, candidate)) return candidate;
    const observed = readLockRecord(lock);
    if (!observed || !isStale(observed.value)) return null;
    const identity = lockIdentity(observed);
    if (!identity) return null;
    sweepTransitionMarkers(lock, markerTtlMs);
    const marker = `${lock}.stale-${identity}`;
    try {
      fs.mkdirSync(marker);
    } catch (error) {
      if (error && error.code === 'EEXIST') return null;
      throw error;
    }
    const dead = path.join(marker, 'dead');
    let moved = false;
    let acquired = false;
    try {
      const current = readLockRecord(lock);
      if (!current || current.raw !== observed.raw || !isStale(current.value)) return null;
      fs.renameSync(lock, dead);
      moved = true;
      const displaced = readLockRecord(dead);
      if (!displaced || displaced.raw !== observed.raw) return null;
      if (atomicCreateJson(lock, candidate)) {
        acquired = true;
        return candidate;
      }
      return null;
    } catch (error) {
      if (error && error.code === 'ENOENT' && !moved) return null;
      throw error;
    } finally {
      if (moved && !acquired && fs.existsSync(dead) && !fs.existsSync(lock)) {
        restoreMovedLock(dead, lock);
      }
      // A failed restore leaves the displaced inode under the marker rather
      // than risking its deletion. Normal acquisition can still proceed at the
      // lock path, and the marker is swept after the lock TTL.
      if (!fs.existsSync(dead) || fs.existsSync(lock)) {
        try { fs.rmSync(marker, { recursive: true, force: true }); } catch (_) { /* best effort */ }
      }
    }
  };
  const releaseClaimLock = (dispatchId, lockOwner, options = {}) => {
    if (!lockOwner) return;
    const lock = options.lockPath || claimLockFile(dispatchId);
    const markerTtlMs = options.markerTtlMs || CLAIM_LOCK_TTL_MS;
    const observed = readLockRecord(lock);
    if (!observed || !observed.value || observed.value.lock_token !== lockOwner.lock_token) return;
    sweepTransitionMarkers(lock, markerTtlMs);
    const identity = lockIdentity(observed);
    if (!identity) return;
    const marker = `${lock}.stale-${identity}`;
    try {
      fs.mkdirSync(marker);
    } catch (error) {
      if (error && error.code === 'EEXIST') return;
      throw error;
    }
    const dead = path.join(marker, 'dead');
    let moved = false;
    let released = false;
    try {
      const current = readLockRecord(lock);
      if (!current || current.raw !== observed.raw
          || !current.value || current.value.lock_token !== lockOwner.lock_token) return;
      fs.renameSync(lock, dead);
      moved = true;
      const displaced = readLockRecord(dead);
      if (!displaced || displaced.raw !== observed.raw) return;
      releaseClaimFile(dead);
      released = true;
    } finally {
      if (moved && !released && fs.existsSync(dead) && !fs.existsSync(lock)) {
        restoreMovedLock(dead, lock);
      }
      if (!fs.existsSync(dead) || fs.existsSync(lock)) {
        try { fs.rmSync(marker, { recursive: true, force: true }); } catch (_) { /* best effort */ }
      }
    }
  };
  const acquireReceiptMutationLock = () => {
    const deadline = Date.now() + RECEIPT_MUTATION_WAIT_MS;
    const waitState = new Int32Array(new SharedArrayBuffer(4));
    while (true) {
      const owner = acquireClaimLock('receipt-store', 'receipt-mutation', {
        lockPath: receiptMutationLockFile,
        isStale: receiptMutationLockIsStale,
      });
      if (owner) return owner;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      Atomics.wait(waitState, 0, 0, Math.min(RECEIPT_MUTATION_RETRY_MS, remaining));
    }
  };
  const releaseReceiptMutationLock = (owner) => releaseClaimLock('receipt-store', owner, {
    lockPath: receiptMutationLockFile,
  });
  const withReceiptMutationLock = (callback) => {
    const owner = acquireReceiptMutationLock();
    if (!owner) {
      throw boundaryError('RECORD_FAILED', 'durable receipt mutation lock is busy or has an unknown owner', {
        store_dir: root,
      });
    }
    try {
      return callback();
    } finally {
      releaseReceiptMutationLock(owner);
    }
  };
  const claimFence = (claim) => claim && ({
    dispatch_id: claim.dispatch_id,
    consumer_id: claim.consumer_id,
    generation: claim.generation,
    claim_token: claim.claim_token,
  });
  const sameClaimFence = (claim, fence) => (
    isObject(claim)
    && isObject(fence)
    && claim.dispatch_id === fence.dispatch_id
    && claim.consumer_id === fence.consumer_id
    && claim.generation === fence.generation
    && claim.claim_token === fence.claim_token
  );
  const sameRecord = (left, right) => canonicalStableStringify(left) === canonicalStableStringify(right);
  const validRepairCommit = (commit, predecessorDispatchId) => (
    isObject(commit)
    && commit.predecessor_dispatch_id === predecessorDispatchId
    && typeof commit.successor_dispatch_id === 'string'
    && typeof commit.consumer_id === 'string'
    && isObject(commit.record_input)
    && commit.record_input.dispatch_id === commit.successor_dispatch_id
    && commit.record_input.predecessor_dispatch_id === predecessorDispatchId
    && commit.record_input.predecessor_consumer_id === commit.consumer_id
    && (commit.claim_generation === undefined || Number.isInteger(commit.claim_generation))
    && (commit.claim_token === undefined || typeof commit.claim_token === 'string')
  );
  const recoverRepairCommitUnlocked = (predecessorDispatchId) => {
    const commitStored = readStored(repairCommitFile(predecessorDispatchId));
    if (!commitStored) return null;
    // A pre-envelope marker may still be useful to an operator inspecting the
    // store, but it cannot make a predecessor non-replayable. Only the
    // module-authenticated marker written by this recorder can authorize
    // recovery across a process boundary. Invalid envelopes fail closed
    // rather than being mistaken for a legacy record.
    if (!commitStored.authenticated) {
      if (commitStored.legacy) return null;
      throw boundaryError('RECORD_FAILED', 'durable repair commit has invalid integrity evidence', { dispatch_id: predecessorDispatchId });
    }
    const commit = commitStored.payload;
    if (!validRepairCommit(commit, predecessorDispatchId)) {
      throw boundaryError('RECORD_FAILED', 'durable repair commit is malformed', { dispatch_id: predecessorDispatchId });
    }
    const successorRecord = recordFile(commit.successor_dispatch_id);
    const existingStored = readStored(successorRecord);
    const existing = existingStored && existingStored.payload;
    const durableRecord = commitStored.authenticated
      ? seal(commit.record_input)
      : commit.record_input;
    if (!existing) {
      if (existingStored) {
        if (!commitStored.authenticated) {
          throw boundaryError('RECORD_FAILED', 'durable repair commit found an invalid successor record', { dispatch_id: commit.successor_dispatch_id });
        }
        atomicReplaceJson(successorRecord, durableRecord);
      } else if (!atomicCreateJson(successorRecord, durableRecord)) {
        const racedStored = readStored(successorRecord);
        const raced = racedStored && racedStored.payload;
        if (!raced || !sameRecord(raced, commit.record_input)) {
          throw boundaryError('RECORD_FAILED', 'durable repair commit could not recover its successor record', { dispatch_id: commit.successor_dispatch_id });
        }
        if (commitStored.authenticated && !racedStored.authenticated) {
          atomicReplaceJson(successorRecord, durableRecord);
        }
      }
    } else if (!sameRecord(existing, commit.record_input)) {
      const sameDispatch = existing.dispatch_id === commit.record_input.dispatch_id
        && canonicalStableStringify(existing.receipt) === canonicalStableStringify(commit.record_input.receipt);
      const existingTrace = Array.isArray(existing.trace) ? existing.trace : [];
      const committedTrace = Array.isArray(commit.record_input.trace) ? commit.record_input.trace : [];
      if (!sameDispatch || committedTrace.length < existingTrace.length) {
        throw boundaryError('RECORD_FAILED', 'durable repair commit conflicts with its successor record', { dispatch_id: commit.successor_dispatch_id });
      }
      atomicReplaceJson(successorRecord, durableRecord);
    } else if (commitStored.authenticated && !existingStored.authenticated) {
      atomicReplaceJson(successorRecord, durableRecord);
    }
    const receipt = commit.record_input.receipt;
    if (isObject(receipt) && typeof receipt.runtime === 'string' && typeof receipt.role === 'string') {
      atomicReplaceJson(latestFile(receipt.runtime, receipt.role), durableRecord);
    }
    return commit;
  };
  const recoverRepairCommit = (predecessorDispatchId) => withReceiptMutationLock(
    () => recoverRepairCommitUnlocked(predecessorDispatchId),
  );

  const recorder = Object.freeze({
    storeDir: root,
    reserve(dispatchId, reservation, authority) {
      try {
        const fields = {
          dispatch_id: dispatchId,
          reserved_at: new Date().toISOString(),
          ...(authority === RECORDER_AUTHORITY && reservation?.epic ? { epic: reservation.epic } : {}),
        };
        return atomicCreateJson(reservationFile(dispatchId), fields.epic ? seal(fields) : fields)
          ? { reserved: true }
          : { reserved: false };
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable dispatch reservation failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    record(recordInput, authority, claimAuthority) {
      if (authority !== RECORDER_AUTHORITY) return { recorded: false };
      const receipt = recordInput && recordInput.receipt;
      const dispatchId = recordInput && recordInput.dispatch_id;
      if (!isObject(receipt) || typeof dispatchId !== 'string' || receipt.dispatch_id !== dispatchId || receipt.compliance !== 'verified') {
        return { recorded: false };
      }
      if (!fs.existsSync(reservationFile(dispatchId))) return { recorded: false };
      const predecessorDispatchId = recordInput.predecessor_dispatch_id;
      const predecessorConsumerId = recordInput.predecessor_consumer_id;
      try {
        return withReceiptMutationLock(() => {
          const priorLatest = readStored(latestFile(receipt.runtime, receipt.role));
          const history = { dispatch_id: dispatchId, runtime: receipt.runtime, role: receipt.role,
            previous_dispatch_id: priorLatest && priorLatest.authenticated ? priorLatest.payload.dispatch_id : null };
          if (!atomicCreateJson(rollbackHistoryFile(dispatchId), seal(history))) {
            const existingHistory = readAuthenticated(rollbackHistoryFile(dispatchId));
            const ownsLatest = priorLatest && priorLatest.authenticated
              && priorLatest.payload.dispatch_id === dispatchId;
            if (!existingHistory || existingHistory.dispatch_id !== dispatchId
                || existingHistory.runtime !== receipt.runtime || existingHistory.role !== receipt.role
                || (existingHistory.previous_dispatch_id !== null
                  && (typeof existingHistory.previous_dispatch_id !== 'string'
                    || existingHistory.previous_dispatch_id === dispatchId))
                || (!ownsLatest && !sameRecord(existingHistory, history))) return { recorded: false };
          }
          if (predecessorDispatchId !== undefined || predecessorConsumerId !== undefined) {
            if (typeof predecessorDispatchId !== 'string' || typeof predecessorConsumerId !== 'string') return { recorded: false };
            const lockOwner = acquireClaimLock(predecessorDispatchId, 'commit');
            if (!lockOwner) return { recorded: false };
            try {
              const claim = readJsonFile(claimFile(predecessorDispatchId));
              if (!sameClaimFence(claim, claimAuthority) || claimIsStale(claim)) return { recorded: false };
              const repairCommit = {
                predecessor_dispatch_id: predecessorDispatchId,
                successor_dispatch_id: dispatchId,
                consumer_id: predecessorConsumerId,
                claim_generation: claim.generation,
                claim_token: claim.claim_token,
                record_input: recordInput,
              };
              const commitCreated = atomicCreateJson(repairCommitFile(predecessorDispatchId), seal(repairCommit));
              if (!commitCreated) {
                const existingCommitStored = readStored(repairCommitFile(predecessorDispatchId));
                const existingCommit = existingCommitStored && existingCommitStored.payload;
                if (existingCommitStored && existingCommitStored.legacy) {
                  atomicReplaceJson(repairCommitFile(predecessorDispatchId), seal(repairCommit));
                } else {
                  if (!existingCommit || !sameRecord(existingCommit, repairCommit)) return { recorded: false };
                  if (!existingCommitStored.authenticated) {
                    throw boundaryError('RECORD_FAILED', 'durable repair commit has invalid integrity evidence', { dispatch_id: predecessorDispatchId });
                  }
                }
              }
            } finally {
              releaseClaimLock(predecessorDispatchId, lockOwner);
            }
          }
          const durableRecord = seal(recordInput);
          const created = atomicCreateJson(recordFile(dispatchId), durableRecord);
          if (!created) {
            const existingStored = readStored(recordFile(dispatchId));
            const existing = existingStored && existingStored.payload;
            if (!existing || !sameRecord(existing, recordInput)) return { recorded: false };
            if (!existingStored.authenticated) atomicReplaceJson(recordFile(dispatchId), durableRecord);
          }
          atomicReplaceJson(latestFile(receipt.runtime, receipt.role), durableRecord);
          return { recorded: true };
        });
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable dispatch record failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    finalize(recordInput, authority) {
      if (authority !== RECORDER_AUTHORITY) return { finalized: false };
      const dispatchId = recordInput && recordInput.dispatch_id;
      const receipt = recordInput && recordInput.receipt;
      if (typeof dispatchId !== 'string' || !isObject(receipt) || receipt.dispatch_id !== dispatchId) {
        return { finalized: false };
      }
      try {
        return withReceiptMutationLock(() => {
          const existingStored = readStored(recordFile(dispatchId));
          const existing = existingStored && existingStored.payload;
          if (!existing || existing.dispatch_id !== dispatchId
              || !existingStored.authenticated
              || canonicalStableStringify(existing.receipt) !== canonicalStableStringify(receipt)) {
            return { finalized: false };
          }
          const predecessorDispatchId = recordInput.predecessor_dispatch_id;
          if (predecessorDispatchId !== undefined) {
            const repairCommitStored = readStored(repairCommitFile(predecessorDispatchId));
            const repairCommit = repairCommitStored && repairCommitStored.payload;
            if (!repairCommitStored || !repairCommitStored.authenticated
                || !validRepairCommit(repairCommit, predecessorDispatchId)
                || repairCommit.successor_dispatch_id !== dispatchId) return { finalized: false };
            atomicReplaceJson(repairCommitFile(predecessorDispatchId), seal({
              ...repairCommit,
              record_input: recordInput,
            }));
          }
          const durableRecord = seal(recordInput);
          atomicReplaceJson(recordFile(dispatchId), durableRecord);
          atomicReplaceJson(latestFile(receipt.runtime, receipt.role), durableRecord);
          return { finalized: true };
        });
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable dispatch finalization failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    abortProvisional(recordInput, authority) {
      if (authority !== RECORDER_AUTHORITY) return { aborted: false };
      const dispatchId = recordInput && recordInput.dispatch_id;
      const receipt = recordInput && recordInput.receipt;
      if (typeof dispatchId !== 'string' || !isObject(receipt) || receipt.dispatch_id !== dispatchId) return { aborted: false };
      return withReceiptMutationLock(() => {
        const expected = canonicalStableStringify(recordInput);
        const matches = (filePath, payload = recordInput) => {
          const stored = readStored(filePath);
          return stored && stored.authenticated
            && canonicalStableStringify(stored.payload) === canonicalStableStringify(payload);
        };
        const ownRecord = recordFile(dispatchId);
        if (!matches(ownRecord)) return { aborted: false };
        const latest = latestFile(receipt.runtime, receipt.role);
        const predecessor = recordInput.predecessor_dispatch_id;
        const marker = predecessor === undefined ? null : repairCommitFile(predecessor);
        const markerStored = marker && readStored(marker);
        if (markerStored && (!markerStored.authenticated
            || !isObject(markerStored.payload)
            || markerStored.payload.successor_dispatch_id !== dispatchId
            || canonicalStableStringify(markerStored.payload.record_input) !== expected)) return { aborted: false };
        if (matches(latest)) {
          const previous = finalizedPredecessor(dispatchId, receipt);
          if (previous) atomicReplaceJson(latest, seal(previous));
          else fs.unlinkSync(latest);
        }
        if (markerStored) fs.unlinkSync(marker);
        fs.unlinkSync(ownRecord);
        return { aborted: true };
      });
    },
    getReservation(dispatchId) {
      if (typeof dispatchId !== 'string' || dispatchId.trim() === '') return null;
      const raw = readStored(reservationFile(dispatchId));
      const stored = raw?.payload;
      if (!isObject(stored) || stored.dispatch_id !== dispatchId) return null;
      if (stored.epic && !raw.authenticated) return null;
      return Object.freeze({
        dispatch_id: dispatchId,
        reserved_at: typeof stored.reserved_at === 'string' ? stored.reserved_at : null,
        recorded: fs.existsSync(recordFile(dispatchId)),
        ...(stored.epic ? { epic: deepFreeze(stored.epic) } : {}),
      });
    },
    getReceipt(dispatchId) {
      const stored = readStored(recordFile(dispatchId));
      return stored ? stored.payload : null;
    },
    getVerifiedRecord(dispatchId) {
      return readAuthenticated(recordFile(dispatchId));
    },
    getLatestReceipt(runtime, role) {
      const stored = readStored(latestFile(runtime, role));
      return stored ? stored.payload : null;
    },
    isConsumed(dispatchId) {
      // The record remains readable as audit history after a repair consumes
      // it, but it can no longer authorize another consumer. A repair commit
      // has the same terminal meaning while recovering a partially completed
      // repair: claim() already treats it as consumed before a marker exists.
      return fs.existsSync(consumedFile(dispatchId)) || Boolean(recoverRepairCommit(dispatchId));
    },
    claim(dispatchId, consumerId) {
      try {
        if (fs.existsSync(consumedFile(dispatchId))) return { claimed: false };
        // A successor is committed before its record is written.  If a process
        // died between those writes, recover that record now and treat the
        // predecessor as consumed: no later repair may replay it.
        if (recoverRepairCommit(dispatchId)) return { claimed: false };
        let candidate = claimPayload(dispatchId, consumerId, 1);
        if (atomicCreateJson(claimFile(dispatchId), candidate)) return { claimed: true, ...claimFence(candidate) };
        let current = readJsonFile(claimFile(dispatchId));
        if (current && current.consumer_id === consumerId && !claimIsStale(current)) {
          return { claimed: true, ...claimFence(current) };
        }
        if (!claimIsStale(current)) return { claimed: false };

        // A stale claim is recoverable, but takeover itself is serialized by a
        // second O_EXCL marker. Every contender either owns that marker or
        // backs off; no process may unlink a fresh owner's claim blindly.
        const lockOwner = acquireClaimLock(dispatchId, 'recovery');
        if (!lockOwner) return { claimed: false };
        try {
          if (fs.existsSync(consumedFile(dispatchId))) return { claimed: false };
          current = readJsonFile(claimFile(dispatchId));
          if (current && current.consumer_id === consumerId && !claimIsStale(current)) {
            return { claimed: true, ...claimFence(current) };
          }
          if (!claimIsStale(current)) return { claimed: false };
          const generation = current && Number.isInteger(current.generation) ? current.generation + 1 : 1;
          candidate = claimPayload(dispatchId, consumerId, generation);
          if (current) removeClaimIfFence(dispatchId, current);
          return atomicCreateJson(claimFile(dispatchId), candidate)
            ? { claimed: true, ...claimFence(candidate) }
            : { claimed: false };
        } finally {
          releaseClaimLock(dispatchId, lockOwner);
        }
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable receipt claim failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    release(dispatchId, consumerId, claimAuthority) {
      const repairCommit = recoverRepairCommit(dispatchId);
      if (repairCommit
          && isObject(claimAuthority)
          && repairCommit.consumer_id === consumerId
          && repairCommit.claim_token === claimAuthority.claim_token
          && repairCommit.claim_generation === claimAuthority.generation) return { released: true };
      try {
        const lockOwner = acquireClaimLock(dispatchId, 'release');
        if (!lockOwner) return { released: false };
        try {
          const claim = readJsonFile(claimFile(dispatchId));
          if (!sameClaimFence(claim, claimAuthority)) return { released: false };
          return { released: removeClaimIfFence(dispatchId, claimAuthority) };
        } finally {
          releaseClaimLock(dispatchId, lockOwner);
        }
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable receipt claim release failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    renewClaim(dispatchId, consumerId, claimAuthority) {
      try {
        if (fs.existsSync(consumedFile(dispatchId))) return { renewed: false };
        // Renewal and stale-owner recovery share this lock. Without the same
        // lock, a takeover could unlink a stale claim between the heartbeat's
        // read and replace, and the old owner could then write itself back as
        // the new owner.
        const lockOwner = acquireClaimLock(dispatchId, 'renewal');
        if (!lockOwner) return { renewed: false };
        try {
          const current = readJsonFile(claimFile(dispatchId));
          if (!sameClaimFence(current, claimAuthority) || claimIsStale(current)) return { renewed: false };
          atomicReplaceJson(claimFile(dispatchId), claimPayload(
            dispatchId,
            consumerId,
            current.generation,
            current.claim_token,
          ));
          return { renewed: true };
        } finally {
          releaseClaimLock(dispatchId, lockOwner);
        }
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable receipt claim renewal failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    withClaim(dispatchId, consumerId, claimAuthority, callback) {
      if (typeof callback !== 'function') {
        throw boundaryError('INVALID_INPUT', 'durable receipt claim fence requires a callback', { dispatch_id: dispatchId });
      }
      try {
        // The projection writer holds this same fenced lock while it mutates
        // dispatch-record's graph. A separate repair can therefore neither
        // take over nor consume the receipt between the ownership check and
        // the projection commit. A heartbeat alone is insufficient: it would
        // leave exactly that check→write gap open.
        const lockOwner = acquireClaimLock(dispatchId, 'projection');
        if (!lockOwner) return { committed: false };
        try {
          if (fs.existsSync(consumedFile(dispatchId))) return { committed: false };
          const current = readJsonFile(claimFile(dispatchId));
          if (!sameClaimFence(current, claimAuthority) || claimIsStale(current)) {
            return { committed: false };
          }
          atomicReplaceJson(claimFile(dispatchId), claimPayload(
            dispatchId,
            consumerId,
            current.generation,
            current.claim_token,
          ));
          if (fs.existsSync(consumedFile(dispatchId))) return { committed: false };
          return { committed: true, value: callback() };
        } finally {
          releaseClaimLock(dispatchId, lockOwner);
        }
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable receipt claim fence failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
    consume(dispatchId, consumerId, claimAuthority) {
      try {
        const repairCommit = recoverRepairCommit(dispatchId);
        const committedFenceMatches = repairCommit
          && isObject(claimAuthority)
          && repairCommit.consumer_id === consumerId
          && repairCommit.claim_token === claimAuthority.claim_token
          && repairCommit.claim_generation === claimAuthority.generation;
        if (repairCommit && !committedFenceMatches) return { consumed: false };
        const lockOwner = acquireClaimLock(dispatchId, 'consume');
        if (!lockOwner) return { consumed: false };
        try {
          const claim = readJsonFile(claimFile(dispatchId));
          // A durable commit proves which consumer started the repair, not that
          // an old process still owns the predecessor after a lease takeover.
          // Consumption must therefore match the live fenced claim as well as
          // the commit marker before it can create the consumed record.
          if (!sameClaimFence(claim, claimAuthority)) return { consumed: false };
          const consumed = atomicCreateJson(consumedFile(dispatchId), {
            dispatch_id: dispatchId,
            consumer_id: consumerId,
            claim_generation: claimAuthority.generation,
            claim_token: claimAuthority.claim_token,
            consumed_at: new Date().toISOString(),
          });
          if (!consumed) return fs.existsSync(consumedFile(dispatchId)) && committedFenceMatches
            ? { consumed: true }
            : { consumed: false };
          removeClaimIfFence(dispatchId, claimAuthority);
          return { consumed: true };
        } finally {
          releaseClaimLock(dispatchId, lockOwner);
        }
      } catch (error) {
        throw boundaryError('RECORD_FAILED', `durable receipt consumption failed: ${error.message}`, { dispatch_id: dispatchId });
      }
    },
  });
  DURABLE_RECORDERS.add(recorder);
  return recorder;
}

function boundaryError(code, message, details = {}) {
  const error = new Error(message);
  error.name = 'DispatchBoundaryError';
  error.code = code;
  error.details = details;
  return error;
}

function refuse(code, message, details = {}) {
  throw boundaryError(code, message, details);
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function snapshot(value, seen = new WeakMap()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) refuse('INVALID_VALUE', 'dispatch data cannot contain circular references');
  seen.set(value, true);
  const result = Array.isArray(value) ? [] : {};
  for (const [key, child] of Object.entries(value)) result[key] = snapshot(child, seen);
  seen.delete(value);
  return result;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || /[\s\u0000-\u001f\u007f]/.test(value)) {
    refuse('INVALID_RECEIPT', `${label} must be a non-empty, whitespace-free string`, { label });
  }
  return value;
}

function ticketFromContext(context) {
  const ticket = typeof context === 'string'
    ? context
    : isObject(context) ? context.ticket : undefined;
  if (ticket === undefined) return undefined;
  if (typeof ticket !== 'string' || ticket.trim() === '' || /[\u0000-\u001f\u007f]/.test(ticket)
      || (/\s/.test(ticket) && !isSubjectTicket(ticket))) {
    refuse('INVALID_INPUT', 'launch context ticket must be a non-empty string without control characters; only a '
      + 'planning-input, decomposition-seal, integrator or architecture-review subject may contain whitespace');
  }
  return ticket;
}

// @contract: whitespace is allowed only in a parsed planning-input, decomposition-seal,
// @contract: integrator or architecture-review subject.
function isSubjectTicket(ticket) {
  const target = require('./architecture-target.cjs');
  return ['planning-input', 'decomposition-seal', 'integrator', 'architecture-review']
    .some((name) => target.parseSubject(name, ticket) !== null);
}

function subjectKindFromContext(context, role, ticket) {
  role = typeof role === 'string' ? role.trim() : role;
  const kind = isObject(context) && context.subject_kind !== undefined
    ? context.subject_kind
    : 'ticket';
  if (kind === 'phase') {
    if (!PHASE_SUBJECT_ROLES.includes(role) || !PHASE_SUBJECT.test(ticket || ''))
      refuse('INVALID_INPUT', 'phase subjects require an exact aggregate architecture identity');
    return kind;
  }
  if (kind === 'ticket') {
    if (PHASE_ONLY_ROLES.includes(role))
      refuse('INVALID_INPUT', `${role} requires subject_kind: 'phase'`);
    if (PHASE_SUBJECT_ROLES.includes(role) && typeof ticket === 'string' && ticket.startsWith('phase='))
      refuse('INVALID_INPUT', 'phase subjects require subject_kind phase');
    if (typeof ticket === 'string' && ticket.startsWith('round:')) {
      refuse('INVALID_INPUT', 'round subjects require subject_kind round');
    }
    return kind;
  }
  if (kind !== 'round' || role !== 'pr-sentinel'
      || typeof ticket !== 'string' || !/^round:[a-f0-9]{64}$/.test(ticket)) {
    refuse('INVALID_INPUT', 'round subjects require pr-sentinel and a canonical round digest');
  }
  return kind;
}

function newDispatchId() {
  const suffix = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  return `dispatch-${Date.now().toString(36)}-${suffix}`;
}

function adapterFor(adapters, runtime) {
  const value = adapters && adapters[runtime];
  if (typeof value === 'function') return { launch: value };
  if (isObject(value)) return value;
  refuse(
    'MISSING_ADAPTER',
    `no ${runtime} dispatch adapter was injected; refusing to fall back to an inherited session or CLI default`,
    { runtime },
  );
}

function invokeSync(fn, receiver, args, label) {
  const result = fn.apply(receiver, args);
  if (result && typeof result.then === 'function') {
    refuse('ASYNC_ADAPTER', `${label} returned a Promise; the synchronous boundary cannot prove its receipt`, { label });
  }
  return result;
}

function invokeLaunch(fn, receiver, args) {
  return fn.apply(receiver, args);
}

function adapterObservationCapabilities(adapter) {
  const capabilities = { model: false, effort: false };
  if (!adapter) return capabilities;
  const unavailable = adapter.observationUnavailable === true
    || adapter.observes === false
    || adapter.observation === 'unavailable';
  if (unavailable) return { model: true, effort: true };
  const declared = adapter.capabilities;
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return capabilities;
  if (declared.observation === 'unavailable') return { model: true, effort: true };
  capabilities.model = declared.observedModel === false;
  capabilities.effort = declared.observedEffort === false;
  return capabilities;
}

function adapterSupports(adapter, resolution) {
  if (Array.isArray(adapter.supportedModels) && !adapter.supportedModels.includes(resolution.model)) {
    refuse('UNSUPPORTED_SELECTION', `${resolution.runtime} adapter does not support resolved model ${resolution.model}`, { model: resolution.model });
  }
  if (adapter.supportedModels instanceof Set && !adapter.supportedModels.has(resolution.model)) {
    refuse('UNSUPPORTED_SELECTION', `${resolution.runtime} adapter does not support resolved model ${resolution.model}`, { model: resolution.model });
  }
  if (Array.isArray(adapter.supportedEfforts) && !adapter.supportedEfforts.includes(resolution.effort)) {
    refuse('UNSUPPORTED_SELECTION', `${resolution.runtime} adapter does not support resolved effort ${resolution.effort}`, { effort: resolution.effort });
  }
  if (adapter.supportedEfforts instanceof Set && !adapter.supportedEfforts.has(resolution.effort)) {
    refuse('UNSUPPORTED_SELECTION', `${resolution.runtime} adapter does not support resolved effort ${resolution.effort}`, { effort: resolution.effort });
  }
  const supports = typeof adapter.supports === 'function'
    ? invokeSync(adapter.supports, adapter, [resolution], 'adapter.supports')
    : true;
  if (supports === false || supports && supports.valid === false) {
    const reason = supports && typeof supports.reason === 'string' ? `: ${supports.reason}` : '';
    refuse('UNSUPPORTED_SELECTION', `${resolution.runtime} adapter cannot apply the resolved selection${reason}`, { resolution });
  }
}

function quotedTomlField(text, field) {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = String(text).match(new RegExp(`^${escaped}\\s*=\\s*"([^"]*)"`, 'm'));
  return match ? match[1] : null;
}

function generatedPolicyComment(text, field) {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = String(text).match(new RegExp(`^# shipyard-policy-${escaped}\\s*=\\s*"([^"]*)"`, 'm'));
  return match ? match[1] : null;
}

function generatedAgentRoot(adapter) {
  if (!adapter || typeof adapter !== 'object') return null;
  const root = adapter.agentsDir || adapter.agentFileRoot || adapter.agents_root || adapter.codexAgentDir;
  return typeof root === 'string' && root.trim() !== '' ? path.resolve(root) : null;
}

function staticLaunchHandoff(resolution, content) {
  if (typeof content !== 'string') {
    refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} did not provide immutable launch content`, { agent_file: resolution.agent_file });
  }
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  if (digest !== resolution.agent_file_digest) {
    refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} content does not match the validated launch digest`, {
      agent_file: resolution.agent_file,
      expected: resolution.agent_file_digest,
      actual: digest,
    });
  }
  return deepFreeze({
    agent_file: resolution.agent_file,
    agent_file_digest: digest,
    agent_file_content: content,
  });
}

function generatedAgentManifestPath(adapter, root) {
  const configured = adapter && typeof adapter === 'object'
    ? adapter.agentManifest || adapter.agentManifestFile || adapter.manifestFile
    : null;
  if (configured !== undefined) {
    if (typeof configured !== 'string' || configured.trim() === '') {
      refuse('STALE_GENERATED_AGENT', 'the configured generated-agent manifest path must be non-empty');
    }
    return path.resolve(configured);
  }
  return path.join(root, '.shipyard-manifest.json');
}

function trustedGeneratedAgentDigest(resolution, adapter, root, actualDigest) {
  const manifestPath = generatedAgentManifestPath(adapter, root);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    const reason = error && error.code === 'ENOENT'
      ? `generated-agent manifest ${manifestPath} does not exist`
      : `generated-agent manifest ${manifestPath} could not be read: ${error.message}`;
    refuse('STALE_GENERATED_AGENT', reason, { manifest: manifestPath, agent_file: resolution.agent_file });
  }
  if (!isObject(manifest)) {
    refuse('STALE_GENERATED_AGENT', `generated-agent manifest ${manifestPath} is not an object`, { manifest: manifestPath, agent_file: resolution.agent_file });
  }
  if (!Array.isArray(manifest.agent_files) || !manifest.agent_files.includes(resolution.agent_file)) {
    refuse('STALE_GENERATED_AGENT', `generated-agent manifest ${manifestPath} does not register ${resolution.agent_file}`, { manifest: manifestPath, agent_file: resolution.agent_file });
  }
  if (manifest.policy_id !== undefined && manifest.policy_id !== canonicalPolicy.POLICY.id) {
    refuse('STALE_GENERATED_AGENT', `generated-agent manifest ${manifestPath} is for ${manifest.policy_id}, not ${canonicalPolicy.POLICY.id}`, { manifest: manifestPath });
  }
  if (manifest.policy_version !== undefined && manifest.policy_version !== resolution.policy_version) {
    refuse('STALE_GENERATED_AGENT', `generated-agent manifest ${manifestPath} has stale policy version`, { manifest: manifestPath, expected: resolution.policy_version, actual: manifest.policy_version });
  }
  if (manifest.policy_hash !== undefined && manifest.policy_hash !== resolution.policy_hash) {
    refuse('STALE_GENERATED_AGENT', `generated-agent manifest ${manifestPath} has stale policy hash`, { manifest: manifestPath, expected: resolution.policy_hash, actual: manifest.policy_hash });
  }
  const expectedDigest = isObject(manifest.agent_digests) ? manifest.agent_digests[resolution.agent_file] : undefined;
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    refuse('STALE_GENERATED_AGENT', `generated-agent manifest ${manifestPath} has no trusted digest for ${resolution.agent_file}`, { manifest: manifestPath, agent_file: resolution.agent_file });
  }
  if (actualDigest !== expectedDigest) {
    refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} content does not match its trusted manifest digest`, { manifest: manifestPath, agent_file: resolution.agent_file, expected: expectedDigest, actual: actualDigest });
  }
  return { manifest: manifestPath, digest: expectedDigest };
}

function generatedAgentEvidence(resolution, adapter) {
  const root = generatedAgentRoot(adapter);
  if (!root || !resolution.agent_file) return null;
  const file = path.resolve(root, resolution.agent_file);
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    refuse('STALE_GENERATED_AGENT', `generated agent path escapes its configured Codex agents directory: ${resolution.agent_file}`, { agent_file: resolution.agent_file });
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} does not exist in ${root}`, { agent_file: resolution.agent_file });
    }
    refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} could not be read: ${error.message}`, { agent_file: resolution.agent_file });
  }
  const expected = {
    name: resolution.agent_file.replace(/\.toml$/, ''),
    model: resolution.model,
    effort: resolution.effort,
    policy_id: canonicalPolicy.POLICY.id,
    policy_version: resolution.policy_version,
    policy_hash: resolution.policy_hash,
    policy_runtime: 'codex',
    policy_role: resolution.role,
    policy_rung: resolution.rung,
  };
  const actual = {
    name: quotedTomlField(text, 'name'),
    model: quotedTomlField(text, 'model'),
    effort: quotedTomlField(text, 'model_reasoning_effort'),
    policy_id: generatedPolicyComment(text, 'id'),
    policy_version: generatedPolicyComment(text, 'version'),
    policy_hash: generatedPolicyComment(text, 'hash'),
    policy_runtime: generatedPolicyComment(text, 'runtime'),
    policy_role: generatedPolicyComment(text, 'role'),
    policy_rung: generatedPolicyComment(text, 'rung'),
  };
  const bindingFields = ['policy_id', 'policy_version', 'policy_hash', 'policy_runtime', 'policy_role', 'policy_rung'];
  // Current Codex installs contain model/effort plus the manifest's
  // agent_files registration, but do not yet carry ADR-014 comments. In that
  // format the injected adapter owns the policy-binding check; refusing here
  // would reject every valid artifact produced by the current installer.
  if (!bindingFields.some((field) => actual[field] !== null)) {
    trustedGeneratedAgentDigest(resolution, adapter, root, crypto.createHash('sha256').update(text).digest('hex'));
    return null;
  }
  for (const [field, value] of Object.entries(expected)) {
    if (actual[field] !== value) {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} is not bound to ADR-014: ${field}=${JSON.stringify(actual[field])}, expected ${JSON.stringify(value)}`, { agent_file: resolution.agent_file, field, expected: value, actual: actual[field] });
    }
  }
  const agentFileDigest = crypto.createHash('sha256').update(text).digest('hex');
  trustedGeneratedAgentDigest(resolution, adapter, root, agentFileDigest);
  return {
    valid: true,
    exists: true,
    content_verified: true,
    policy_hash: resolution.policy_hash,
    agent_file: resolution.agent_file,
    agent_file_digest: agentFileDigest,
    agent_file_content: text,
  };
}

function revalidateGeneratedAgent(resolution, adapter) {
  if (!resolution || !resolution.agent_file) return;
  const root = generatedAgentRoot(adapter);
  if (!root) {
    const validator = adapter && typeof adapter.validateGeneratedAgent === 'function'
      ? adapter.validateGeneratedAgent
      : null;
    if (!validator) {
      refuse('STALE_GENERATED_AGENT', `static Codex dispatch requires ${resolution.agent_file} launch-time evidence revalidation`, { agent_file: resolution.agent_file });
    }
    const evidence = invokeSync(validator, adapter, [resolution], 'adapter.validateGeneratedAgent');
    if (!isObject(evidence)
        || evidence.valid !== true
        || evidence.exists !== true
        || evidence.content_verified !== true
        || evidence.policy_hash !== resolution.policy_hash
        || evidence.agent_file !== resolution.agent_file
        || evidence.agent_file_digest !== resolution.agent_file_digest) {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} changed after validation and before launch`, {
        agent_file: resolution.agent_file,
        expected: resolution.agent_file_digest,
        actual: evidence && evidence.agent_file_digest,
      });
    }
    return staticLaunchHandoff(resolution, evidence.agent_file_content);
  }
  const file = path.resolve(root, resolution.agent_file);
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    refuse('STALE_GENERATED_AGENT', `generated agent path escapes its configured Codex agents directory: ${resolution.agent_file}`, { agent_file: resolution.agent_file });
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} changed or disappeared before launch: ${error.message}`, { agent_file: resolution.agent_file });
  }
  const actualDigest = crypto.createHash('sha256').update(text).digest('hex');
  if (actualDigest !== resolution.agent_file_digest) {
    refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} changed after validation and before launch`, { agent_file: resolution.agent_file, expected: resolution.agent_file_digest, actual: actualDigest });
  }
  return staticLaunchHandoff(resolution, text);
}

function validateWithAdapter(resolution, adapter) {
  // The logical policy role and the typed GSD callback role are separate
  // facts.  Validate the latter at the boundary before any adapter can
  // reserve an id or invoke a generic launch method.
  validateGsdRole(resolution);
  // A Codex adapter may hold loader-private provenance for a dynamic effective
  // model.  Validate its canonical ADR-014 selection, while preserving the
  // effective model as the expected application result.  Other adapters (and
  // ordinary canonical selections) have no such contract.
  const effective = adapter && typeof adapter.effectiveResolution === 'function'
    ? invokeSync(adapter.effectiveResolution, adapter, [resolution], 'adapter.effectiveResolution')
    : null;
  if (resolution.runtime === 'codex' && effective !== null) {
    refuse('INVALID_RESOLUTION', 'Codex adapters must validate the resolver canonical concrete model without an effective-model substitution');
  }
  const canonical = effective === null ? resolution : effective && effective.canonical;
  if (effective !== null
      && (!isObject(effective)
        || !isObject(canonical)
        || typeof effective.effective_model !== 'string'
        || effective.effective_model.trim() === '')) {
    refuse('INVALID_RESOLUTION', 'adapter effective selection must contain canonical resolution and concrete model');
  }
  canonicalValidateResolution(canonical, { requireDispatchId: true });
  adapterSupports(adapter, resolution);
  let adapterValidated = false;
  // Keep the adapter's repair guidance on a pre-existing static artifact
  // failure, then independently inspect the published paths below to obtain
  // the immutable boundary handoff.  This is intentionally limited to the
  // concrete Codex adapter; generic adapters retain their existing hook order.
  if (resolution.agent_file && adapter && adapter.runtime === 'codex' && typeof adapter.validate === 'function') {
    const result = invokeSync(adapter.validate, adapter, [resolution], 'adapter.validate');
    if (result === false || result && result.valid === false) {
      const reason = result && typeof result.reason === 'string' ? `: ${result.reason}` : '';
      refuse('UNSUPPORTED_SELECTION', `adapter validation refused the resolved selection${reason}`, { resolution });
    }
    adapterValidated = true;
  }
  let validatedResolution = resolution;
  if (resolution.agent_file) {
    const evidence = generatedAgentEvidence(resolution, adapter)
      || (typeof adapter.validateGeneratedAgent === 'function'
        ? invokeSync(adapter.validateGeneratedAgent, adapter, [resolution], 'adapter.validateGeneratedAgent')
        : null);
    if (!evidence) {
      refuse('STALE_GENERATED_AGENT', `Codex static dispatch requires ${resolution.agent_file} existence/content/fingerprint validation before launch`, { agent_file: resolution.agent_file });
    }
    if (!isObject(evidence) || evidence.valid !== true || evidence.exists !== true || evidence.content_verified !== true || evidence.policy_hash !== resolution.policy_hash || evidence.agent_file !== resolution.agent_file) {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} is missing, stale, or not bound to the active policy fingerprint`, { expected: { agent_file: resolution.agent_file, policy_hash: resolution.policy_hash }, actual: evidence });
    }
    if (typeof evidence.agent_file_digest !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.agent_file_digest)) {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} did not return a content digest`, { agent_file: resolution.agent_file });
    }
    if (typeof evidence.agent_file_content !== 'string') {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} did not return immutable launch content`, { agent_file: resolution.agent_file });
    }
    const contentDigest = crypto.createHash('sha256').update(evidence.agent_file_content).digest('hex');
    if (contentDigest !== evidence.agent_file_digest) {
      refuse('STALE_GENERATED_AGENT', `generated agent ${resolution.agent_file} content does not match its returned digest`, { agent_file: resolution.agent_file, expected: evidence.agent_file_digest, actual: contentDigest });
    }
    validatedResolution = deepFreeze(snapshot({ ...resolution, agent_file_digest: evidence.agent_file_digest }));
  }
  if (!adapterValidated && typeof adapter.validate === 'function') {
    const result = invokeSync(adapter.validate, adapter, [validatedResolution], 'adapter.validate');
    if (result === false || result && result.valid === false) {
      const reason = result && typeof result.reason === 'string' ? `: ${result.reason}` : '';
      refuse('UNSUPPORTED_SELECTION', `adapter validation refused the resolved selection${reason}`, { resolution: validatedResolution });
    }
  }
  return validatedResolution;
}

function expectedSelectionForReceipt(resolution, adapter) {
  const effective = adapter && typeof adapter.effectiveResolution === 'function'
    ? invokeSync(adapter.effectiveResolution, adapter, [resolution], 'adapter.effectiveResolution')
    : null;
  if (resolution.runtime === 'codex' && effective !== null) {
    refuse('INVALID_RESOLUTION', 'Codex receipts must use the resolver canonical concrete model without an effective-model substitution');
  }
  if (effective === null) return { canonical: resolution, applied_model: resolution.model };
  if (!isObject(effective)
      || !isObject(effective.canonical)
      || typeof effective.effective_model !== 'string'
      || effective.effective_model.trim() === '') {
    refuse('INVALID_RESOLUTION', 'adapter effective selection must contain canonical resolution and concrete model');
  }
  return { canonical: effective.canonical, applied_model: effective.effective_model };
}

function unwrapReceipt(value) {
  if (isObject(value) && isObject(value.application_receipt)) return value.application_receipt;
  if (isObject(value) && isObject(value.receipt)) return value.receipt;
  return value;
}

function observedValue(receipt, field, applied, allowUnknown, runtime) {
  if (!Object.prototype.hasOwnProperty.call(receipt, field)) {
    if (allowUnknown) return OBSERVATION_UNKNOWN;
    refuse('MISSING_RECEIPT', `application receipt is missing ${field}`, { field });
  }
  const value = receipt[field];
  if (value === OBSERVATION_UNKNOWN) {
    if (!allowUnknown) refuse('NONCOMPLIANT_RECEIPT', `${field}=unknown is not permitted when the adapter claims observation support`, { field });
    return value;
  }
  if (typeof value !== 'string' || value.trim() === '' || /[\s\u0000-\u001f\u007f]/.test(value)) {
    refuse('INVALID_RECEIPT', `${field} must be a concrete whitespace-free value or unknown`, { field });
  }
  const runtimeMatch = field === 'observed_model' && matchesModelObservation(runtime, value, applied);
  if (value !== applied && !runtimeMatch) {
    refuse('NONCOMPLIANT_RECEIPT', `${field} ${JSON.stringify(value)} contradicts applied value ${JSON.stringify(applied)}`, { field, applied, observed: value });
  }
  return value;
}

function verifyApplicationReceiptInternal(resolution, rawReceipt, options = {}) {
  const receipt = unwrapReceipt(rawReceipt);
  const expectedSelection = expectedSelectionForReceipt(resolution, options.adapter);
  const canonical = expectedSelection.canonical;
  const gsdRole = validateGsdRole(resolution);
  if (!isObject(receipt)) {
    refuse('MISSING_RECEIPT', 'launch did not return an application receipt; a successful process exit is not evidence of application');
  }
  const requiredFields = [
    'receipt_type',
    'runtime',
    'role',
    'dispatch_id',
    'launch_id',
    'requested_model',
    'requested_effort',
    'applied_model',
    'applied_effort',
    'policy_hash',
  ];
  if (gsdRole !== undefined) requiredFields.push('gsd_role', 'gsd_launch_mechanism');
  if (options.requireComplianceProof !== false) {
    requiredFields.push('compliance', 'compliance_proof');
  }
  for (const field of requiredFields) {
    if (!Object.prototype.hasOwnProperty.call(receipt, field)) {
      refuse('MISSING_RECEIPT', `application receipt is missing ${field}`, { field });
    }
  }
  nonEmpty(receipt.runtime, 'runtime');
  nonEmpty(receipt.role, 'role');
  nonEmpty(receipt.dispatch_id, 'dispatch_id');
  nonEmpty(receipt.policy_hash, 'policy_hash');
  if (receipt.runtime !== resolution.runtime) {
    refuse('NONCOMPLIANT_RECEIPT', `application receipt runtime ${JSON.stringify(receipt.runtime)} does not match ${resolution.runtime}`, { expected: resolution.runtime, actual: receipt.runtime });
  }
  if (receipt.receipt_type !== 'adr-014.application' || receipt.role !== resolution.role) {
    refuse('NONCOMPLIANT_RECEIPT', 'application receipt type or role does not match the immutable resolution', { expected: { receipt_type: 'adr-014.application', role: resolution.role }, actual: { receipt_type: receipt.receipt_type, role: receipt.role } });
  }
  if (receipt.policy_hash !== resolution.policy_hash) {
    refuse('STALE_POLICY', 'application receipt policy fingerprint does not match the resolved policy', { expected: resolution.policy_hash, actual: receipt.policy_hash });
  }
  if (receipt.dispatch_id !== resolution.dispatch_id) {
    refuse('NONCOMPLIANT_RECEIPT', 'application receipt dispatch_id does not match the boundary dispatch', { expected: resolution.dispatch_id, actual: receipt.dispatch_id });
  }
  nonEmpty(receipt.launch_id, 'launch_id');
  if (gsdRole !== undefined) {
    nonEmpty(receipt.gsd_role, 'gsd_role');
    nonEmpty(receipt.gsd_launch_mechanism, 'gsd_launch_mechanism');
    if (receipt.gsd_role !== gsdRole || receipt.gsd_launch_mechanism !== GSD_LAUNCH_MECHANISM) {
      refuse('NONCOMPLIANT_RECEIPT', 'GSD application receipt does not attest the exact typed callback role and launch mechanism', {
        expected: { gsd_role: gsdRole, gsd_launch_mechanism: GSD_LAUNCH_MECHANISM },
        actual: { gsd_role: receipt.gsd_role, gsd_launch_mechanism: receipt.gsd_launch_mechanism },
      });
    }
    if (receipt.runtime === 'claude') {
      const evidence = receipt.gsd_agent_evidence;
      if (!isObject(evidence)
          || evidence.schema !== 'shipyard.gsd-agent-application.v1'
          || evidence.runtime !== 'claude' || evidence.role !== gsdRole
          || typeof evidence.session_id !== 'string' || evidence.session_id !== receipt.session_id
          || evidence.session_start_agent_type !== gsdRole
          || evidence.transcript_agent_setting !== gsdRole
          || !Number.isSafeInteger(evidence.agent_setting_records) || evidence.agent_setting_records < 1) {
        refuse('MISSING_RECEIPT', 'Claude GSD application receipt lacks matching SessionStart and assistant transcript agent evidence');
      }
    }
  } else if (receipt.gsd_role !== undefined || receipt.gsd_launch_mechanism !== undefined
      || receipt.gsd_agent_evidence !== undefined) {
    refuse('NONCOMPLIANT_RECEIPT', 'a non-GSD launch cannot claim typed GSD callback attestation');
  }
  if (receipt.requested_model !== canonical.requested_model || receipt.requested_effort !== canonical.requested_effort) {
    refuse('NONCOMPLIANT_RECEIPT', 'application receipt requested values do not match the immutable resolution', {
      expected: { model: canonical.requested_model, effort: canonical.requested_effort },
      actual: { model: receipt.requested_model, effort: receipt.requested_effort },
    });
  }
  if (receipt.applied_model !== expectedSelection.applied_model || receipt.applied_effort !== canonical.effort) {
    refuse('NONCOMPLIANT_RECEIPT', 'application receipt applied values do not match the resolved selection', {
      expected: { model: expectedSelection.applied_model, effort: canonical.effort },
      actual: { model: receipt.applied_model, effort: receipt.applied_effort },
    });
  }
  if (resolution.agent_file) {
    if (receipt.agent_file !== resolution.agent_file) {
      refuse('NONCOMPLIANT_RECEIPT', 'application receipt agent_file does not match the resolved generated file', { expected: resolution.agent_file, actual: receipt.agent_file });
    }
  } else if (receipt.agent_file !== undefined && receipt.agent_file !== null) {
    refuse('NONCOMPLIANT_RECEIPT', 'a dynamic/Workflow launch must not claim a static agent file', { actual: receipt.agent_file });
  }
  if (receipt.backend !== undefined && receipt.backend !== resolution.backend) {
    refuse('NONCOMPLIANT_RECEIPT', 'application receipt backend does not match the resolved backend', { expected: resolution.backend, actual: receipt.backend });
  }
  if (receipt.mechanism !== undefined && receipt.mechanism !== resolution.mechanism) {
    refuse('NONCOMPLIANT_RECEIPT', 'application receipt mechanism does not match the resolved mechanism', { expected: resolution.mechanism, actual: receipt.mechanism });
  }
  for (const field of ['launch_arguments', 'logical_rung', 'rung', 'signals']) {
    if (Object.prototype.hasOwnProperty.call(receipt, field)
        && canonicalStableStringify(receipt[field]) !== canonicalStableStringify(resolution[field] === undefined ? null : resolution[field])) {
      refuse('NONCOMPLIANT_RECEIPT', `application receipt ${field} contradicts the resolution`, { field });
    }
  }
  if (options.requireComplianceProof !== false) {
    if (receipt.compliance !== 'verified' || !isObject(receipt.compliance_proof)) {
      refuse('NONCOMPLIANT_RECEIPT', 'application receipt must carry boundary compliance proof');
    }
    if (receipt.compliance_proof.status !== 'verified'
        || receipt.compliance_proof.boundary !== 'adr-014.dispatch-boundary'
        || receipt.compliance_proof.policy_hash !== receipt.policy_hash
        || receipt.compliance_proof.dispatch_id !== receipt.dispatch_id
        || receipt.compliance_proof.launch_id !== receipt.launch_id) {
      refuse('NONCOMPLIANT_RECEIPT', 'application receipt compliance proof is incomplete or contradictory');
    }
  }
  if (resolution.agent_file) {
    if (typeof resolution.agent_file_digest !== 'string' || receipt.agent_file_digest !== resolution.agent_file_digest) {
      refuse('NONCOMPLIANT_RECEIPT', 'static Codex receipt must carry the validated generated-agent digest', { expected: resolution.agent_file_digest, actual: receipt.agent_file_digest });
    }
  }

  const adapter = options.adapter || null;
  const observationCapabilities = isObject(options.observationCapabilities)
    ? {
      model: options.observationCapabilities.model === true,
      effort: options.observationCapabilities.effort === true,
    }
    : typeof options.allowUnknown === 'boolean'
      ? { model: options.allowUnknown, effort: options.allowUnknown }
      : adapterObservationCapabilities(adapter);
  const observedModel = observedValue(receipt, 'observed_model', receipt.applied_model, observationCapabilities.model, resolution.runtime);
  const observedEffort = observedValue(receipt, 'observed_effort', receipt.applied_effort, observationCapabilities.effort, resolution.runtime);
  const normalized = {
    ...snapshot(receipt),
    observed_model: observedModel,
    observed_effort: observedEffort,
  };
  return deepFreeze(normalized);
}

function withoutBoundaryClaims(evidence) {
  const {
    compliance: ignoredCompliance,
    compliance_proof: ignoredProof,
    observation_unavailable: ignoredObservationCapability,
    ...applicationEvidence
  } = evidence;
  return applicationEvidence;
}

function finalizeApplicationReceipt(resolution, evidence, adapter, observationCapabilities) {
  const finalized = {
    ...withoutBoundaryClaims(evidence),
    compliance: 'verified',
    compliance_proof: {
      status: 'verified',
      boundary: 'adr-014.dispatch-boundary',
      policy_hash: resolution.policy_hash,
      dispatch_id: resolution.dispatch_id,
      launch_id: evidence.launch_id,
    },
  };
  return verifyApplicationReceiptInternal(resolution, finalized, { adapter, observationCapabilities });
}

function recorderFor(options, adapter) {
  if (typeof options.recorder === 'function') {
    IN_PROCESS_RECORDERS.add(options.recorder);
    return options.recorder;
  }
  if (options.recorder && typeof options.recorder.record === 'function') {
    if (!DURABLE_RECORDERS.has(options.recorder)) IN_PROCESS_RECORDERS.add(options.recorder);
    return options.recorder;
  }
  // An adapter's record hook is runtime telemetry, not a boundary-owned
  // receipt store. Requiring options.recorder keeps later repair proof tied to
  // the explicit in-process contract or the branded durable recorder.
  return null;
}

function recorderRecord(recorder, recordInput, claimAuthority) {
  const target = typeof recorder === 'function'
    ? { fn: recorder, receiver: null, name: 'dispatch recorder' }
    : recorderMethod(recorder, ['record']);
  if (!target) refuse('RECORD_UNAVAILABLE', 'durable dispatch recorder has no record method');
  const args = DURABLE_RECORDERS.has(recorder)
    ? [recordInput, RECORDER_AUTHORITY, claimAuthority]
    : [recordInput];
  return invokeSync(target.fn, target.receiver, args, target.name);
}

function recorderFinalize(recorder, recordInput) {
  const target = recorderMethod(recorder, ['finalize', 'finalizeRecord']);
  if (!target) return;
  const args = DURABLE_RECORDERS.has(recorder)
    ? [recordInput, RECORDER_AUTHORITY]
    : [recordInput];
  const result = invokeSync(target.fn, target.receiver, args, 'dispatch record finalization');
  if (!affirmative(result, 'finalized')) {
    refuse('RECORD_FAILED', 'durable dispatch record could not be finalized after acknowledgement', { dispatch_id: recordInput.dispatch_id });
  }
}

function recorderAbortProvisional(recorder, recordInput) {
  const target = recorderMethod(recorder, ['abortProvisional']);
  if (!target) return false;
  const args = DURABLE_RECORDERS.has(recorder)
    ? [recordInput, RECORDER_AUTHORITY] : [recordInput];
  const result = invokeSync(target.fn, target.receiver, args, 'provisional record abort');
  return affirmative(result, 'aborted');
}

function recorderReserve(recorder, dispatchId, reservation) {
  const target = recorderMethod(recorder, ['reserve', 'reserveDispatch']);
  if (target) {
    let result;
    try {
      const args = DURABLE_RECORDERS.has(recorder)
        ? [dispatchId, reservation, RECORDER_AUTHORITY] : [dispatchId, reservation];
      result = invokeSync(target.fn, target.receiver, args, 'dispatch reservation');
    } catch (error) {
      if (error && (error.code === 'DUPLICATE_DISPATCH_ID' || error.code === 'EEXIST')) {
        refuse('DUPLICATE_DISPATCH_ID', 'dispatch id was already durably reserved; replay cannot launch', { dispatch_id: dispatchId });
      }
      throw error;
    }
    if (!affirmative(result, 'reserved')) {
      refuse('DUPLICATE_DISPATCH_ID', 'durable recorder refused the dispatch id; replay cannot launch', { dispatch_id: dispatchId });
    }
    return;
  }
  const state = sharedRecorderState(recorder);
  if (!state) refuse('RECORD_UNAVAILABLE', 'dispatch recorder cannot provide durable identity reservation');
  if (state.reserved.has(dispatchId) || state.records.has(dispatchId)) {
    refuse('DUPLICATE_DISPATCH_ID', 'dispatch id was already reserved or recorded; replay cannot launch', { dispatch_id: dispatchId });
  }
  state.reserved.add(dispatchId);
}

function recorderRecordRemember(recorder, recordInput) {
  const state = sharedRecorderState(recorder);
  if (!state || !recordInput || typeof recordInput.dispatch_id !== 'string') return;
  state.records.set(recordInput.dispatch_id, recordInput);
  const receipt = recordInput.receipt;
  if (isObject(receipt) && typeof receipt.runtime === 'string' && typeof receipt.role === 'string') {
    state.latest.set(`${receipt.runtime}:${receipt.role}`, recordInput);
  }
}

function recorderClaim(recorder, dispatchId, consumerId) {
  const target = recorderMethod(recorder, ['claim', 'claimReceipt', 'reserveReceipt']);
  if (target) {
    let result;
    try {
      result = invokeSync(target.fn, target.receiver, [dispatchId, consumerId], 'receipt claim');
    } catch (error) {
      if (error && (error.code === 'DUPLICATE_DISPATCH_ID' || error.code === 'EEXIST')) {
        refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already claimed by another repair dispatch', { dispatch_id: dispatchId });
      }
      throw error;
    }
    if (!affirmative(result, 'claimed')) {
      refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already claimed by another repair dispatch', { dispatch_id: dispatchId });
    }
    return isObject(result) ? result : { claimed: true, dispatch_id: dispatchId, consumer_id: consumerId };
  }
  const state = sharedRecorderState(recorder);
  if (!state) return false;
  const current = state.claims.get(dispatchId);
  if (current && current !== consumerId) {
    refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already claimed by another repair dispatch', { dispatch_id: dispatchId });
  }
  if (current === consumerId) return { claimed: true, dispatch_id: dispatchId, consumer_id: consumerId };
  state.claims.set(dispatchId, consumerId);
  return { claimed: true, dispatch_id: dispatchId, consumer_id: consumerId };
}

function recorderRenew(recorder, dispatchId, consumerId, claimAuthority) {
  const target = recorderMethod(recorder, ['renewClaim', 'renew', 'heartbeat']);
  if (target) {
    const result = invokeSync(target.fn, target.receiver, [dispatchId, consumerId, claimAuthority], 'receipt claim renewal');
    return result === undefined || affirmative(result, 'renewed');
  }
  const state = sharedRecorderState(recorder);
  if (!state) return true;
  return state.claims.get(dispatchId) === consumerId;
}

function startClaimLease(recorder, dispatchId, consumerId, claimAuthority) {
  let failure = null;
  const timer = setInterval(() => {
    try {
      if (!recorderRenew(recorder, dispatchId, consumerId, claimAuthority)) {
        failure = boundaryError('RECORD_FAILED', 'durable receipt claim lease was lost before launch finalization', { dispatch_id: dispatchId });
      }
    } catch (error) {
      failure = error;
    }
  }, CLAIM_HEARTBEAT_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    assertHealthy() {
      if (failure) throw failure;
    },
    stop() {
      clearInterval(timer);
    },
  };
}

function recorderRelease(recorder, dispatchId, consumerId, claimAuthority) {
  const target = recorderMethod(recorder, ['release', 'releaseReceipt', 'releaseClaim']);
  if (target) {
    const result = invokeSync(target.fn, target.receiver, [dispatchId, consumerId, claimAuthority], 'receipt claim release');
    if (result !== undefined && !affirmative(result, 'released')) {
      refuse('RECORD_FAILED', 'durable receipt claim could not be released', { dispatch_id: dispatchId });
    }
    return;
  }
  const state = sharedRecorderState(recorder);
  if (state && state.claims.get(dispatchId) === consumerId) state.claims.delete(dispatchId);
}

function recorderStoredRecord(recorder, dispatchId) {
  if (DURABLE_RECORDERS.has(recorder)) {
    // A branded recorder must prove the on-disk envelope. Never fall back to
    // its readable legacy accessor here: that accessor exists for recovery and
    // diagnostics, not for repair authorization across a process boundary.
    const verified = recorderMethod(recorder, ['getVerifiedRecord']);
    if (!verified) return null;
    const result = invokeSync(verified.fn, verified.receiver, [dispatchId], verified.name);
    return result || null;
  }
  return null;
}

function recorderConsume(recorder, dispatchId, consumerId, claimAuthority) {
  const target = recorderMethod(recorder, ['consume', 'consumeReceipt']);
  if (target) {
    let result;
    try {
      result = invokeSync(target.fn, target.receiver, consumerId === undefined
        ? [dispatchId]
        : [dispatchId, consumerId, claimAuthority], 'receipt consumption');
    } catch (error) {
      if (error && (error.code === 'DUPLICATE_DISPATCH_ID' || error.code === 'EEXIST')) {
        refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already consumed by another repair dispatch', { dispatch_id: dispatchId });
      }
      throw error;
    }
    if (!affirmative(result, 'consumed')) {
      refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already consumed by another repair dispatch', { dispatch_id: dispatchId });
    }
    return;
  }
  const state = sharedRecorderState(recorder);
  if (!state) refuse('UNVERIFIED_RECEIPT', 'receipt consumption is not durable for this recorder', { dispatch_id: dispatchId });
  if (state.consumed.has(dispatchId)) {
    refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already consumed by another repair dispatch', { dispatch_id: dispatchId });
  }
  if (consumerId !== undefined) {
    const current = state.claims.get(dispatchId);
    if (current !== undefined && current !== consumerId) {
      refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already claimed by another repair dispatch', { dispatch_id: dispatchId });
    }
    state.claims.delete(dispatchId);
  }
  state.consumed.add(dispatchId);
}

function recorderIsConsumed(recorder, dispatchId) {
  const target = recorderMethod(recorder, ['isConsumed', 'isReceiptConsumed']);
  if (target) {
    return affirmative(invokeSync(target.fn, target.receiver, [dispatchId], 'receipt consumption lookup'), 'consumed');
  }
  const state = sharedRecorderState(recorder);
  return Boolean(state && state.consumed.has(dispatchId));
}

function receiptFromStoredRecord(value) {
  if (isObject(value) && isObject(value.receipt)) return value.receipt;
  if (isObject(value) && isObject(value.application_receipt)) return value.application_receipt;
  return null;
}

function createDispatchBoundary(options = {}) {
  if (!isObject(options)) refuse('INVALID_INPUT', 'boundary options must be an object');
  const policy = options.policy || defaultPolicy;
  if (policy !== defaultPolicy) {
    refuse('NONCANONICAL_POLICY', 'dispatch is bound to the canonical ADR-014 policy; custom policy injection is not permitted');
  }
  if (!policy || typeof policy.resolveDispatch !== 'function' || typeof policy.validateResolution !== 'function') {
    refuse('INVALID_INPUT', 'boundary policy must expose resolveDispatch and validateResolution');
  }
  const adapters = options.adapters || {};
  const capacity = options.capacity === undefined
    ? Object.values(adapters).find((adapter) => adapter && adapter.capacity)?.capacity
    : options.capacity;
  if (capacity !== undefined && capacity !== null
      && (typeof capacity.acquire !== 'function' || typeof capacity.release !== 'function')) {
    refuse('INVALID_CAPACITY', 'dispatch capacity must expose synchronous acquire and release methods');
  }
  const requireGsdRole = options.requireGsdRole === true;
  const recoverReserved = options.recoverReserved === true;
  const adapterHandoff = Object.values(adapters).find((adapter) => adapter && adapter.handoff)?.handoff;
  const handoffInput = options.handoff
    || options.sessionHandoff
    || options.session
    || options.ownerCapability
    || options.owner
    || adapterHandoff
    || currentSessionHandoff();
  const handoffCapability = handoffInput === undefined ? null : capabilityForBoundary(handoffInput);
  const handoffController = handoffCapability && handoffCapability.controller;
  if (handoffCapability && (!isOwnerCapability(handoffCapability)
      || !handoffController
      || typeof handoffController.reserveLaunch !== 'function'
      || typeof handoffController.markLaunchStarted !== 'function'
      || typeof handoffController.completeLaunch !== 'function')) {
    refuse('INVALID_HANDOFF', 'dispatch boundary requires a complete host-held session handoff controller');
  }
  let unboundHandoff;
  function guardUnboundDispatch(context, ticket) {
    if (handoffCapability) return;
    if (!unboundHandoff) {
      try {
        unboundHandoff = createSessionHandoff({ cwd: options.cwd || process.cwd() });
      } catch (error) {
        if (error && error.code === 'UNRESOLVED_REPOSITORY') return;
        throw error;
      }
    }
    unboundHandoff.guardUnbound({
      ...(context && context.phase !== undefined ? { phase: context.phase } : {}),
      ...(ticket !== undefined && !(isObject(context) && context.subject_kind === 'round')
        ? { tickets: [ticket] } : {}),
    });
  }
  const trustedReceipts = new Map();
  const trustedResolutions = new Map();
  const consumedReceiptIds = new Set();
  const reservedDispatchIds = new Set();
  const releasedCapacityLeases = new Set();

  function stableReceipt(receipt) {
    return canonicalStableStringify(receipt);
  }

  function priorReceiptFor(input) {
    const signals = input && input.signals;
    if (signals && Object.prototype.hasOwnProperty.call(signals, 'priorApplied')) return signals.priorApplied;
    if (input && Object.prototype.hasOwnProperty.call(input, 'priorApplied')) return input.priorApplied;
    if (input && Object.prototype.hasOwnProperty.call(input, 'priorReceipt')) return input.priorReceipt;
    return undefined;
  }

  function repairPrerequisiteFor(input) {
    const runtime = input && typeof input.runtime === 'string' ? input.runtime.trim() : input && input.runtime;
    const role = input && typeof input.role === 'string' ? input.role.trim() : input && input.role;
    const signals = input && input.signals;
    const state = signals && signals.signatureState;
    const prerequisites = canonicalPolicy.RUNTIME_REPAIR_PREREQUISITES[runtime];
    return prerequisites && prerequisites[role]
      && prerequisites[role][state]
      ? { runtime, role, signatureState: state, ...prerequisites[role][state] }
      : null;
  }

  function recordReceipt(value) {
    return receiptFromStoredRecord(value);
  }

  function trustedRecordFor(recorder, dispatchId) {
    if (IN_PROCESS_RECORDERS.has(recorder)) {
      const memoryReceiptEntry = trustedReceipts.get(dispatchId);
      const memoryResolutionEntry = trustedResolutions.get(dispatchId);
      // A receipt registered by this boundary is trusted in-process only for
      // the exact explicitly injected recorder; a second recorder cannot
      // borrow the proof.
      const memoryReceipt = memoryReceiptEntry && memoryReceiptEntry.recorder === recorder
        ? memoryReceiptEntry.value
        : null;
      const memoryResolution = memoryResolutionEntry && memoryResolutionEntry.recorder === recorder
        ? memoryResolutionEntry.value
        : null;
      const memoryTicket = memoryResolutionEntry && memoryResolutionEntry.recorder === recorder
        ? memoryResolutionEntry.ticket
        : undefined;
      if (memoryReceipt
          && memoryReceipt.dispatch_id === dispatchId
          && memoryResolution
          && memoryResolution.dispatch_id === dispatchId) {
        return {
          record: {
            dispatch_id: dispatchId,
            ...(memoryTicket !== undefined ? { ticket: memoryTicket } : {}),
            receipt: memoryReceipt,
            resolution: memoryResolution,
          },
          receipt: memoryReceipt,
          resolution: memoryResolution,
        };
      }
    }
    // Arbitrary recorder objects are telemetry sinks, not trust roots. Only a
    // recorder branded by this module can authenticate durable boundary state
    // across calls or process restarts.
    if (!DURABLE_RECORDERS.has(recorder)) return null;
    const stored = recorderStoredRecord(recorder, dispatchId);
    const receipt = recordReceipt(stored);
    const resolution = stored && isObject(stored.resolution)
      ? stored.resolution
      : null;
    if (!stored
        || stored.dispatch_id !== dispatchId
        || !receipt
        || receipt.dispatch_id !== dispatchId
        || !resolution
        || resolution.dispatch_id !== dispatchId) return null;
    try {
      // This resolution was accepted only through the durable recorder.  Its
      // embedded predecessor is therefore a stored copy of already-verified
      // evidence, not a caller-provided object.
      if (isObject(resolution.signals) && isObject(resolution.signals.priorApplied)) {
        markBoundaryVerifiedReceipt(resolution.signals.priorApplied);
      }
      canonicalValidateResolution(resolution, { requireDispatchId: true });
      const verified = verifyApplicationReceiptInternal(resolution, receipt, {
        requireComplianceProof: true,
        // These flags mean "unknown allowed", and come only from the original
        // boundary-owned record, never from the caller's receipt or context.
        observationCapabilities: isObject(stored.observation_unavailable)
          ? stored.observation_unavailable
          : { model: false, effort: false },
      });
      if (stableReceipt(verified) !== stableReceipt(receipt)) return null;
      return { record: stored, receipt: verified, resolution };
    } catch (_) {
      return null;
    }
  }

  function verifyPriorReceipt(input, recorder, ticket) {
    const prerequisite = repairPrerequisiteFor(input);
    if (!prerequisite) return null;
    const raw = priorReceiptFor(input);
    if (!isObject(raw)) {
      refuse(
        'MISSING_RECEIPT',
        `${prerequisite.role} ${prerequisite.signatureState} escalation requires the immediately preceding compliant applied receipt`,
        prerequisite,
      );
    }
    const previousDispatchId = input.previous_dispatch_id;
    if (typeof previousDispatchId !== 'string' || previousDispatchId.trim() === '') {
      refuse('MISSING_RECEIPT', `${prerequisite.role} ${prerequisite.signatureState} escalation must identify its immediately preceding dispatch_id`, prerequisite);
    }
    const trusted = trustedRecordFor(recorder, previousDispatchId);
    const receipt = receiptFromStoredRecord(raw) || raw;
    if (!trusted || !isObject(receipt) || stableReceipt(receipt) !== stableReceipt(trusted.receipt)) {
      refuse('UNVERIFIED_RECEIPT', `${prerequisite.role} ${prerequisite.signatureState} escalation requires the receipt returned by the durable dispatch boundary`, { dispatch_id: previousDispatchId });
    }
    const predecessorTicket = trusted.record && trusted.record.ticket;
    // Cross-process repair authority is always ticket-bound. The small
    // in-process recorder contract remains compatible with its historical
    // ticket-less fixtures; it is not a durable trust root and cannot survive
    // or authorize a repair across a process boundary.
    const requiresTicketBinding = DURABLE_RECORDERS.has(recorder);
    if (requiresTicketBinding && ticket === undefined) {
      refuse(
        'INVALID_INPUT',
        'repair dispatch requires a ticket in its launch context before a predecessor receipt can be consumed',
        { dispatch_id: previousDispatchId },
      );
    }
    if (requiresTicketBinding && predecessorTicket === undefined) {
      refuse(
        'NONCOMPLIANT_RECEIPT',
        'the preceding receipt is not bound to a ticket and cannot authorize a repair dispatch',
        { expected_ticket: ticket, actual_ticket: null, dispatch_id: previousDispatchId },
      );
    }
    if (predecessorTicket !== ticket) {
      refuse(
        'NONCOMPLIANT_RECEIPT',
        'the preceding receipt ticket does not match the repair dispatch ticket',
        { expected_ticket: ticket || null, actual_ticket: predecessorTicket || null, dispatch_id: previousDispatchId },
      );
    }
    const runtime = String(input.runtime || '').trim();
    const expectedModel = prerequisite.model;
    if (trusted.receipt.runtime !== runtime || trusted.receipt.role !== prerequisite.role) {
      refuse('NONCOMPLIANT_RECEIPT', 'the preceding receipt runtime or role does not match the repair dispatch', { expected: { runtime, role: prerequisite.role }, actual: { runtime: trusted.receipt.runtime, role: trusted.receipt.role } });
    }
    if (trusted.receipt.applied_model !== expectedModel || trusted.receipt.applied_effort !== prerequisite.effort
        || trusted.receipt.requested_model !== expectedModel || trusted.receipt.requested_effort !== prerequisite.effort) {
      refuse(
        'NONCOMPLIANT_RECEIPT',
        `${prerequisite.role} ${prerequisite.signatureState} requires a preceding ${prerequisite.model}/${prerequisite.effort} receipt on ${runtime}`,
        { expected: { model: expectedModel, effort: prerequisite.effort }, actual: { model: trusted.receipt.applied_model, effort: trusted.receipt.applied_effort } },
      );
    }
    if (consumedReceiptIds.has(previousDispatchId)) {
      refuse('UNVERIFIED_RECEIPT', 'the preceding receipt was already consumed by another repair dispatch', { dispatch_id: previousDispatchId });
    }
    return {
      dispatch_id: previousDispatchId,
      model: trusted.receipt.applied_model,
      effort: trusted.receipt.applied_effort,
      receipt: trusted.receipt,
      resolution: trusted.resolution,
    };
  }

  function registerReceipt(receipt, resolution, recorder, recordInput) {
    const stored = deepFreeze(snapshot(receipt));
    const prior = trustedReceipts.get(stored.dispatch_id);
    if (prior) {
      refuse('DUPLICATE_DISPATCH_ID', 'dispatch id was already registered; replay cannot be recorded twice', { dispatch_id: stored.dispatch_id });
    }
    trustedReceipts.set(stored.dispatch_id, { recorder, value: stored });
    trustedResolutions.set(stored.dispatch_id, {
      recorder,
      value: deepFreeze(snapshot(resolution)),
      ...(recordInput && recordInput.ticket !== undefined ? { ticket: recordInput.ticket } : {}),
    });
    recorderRecordRemember(recorder, recordInput);
    return stored;
  }

  function reserveDispatchId(dispatchId, recorder, resolution, epic) {
    if (recoverReserved) {
      // @security: recovery never mints an id; it may only finish a durable reservation nobody recorded.
      if (!DURABLE_RECORDERS.has(recorder) || typeof recorder.getReservation !== 'function') {
        refuse('RECOVERY_NO_RESERVATION', 'recovery requires the durable dispatch recorder', { dispatch_id: dispatchId });
      }
      const reservation = recorder.getReservation(dispatchId);
      if (!reservation) refuse('RECOVERY_NO_RESERVATION', 'dispatch id has no durable reservation to recover', { dispatch_id: dispatchId });
      if (epic || reservation.epic) refuse('RECONCILE_REQUIRED', 'an epic native reservation cannot be relaunched');
      if (reservation.recorded || reservedDispatchIds.has(dispatchId) || trustedReceipts.has(dispatchId)) {
        refuse('RECOVERY_ALREADY_RECORDED', 'dispatch id already has a durable record; recovery cannot record twice', { dispatch_id: dispatchId });
      }
      reservedDispatchIds.add(dispatchId);
      return;
    }
    if (reservedDispatchIds.has(dispatchId) || trustedReceipts.has(dispatchId)) {
      refuse('DUPLICATE_DISPATCH_ID', 'dispatch id was already reserved or recorded; replay cannot launch', { dispatch_id: dispatchId });
    }
    recorderReserve(recorder, dispatchId, {
      dispatch_id: dispatchId,
      runtime: resolution.runtime,
      role: resolution.role,
      policy_hash: resolution.policy_hash,
      ...(epic ? { epic } : {}),
    });
    reservedDispatchIds.add(dispatchId);
  }

  function consumePriorReceipt(prior, recorder, consumerId, claimAuthority) {
    if (!prior) return;
    recorderConsume(recorder, prior.dispatch_id, consumerId, claimAuthority);
    consumedReceiptIds.add(prior.dispatch_id);
  }

  function inputWithoutReceipt(input) {
    const safe = { ...input };
    if (safe.signals && typeof safe.signals === 'object' && !Array.isArray(safe.signals)) {
      safe.signals = { ...safe.signals };
      delete safe.signals.priorApplied;
    }
    delete safe.priorApplied;
    delete safe.priorReceipt;
    return safe;
  }

  function resolve(input, recorder, ticket) {
    if (!isObject(input)) refuse('INVALID_INPUT', 'dispatch input must be an object');
    const withId = Object.prototype.hasOwnProperty.call(input, 'dispatch_id')
      || Object.prototype.hasOwnProperty.call(input, 'dispatchId')
      ? input
      : { ...input, dispatch_id: newDispatchId() };
    const prior = verifyPriorReceipt(withId, recorder, ticket);
    const canonicalInput = inputWithoutReceipt(withId);
    if (prior) {
      markBoundaryVerifiedReceipt(prior.receipt);
      canonicalInput.signals = {
        ...(canonicalInput.signals || {}),
        priorApplied: prior.receipt,
      };
    }
    const resolved = canonicalResolveDispatch(canonicalInput);
    const gsdRole = gsdRoleFromInput(withId, resolved);
    if (requireGsdRole && GSD_TYPED_ROLES[resolved.role] && gsdRole === undefined) {
      refuse('INVALID_INPUT', `GSD typed role is required for boundary role ${resolved.role}`);
    }
    // Task level is a policy decision used by the legacy telemetry readers,
    // not a runtime-selected model value. Keep it boundary-owned alongside the
    // canonical resolution so reconciliation cannot accept a caller's claim.
    const task_level = resolveTaskLevel(resolved.role, resolved.signals);
    const output = snapshot(prior ? {
      ...resolved,
      task_level,
      ...(gsdRole !== undefined ? { gsd_role: gsdRole } : {}),
      prior_applied: {
      dispatch_id: prior.dispatch_id,
      model: prior.model,
      effort: prior.effort,
      }
    } : {
      ...resolved,
      task_level,
      ...(gsdRole !== undefined ? { gsd_role: gsdRole } : {}),
    });
    // snapshot() deliberately severs every other caller reference. Rebrand
    // this one cloned predecessor only because `prior` was re-read from the
    // durable recorder immediately above.
    if (prior && isObject(output.signals) && isObject(output.signals.priorApplied)) {
      markBoundaryVerifiedReceipt(output.signals.priorApplied);
    }
    return deepFreeze(output);
  }

  function resolveWithCapability(input, recorder, ticket, adapter, context) {
    const candidate = resolve(input, recorder, ticket);
    if (!adapter || typeof adapter.capabilitySnapshot !== 'function'
        || !modelCapability.isModelAxisEscalation(candidate)) return candidate;
    let rawSnapshot;
    try {
      rawSnapshot = invokeSync(adapter.capabilitySnapshot, adapter, [candidate, context || {}], 'adapter.capabilitySnapshot');
    } catch (error) {
      rawSnapshot = { schema_version: 'unknown', runtime: candidate.runtime, reason: error.message };
    }
    const assessment = modelCapability.evaluate(rawSnapshot, candidate);
    if (assessment.state === 'supported') {
      const output = snapshot({
        ...candidate,
        capability: { state: assessment.state, reason: assessment.reason, snapshot: assessment.snapshot },
      });
      if (output.signals && output.signals.priorApplied) markBoundaryVerifiedReceipt(output.signals.priorApplied);
      return deepFreeze(output);
    }
    const prior = candidate.signals && candidate.signals.priorApplied;
    const fallback = modelCapability.previousRung(candidate);
    if (!fallback) {
      refuse('UNSUPPORTED_SELECTION', `no bounded fallback exists for ${candidate.runtime}/${candidate.role}/${candidate.rung}`, { capability: assessment });
    }
    const fallbackResolution = resolve(modelCapability.fallbackInput(input, candidate), recorder, ticket);
    const output = snapshot({
      ...fallbackResolution,
      capability: {
        state: assessment.state,
        reason: assessment.reason,
        requested: { model: candidate.model, effort: candidate.effort, rung: candidate.rung },
        fallback: { model: fallbackResolution.model, effort: fallbackResolution.effort, rung: fallbackResolution.rung },
        ...(prior ? { predecessor_dispatch_id: prior.dispatch_id || null } : {}),
      },
    });
    if (output.signals && output.signals.priorApplied) markBoundaryVerifiedReceipt(output.signals.priorApplied);
    return deepFreeze(output);
  }

  function capacityAgentId(context, resolution) {
    const source = context && typeof context === 'object' ? context : {};
    for (const value of [source.agent_id, source.agentId, source.agent]) {
      if (typeof value === 'string' && value.trim()) return value;
    }
    return resolution.dispatch_id;
  }

  function acquireCapacity(resolution, context) {
    if (!capacity) return null;
    const result = invokeSync(capacity.acquire, capacity, [{
      agent_id: capacityAgentId(context, resolution),
      role: resolution.role,
      ...(context && (context.parent_capacity_lease_id || context.parentCapacityLeaseId)
        ? { parent_lease_id: context.parent_capacity_lease_id || context.parentCapacityLeaseId }
        : {}),
    }], 'capacity admission');
    if (!result || result.admitted !== true) {
      refuse('CAPACITY_FULL', `dispatch capacity refused ${resolution.runtime}/${resolution.role}`, {
        capacity: result || null,
      });
    }
    if (typeof result.lease_id !== 'string' || !result.lease_id.trim()) {
      refuse('INVALID_CAPACITY', 'capacity admission did not return a lease identity', { capacity: result });
    }
    return result;
  }

  function releaseCapacity(lease, strict = false) {
    if (!capacity || !lease || releasedCapacityLeases.has(lease.lease_id)) return;
    const result = invokeSync(capacity.release, capacity, [lease.lease_id], 'capacity lease release');
    if (result !== undefined && (!result || result.released !== true)) {
      if (strict) refuse('CAPACITY_RELEASE_FAILED', 'capacity lease could not be released', { lease_id: lease.lease_id, result });
      return;
    }
    releasedCapacityLeases.add(lease.lease_id);
  }

  function releaseCapacityBestEffort(lease) {
    try { releaseCapacity(lease); } catch (_) { /* TTL/recovery remains the backstop */ }
  }

  function startCapacityHeartbeat(lease) {
    if (!capacity || !lease || typeof capacity.heartbeat !== 'function') return null;
    let failure = null;
    const intervalMs = Number.isFinite(capacity.heartbeat_interval_ms)
      && capacity.heartbeat_interval_ms > 0 ? capacity.heartbeat_interval_ms : 60_000;
    const timer = setInterval(() => {
      try {
        const result = invokeSync(capacity.heartbeat, capacity, [lease.lease_id], 'capacity lease heartbeat');
        if (result && result.renewed !== true) failure = boundaryError(
          'CAPACITY_LEASE_LOST', 'capacity lease heartbeat was not renewed', { lease_id: lease.lease_id, result }
        );
      } catch (error) {
        failure = error;
      }
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return {
      assertHealthy() {
        if (failure) throw failure;
      },
      stop() { clearInterval(timer); },
    };
  }

  function validate(resolution, validateOptions = {}) {
    const adapter = validateOptions.adapter || adapterFor(validateOptions.adapters || adapters, resolution && resolution.runtime);
    validateWithAdapter(resolution, adapter);
    return true;
  }

  function receipt(resolution, rawReceipt, receiptOptions) {
    if (receiptOptions !== undefined) {
      refuse('UNSUPPORTED_SELECTION', 'receipt verification options are boundary-owned; pass only the resolution and application receipt');
    }
    const adapter = adapterFor(adapters, resolution && resolution.runtime);
    const validatedResolution = validateWithAdapter(resolution, adapter);
    const observationCapabilities = adapterObservationCapabilities(adapter);
    const evidence = verifyApplicationReceiptInternal(validatedResolution, rawReceipt, {
      adapter,
      observationCapabilities,
      requireComplianceProof: false,
    });
    // This helper is deliberately an evidence parser, not a trust mint.  Only
    // dispatch() can add the boundary proof and put the receipt in durable
    // storage; callers cannot turn a self-asserted proof into repair authority.
    return deepFreeze(snapshot(withoutBoundaryClaims(evidence)));
  }

  // Reconciliation consumes authenticated storage, never caller-supplied proof.
  function reconcile(dispatchId, context = {}) {
    if (!options.recorder) {
      refuse('RECORD_UNAVAILABLE', 'reconcile requires an explicitly configured durable dispatch recorder');
    }
    const ticket = ticketFromContext(context);
    if (ticket === undefined) {
      refuse('INVALID_INPUT', 'reconcile requires the ticket from the boundary launch context');
    }
    nonEmpty(dispatchId, 'dispatch_id');
    if (consumedReceiptIds.has(dispatchId) || recorderIsConsumed(options.recorder, dispatchId)) {
      refuse('UNVERIFIED_RECEIPT', 'dispatch receipt was already consumed by another repair dispatch', { dispatch_id: dispatchId });
    }
    const trusted = trustedRecordFor(options.recorder, dispatchId);
    if (!trusted) refuse('UNVERIFIED_RECEIPT', 'dispatch has no current compliant applied receipt', { dispatch_id: dispatchId });
    const subjectKind = subjectKindFromContext(context, trusted.record && trusted.record.role, ticket);
    const recordedSubjectKind = trusted.record && trusted.record.subject_kind || 'ticket';
    if (recordedSubjectKind !== subjectKind) {
      refuse('NONCOMPLIANT_RECEIPT', 'dispatch receipt subject kind does not match the reconciliation subject', {
        expected_subject_kind: subjectKind,
        actual_subject_kind: recordedSubjectKind,
        dispatch_id: dispatchId,
      });
    }
    if (!trusted.record || trusted.record.ticket !== ticket) {
      refuse(
        'NONCOMPLIANT_RECEIPT',
        'dispatch receipt ticket does not match the reconciliation ticket',
        { expected_ticket: ticket, actual_ticket: trusted.record && trusted.record.ticket || null, dispatch_id: dispatchId },
      );
    }
    const { resolution, receipt: applied } = trusted;
    return deepFreeze(snapshot({
      dispatch_id: dispatchId,
      ticket,
      subject_kind: subjectKind,
      policy_version: resolution.policy_version,
      policy_hash: resolution.policy_hash,
      role: resolution.role,
      task_level: resolution.task_level,
      logical_rung: resolution.logical_rung,
      rung: resolution.rung,
      signals: resolution.signals,
      signals_fired: resolution.signals_fired,
      ...(resolution.prior_applied ? { prior_applied: resolution.prior_applied } : {}),
      route: resolution.route,
      runtime: resolution.runtime,
      backend: resolution.backend,
      mechanism: resolution.mechanism,
      launch_id: applied.launch_id,
      agent_file: resolution.agent_file,
      launch_arguments: resolution.launch_arguments || null,
      requested_model: resolution.requested_model,
      requested_effort: resolution.requested_effort,
      applied_model: applied.applied_model,
      applied_effort: applied.applied_effort,
      observed_model: applied.observed_model,
      observed_effort: applied.observed_effort,
      ...(trusted.record && trusted.record.session_handoff
        ? { session_handoff: trusted.record.session_handoff }
        : {}),
      application_receipt: applied,
    }));
  }

  function dispatch(input, context = {}) {
    if (!isObject(input)) refuse('INVALID_INPUT', 'dispatch input must be an object');
    for (const source of [context, context && context.launch_arguments, context && context.selection, context && context.session]) {
      if (!isObject(source)) continue;
      for (const field of ['handoff', 'sessionHandoff', 'session_handoff', 'owner', 'ownerCapability', 'owner_capability', 'session_token']) {
        if (Object.prototype.hasOwnProperty.call(source, field)) {
          refuse('INVALID_HANDOFF', `serialized launch context cannot carry ${field}; the host closure owns session authority`);
        }
      }
    }
    const ticket = ticketFromContext(context);
    const subjectKind = subjectKindFromContext(context, input.role, ticket);
    const nativeRoleName = typeof input.role === 'string' ? input.role.trim() : input.role;
    const nativeSubject = nativeRole(nativeRoleName) && !(nativeRoleName === 'arch-review' && subjectKind !== 'ticket') ? {
      role: nativeRoleName, runtime: input.runtime, ticket, phase: context.phase,
      worktree: context.worktreePath || context.worktree || options.cwd || process.cwd(),
      graphDir: options.graphDir,
    } : null;
    const scoped = epicLaunch.getStore();
    const epic = nativeSubject ? isEpicAdmission(scoped) ? scoped : consumeEpicAdmission(nativeSubject) : null;
    if (epic) input = { ...input, dispatch_id: epic.dispatchId };
    guardUnboundDispatch(context, ticket);
    const runtime = typeof input.runtime === 'string' ? input.runtime.trim() : input.runtime;
    const adapter = adapterFor(adapters, runtime);
    const record = recorderFor(options, adapter);
    const resolution = resolveWithCapability(input, record, ticket, adapter, context);
    if (!record) {
      refuse('RECORD_UNAVAILABLE', 'durable dispatch recording is mandatory; refusing to launch without a recorder');
    }
    const stages = [
      { stage: 'resolve', status: 'passed', policy_version: resolution.policy_version, policy_hash: resolution.policy_hash },
    ];
    const validatedResolution = validateWithAdapter(resolution, adapter);
    stages.push({ stage: 'validate', status: 'passed' });
    const fn = validatedResolution.agent_file
      ? typeof adapter.launchStatic === 'function'
        ? adapter.launchStatic
        : null
      : typeof adapter.launch === 'function'
        ? adapter.launch
        : typeof adapter.apply === 'function'
          ? adapter.apply
          : null;
    if (!fn) {
      refuse(
        'MISSING_ADAPTER',
        validatedResolution.agent_file
          ? `${resolution.runtime} static dispatch adapter must expose launchStatic(resolution, context, handoff)`
          : `${resolution.runtime} dispatch adapter has no launch method`,
        { runtime: resolution.runtime },
      );
    }
    let capacityLease = null;
    let capacityHeartbeat = null;
    try {
      if (!epic) capacityLease = acquireCapacity(validatedResolution, context);
      capacityHeartbeat = startCapacityHeartbeat(capacityLease);
    } catch (error) {
      if (error && error.code === 'CAPACITY_FULL') throw error;
      throw error;
    }
    let handoffReservation = null;
    let launchStarted = false;
    try {
      if (handoffCapability) {
        handoffReservation = handoffController.reserveLaunch(handoffCapability, {
          dispatch_id: validatedResolution.dispatch_id,
          runtime: validatedResolution.runtime,
          role: validatedResolution.role,
        });
      }
    } catch (error) {
      if (capacityHeartbeat) capacityHeartbeat.stop();
      releaseCapacityBestEffort(capacityLease);
      throw error;
    }
    try {
      if (epic) {
        epic.start(record, validatedResolution, context);
        epic.fence(['native'], () => reserveDispatchId(validatedResolution.dispatch_id, record, validatedResolution, epic.link));
      } else reserveDispatchId(validatedResolution.dispatch_id, record, validatedResolution);
    } catch (error) {
      if (capacityHeartbeat) capacityHeartbeat.stop();
      releaseCapacityBestEffort(capacityLease);
      if (handoffReservation) {
        try { handoffController.completeLaunch(handoffReservation, { recorded: true, aborted: true }); } catch (_) { /* preserve the reservation failure */ }
      }
      throw error;
    }
    const prior = validatedResolution.prior_applied;
    const claimConsumerId = validatedResolution.dispatch_id;
    let priorClaim = null;
    let priorLease = null;
    try {
      if (prior) {
        priorClaim = recorderClaim(record, prior.dispatch_id, claimConsumerId);
        if (priorClaim) priorLease = startClaimLease(record, prior.dispatch_id, claimConsumerId, priorClaim);
      }
    } catch (error) {
      if (capacityHeartbeat) capacityHeartbeat.stop();
      releaseCapacityBestEffort(capacityLease);
      if (handoffReservation) {
        try { handoffController.completeLaunch(handoffReservation, { recorded: true, aborted: true }); } catch (_) { /* preserve the refusal */ }
      }
      throw error;
    }
    const observationCapabilities = adapterObservationCapabilities(adapter);
    const finish = (launchResult) => {
      if (capacityHeartbeat) capacityHeartbeat.assertHealthy();
      if (priorLease) priorLease.assertHealthy();
      const rawReceipt = unwrapReceipt(launchResult);
      const applicationEvidence = verifyApplicationReceiptInternal(validatedResolution, rawReceipt, {
        adapter,
        observationCapabilities,
        requireComplianceProof: false,
      });
      const strippedEvidence = withoutBoundaryClaims(applicationEvidence);
      stages.push({ stage: 'launch', status: 'passed', launch_id: strippedEvidence.launch_id });
      // The durable recorder receives this exact finalized receipt.  It is the
      // only value that may later authorize a repair escalation.
      const applicationReceipt = finalizeApplicationReceipt(validatedResolution, applicationEvidence, adapter, observationCapabilities);
      const baseTrace = {
        dispatch_id: validatedResolution.dispatch_id,
        ...(ticket !== undefined ? { ticket } : {}),
        ...(subjectKind !== 'ticket' ? { subject_kind: subjectKind } : {}),
        policy_version: validatedResolution.policy_version,
        policy_hash: validatedResolution.policy_hash,
        runtime: validatedResolution.runtime,
        role: validatedResolution.role,
        task_level: validatedResolution.task_level,
        logical_rung: validatedResolution.logical_rung,
        rung: validatedResolution.rung,
        route: validatedResolution.route,
        backend: validatedResolution.backend,
        mechanism: validatedResolution.mechanism,
        signals: validatedResolution.signals,
        signals_fired: validatedResolution.signals_fired,
        launch_id: applicationReceipt.launch_id,
        agent_file: validatedResolution.agent_file,
        launch_arguments: validatedResolution.launch_arguments || null,
        resolution: validatedResolution,
        requested: { model: validatedResolution.requested_model, effort: validatedResolution.requested_effort },
        applied: { model: applicationReceipt.applied_model, effort: applicationReceipt.applied_effort },
        observed: { model: applicationReceipt.observed_model, effort: applicationReceipt.observed_effort },
        observation_unavailable: observationCapabilities,
        requested_model: validatedResolution.requested_model,
        requested_effort: validatedResolution.requested_effort,
        applied_model: applicationReceipt.applied_model,
        applied_effort: applicationReceipt.applied_effort,
        observed_model: applicationReceipt.observed_model,
        observed_effort: applicationReceipt.observed_effort,
        application_evidence: strippedEvidence,
        receipt: applicationReceipt,
        ...(epic ? { epic: epic.link } : {}),
        ...(handoffReservation ? {
          session_handoff: {
            scope_id: handoffReservation.scope_id,
            run_id: handoffReservation.run_id,
            epoch: handoffReservation.epoch,
          },
        } : {}),
        ...(validatedResolution.gsd_role !== undefined ? {
          gsd_role: validatedResolution.gsd_role,
          gsd_launch_mechanism: applicationReceipt.gsd_launch_mechanism,
        } : {}),
        ...(prior ? {
          predecessor_dispatch_id: prior.dispatch_id,
          predecessor_consumer_id: claimConsumerId,
        } : {}),
        ...(capacityLease ? {
          capacity: {
            coverage: capacityLease.coverage || 'unknown',
            degraded: capacityLease.degraded === true,
            max: capacityLease.max,
            in_flight: capacityLease.in_flight,
            free: capacityLease.free,
          },
          capacity_lease: { lease_id: capacityLease.lease_id },
        } : {}),
      };
      const recordInput = deepFreeze(snapshot({
        ...baseTrace,
        // The record itself is not yet known to have succeeded. Persist only
        // completed stages; the returned trace gains record/receipt after the
        // recorder's affirmative acknowledgement below.
        trace: [...stages],
      }));
      const validateBeforeMutation = () => {
        if (epic) epic.fence(['native']);
        if (validatedResolution.gsd_role === undefined) return null;
        if (typeof context.preRecordValidation !== 'function') {
          refuse('WRITER_FENCED', 'typed judgment dispatch has no host-owned writer validation');
        }
        return context.preRecordValidation({
          dispatch_id: validatedResolution.dispatch_id,
          gsd_role: validatedResolution.gsd_role,
          receipt: applicationReceipt,
        });
      };
      const finishRecord = () => {
        recorderFinalize(record, finalizedRecord);
        consumePriorReceipt(prior, record, claimConsumerId, priorClaim);
        registerReceipt(applicationReceipt, validatedResolution, record, finalizedRecord);
        if (handoffReservation) handoffController.completeLaunch(handoffReservation, { recorded: true, receipt: applicationReceipt });
        if (priorLease) priorLease.stop();
        if (capacityHeartbeat) capacityHeartbeat.stop();
        releaseCapacityBestEffort(capacityLease);
        return finalizedRecord;
      };
      let finalizedRecord;
      const recordAfterValidation = () => {
        const recordResult = recorderRecord(record, recordInput, priorClaim);
        if (!affirmative(recordResult, 'recorded')) {
          refuse('RECORD_FAILED', 'durable dispatch recording did not return affirmative acknowledgement; the launch is not compliant', { dispatch_id: resolution.dispatch_id });
        }
        const afterRecord = () => {
          if (priorLease) priorLease.assertHealthy();
          return finishRecord();
        };
        const abortOwnRecord = (error) => {
          if (DURABLE_RECORDERS.has(record) && !recorderAbortProvisional(record, recordInput)) {
            refuse('RECORD_FAILED', 'provisional dispatch record ownership could not be proved for abort',
              { dispatch_id: validatedResolution.dispatch_id, cause: error && error.code });
          }
          throw error;
        };
        try {
          if (priorLease) priorLease.assertHealthy();
          stages.push({ stage: 'record', status: 'passed' });
          stages.push({ stage: 'receipt', status: 'passed', launch_id: applicationReceipt.launch_id });
          finalizedRecord = deepFreeze(snapshot({ ...baseTrace, trace: stages }));
          const secondValidation = validateBeforeMutation();
          return secondValidation && typeof secondValidation.then === 'function'
            ? secondValidation.then(afterRecord).catch(abortOwnRecord)
            : afterRecord();
        } catch (error) { return abortOwnRecord(error); }
      };
      const validation = validateBeforeMutation();
      return validation && typeof validation.then === 'function'
        ? validation.then(recordAfterValidation) : recordAfterValidation();
    };
    const abortAsync = (error) => {
      if (handoffReservation) {
        try {
          handoffController.completeLaunch(handoffReservation, { recorded: false,
            reason: error && error.message ? error.message : 'launch failed' });
        } catch (_) { /* @invariant: retain the durable ambiguous marker rather than retrying. */ }
      }
      if (priorLease) priorLease.stop();
      if (priorClaim) recorderRelease(record, prior.dispatch_id, claimConsumerId, priorClaim);
      if (capacityHeartbeat) capacityHeartbeat.stop();
      releaseCapacityBestEffort(capacityLease);
      throw error;
    };
    try {
      // Static Codex artifacts are mutable files. Re-read and snapshot the
      // content after all validation hooks immediately before invoking the
      // dedicated static adapter method. The adapter cannot reopen the mutable
      // path as launch input: it receives the immutable verified handoff.
      const staticHandoff = revalidateGeneratedAgent(validatedResolution, adapter);
      if (handoffReservation) {
        handoffController.markLaunchStarted(handoffReservation);
        launchStarted = true;
      }
      if (epic) epic.fence(['native']);
      if (nativeSubject && !epic) assertLegacyNative(nativeSubject);
      const invoke = () => invokeLaunch(
        fn,
        adapter,
        staticHandoff
          ? [validatedResolution, context, staticHandoff]
          : [validatedResolution, context],
      );
      const launchResult = nativeSubject && !epic ? epicLaunch.run(nativeSubject, invoke) : invoke();
      if (launchResult && typeof launchResult.then === 'function') {
        return launchResult.then(finish).catch(abortAsync);
      }
      const finished = finish(launchResult);
      return finished && typeof finished.then === 'function'
        ? finished.catch(abortAsync) : finished;
    } catch (error) {
      if (handoffReservation) {
        try {
          if (launchStarted) handoffController.completeLaunch(handoffReservation, { recorded: false, reason: error && error.message ? error.message : 'launch outcome is unknown' });
          else handoffController.completeLaunch(handoffReservation, { recorded: true, aborted: true });
        } catch (_) { /* retain the safest durable state available */ }
      }
      if (priorLease) priorLease.stop();
      if (priorClaim) recorderRelease(record, prior.dispatch_id, claimConsumerId, priorClaim);
      if (capacityHeartbeat) capacityHeartbeat.stop();
      releaseCapacityBestEffort(capacityLease);
      throw error;
    }
  }

  return Object.freeze({ resolve, validate, receipt, reconcile, dispatch });
}

function resolveDispatch(input) {
  return defaultPolicy.resolveDispatch(input);
}

function validateDispatch(resolution, options = {}) {
  return createDispatchBoundary(options).validate(resolution, options);
}

function dispatch(input, options = {}) {
  return createDispatchBoundary(options).dispatch(input, options.context || {});
}

function repairScopeFiles(graphDir, ticket) {
  const scopeRefusal = 'Claude cannot enforce the repair PLAN file scope';
  const row = nativeGraphDocument(graphDir, 'tickets.json').tickets?.[ticket];
  if (!row || typeof row !== 'object' || !Array.isArray(row.files)) {
    refuse('RUNTIME_CAPABILITY_MISSING', scopeRefusal);
  }
  let files;
  const { declaredFiles } = require('./graph-dir.cjs');
  try { files = declaredFiles(row, ticket, graphDir); }
  catch (error) { refuse('RUNTIME_CAPABILITY_MISSING', `${scopeRefusal}: ${error.message}`); }
  if (files.some(file => typeof file !== 'string' || path.isAbsolute(file)
      || file.split('/').includes('..') || /[\u0000-\u001f()]/.test(file))) {
    refuse('RUNTIME_CAPABILITY_MISSING', scopeRefusal);
  }
  return files;
}

module.exports = Object.freeze({
  repairScopeFiles,
  ciPreflightEvidence,
  OBSERVATION_UNKNOWN,
  GSD_TYPED_ROLES,
  GSD_LAUNCH_MECHANISM,
  newDispatchId,
  createDurableRecorder,
  createDispatchBoundary,
  generatedAgentEvidence,
  validateGsdRole,
  isBoundaryVerifiedReceipt,
  isDurableRecorder,
  consumeEpicAdmission,
  withEpicAdmission,
  isEpicAdmission,
  nativeTarget,
  epicNativeSpawn,
  recordCodexSpawnRefusal,
  authorizeGatedCodexSpawn,
  epicProtectedPaths,
  applyGuardRequests,
  reconcileEpicNative,
  observeNativeDisposition,
  observeStoppedGuardCi: stoppedGuardCiStages,
  resolveDispatch,
  validateDispatch,
  dispatch,
  dispatchThroughBoundary: dispatch,
  boundaryError,
});
