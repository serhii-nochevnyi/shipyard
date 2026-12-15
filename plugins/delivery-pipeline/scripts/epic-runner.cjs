'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { repositoryIdentity } = require('./architecture-target.cjs');
const { readRun } = require('./run-waker.cjs');
const { statusOnce, phaseNumber } = require('./deliver-dispatch.cjs');

/** @typedef {{repository_id: string, graph_dir: string, phase: number}} Scope */
/** @typedef {'publish'|'observe_ci'|'repair'|'merge'|'retarget'|'launch_successor'|'aggregate_handoff'|'integration_landing'} ActionKind */
/**
 * @typedef {{intent_id: string, attempt_id: string, dispatch_id: string|null, run_id: string|null,
 *   native_dispatch_id: string|null, receipt_id: string|null, process_group: string|null}} Attempt
 * The outer dispatch is reserved before spawning. The rest of the native lineage can be absent until linked.
 */
/**
 * @typedef {{kind: ActionKind, scope: Scope, epoch: number, ticket: string|null, pr: number|null,
 *   runtime: 'codex'|'claude'|null,
 *   head: string, base: string, base_ref: string, attempt: Attempt|null,
 *   target: string|null, target_ref: string|null, issue: string|null}} Action
 */
/** @typedef {Readonly<Record<string, string>>} Evidence */
/**
 * @typedef {{action: Action, checked_at: number, valid_until: number, evidence: Evidence}} Checked
 * Only a scoped host verifier supplies Checked records. The locators identify already verified evidence.
 * The lifecycle must also revalidate current scope, policy and authority at its actual fence.
 */
/** @typedef {{issue: string, assignee: null, status: string, checked_at: number, noninteractive: true}} TrackerRead */
/** @typedef {{ci?: 'green'|'red'|'pending'|'cancelled', review?: 'approved'|'not_required'|'changes_requested'|'pending',
 *   destination?: 'stack'|'integration', tracker?: TrackerRead, integration?: 'landed'|'not_required',
 *   landing_oid?: string}} Facts */
/**
 * @typedef {Checked & (
 *   {kind: 'ready', facts?: Facts} |
 *   {kind: 'waiting'|'human_action'|'unavailable', reason: string, next_observation_at?: number}
 * )} CapabilityResult
 */
/** @typedef {Checked & {kind: 'reserved'}} Reservation */
/** @typedef {{stage: 'reserved'|'spawned'|'linked'|'remote_requested', action: Action,
 *   retry?: {used: number, limit: number, due_at: number, action?: Action}}} Outstanding */
/**
 * @typedef {Checked & {original: Action, stage: Outstanding['stage'], kind: 'applied'|'not_applied',
 *   prior_owner_quiescent: true, local_effects_quiescent: true, lineage: Attempt, result?: Applied}} Disposition
 */
/** @typedef {{pr?: number, head?: string, landing_oid?: string, target?: string, target_ref?: string}} Applied */
/** @typedef {{id: string, action: Action, due_at: number}} WaitTarget */
/** @typedef {{id: string, wait_id: string, action: Action}} Wake */
/** @typedef {{kind: 'action', action: Action} | {kind: 'human_action', action: Action, reason: string}} Work */
/** @typedef {{kind: 'disabled'} | {kind: 'required', statuses: string[], max_age_ms: number}} TrackerPolicy */
/**
 * @typedef {{
 *   scope: Scope, epoch: number, checked_at: number, valid_until: number, evidence: string,
 *   unresolved: Outstanding[], admitted: Work[], eligible: Work[], waits: WaitTarget[], acknowledged_wakes: string[],
 *   tracker: TrackerPolicy, settled: string|null,
 *   integration: {kind: 'pending'} |
 *     {kind: 'human_action', action: Action, reason: string} |
 *     {kind: 'check_landing'|'not_required', action: Action}
 * }} Snapshot
 * The host supplies committed front order in admitted and eligible. Settled is the verified membership/obligation locator.
 */
/** @typedef {{ticket: string, runtime: 'codex'|'claude', role: 'executor', worktree: string, run_store: string,
 *   state_dir: string, run_id: string, dispatch_id: string, native_dispatch_id: string}} Dispatch */
/** @typedef {{scope: Scope, clock?: () => number, deadline: number, poll_ms: number}} IterationTiming */
/** @typedef {IterationTiming & ({kind: 'dispatch', dispatch: Dispatch} |
 *   {kind: 'epic', epoch: number, wakes?: Wake[]})} IterationInput */
/** @typedef {{scope: Scope, epoch: number, now: number, deadline: number, signal: AbortSignal}} ReadContext */
/** @typedef {ReadContext & {action: Action, snapshot_evidence: string, tracker?: TrackerPolicy}} ActionContext */
/**
 * @typedef {{
 *   observe?: (context: ReadContext) => Snapshot|Promise<Snapshot>,
 *   reconcile?: (context: ActionContext & {outstanding: Outstanding}) => Disposition|Promise<Disposition>,
 *   capabilities?: Partial<Record<string, {
 *     verify: (context: ActionContext) => CapabilityResult|Promise<CapabilityResult>,
 *     request?: (context: ActionContext & {proof: CapabilityResult, recovery?: Disposition}) => Reservation|Promise<Reservation>
 *   }>>
 * }} Ports
 */
/**
 * @typedef {{
 *   scope: Scope, epoch?: number, ticket?: string, action?: Action, next_observation_at?: number,
 *   acknowledge_wake?: string, observation?: object, evidence?: Evidence, evidence_needed?: string, retry_at?: number
 * } & (
 *   {kind: 'waiting'|'human_action'|'effect_uncertain'|'retry_exhausted', reason: string} |
 *   {kind: 'capability_unavailable', reason: string, capability: string, evidence_needed?: string} |
 *   {kind: 'effect_requested', reservation: Evidence, retry_at?: number} |
 *   {kind: 'verified', evidence: Evidence, progress: {kind: 'reused', result: Applied, lineage: Attempt}|{kind: 'ci', status: string}} |
 *   {kind: 'complete', evidence: Evidence, landing_oid: string|null}
 * )} Outcome
 */

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const TICKET = /^T-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DISPATCH_ID = /^dd-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ACTION_FIELDS = ['kind', 'epoch', 'ticket', 'pr', 'runtime', 'head', 'base', 'base_ref', 'target', 'target_ref', 'issue'];
const ATTEMPT_FIELDS = ['intent_id', 'attempt_id', 'dispatch_id', 'run_id', 'native_dispatch_id', 'receipt_id', 'process_group'];
const NATIVE_ACTIONS = new Set(['launch_successor', 'repair']);
const ACTIONS = Object.freeze({
  publish: { capability: 'scoped_publication', applied: 'publication_readback', requires: ['owner', 'current_target', 'authenticated_receipt', 'artifact', 'publication_fence'] },
  observe_ci: { capability: 'scoped_ci_observation', requires: ['publication', 'current_target', 'ci_window', 'ci_observation'] },
  repair: { capability: 'open_pr_repair', applied: 'authenticated_receipt', requires: ['owner', 'current_target', 'ci_observation', 'current_review', 'repair_trigger', 'repair_fence'] },
  merge: { capability: 'ticket_merge', applied: 'landing_reachability', requires: ['owner', 'current_target', 'ci_observation', 'current_review', 'merge_policy', 'branch_protection', 'merge_fence'] },
  retarget: { capability: 'child_retarget', applied: 'child_base_readback', requires: ['owner', 'current_target', 'parent_landing', 'child_base', 'retarget_fence'] },
  launch_successor: { capability: 'successor_admission', applied: 'authenticated_receipt', requires: ['owner', 'current_target', 'prerequisites', 'capacity', 'admission_fence'] },
  aggregate_handoff: { capability: 'aggregate_handoff', applied: 'handoff_readback', requires: ['owner', 'current_target', 'integration_review', 'architecture_review', 'handoff_fence'] },
  integration_landing: { capability: 'integration_landing', requires: [] },
});

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const id = value => matches(ID, value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const oid = value => matches(OID, value) && !/^0+$/.test(value);
const locator = value => typeof value === 'string' && value.length <= 2048 && value.trim() === value
  && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
const absolute = value => locator(value) && path.isAbsolute(value);
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const readAction = action => ['observe_ci', 'integration_landing'].includes(action.kind);
const sameScope = (left, right) => object(left) && ['repository_id', 'graph_dir', 'phase'].every(key => left[key] === right[key]);
const validScope = scope => object(scope) && locator(scope.repository_id) && absolute(scope.graph_dir) && positive(scope.phase);

function validAttempt(attempt) {
  return object(attempt) && id(attempt.intent_id) && id(attempt.attempt_id)
    && (attempt.dispatch_id === null || matches(DISPATCH_ID, attempt.dispatch_id))
    && ATTEMPT_FIELDS.slice(3).every(key => attempt[key] === null || id(attempt[key]))
    && (attempt.receipt_id === null || (attempt.run_id !== null && attempt.native_dispatch_id !== null));
}

function validAction(action, scope, epoch, allowUnreserved = false) {
  if (!object(action) || typeof action.kind !== 'string' || !Object.hasOwn(ACTIONS, action.kind)
    || !sameScope(action.scope, scope) || action.epoch !== epoch
    || !oid(action.head) || !oid(action.base) || !locator(action.base_ref)
    || !(action.issue === null || id(action.issue))) return false;
  const aggregate = ['aggregate_handoff', 'integration_landing'].includes(action.kind);
  if (aggregate ? action.ticket !== null : !matches(TICKET, action.ticket)) return false;
  if (['publish', 'launch_successor'].includes(action.kind) ? action.pr !== null
    : !positive(action.pr) && !(action.kind === 'integration_landing' && action.pr === null)) return false;
  if (action.kind === 'retarget' ? !oid(action.target) || !locator(action.target_ref) || action.target_ref === action.base_ref
    : action.target !== null || action.target_ref !== null) return false;
  const native = action.kind === 'publish' || NATIVE_ACTIONS.has(action.kind);
  if (native ? !['codex', 'claude'].includes(action.runtime) : action.runtime !== null) return false;
  if (readAction(action)) return action.attempt === null;
  return validAttempt(action.attempt) || (allowUnreserved && action.attempt === null);
}

function sameAction(left, right) {
  return object(left) && sameScope(left.scope, right.scope) && ACTION_FIELDS.every(key => left[key] === right[key])
    && (right.attempt === null ? left.attempt === null
      : object(left.attempt) && ATTEMPT_FIELDS.every(key => left.attempt[key] === right.attempt[key]));
}

function current(value, since, now) {
  return nonnegative(value.checked_at) && value.checked_at >= since && value.checked_at <= now
    && nonnegative(value.valid_until) && value.valid_until > now;
}

function missingEvidence(evidence, names) {
  return names.find(key => !object(evidence) || !Object.hasOwn(evidence, key) || !locator(evidence[key]));
}

function matchesCheck(value, action, since, now) {
  return object(value) && sameAction(value.action, action) && current(value, since, now);
}

function realPath(file) {
  if (!absolute(file)) return null;
  try { return fs.realpathSync(file); } catch { return null; }
}

function readJson(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    return offset === stat.size ? JSON.parse(buffer.toString('utf8', 0, offset)) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function boundedPorts(clock, deadline, startedAt) {
  const end = performance.now() + Math.min(deadline - startedAt, 2 ** 31 - 1);
  function remaining() {
    return Math.min(deadline - clock(), Math.floor(end - performance.now()));
  }

  async function call(port, fields) {
    const now = clock();
    const ms = remaining();
    if (ms <= 0) return { ok: false, started: false, now };
    const controller = new AbortController();
    let timer;
    try {
      const expired = new Promise((resolve) => {
        timer = setTimeout(() => {
          resolve({ ok: false, started: true, now });
          controller.abort();
        }, ms);
      });
      const result = await Promise.race([
        expired,
        Promise.resolve(port({ ...fields, now, deadline, signal: controller.signal }))
          .then(value => ({ ok: true, value, now })),
      ]);
      if (result.ok && remaining() <= 0) {
        controller.abort();
        return { ok: false, started: true, now };
      }
      return result;
    } catch {
      return { ok: false, started: true, now };
    } finally {
      clearTimeout(timer);
    }
  }

  return { call, remaining };
}

function observeDispatch(input, bounds, clock, waiting) {
  const { scope, dispatch } = input;
  const publication = ACTIONS.publish.capability;
  const hold = (reason, evidence_needed, observation) => ({
    kind: 'capability_unavailable', reason, capability: publication, evidence_needed, observation,
  });
  const uncertain = (reason, observation) => ({ kind: 'effect_uncertain', reason, observation });
  if (!object(dispatch) || !matches(DISPATCH_ID, dispatch.dispatch_id)
    || !id(dispatch.run_id) || !id(dispatch.native_dispatch_id) || !matches(TICKET, dispatch.ticket)
    || dispatch.role !== 'executor' || !['codex', 'claude'].includes(dispatch.runtime)) {
    return hold('invalid_dispatch_selector', 'scoped_dispatch_locator');
  }
  const link = { run_id: dispatch.run_id, dispatch_id: dispatch.dispatch_id, native_dispatch_id: dispatch.native_dispatch_id };
  const graph = realPath(scope.graph_dir);
  const worktree = realPath(dispatch.worktree);
  const store = realPath(dispatch.run_store);
  const stateDir = realPath(dispatch.state_dir);
  if (graph !== scope.graph_dir || !worktree) return hold('dispatch_scope_mismatch', 'canonical_graph_and_worktree', link);
  if (!store) return uncertain('run_missing', link);
  if (!stateDir) return uncertain('dispatch_missing', link);

  let repository;
  try {
    const common = repositoryIdentity(worktree, {
      execFileSync: (program, argv, options) => {
        const timeout = bounds.remaining();
        if (timeout <= 0) throw new Error('iteration deadline reached');
        const gitOptions = { ...options, timeout, maxBuffer: 64 * 1024 };
        const top = execFileSync(program, ['-C', worktree, 'rev-parse', '--show-toplevel'], gitOptions).trimEnd();
        if (realPath(top) !== worktree || bounds.remaining() <= 0) throw new Error('ticket worktree identity unavailable');
        return execFileSync(program, argv, { ...gitOptions, timeout: bounds.remaining() });
      },
    });
    repository = 'git-common:' + createHash('sha256').update(common).digest('hex');
  } catch {
    return hold('worktree_identity_unavailable', 'canonical_repository', link);
  }
  if (scope.repository_id !== repository) return hold('run_scope_mismatch', 'canonical_repository', link);

  const graphData = readJson(path.join(graph, 'tickets.json'), 8 * 1024 * 1024);
  const row = graphData?.tickets?.[dispatch.ticket];
  let phase;
  try { phase = phaseNumber(row?.phase); } catch {}
  if (phase !== scope.phase) return hold('dispatch_scope_mismatch', 'canonical_ticket_phase', link);

  let info;
  try {
    info = readRun({ run_id: dispatch.run_id, store_dir: store, graph_dir: graph, worktree, now: clock() });
  } catch (error) {
    if (error.code === 'SCOPE_MISMATCH') return hold('run_scope_mismatch', 'recorded_run_scope', link);
    return uncertain(error.code === 'RUN_NOT_FOUND' ? 'run_missing' : 'run_unreadable', link);
  }
  const { run } = info;
  // Claude's stored repository identity is the worktree path on this base.
  const storedRepository = dispatch.runtime === 'codex' ? repository : worktree;
  if (run.run_id !== link.run_id || run.repository.repository_id !== storedRepository
    || realPath(run.repository.worktree) !== worktree || realPath(run.worktree.path) !== worktree
    || realPath(run.repository.graph_dir) !== graph || run.phase.phase !== scope.phase || run.ticket.ticket !== dispatch.ticket
    || run.runtime.runtime !== dispatch.runtime || run.dispatch.runtime !== dispatch.runtime
    || run.dispatch.role !== dispatch.role || run.dispatch.dispatch_id !== link.native_dispatch_id) {
    return hold('run_scope_mismatch', 'recorded_run_scope', link);
  }

  const dir = path.join(stateDir, dispatch.dispatch_id);
  const recordFile = path.join(dir, 'record.json');
  if (realPath(dir) !== dir) return uncertain('dispatch_missing', link);
  const record = readJson(recordFile, 64 * 1024);
  if (!record) return uncertain('dispatch_missing', link);
  const resultFile = path.join(dir, 'result.jsonl');
  const requested = readJson(path.join(dir, dispatch.runtime === 'codex' ? 'args.json' : 'request.json'), 8 * 1024 * 1024);
  // The actual outer record has no run ID. Its saved launch request is the link to the native run.
  if (record.dispatch_id !== link.dispatch_id || record.ticket !== dispatch.ticket || realPath(record.graph_dir) !== graph
    || record.runtime !== dispatch.runtime || record.role !== dispatch.role || record.result !== resultFile
    || requested?.scope?.run_id !== link.run_id || requested.scope.ticket !== dispatch.ticket
    || requested.scope.phase !== scope.phase || realPath(requested.scope.worktree) !== worktree
    || (dispatch.runtime === 'codex' && (requested.scope.runtime !== dispatch.runtime || requested.role !== dispatch.role))) {
    return hold('dispatch_scope_mismatch', 'recorded_dispatch_linkage', link);
  }
  if (bounds.remaining() <= 0) return waiting('iteration_deadline', { observation: link });
  const status = statusOnce(dispatch.dispatch_id, { stateDir });
  if (status.status === 'lost') return uncertain('dispatch_missing', link);
  if (JSON.stringify(readJson(recordFile, 64 * 1024)) !== JSON.stringify(record)) return uncertain('dispatch_record_changed', link);
  const observation = { ...link, status: status.status, run_epoch: info.status.owner.epoch };
  if (status.dispatch_id !== link.dispatch_id || status.ticket !== dispatch.ticket
    || status.runtime !== dispatch.runtime || status.role !== dispatch.role
    || (status.run_id !== null && status.run_id !== undefined && status.run_id !== link.run_id)
    || (status.run_store !== null && status.run_store !== undefined && realPath(status.run_store) !== store)
    || (status.boundary_dispatch_id !== null && status.boundary_dispatch_id !== undefined
      && status.boundary_dispatch_id !== link.native_dispatch_id)) {
    return hold('dispatch_scope_mismatch', 'recorded_dispatch_linkage', observation);
  }
  if (status.status === 'running') return waiting('dispatch_running', { observation });
  // statusOnce can report exited-ok for arbitrary parseable stdout. A lifecycle
  // must authenticate the receipt/artifact and supply a publication fence.
  return hold('dispatch_result_unverified', 'authenticated_receipt', observation);
}

function makeWakeAcknowledgment(input, snapshot) {
  const seen = new Set(snapshot.acknowledged_wakes);
  const matching = new Map();
  for (const wake of Array.isArray(input.wakes) ? input.wakes : []) {
    if (!id(wake?.id) || seen.has(wake.id) || !id(wake.wait_id)) continue;
    const target = snapshot.waits.find(wait => wait.id === wake.wait_id && sameAction(wake.action, wait.action));
    if (target) {
      seen.add(wake.id);
      if (!matching.has(target)) matching.set(target, wake.id);
    }
  }
  return (action) => {
    const hit = [...matching].find(([target]) => sameAction(target.action, action));
    return hit ? { acknowledge_wake: hit[1] } : {};
  };
}

function trackerGap(policy, action, proof, now) {
  if (policy?.kind === 'disabled') return null;
  if (policy?.kind !== 'required' || !Array.isArray(policy.statuses) || !policy.statuses.length
    || !policy.statuses.every(locator) || !positive(policy.max_age_ms) || !id(action.issue)) return 'tracker_policy';
  const read = proof.facts?.tracker;
  if (!read || read.issue !== action.issue || !Object.hasOwn(read, 'assignee') || read.assignee !== null
    || read.noninteractive !== true || !nonnegative(read.checked_at) || read.checked_at > now
    || now - read.checked_at > policy.max_age_ms || !policy.statuses.includes(read.status)) return 'fresh_unassigned_issue';
  return missingEvidence(proof.evidence, ['tracker_read']);
}

function proofGap(action, proof) {
  const missing = missingEvidence(proof.evidence, ACTIONS[action.kind].requires);
  if (missing) return missing;
  if (action.kind === 'repair' || action.kind === 'merge') {
    const { ci, review } = proof.facts || {};
    if (!['approved', 'not_required', 'changes_requested', 'pending'].includes(review)) return 'current_review';
    if (!['green', 'red', 'pending', 'cancelled'].includes(ci)) return 'ci_observation';
    if (action.kind === 'repair' && ci !== 'red' && review !== 'changes_requested') return 'current_repair_trigger';
    if (action.kind === 'merge') {
      if (ci !== 'green') return 'green_ci';
      if (!['approved', 'not_required'].includes(review)) return 'current_review_approval';
      if (proof.facts.destination !== 'stack') return 'authorized_stack_destination';
    }
  }
  return null;
}

function validApplied(action, lineage, result) {
  if (!object(result)) return false;
  switch (action.kind) {
    case 'publish': return positive(result.pr) && result.head === action.head;
    case 'merge': return oid(result.landing_oid);
    case 'retarget': return result.target === action.target && result.target_ref === action.target_ref;
    case 'launch_successor':
    case 'repair': return id(lineage.receipt_id) && id(lineage.process_group);
    case 'aggregate_handoff': return result.pr === action.pr && result.head === action.head;
    default: return false;
  }
}

function validLineage(outstanding, proof) {
  const recorded = outstanding.action.attempt;
  const recovered = proof.lineage;
  if (!validAttempt(recovered) || recovered.intent_id !== recorded.intent_id || recovered.attempt_id !== recorded.attempt_id
    || ATTEMPT_FIELDS.some(key => recorded[key] !== null && recovered[key] !== recorded[key])) return false;
  if (outstanding.stage === 'spawned' || outstanding.stage === 'linked') {
    if (recovered.dispatch_id === null || recovered.process_group === null) return false;
  }
  return outstanding.stage !== 'linked' || recovered.receipt_id !== null;
}

function attemptGap(action) {
  if (action.kind === 'publish') {
    if (action.attempt?.receipt_id == null) return 'authenticated_receipt';
    if (action.attempt.process_group === null) return 'process_group_lineage';
  }
  if ((action.kind === 'publish' || NATIVE_ACTIONS.has(action.kind)) && action.attempt?.dispatch_id == null) {
    return 'outer_dispatch_lineage';
  }
  return null;
}

function validRetry(retry, prior, scope, epoch) {
  if (!validAction(retry.action, scope, epoch) || readAction(retry.action)) return false;
  const action = retry.action;
  if (!ACTION_FIELDS.every(key => key === 'epoch' || action[key] === prior[key])
    || action.attempt.intent_id !== prior.attempt.intent_id || action.attempt.attempt_id === prior.attempt.attempt_id) return false;
  if (NATIVE_ACTIONS.has(action.kind)) {
    return action.attempt.dispatch_id !== prior.attempt.dispatch_id && ATTEMPT_FIELDS.slice(3).every(key => action.attempt[key] === null);
  }
  return ATTEMPT_FIELDS.slice(2).every(key => action.attempt[key] === prior.attempt[key]);
}

function validSnapshot(snapshot, scope, epoch, since, now) {
  return object(snapshot) && sameScope(snapshot.scope, scope) && snapshot.epoch === epoch
    && current(snapshot, since, now) && locator(snapshot.evidence)
    && ['unresolved', 'admitted', 'eligible', 'waits', 'acknowledged_wakes'].every(key => Array.isArray(snapshot[key]))
    && snapshot.waits.every(wait => object(wait) && id(wait.id) && nonnegative(wait.due_at)
      && validAction(wait.action, scope, epoch))
    && new Set(snapshot.waits.map(wait => wait.id)).size === snapshot.waits.length;
}

function unavailable(capability, reason, evidence_needed, fields = {}) {
  return { kind: 'capability_unavailable', capability, reason, ...(evidence_needed && { evidence_needed }), ...fields };
}

/**
 * Observe the current iteration, select one subject and ask at most one effect port.
 * The host persists progress, wake acknowledgements and retry deadlines through its controller.
 * @param {IterationInput} input
 * @param {Ports} [ports]
 * @returns {Promise<Outcome>}
 */
async function runIteration(input, ports = {}) {
  if (!object(input) || (input.clock !== undefined && typeof input.clock !== 'function')) {
    return unavailable('iteration_input', 'invalid_iteration_input', 'scope_and_deadline', { scope: input?.scope });
  }
  const { deadline, poll_ms, clock = Date.now } = input;
  const scope = validScope(input.scope) ? Object.freeze({
    repository_id: input.scope.repository_id, graph_dir: input.scope.graph_dir, phase: input.scope.phase,
  }) : input.scope;
  const start = clock();
  const common = { scope, ...(input.kind === 'epic' && { epoch: input.epoch }),
    ...(input.kind === 'dispatch' && { ticket: input.dispatch?.ticket }) };
  const outcome = (result) => ({ ...common, ...result });
  const waiting = (reason, fields = {}, due) => {
    const now = clock();
    const next = due > now ? Math.min(due, now + poll_ms) : now + poll_ms;
    return { kind: 'waiting', reason, next_observation_at: Math.max(now, Math.min(deadline, next)), ...fields };
  };
  if (!validScope(scope) || !nonnegative(start) || !nonnegative(deadline) || !positive(poll_ms)) {
    return outcome(unavailable('iteration_input', 'invalid_iteration_input', 'scope_and_deadline'));
  }
  if (start >= deadline) return outcome(waiting('iteration_deadline'));
  const bounds = boundedPorts(clock, deadline, start);
  if (input.kind === 'dispatch') return outcome(observeDispatch({ ...input, scope }, bounds, clock, waiting));
  const { epoch } = input;
  if (input.kind !== 'epic' || !nonnegative(epoch)) return outcome(unavailable('epic_snapshot', 'invalid_owner_epoch', 'owner_epoch'));
  if (typeof ports.observe !== 'function') return outcome(unavailable('epic_snapshot', 'scoped_snapshot_unavailable'));
  const context = { scope, epoch };
  const observed = await bounds.call(ports.observe, context);
  if (!observed.ok || !validSnapshot(observed.value, scope, epoch, observed.now, clock())) {
    return outcome(unavailable('epic_snapshot', 'scoped_snapshot_unverified', 'committed_epic_view'));
  }
  // Pin the observed subject and policy before calling any additional host port.
  let snapshot;
  try { snapshot = structuredClone(observed.value); } catch {
    return outcome(unavailable('epic_snapshot', 'scoped_snapshot_unverified', 'committed_epic_view'));
  }
  const acknowledge = makeWakeAcknowledgment(input, snapshot);
  const bound = (action) => ({ action, ...(action.ticket && { ticket: action.ticket }) });
  const forAction = (action) => ({
    ...context, action: structuredClone(action), snapshot_evidence: snapshot.evidence,
    ...(action.kind === 'launch_successor' && { tracker: structuredClone(snapshot.tracker) }),
  });

  async function verify(action) {
    const { capability } = ACTIONS[action.kind];
    const fields = bound(action);
    const port = ports.capabilities?.[capability];
    if (typeof port?.verify !== 'function') return { result: unavailable(capability, 'scoped_capability_missing', undefined, fields) };
    const called = await bounds.call(port.verify, forAction(action));
    const proof = called.value;
    if (!called.ok || !matchesCheck(proof, action, called.now, clock())) {
      return { result: unavailable(capability, 'capability_evidence_unverified', 'current_exact_subject', fields) };
    }
    if (snapshot.valid_until <= clock()) {
      return { result: unavailable('epic_snapshot', 'scoped_snapshot_expired', 'committed_epic_view', fields) };
    }
    if (proof.kind === 'human_action' || proof.kind === 'waiting' || proof.kind === 'unavailable') {
      if (!locator(proof.reason) || missingEvidence(proof.evidence, ['observation'])) {
        return { result: unavailable(capability, 'capability_evidence_unverified', 'observation', fields) };
      }
      if (proof.kind === 'human_action') return { result: { kind: 'human_action', reason: proof.reason, ...fields, evidence: proof.evidence } };
      if (proof.kind === 'waiting') return { result: waiting(proof.reason, { ...fields, evidence: proof.evidence }, proof.next_observation_at) };
      return { result: unavailable(capability, proof.reason, undefined, fields) };
    }
    if (proof.kind !== 'ready') return { result: unavailable(capability, 'unknown_capability_disposition', undefined, fields) };
    const missing = proofGap(action, proof);
    if (missing) return { result: unavailable(capability, 'required_evidence_missing', missing, fields) };
    return { port, proof };
  }

  async function act(action, recovery, retryAt) {
    const fields = bound(action);
    const { capability } = ACTIONS[action.kind];
    if (action.kind === 'aggregate_handoff' && (!locator(snapshot.settled) || snapshot.waits.length)) {
      return waiting('admitted_obligations_unsettled', fields);
    }
    const lineageGap = attemptGap(action);
    if (lineageGap) return unavailable(capability, 'required_lineage_missing', lineageGap, fields);
    const checked = await verify(action);
    if (checked.result) return checked.result;
    const { port, proof } = checked;
    if (action.kind === 'observe_ci') {
      const state = proof.facts?.ci;
      if (['pending', 'cancelled'].includes(state)) return waiting('ci_' + state, {
        ...fields, evidence: proof.evidence, ...(state === 'pending' && acknowledge(action)),
      });
      if (!['green', 'red'].includes(state)) return unavailable(capability, 'ci_disposition_unknown', 'ci_observation', fields);
      return { kind: 'verified', ...fields, evidence: proof.evidence, progress: { kind: 'ci', status: state } };
    }
    if (action.kind === 'launch_successor') {
      const gap = trackerGap(snapshot.tracker, action, proof, clock());
      if (gap) return unavailable('tracker_eligibility', 'tracker_evidence_unverified', gap, fields);
    }
    if (typeof port.request !== 'function') return unavailable(capability, 'scoped_request_missing', undefined, fields);
    if (snapshot.valid_until <= clock() || proof.valid_until <= clock() || (recovery && recovery.valid_until <= clock())) {
      return unavailable(capability, 'capability_evidence_expired', 'current_exact_subject', fields);
    }
    let requestInput;
    try {
      requestInput = { ...forAction(action), proof: structuredClone(proof), ...(recovery && { recovery: structuredClone(recovery) }) };
    } catch {
      return unavailable(capability, 'capability_evidence_unverified', 'current_exact_subject', fields);
    }
    const requested = await bounds.call(port.request, requestInput);
    if (!requested.ok && !requested.started) return waiting('iteration_deadline', fields);
    const receipt = requested.value;
    if (!requested.ok || !matchesCheck(receipt, action, requested.now, clock()) || receipt.kind !== 'reserved'
      || missingEvidence(receipt.evidence, ['durable_reservation'])) {
      return { kind: 'effect_uncertain', reason: 'request_disposition_unknown', ...fields };
    }
    return { kind: 'effect_requested', ...fields, reservation: receipt.evidence,
      ...(retryAt !== undefined && { retry_at: retryAt }), ...acknowledge(action) };
  }

  async function reconcile(outstanding) {
    const original = outstanding?.action;
    const stages = ['reserved', 'spawned', 'linked', 'remote_requested'];
    if (!nonnegative(original?.epoch) || original.epoch > epoch || !validAction(original, scope, original.epoch)
      || readAction(original) || attemptGap(original) || !stages.includes(outstanding.stage)) {
      return { kind: 'effect_uncertain', reason: 'original_intent_unverified' };
    }
    const fields = bound(original);
    const action = { ...original, epoch };
    if (typeof ports.reconcile !== 'function') return unavailable('effect_reconciliation', 'scoped_reconcile_missing', 'original_intent_disposition', fields);
    const observed = await bounds.call(ports.reconcile, {
      ...forAction(action), outstanding: structuredClone(outstanding),
    });
    const proof = observed.value;
    if (!observed.ok || !matchesCheck(proof, action, observed.now, clock()) || snapshot.valid_until <= clock()
      || !sameAction(proof.original, original)
      || proof.stage !== outstanding.stage || !validLineage(outstanding, proof)
      || missingEvidence(proof.evidence, ['owner_quiescence', 'local_quiescence', 'disposition'])) {
      return { kind: 'effect_uncertain', reason: 'original_intent_disposition_unknown', ...fields };
    }
    if (proof.prior_owner_quiescent !== true || proof.local_effects_quiescent !== true) {
      return { kind: 'effect_uncertain', reason: 'predecessor_not_quiescent', ...fields };
    }
    if (proof.kind === 'applied' && validApplied(original, proof.lineage, proof.result)
      && !missingEvidence(proof.evidence, [ACTIONS[original.kind].applied])) {
      return { kind: 'verified', ...fields, evidence: proof.evidence,
        progress: { kind: 'reused', result: proof.result, lineage: proof.lineage } };
    }
    if (proof.kind !== 'not_applied' || (NATIVE_ACTIONS.has(original.kind) && proof.lineage.receipt_id !== null)) {
      return { kind: 'effect_uncertain', reason: 'original_intent_disposition_unknown', ...fields };
    }
    const retry = outstanding.retry;
    if (!object(retry) || !positive(retry.used) || !nonnegative(retry.limit) || !nonnegative(retry.due_at)) {
      return { kind: 'effect_uncertain', reason: 'bounded_retry_policy_unverified', ...fields };
    }
    if (retry.used >= retry.limit) return { kind: 'retry_exhausted', reason: 'retry_limit_reached', ...fields, retry_at: retry.due_at };
    if (retry.due_at > clock()) return waiting('retry_not_due', { ...fields, retry_at: retry.due_at }, retry.due_at);
    if (!validRetry(retry, original, scope, epoch)
      || (NATIVE_ACTIONS.has(original.kind) && retry.action.attempt.dispatch_id === proof.lineage.dispatch_id)) {
      return { kind: 'effect_uncertain', reason: 'retry_subject_unverified', ...fields };
    }
    return act(retry.action, proof, retry.due_at);
  }

  if (snapshot.unresolved.length) return outcome(await reconcile(snapshot.unresolved[0]));
  const next = snapshot.admitted.length ? snapshot.admitted : snapshot.eligible;
  if (next.length) {
    const work = next[0];
    const action = work?.action;
    if (!validAction(action, scope, epoch, work?.kind === 'human_action') || action.kind === 'integration_landing') {
      return outcome(unavailable('epic_snapshot', 'committed_action_unverified', 'current_exact_subject'));
    }
    if (work.kind === 'human_action' && locator(work.reason)) {
      return outcome({ kind: 'human_action', reason: work.reason, ...bound(action) });
    }
    if (work.kind !== 'action') return outcome(unavailable('epic_snapshot', 'unknown_work_disposition', 'committed_front', bound(action)));
    return outcome(await act(action));
  }
  if (snapshot.waits.length) {
    const target = snapshot.waits.reduce((earliest, wait) => wait.due_at < earliest.due_at ? wait : earliest);
    return outcome(waiting('scoped_wait_pending', bound(target.action), target.due_at));
  }
  if (!locator(snapshot.settled)) return outcome(waiting('admitted_obligations_unsettled'));
  const integration = snapshot.integration;
  if (integration?.kind === 'pending') return outcome(waiting('integration_landing_unconfirmed'));
  const action = integration?.action;
  if (!validAction(action, scope, epoch) || action.kind !== 'integration_landing') {
    return outcome(unavailable('integration_landing', 'integration_subject_unverified', 'current_integration_target'));
  }
  const fields = bound(action);
  if (integration.kind === 'human_action' && positive(action.pr) && locator(integration.reason)) {
    return outcome({ kind: 'human_action', reason: integration.reason, ...fields });
  }
  if (!['check_landing', 'not_required'].includes(integration.kind)
    || (integration.kind === 'check_landing' ? !positive(action.pr) : action.pr !== null)) {
    return outcome(unavailable('integration_landing', 'integration_disposition_unknown', 'current_integration_target', fields));
  }
  const checked = await verify(action);
  if (checked.result) return outcome(checked.result);
  const { proof } = checked;
  const required = integration.kind === 'check_landing';
  const needed = missingEvidence(proof.evidence, required ? ['integration_landing', 'target_reachability'] : ['integration_policy']);
  const landing = required ? proof.facts?.landing_oid : null;
  if (needed || proof.facts?.integration !== (required ? 'landed' : 'not_required')
    || (required && !oid(landing)) || snapshot.valid_until <= clock()) {
    return outcome(waiting('integration_landing_unconfirmed', { ...fields, evidence_needed: needed || 'current_integration_landing' }));
  }
  return outcome({ kind: 'complete', ...fields, evidence: { ...proof.evidence, settled_obligations: snapshot.settled }, landing_oid: landing });
}

module.exports = Object.freeze({ runIteration });
