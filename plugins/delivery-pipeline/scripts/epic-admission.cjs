'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { execFileSync } = require('node:child_process');
const { withLock, lockDirFor, runReservedGit, sleepSync } = require('./lock.cjs');
const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey, resourceKey, digest } = require('./run-store.cjs');
const { readPublishedUnlocked, matchesPublicationHead } = require('./wait-events.cjs');
const {
  authenticateEpicBinding, authenticateEpicObserver, graphEpicRecords, readEpicView, successorHandoffDigest,
  trackerJiraKey, trackerPolicyEnabled,
} = require('./front.cjs');
const { projectPhaseDependencies, normalizeTicketId } = require('./phase-dependencies.cjs');
const { loadConfig } = require('./pipeline-config.cjs');
const { repositoryIdentity, GIT_SCOPE_KEYS } = require('./architecture-target.cjs');
const { normalizeOrigin } = require('./repo-resolve.cjs');
const { verifiesPrBinding } = require('./ticket-pr-match.cjs');
const { bindEffectTarget, createRunController, effectProcessPresent } = require('./run-controller.cjs');
const { createCapacityCoordinator } = require('./capacity-lease.cjs');
const { resolveTicketBase, MAX_BYTES } = require('./ticket-base.cjs');
const { nonPrimaryParents, cascadeInputs } = require('./diamond-parents.cjs');
const { ensureDependencies } = require('./worktree-deps.cjs');
const { proveReachability } = require('./run-reachability.cjs');
const { activeDrift } = require('./drift-record.cjs');
const { activeDispatches } = require('./dispatch-record.cjs');
const { statusIgnoringScratch } = require('./conveyor-scratch.cjs');

const PROOF_TTL_MS = 30_000;
const STAGES = { claim: 'pending', setup: 'setup', native: 'prepared' };
const GUARD_BUCKETS = ['fix', 'finalize', 'merge'];
const DUTIES = {
  'ci-fix': ['fix'], 'review-fix': ['fix', 'finalize'], 'arch-review': ['finalize', 'merge'],
  finalize: ['finalize'], merge: ['merge'], rerun: ['fix'], retarget: ['merge', 'finalize'],
};
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SELECTOR = /^(?:successor|guard|duty)-[a-f0-9-]{36}$/;

function hold(code, reason) {
  throw Object.assign(new Error(reason), { code });
}

function boundedFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) hold('SOURCE_UNAVAILABLE', 'expected a bounded planning source');
  return fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
}

function planDigest(graphDir, row) {
  const root = path.resolve(graphDir, '..', '..');
  if (typeof row?.plan !== 'string') return null;
  try {
    const file = path.resolve(root, row.plan);
    if (!file.startsWith(root + path.sep) || fs.realpathSync(file) !== file) return null;
    return crypto.createHash('sha256').update(boundedFile(file)).digest('hex');
  } catch { return null; }
}

function policyFingerprint(config) {
  return digest([config.jira_todo_statuses, config.integration_mode, config.auto_merge,
    config.merge_without_ci, config.max_concurrent_agents, config.repos]);
}

function candidateDigests({ graphDir, tickets, state, observation, ids }) {
  const result = {};
  const plans = new Map();
  const scheduling = observation.scheduling;
  for (const id of ids) {
    if (!Object.hasOwn(tickets, id) || !Object.hasOwn(state, id)) continue;
    const relevant = new Set([id]);
    for (const dep of relevant) {
      for (const dependency of tickets[dep]?.depends_on || []) relevant.add(dependency);
      const into = state[dep]?.merged_into;
      if (into && into !== tickets[dep]?.epic) {
        for (const [member, row] of Object.entries(tickets)) {
          if (String(row.phase) === String(tickets[id].phase) && row.repo === tickets[id].repo
              && (row.branch === into || state[member]?.pr_branch === into)) relevant.add(member);
        }
      }
    }
    const row = tickets[id];
    if (!plans.has(row.plan)) plans.set(row.plan, planDigest(graphDir, row));
    result[id] = digest({
      source: plans.get(row.plan),
      facts: [...relevant].sort().map(key => {
        const board = state[key];
        const verifiedPr = verifiesPrBinding(board, key, board?.repo ?? board?.pr_binding?.repo);
        return [key, tickets[key], observation.tickets[key], board && {
          ready: board.ready, needs_pr: board.needs_pr, blocked_by: board.blocked_by,
          branch: board.branch, base: board.base, base_oid: board.base_oid,
          pr_base_sha: board.pr_base_sha, pr_binding: board.pr_binding, pr_branch: board.pr_branch,
          cascade_merge: board.cascade_merge,
          merge_sha: board.merge_sha, merged_into: board.merged_into, epic_retired: board.epic_retired,
          integration_branch: board.integration_branch, dependency_epoch: board.dependency_epoch,
          dependency_digest: board.dependency_digest, repo_resolution: board.repo_resolution,
          unverified_pr: board.unverified_pr, verified_pr: verifiedPr,
          matched_by: verifiedPr ? undefined : board.matched_by,
        }, Boolean(scheduling.drifted?.[key]), Boolean(scheduling.escalated?.[key]), scheduling.admission_eligibility?.[key]];
      }),
      policy: scheduling.admission_policy,
    });
  }
  return result;
}

function repositoryAndRoot(worktree, env = process.env) {
  if (GIT_SCOPE_KEYS.some(key => env[key])) hold('REPO_UNRESOLVED', 'Git environment redirects the checkout');
  const root = fs.realpathSync(worktree);
  const local = git(root, ['rev-parse', '--show-toplevel'], env);
  if (local !== root) hold('REPO_UNRESOLVED', 'execution checkout must name the exact Git worktree');
  const common = commonDirectory(root, env);
  const configured = git(root, ['config', '--local', '--get-all', 'remote.origin.url'], env);
  const urls = [configured, git(root, ['remote', 'get-url', '--all', 'origin'], env),
    git(root, ['remote', 'get-url', '--push', '--all', 'origin'], env)];
  if (urls.some(url => !url || url.startsWith('-') || /[\u0000-\u001f\u007f]/.test(url)) || new Set(urls).size !== 1) {
    hold('REPO_UNRESOLVED', 'checkout origin is ambiguous or redirected');
  }
  for (const key of ['remotes.origin', 'remote.origin.vcs']) {
    try { git(root, ['config', '--get-all', key], env); }
    catch (error) {
      if (error.status === 1 && !error.stderr) continue;
      hold('REPO_UNRESOLVED', 'could not verify the checkout origin configuration');
    }
    hold('REPO_UNRESOLVED', 'checkout origin uses an alternate remote group or helper');
  }
  const slug = normalizeOrigin(configured);
  if (slug) {
    if (/^https?:\/\/[^/]*@/i.test(configured)) hold('REPO_UNRESOLVED', 'use the Git credential helper for the execution origin');
    return { root, common, repository: 'github:' + slug.toLowerCase(), slug };
  }
  if (configured.startsWith('file://') || configured && !configured.includes(':')) {
    const remote = configured.startsWith('file://') ? fileURLToPath(configured) : path.resolve(root, configured);
    return { root, common, repository: 'git:' + commonDirectory(remote, env), slug: null };
  }
  return hold('REPO_UNRESOLVED', 'checkout origin identity is unsupported');
}

function git(cwd, args, env = process.env) {
  return execFileSync('git', ['-C', cwd, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 1024 * 1024,
  }).trim();
}

function commonDirectory(cwd, env) {
  return repositoryIdentity(cwd, {
    execFileSync: (file, args, options) => execFileSync(file, ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args],
      { ...options, env }),
  });
}

function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function context(input, options = {}, guardScope = false) {
  const graphDir = fs.realpathSync(input.graphDir);
  const env = { ...process.env, ...options.env };
  const store = createGraphRunStore(graphDir, { now: options.now });
  let reference = env.SHIPYARD_EPIC_BINDING;
  if (options.native === true) {
    const selector = input.guard || input.claim;
    if (!SELECTOR.test(selector || '') || env.SHIPYARD_EPIC_ATTEMPT !== selector) {
      hold('ATTEMPT_UNKNOWN', 'the native process has no detached attempt linkage');
    }
    const deadline = Date.now() + 1000;
    let matches;
    do {
      matches = Object.values(store.read().epics || {}).filter(record => {
        const entry = record.checkpoint.recovery.admission?.attempts[selector];
        return entry?.detached_pid === process.pid && entry.dispatched === 'linked' && entry.epoch === record.owner.epoch;
      });
      if (matches.length || Date.now() >= deadline) break;
      sleepSync(20);
    } while (true);
    if (matches.length !== 1) hold('RECONCILE_REQUIRED', 'the detached process has no matching durable dispatch');
    const [record] = matches;
    reference = { ...record.identity, epoch: record.owner.epoch, lease_id: record.owner.lease_id };
  }
  const binding = (guardScope ? authenticateEpicObserver : authenticateEpicBinding)(graphDir, reference);
  const root = path.resolve(graphDir, '..', '..');
  return {
    graphDir, root, binding, env, key: epicKey(binding),
    store,
    effects: createRepositoryEffectStore({ now: options.now }), options,
  };
}

function withView(ctx, operation, { proof, relaxedTracker = false } = {}) {
  const locks = lockDirFor(ctx.root);
  return withLock(locks, 'tracker-record', () => withLock(locks, 'state', () =>
    ctx.store.transact((facts, now) => {
      const published = readPublishedUnlocked(ctx.graphDir);
      if (!published.ok || !published.observation.admission || !matchesPublicationHead(ctx.graphDir, facts.publication_head)) {
        hold('RESYNC_REQUIRED', 'the committed admission publication does not match the run-store anchor');
      }
      const { valid, config } = loadConfig(ctx.root);
      const policy = policyFingerprint(config);
      if (!valid || policy !== published.observation.scheduling?.admission_policy) {
        hold('RESYNC_REQUIRED', 'admission policy differs from the committed publication');
      }
      const record = facts.epics?.[ctx.key];
      if (!record || record.owner.expires_at <= now || record.owner.epoch !== ctx.binding.epoch
          || record.owner.lease_id !== ctx.binding.lease_id) hold('SESSION_FENCED', 'the epic owner changed');
      const declared = JSON.parse(boundedFile(path.join(ctx.graphDir, 'tickets.json')));
      const projection = projectPhaseDependencies(declared.tickets,
        new Set(Object.values(facts.epics).filter(epic => epic.mode === 'active')));
      if (projection.errors.length) hold('RESYNC_REQUIRED', 'effective dependencies could not be verified');
      const trackerRecords = proof ? { [proof.ticket]: { jira_key: proof.jira, verdict: 'eligible' } } : {};
      const schedulingOverrides = { trackerRecords,
        drifted: activeDrift(ctx.root), dispatched: activeDispatches(ctx.root, published.state),
        ...(relaxedTracker ? { trackerStatuses: [] } : {}),
      };
      const view = readEpicView({ graphDir: ctx.graphDir, epicBinding: ctx.binding, stateLocked: true,
        ...(record.mode === 'legacy' ? {} : { published, schedulingOverrides }) });
      if (!view.ok) hold(view.code, view.reason);
      const recovery = record.checkpoint.recovery;
      recovery.admission ??= { attempts: {} };
      const attempts = recovery.admission.attempts;
      return operation({ now, published, policy, config, record, attempts, view, tickets: projection.tickets });
    }), { label: 'epic admission state' }), { label: 'epic admission tracker' });
}

function candidate(ctx, snapshot, id, { requirePlan = true } = {}) {
  const { published, view, tickets, record } = snapshot;
  const row = tickets[id];
  const board = view.state[id];
  const member = record.members.find(entry => entry.ticket === id);
  const lineage = published.observation.admission;
  const revision = lineage.candidates[id];
  const plan = planDigest(ctx.graphDir, row);
  if (!view.authorizedIds.includes(id) || !member || !row || !board || requirePlan && !plan || !revision
      || revision.digest !== candidateDigests({
        graphDir: ctx.graphDir, tickets, state: published.state, observation: published.observation, ids: [id],
      })[id]) hold('CANDIDATE_CHANGED', 'the ticket, plan or effective dependencies require a fresh publication');
  const watermark = Date.parse(published.metadata.observed_at);
  if (!Number.isFinite(watermark) || watermark > snapshot.now) {
    hold('RESYNC_REQUIRED', 'the publication observation time is unverified');
  }
  return {
    id, row, board, member, plan, watermark, revision: revision.revision, digest: revision.digest,
    reset_epoch: lineage.reset_epoch, jira: trackerJiraKey(row),
  };
}

function attemptFor(snapshot, selector, kind = 'successor') {
  if (!SELECTOR.test(selector || '') || !selector.startsWith(kind + '-')) hold('ATTEMPT_UNKNOWN', 'a durable attempt is required');
  const entry = snapshot.attempts[selector];
  if (!entry || entry.kind !== kind || entry.epoch !== snapshot.record.owner.epoch && kind === 'successor') {
    hold('ATTEMPT_UNKNOWN', 'the attempt is missing or belongs to a prior owner');
  }
  return entry;
}

function sameCandidate(entry, facts, snapshot) {
  return facts.id === entry.ticket && facts.member.repository === entry.repository && facts.jira === entry.jira
    && facts.revision === entry.revision && facts.digest === entry.digest && facts.reset_epoch === entry.reset_epoch
    && snapshot.policy === entry.policy && facts.watermark >= entry.watermark;
}

function sameRetrySubject(entry, subject) {
  if (entry.kind !== subject.kind || entry.ticket !== subject.ticket) return false;
  return subject.kind === 'successor' ? entry.plan === subject.plan
    : entry.action === subject.action && entry.member.head_oid === subject.member.head_oid;
}

// @invariant: one comment retry per subject, counted over every stored attempt of every epoch.
function commentRetryUsed(attempts, subject) {
  return Object.values(attempts).some(entry => entry.comment_retry && sameRetrySubject(entry, subject));
}

function commentRetryFor(attempts, subject) {
  if (commentRetryUsed(attempts, subject)) return {};
  const found = Object.values(attempts).find(entry => entry.comment_finding && sameRetrySubject(entry, subject));
  return found ? { comment_retry: { previous: found.attempt, ...structuredClone(found.comment_finding) } } : {};
}

function trackerChallenge(input, options = {}) {
  const ctx = context(input, options);
  return withView(ctx, snapshot => {
    const id = normalizeTicketId(input.ticket);
    const stage = input.stage;
    if (!Object.hasOwn(STAGES, stage) || stage !== 'claim' && !input.claim) hold('USAGE', 'stage and attempt selectors are required');
    const facts = candidate(ctx, snapshot, id);
    let entry;
    if (input.claim) entry = attemptFor(snapshot, input.claim);
    else {
      if (!snapshot.view.front.actionable.execute.includes(id)) hold('NOT_ACTIONABLE', 'the scoped front cannot dispatch this ticket');
      if (unpublishedCommit(snapshot.attempts, id, snapshot.view.state[id], snapshot.record)) hold('PUBLICATION_REQUIRED', 'the ticket has a committed executor result to publish');
      const prior = Object.values(snapshot.attempts).find(other => other.kind === 'successor' && other.ticket === id
        && !['settled', 'invalid'].includes(other.status) && other.epoch === snapshot.record.owner.epoch);
      if (prior && (prior.status !== 'pending' || prior.reserving)) {
        hold('RECONCILE_REQUIRED', 'the ticket has an outstanding successor attempt: ' + prior.attempt);
      }
      if (prior && sameCandidate(prior, facts, snapshot)) entry = prior;
      else {
        if (prior) prior.status = 'invalid';
        const attempt = 'successor-' + crypto.randomUUID();
        const subject = { kind: 'successor', ticket: id, plan: facts.plan };
        entry = snapshot.attempts[attempt] = {
          ...subject, attempt, status: 'pending', jira: facts.jira, policy: snapshot.policy,
          repository: facts.member.repository, epoch: snapshot.record.owner.epoch,
          revision: facts.revision, digest: facts.digest, reset_epoch: facts.reset_epoch, watermark: facts.watermark,
          ...commentRetryFor(snapshot.attempts, subject),
        };
      }
    }
    if (entry.reserving) hold('RECONCILE_REQUIRED', 'the ticket has an outstanding successor reservation: ' + entry.attempt);
    if (!sameCandidate(entry, facts, snapshot) || entry.status !== STAGES[stage]) {
      hold('CANDIDATE_CHANGED', 'the tracker stage needs a current attempt and ticket snapshot');
    }
    const trackerRequired = trackerPolicyEnabled(snapshot.config.jira_todo_statuses);
    if (trackerRequired && !entry.jira) hold('TRACKER_REQUIRED', 'the scoped ticket has no Jira key');
    const previous = entry.tracker;
    if (previous?.issued_at > snapshot.now) hold('TRACKER_STALE', 'the observation clock precedes the prior issued stage');
    if (previous?.stage === stage && ['issued', 'confirmed'].includes(previous.state) && previous.expires_at > snapshot.now) {
      hold('TRACKER_PENDING', 'the coordinator already holds a live tracker challenge');
    }
    const inherited = Number(ctx.env.SHIPYARD_ADMISSION_DEADLINE_MS);
    const deadline = Math.min(snapshot.now + PROOF_TTL_MS, snapshot.record.owner.expires_at,
      inherited > 0 ? inherited : Infinity);
    if (deadline <= snapshot.now) hold('TRACKER_STALE', 'the coordinator observation deadline elapsed');
    const challenge = {
      stage, nonce: crypto.randomUUID(), issued_at: snapshot.now, expires_at: deadline,
      state: trackerRequired ? 'issued' : 'confirmed', watermark: facts.watermark,
    };
    entry.tracker = challenge;
    return { claim: entry.attempt, stage, challenge: challenge.nonce, jira_key: entry.jira,
      expires_at: challenge.expires_at, tracker_required: trackerRequired };
  }, { relaxedTracker: true });
}

function recordTracker(input, options = {}) {
  const ctx = context(input, options);
  return withView(ctx, snapshot => {
    const entry = attemptFor(snapshot, input.claim);
    const facts = candidate(ctx, snapshot, normalizeTicketId(input.ticket));
    const proof = entry.tracker;
    if (!sameCandidate(entry, facts, snapshot) || !proof || proof.nonce !== input.challenge
        || proof.state !== 'issued' || proof.expires_at <= snapshot.now || proof.issued_at > snapshot.now
        || proof.watermark > facts.watermark || entry.status !== STAGES[proof.stage]) {
      hold('TRACKER_STALE', 'the tracker response cannot be recorded for this attempt');
    }
    const status = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';
    const allowed = snapshot.config.jira_todo_statuses.map(value => value.trim().toLowerCase());
    const eligible = !input.unknown && input.assignee === 'none' && allowed.includes(status);
    proof.state = eligible ? 'confirmed' : 'denied';
    if (!eligible && proof.stage !== 'claim') entry.status = 'invalidated';
    return { claim: entry.attempt, stage: proof.stage, eligible, expires_at: proof.expires_at };
  });
}

function checkStage(entry, stage, facts, snapshot) {
  const proof = entry.tracker;
  if (!sameCandidate(entry, facts, snapshot) || proof?.stage !== stage || proof.state !== 'confirmed'
      || proof.issued_at > snapshot.now || proof.expires_at <= snapshot.now || proof.watermark > facts.watermark
      || entry.status !== STAGES[stage]) hold('TRACKER_REQUIRED', 'the attempt needs a fresh confirmed tracker stage');
}

function retiredAttempt(record, entry) {
  const retired = record?.checkpoint?.recovery?.retired_attempts?.[entry.attempt];
  return retired?.ticket === entry.ticket && OID.test(retired.head || '') ? retired : null;
}

function unpublishedCommit(attempts, ticket, board, record) {
  return !board?.pr && !board?.pr_binding && Object.values(attempts).some(entry => entry.kind === 'successor' && entry.ticket === ticket
    && entry.status === 'settled' && entry.dispatched === 'linked' && entry.native_dispatch?.spawn_started === true
    && entry.native_dispatch.quiescent === true && /^[a-f0-9]{64}$/.test(entry.native_dispatch.result_digest || '')
    && !retiredAttempt(record, entry));
}

function scopedFront(input, options = {}) {
  const ctx = context(input, options);
  return withView(ctx, ({ attempts, config, view, record }) => {
    const claimed = new Set(Object.values(attempts).filter(entry => entry.kind === 'successor' &&
      (entry.reserving || !['pending', 'invalid', 'settled'].includes(entry.status))).map(entry => entry.ticket));
    const pending = view.front.actionable.execute.filter(ticket => !claimed.has(ticket)
      && !unpublishedCommit(attempts, ticket, view.state[ticket], record));
    const trackerRequired = trackerPolicyEnabled(config.jira_todo_statuses);
    return {
      kind: pending.length ? (trackerRequired ? 'tracker' : 'candidate') : view.front.fixpoint && !claimed.size ? 'complete' : 'wait',
      candidates: trackerRequired ? [] : pending, tracker_candidates: trackerRequired ? pending : [],
      wait_targets: view.waitTargets,
    };
  }, { relaxedTracker: true });
}

function capacity(ctx, config, runtime) {
  const provider = ctx.env.SHIPYARD_CAPACITY_PROVIDER;
  const accountScope = ctx.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE || ctx.env.SHIPYARD_ACCOUNT_SCOPE;
  const storeDir = ctx.env.SHIPYARD_CAPACITY_STORE;
  if (!['claude', 'codex'].includes(runtime) || provider !== (runtime === 'claude' ? 'anthropic' : 'openai')) {
    hold('CAPACITY_UNKNOWN', 'the configured capacity provider does not match the runtime');
  }
  if (!accountScope?.trim() || !storeDir?.trim()) hold('CAPACITY_UNKNOWN', 'the shared capacity account or store is unavailable');
  return createCapacityCoordinator({
    provider, accountScope, storeDir, projectId: ctx.graphDir, max: config.max_concurrent_agents,
    now: ctx.options.now,
  });
}

function resource(repository, kind, value) {
  return { repository, kind, value };
}

function effectEntry(ctx, snapshot, entry, resources, action, { head, base, branch, details }) {
  const operation = { action, head, base, branch, canonical_branch: branch, details };
  const effect = { identity: snapshot.record.identity, intent_id: entry.attempt, operation, resources,
    fingerprint: digest({ operation, resources }), owner_id: snapshot.record.owner.owner_id,
    epoch: snapshot.record.owner.epoch, lease_id: snapshot.record.owner.lease_id };
  const key = intentKey(ctx.binding, entry.attempt);
  return { effect, key };
}

function guardOwnerMode(record, binding, marker) {
  const legacy = record?.mode === 'legacy' && record.restart?.stage === 'complete';
  return (record?.mode === 'active' || legacy) && !record.requested_mode
    && (!record.restart || record.restart.stage === 'complete')
    && record.owner.epoch === binding.epoch && record.owner.lease_id === binding.lease_id
    && marker?.mode === 'active' && Boolean(marker.legacy_targets) === legacy
    && marker.epoch === binding.epoch && marker.lease_id === binding.lease_id;
}

function assertProtection(ctx, snapshot, shared, kind) {
  const marker = shared.protections[ctx.key];
  if (!guardOwnerMode(snapshot.record, ctx.binding, marker)
      || snapshot.record.mode === 'legacy' && !['guard', 'duty'].includes(kind)) {
    hold('SESSION_FENCED', 'repository protection changed');
  }
  return marker;
}

function checkGuardTargets(ctx, snapshot, shared, members) {
  const marker = shared.protections[ctx.key];
  for (const member of members) {
    const refs = new Set([member.head, member.canonical_branch, member.base].map(branch => 'refs/heads/' + branch));
    if (!snapshot.record.members.some(item => item.repository === member.repository && item.ticket === member.ticket
      && item.branch === 'refs/heads/' + member.canonical_branch)) {
      hold('EPIC_MEMBERSHIP_MISMATCH', 'the guard PR is outside the registered epic membership');
    }
    if (snapshot.record.mode === 'legacy') {
      if (!marker?.legacy_targets?.some(item => item.repository === member.repository && item.kind === 'ticket'
          && item.value === member.ticket) || require('./lock.cjs').gitGuardStatus(member.checkout).mode !== 'active') {
        hold('EFFECT_HELD', 'the legacy guard requires its registered member and upgraded Git lifetime guard');
      }
      if (Object.values(shared.intents).some(effect => effect.status !== 'settled'
          && (effect.epoch === null || epicKey(effect.identity) !== ctx.key)
          && effect.resources.some(item => item.repository === member.repository
            && (item.kind === 'pr' && item.value === member.pr || item.kind === 'ref' && refs.has(item.value))))) {
        hold('EFFECT_HELD', 'another effect reserves the legacy PR or branch');
      }
    }
    if (Object.entries(shared.protections).some(([key, marker]) => key !== ctx.key
        && (marker.legacy_targets || marker.targets).some(item => item.repository === member.repository
          && (item.kind === 'ref' && refs.has(item.value) || item.kind === 'pr' && item.value === member.pr
            || item.kind === 'ticket' && item.value === member.ticket)))) {
      hold('EFFECT_HELD', 'the guard PR or branch is registered to another epic');
    }
  }
}

function reserve(ctx, snapshot, entry, resources, action, observed, nativeSlot) {
  const { effect, key } = effectEntry(ctx, snapshot, entry, resources, action, observed);
  const requested = new Set(effect.resources.map(resourceKey));
  const intersects = targets => targets.some(item => requested.has(resourceKey(item)));
  const admission = nativeSlot ? capacity(ctx, snapshot.config, entry.runtime) : null;
  return ctx.effects.transact(shared => {
    assertProtection(ctx, snapshot, shared, entry.kind);
    checkGuardTargets(ctx, snapshot, shared, entry.members || (entry.member ? [entry.member] : []));
    if (shared.intents[key] || snapshot.record.checkpoint.intents[key]) hold('RECONCILE_REQUIRED', 'the attempt has an unresolved repository reservation');
    if (Object.entries(shared.protections).some(([identity, marker]) => identity !== ctx.key && intersects(marker.legacy_targets || marker.targets))
        || Object.values(shared.intents).some(other => other.status !== 'settled' && intersects(other.resources))) {
      hold('EFFECT_HELD', 'the repository target is already reserved');
    }
    if (admission) {
      const slot = admission.reserveAttempt({ attempt: entry.attempt, fingerprint: effect.fingerprint, role: entry.kind });
      if (slot.reason === 'capacity-full' && slot.coverage === 'shared') return null;
      if (!slot.admitted || !slot.created) hold('CAPACITY_HELD', 'shared capacity is unavailable or needs reconciliation');
    }
    shared.intents[key] = { ...effect, status: 'linked' };
    snapshot.record.checkpoint.intents[key] = { ...effect, status: 'linked' };
    return effect.fingerprint;
  });
}

function checkReservation(ctx, snapshot, entry, members = entry.members || (entry.member ? [entry.member] : [])) {
  const key = intentKey(ctx.binding, entry.attempt);
  const shared = ctx.effects.read();
  assertProtection(ctx, snapshot, shared, entry.kind);
  checkGuardTargets(ctx, snapshot, shared, members);
  const claim = shared.intents[key];
  const local = snapshot.record.checkpoint.intents[key];
  if (!claim || claim.status !== 'linked' || local?.status !== 'linked' || digest(claim) !== digest(local)
      || entry.epoch !== ctx.binding.epoch || claim.epoch !== entry.epoch || claim.lease_id !== ctx.binding.lease_id
      || claim.fingerprint !== entry.fingerprint) {
    hold('RECONCILE_REQUIRED', 'the durable attempt and repository reservation disagree');
  }
  if (entry.runtime && !capacity(ctx, snapshot.config, entry.runtime).hasAttempt(entry.attempt, claim.fingerprint).reserved) {
    hold('CAPACITY_HELD', 'the attempt has no authoritative capacity reservation');
  }
  return claim;
}

function checkout(ctx, facts) {
  const directory = facts.row.repo ? facts.board.repo_resolution?.repository_root : ctx.root;
  if (!directory || facts.row.repo && facts.board.repo_resolution?.executable !== true) {
    hold('REPO_UNRESOLVED', 'the scoped member has no verified execution checkout');
  }
  const observed = repositoryAndRoot(directory, ctx.env);
  if (observed.repository !== facts.member.repository) hold('REPO_UNRESOLVED', 'execution checkout does not match approved membership');
  return observed;
}

function exactPr(ctx, repo, number, directory) {
  const read = ctx.options.observePr || ((slug, pr, cwd) => {
    const raw = execFileSync('gh', ['pr', 'view', String(pr), '--repo', slug, '--json',
      'number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository'], {
      cwd, env: ctx.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
    });
    return JSON.parse(raw);
  });
  const pr = read(repo, number, directory);
  if (pr?.number !== number || pr.isCrossRepository !== false || !OID.test(pr.headRefOid || '')
      || !OID.test(pr.baseRefOid || '')) hold('PR_UNVERIFIED', 'the live PR identity is incomplete or cross-repository');
  return pr;
}

function remoteOid(ctx, repo, branch) {
  if (!/^[\w./-]+$/.test(branch || '') || branch.startsWith('-') || branch.includes('..')) {
    hold('BASE_PROOF_REQUIRED', 'the live base branch is invalid');
  }
  const ref = 'refs/heads/' + branch;
  const controls = repo.slug ? [] : ['--upload-pack=git -c maintenance.auto=false -c gc.auto=0 upload-pack'];
  const [oid, observed] = git(repo.root, ['ls-remote', '--exit-code', '--refs', ...controls, 'origin', ref], ctx.env).split('\t');
  if (observed !== ref || !OID.test(oid || '')) hold('BASE_PROOF_REQUIRED', 'origin did not identify one exact base');
  return oid;
}

function resolveSelectedBase(ctx, facts, snapshot, repo) {
  const parent = facts.row.primary_parent;
  const handoffDigest = successorHandoffDigest(snapshot.record, snapshot.published, parent, facts.id);
  if (handoffDigest === undefined) hold('BASE_PROOF_REQUIRED', 'the parent handoff is not verified in the current publication');
  let handoff;
  if (handoffDigest !== null) {
    const controller = createRunController();
    const owner = controller.attachEpic(ctx.graphDir, ctx.binding);
    handoff = controller.readMergeHandoff(owner, parent, facts.id);
    if (!handoff || digest(handoff) !== handoffDigest) {
      hold('BASE_PROOF_REQUIRED', 'the verified handoff no longer matches the current publication');
    }
    const carrier = Object.entries(snapshot.tickets).find(([id, row]) =>
      String(row.phase) === String(facts.row.phase) && row.repo === facts.row.repo
        && snapshot.published.state[id]?.status === 'pr-open'
        && (snapshot.published.state[id].pr_branch || row.branch) === handoff.target);
    if (carrier) {
      const [id] = carrier;
      const board = snapshot.published.state[id];
      if (!verifiesPrBinding(board, id, repo.slug)) hold('BASE_PROOF_REQUIRED', 'stack carrier has no verified PR');
      handoff = { ...handoff, carrier: { ticket: id, number: board.pr, branch: board.pr_binding.branch,
        headOid: board.head_sha, base: board.pr_base } };
    }
  }
  const base = resolveTicketBase({ ticket: facts.id, requestedBase: facts.row.pr_base,
    graph: { tickets: snapshot.tickets }, state: snapshot.published.state, graphDir: ctx.graphDir,
    authority: { graphDir: ctx.graphDir, ticket: facts.id, repo: repo.slug, handoff }, strict: true, git: {
      resolveRef: ref => git(repo.root, ['rev-parse', '--verify', ref + '^{commit}'], ctx.env),
      isAncestor: (from, to) => {
        try { git(repo.root, ['merge-base', '--is-ancestor', from, to], ctx.env); return true; }
        catch { return false; }
      },
    },
  });
  if (facts.board.base_oid !== base.oid) {
    hold('BASE_MOVED', 'the selected base is missing from or differs from the publication');
  }
  if (handoff) {
    try { git(repo.root, ['merge-base', '--is-ancestor', handoff.landingOid, base.oid], ctx.env); }
    catch { hold('BASE_ANCESTRY_MISMATCH', 'the selected base no longer contains the verified landing'); }
  }
  return { ...base, handoff_digest: handoffDigest };
}

function pickBase(ctx, facts, snapshot, repo) {
  const base = resolveSelectedBase(ctx, facts, snapshot, repo);
  const subject = base.proof?.kind === 'stack-landing' ? base.proof.carrier : base.proof;
  if (subject) {
    const board = snapshot.published.state[subject.ticket];
    const live = exactPr(ctx, repo.slug, subject.number, repo.root);
    if (live.state !== 'OPEN' || live.headRefName !== subject.branch || live.headRefOid !== board.head_sha
        || live.baseRefName !== board.pr_base || live.baseRefOid !== board.pr_base_sha) {
      hold('BASE_PROOF_REQUIRED', 'the PR carrying the selected base moved');
    }
  }
  if (remoteOid(ctx, repo, base.base) !== base.oid) hold('BASE_MOVED', 'origin moved the selected base; recompute before preparation');
  const inherited = {};
  if (nonPrimaryParents(facts.id, snapshot.tickets).length) {
    const cascade = cascadeInputs(facts.id, snapshot.tickets, ctx.graphDir, { state: snapshot.published.state, repository: repo.slug });
    const branches = new Map([[facts.row.epic, null], ...cascade]);
    for (const [branch, head] of branches) {
      const oid = branch === base.base ? base.oid : remoteOid(ctx, repo, branch);
      if (head && head !== oid || git(repo.root, ['rev-parse', '--verify', 'refs/remotes/origin/' + branch + '^{commit}'], ctx.env) !== oid) {
        hold('BASE_MOVED', 'a same-phase dependency lacks its current tracking commit');
      }
      inherited[branch] = oid;
    }
  }
  return { ...base, inherited };
}

function readSuccessor(ctx, input, stage) {
  return withView(ctx, snapshot => {
    const entry = attemptFor(snapshot, input.claim);
    const facts = candidate(ctx, snapshot, normalizeTicketId(input.ticket));
    checkStage(entry, stage, facts, snapshot);
    if (!snapshot.view.front.actionable.execute.includes(facts.id)) {
      hold('NOT_ACTIONABLE', 'the claimed successor no longer has a current execution duty');
    }
    if (stage !== 'claim') checkReservation(ctx, snapshot, entry);
    return { snapshot, facts, entry };
  }, { relaxedTracker: true });
}

function expectedWorktree(root, ticket, env) {
  const directory = path.resolve(root, env.SHIPYARD_WORKTREE_ROOT || path.join('..', '.wt-' + path.basename(root)));
  let parent = directory;
  for (;;) {
    try { return path.join(fs.realpathSync(parent), path.relative(parent, directory), ticket); }
    catch (error) {
      if (error.code !== 'ENOENT' || parent === path.dirname(parent)) throw error;
      parent = path.dirname(parent);
    }
  }
}

function trackingMatches(ctx, repo, base) {
  const refs = [[base.ref, base.oid], ...Object.entries(base.inherited).map(([branch, oid]) => [
    'refs/remotes/origin/' + branch, oid,
  ])];
  return refs.every(([ref, oid]) => {
    try { return git(repo.root, ['rev-parse', '--verify', ref + '^{commit}'], ctx.env) === oid; }
    catch { return false; }
  });
}

function commitSuccessor(ctx, observed, input, repo, base, retire) {
  const preliminary = observed.entry;
  const worktree = expectedWorktree(repo.root, preliminary.ticket, ctx.env);
  const recheck = snapshot => {
    const entry = attemptFor(snapshot, preliminary.attempt);
    const facts = candidate(ctx, snapshot, preliminary.ticket);
    checkStage(entry, 'claim', facts, snapshot);
    if (entry.tracker.nonce !== preliminary.tracker.nonce || !snapshot.view.front.actionable.execute.includes(entry.ticket)
        || !handoffMatches(base, snapshot, facts)
        || checkout(ctx, facts).common !== repo.common) hold('CANDIDATE_CHANGED', 'the scoped candidate or handoff changed');
    if (!trackingMatches(ctx, repo, base)) hold('BASE_MOVED', 'the claimed tracking base or dependencies moved');
    return { entry, facts };
  };
  withView(ctx, snapshot => {
    const { entry } = recheck(snapshot);
    if (entry.reserving) hold('RECONCILE_REQUIRED', 'the ticket has an outstanding successor reservation: ' + entry.attempt);
    capacity(ctx, snapshot.config, input.runtime);
    entry.reserving = true;
    entry.runtime = input.runtime;
  }, { proof: preliminary });
  const prepared = withView(ctx, snapshot => {
    const { entry, facts } = recheck(snapshot);
    if (!entry.reserving) hold('RECONCILE_REQUIRED', 'the successor reservation changed');
    const branch = facts.member.branch;
    const resources = [resource(entry.repository, 'ticket', entry.ticket), resource(entry.repository, 'ref', branch),
      resource(entry.repository, 'worktree', worktree)];
    if (facts.board.pr_binding?.number) resources.push(resource(entry.repository, 'pr', facts.board.pr_binding.number));
    const fingerprint = reserve(ctx, snapshot, entry, resources, 'create', {
      head: null, base: base.oid, branch,
      details: { ref: base.ref, worktree, plan: facts.plan, handoff: base.handoff_digest, runtime: entry.runtime,
        ...(retire && { retire }) },
    }, true);
    delete entry.reserving;
    if (fingerprint === null) return null;
    entry.worktree = worktree;
    entry.checkout = repo;
    entry.base = base;
    entry.branch = branch;
    entry.fingerprint = fingerprint;
    entry.tracker.state = 'consumed';
    entry.status = 'claimed';
    return structuredClone(entry);
  }, { proof: preliminary });
  if (prepared === null) hold('CAPACITY_HELD', 'shared capacity is full');
  return prepared;
}

function retiredBranch(ctx, record, facts, repo) {
  const branch = facts.member.branch;
  let head;
  try { head = git(repo.root, ['rev-parse', '--verify', '--quiet', branch + '^{commit}'], ctx.env); }
  catch (error) { if (error.status === 1) return null; throw error; }
  const attempts = record.checkpoint.recovery.admission?.attempts || {};
  const retired = Object.entries(record.checkpoint.recovery.retired_attempts || {}).some(([attempt, item]) =>
    item?.ticket === facts.id && item.branch === branch && item.head === head && attempts[attempt]?.ticket === facts.id);
  if (!retired) return null;
  const worktree = expectedWorktree(repo.root, facts.id, ctx.env);
  if (fs.existsSync(worktree)) {
    const status = statusIgnoringScratch(worktree, { forJudge: false });
    if (!status.ok || status.entries.length) hold('WORKTREE_PROOF_REQUIRED', 'the retired worktree holds uncommitted work');
  }
  return head;
}

function checkWorktree(ctx, entry) {
  const graph = JSON.parse(boundedFile(path.join(ctx.graphDir, 'tickets.json')));
  const proof = proveReachability({ repo: entry.checkout.root, worktree: entry.worktree,
    ticket: entry.ticket, branch: entry.branch.slice('refs/heads/'.length),
    base: entry.base.base, declared: graph.tickets[entry.ticket]?.files || [] });
  if (!proof.ok || proof.origin?.sha !== entry.base.oid || 'refs/remotes/' + proof.origin.ref !== entry.base.ref
      || fs.realpathSync(entry.worktree) !== entry.worktree
      || repositoryIdentity(entry.worktree) !== entry.checkout.common
      || git(entry.worktree, ['symbolic-ref', 'HEAD'], ctx.env) !== entry.branch) {
    hold('WORKTREE_PROOF_REQUIRED', 'prepared worktree does not match the pinned base, branch and graph');
  }
  for (const oid of Object.values(entry.base.inherited)) {
    try { git(entry.worktree, ['merge-base', '--is-ancestor', oid, 'HEAD'], ctx.env); }
    catch { hold('WORKTREE_PROOF_REQUIRED', 'prepared worktree lacks a pinned same-phase dependency'); }
  }
  return git(entry.worktree, ['rev-parse', 'HEAD'], ctx.env);
}

function checkedSelectedBase(ctx, entry, snapshot, facts) {
  if (digest(pickBase(ctx, facts, snapshot, entry.checkout)) !== digest(entry.base)) {
    hold('BASE_MOVED', 'the selected base changed during preparation');
  }
}

function handoffMatches(base, snapshot, facts) {
  const expected = successorHandoffDigest(snapshot.record, snapshot.published, facts.row.primary_parent, facts.id);
  return expected !== undefined && expected === (base.handoff_digest ?? null);
}

function resolveClaimBase(input) {
  const ctx = context(input);
  const subject = snapshot => {
    const entry = attemptFor(snapshot, input.claim);
    const facts = candidate(ctx, snapshot, normalizeTicketId(input.ticket));
    checkReservation(ctx, snapshot, entry);
    if (entry.status !== 'claimed' || !sameCandidate(entry, facts, snapshot) ||
        !snapshot.view.front.actionable.execute.includes(facts.id) || !handoffMatches(entry.base, snapshot, facts) ||
        input.requestedBase !== facts.row.pr_base) {
      hold('CANDIDATE_CHANGED', 'the worktree helper requires a current claimed candidate and canonical base');
    }
    return { entry, facts };
  };
  const { entry, facts, snapshot } = withView(ctx, current => ({ ...subject(current), snapshot: current }), { relaxedTracker: true });
  const repo = repositoryAndRoot(process.cwd(), ctx.env);
  if (digest(repo) !== digest(entry.checkout) || expectedWorktree(repo.root, entry.ticket, ctx.env) !== entry.worktree
      || (fs.existsSync(entry.worktree) && fs.realpathSync(entry.worktree) !== entry.worktree)) {
    hold('REPO_UNRESOLVED', 'the worktree helper is outside the claimed checkout or worktree path');
  }
  const selected = resolveSelectedBase(ctx, facts, snapshot, repo);
  const { inherited, ...expected } = entry.base;
  if (digest(selected) !== digest(expected)) {
    hold('BASE_MOVED', 'the worktree helper no longer observes the claimed base and dependencies');
  }
  withView(ctx, current => {
    subject(current);
    if (!trackingMatches(ctx, repo, entry.base)) hold('BASE_MOVED', 'the claimed tracking base or dependencies moved');
  }, { relaxedTracker: true });
  return { graph_dir: ctx.graphDir, ...selected, inherited };
}

async function prepare(input, options = {}) {
  const ctx = context(input, options);
  const observed = readSuccessor(ctx, input, 'claim');
  const repo = checkout(ctx, observed.facts);
  const base = pickBase(ctx, observed.facts, observed.snapshot, repo);
  if (observed.snapshot.record.owner.pid !== process.pid) {
    hold('PREPARE_OWNER_REQUIRED', 'the coordinator process holding the Git preparation authority must run prepare');
  }
  const retire = retiredBranch(ctx, observed.snapshot.record, observed.facts, repo);
  const entry = commitSuccessor(ctx, observed, input, repo, base, retire);
  let reportDirectory;
  try {
    checkedSelectedBase(ctx, entry, observed.snapshot, observed.facts);
    let granted = false;
    const controller = { linkEffect: () => withView(ctx, snapshot => {
      const current = attemptFor(snapshot, entry.attempt);
      const facts = candidate(ctx, snapshot, entry.ticket);
      const claim = checkReservation(ctx, snapshot, current);
      if (granted || current.status !== 'claimed' || !sameCandidate(current, facts, snapshot)
          || !snapshot.view.front.actionable.execute.includes(entry.ticket) || !handoffMatches(current.base, snapshot, facts)) {
        hold('RECONCILE_REQUIRED', 'the claimed preparation must be reconciled before retry');
      }
      if (!trackingMatches(ctx, repo, current.base)) hold('BASE_MOVED', 'the claimed tracking base or dependencies moved');
      granted = true;
      return { granted, claim };
    }, { relaxedTracker: true }) };
    reportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-prepare-'));
    const report = path.join(reportDirectory, 'result.json');
    const args = ['create', entry.ticket, observed.facts.row.branch, observed.facts.row.pr_base,
      '--graph', ctx.graphDir, '--base-ref', base.ref, '--base-oid', base.oid, '--claim', entry.attempt,
      ...(retire ? ['--retire-head', retire] : [])];
    const status = await runReservedGit(repo.root, 'ticket-worktree', args,
      { controller, owner: ctx.binding, intentId: entry.attempt, env: { ...ctx.env, SHIPYARD_PREPARE_REPORT: report } });
    if (status !== 0) hold('WORKTREE_PROOF_REQUIRED', 'the guarded worktree helper refused the pinned create');
    const actual = JSON.parse(boundedFile(report));
    if (actual.worktree !== entry.worktree || digest(actual.selected) !== digest({ graph_dir: ctx.graphDir, ...base })
        || actual.proof?.ok !== true || actual.proof.origin?.sha !== base.oid
        || 'refs/remotes/' + actual.proof.origin?.ref !== base.ref) {
      hold('WORKTREE_PROOF_REQUIRED', 'the worktree helper did not return the claimed graph and effective base');
    }
    const head = checkWorktree(ctx, entry);
    const dependencyEnv = { ...ctx.env, SHIPYARD_GRAPH_DIR: ctx.graphDir };
    delete dependencyEnv.SHIPYARD_EPIC_BINDING;
    (options.ensureDependencies || ensureDependencies)(entry.worktree, { env: dependencyEnv });
    checkedSelectedBase(ctx, entry, observed.snapshot, observed.facts);
    if (checkWorktree(ctx, entry) !== head) hold('WORKTREE_CHANGED', 'the worktree changed during dependency setup');
    return withView(ctx, snapshot => {
      const current = attemptFor(snapshot, entry.attempt);
      checkReservation(ctx, snapshot, current);
      const facts = candidate(ctx, snapshot, current.ticket);
      if (!sameCandidate(current, facts, snapshot) || current.status !== 'claimed'
          || !snapshot.view.front.actionable.execute.includes(current.ticket) || !handoffMatches(current.base, snapshot, facts)) {
        hold('CANDIDATE_CHANGED', 'the candidate changed during setup');
      }
      if (!trackingMatches(ctx, repo, current.base)) hold('BASE_MOVED', 'the claimed tracking base or dependencies moved');
      current.head = head;
      current.status = 'setup';
      return { claim: current.attempt, status: current.status, worktree: current.worktree, graph_dir: ctx.graphDir, base };
    }, { relaxedTracker: true });
  } catch (error) {
    try {
      withView(ctx, snapshot => { attemptFor(snapshot, entry.attempt).status = 'invalidated'; });
    } catch { /* @invariant: the linked reservation still blocks replay if invalidation cannot be recorded. */ }
    throw error;
  } finally {
    if (reportDirectory) fs.rmSync(reportDirectory, { recursive: true, force: true });
  }
}

function advanceSuccessor(input, stage, options = {}, effect) {
  const ctx = context(input, options);
  const observed = readSuccessor(ctx, input, stage);
  const { entry } = observed;
  checkedSelectedBase(ctx, entry, observed.snapshot, observed.facts);
  if (checkWorktree(ctx, entry) !== entry.head || input.runtime && input.runtime !== entry.runtime
      || input.worktree && fs.realpathSync(input.worktree) !== entry.worktree) {
    hold('WORKTREE_CHANGED', 'launch must use the exact prepared worktree and runtime');
  }
  return withView(ctx, snapshot => {
    const current = attemptFor(snapshot, input.claim);
    const facts = candidate(ctx, snapshot, entry.ticket);
    checkStage(current, stage, facts, snapshot);
    checkReservation(ctx, snapshot, current);
    if (!snapshot.view.front.actionable.execute.includes(entry.ticket)) {
      hold('NOT_ACTIONABLE', 'the prepared successor no longer has a current execution duty');
    }
    if (entry.tracker.nonce !== current.tracker.nonce) hold('TRACKER_STALE', 'the stage proof changed during prepare');
    if (!trackingMatches(ctx, current.checkout, current.base)) hold('BASE_MOVED', 'the claimed tracking base or dependencies moved');
    if (checkWorktree(ctx, current) !== current.head || !handoffMatches(current.base, snapshot, facts)) {
      hold('WORKTREE_CHANGED', 'the pinned worktree or merge handoff changed');
    }
    if (stage === 'native' && !effect) return structuredClone(current);
    if (stage === 'native' && (current.detached_pid !== process.pid || current.dispatched !== 'linked')) {
      hold('RECONCILE_REQUIRED', 'only the linked native process can consume launch authority');
    }
    current.tracker.state = 'consumed';
    current.status = stage === 'native' ? 'native' : 'prepared';
    return structuredClone(current);
  }, { proof: entry });
}

function confirmSetup(input, options) {
  const result = advanceSuccessor(input, 'setup', options);
  return { claim: result.attempt, status: result.status, worktree: result.worktree,
    graph_dir: fs.realpathSync(input.graphDir), base: result.base };
}

function inspectNative(input, options) {
  return advanceSuccessor(input, 'native', options);
}

function consumeNative(input, options) {
  return advanceSuccessor(input, 'native', { ...options, native: true }, true);
}

function isGraphOnlyProject(root) {
  const env = { ...process.env, LC_ALL: 'C' };
  for (const key of GIT_SCOPE_KEYS) delete env[key];
  try { git(root, ['rev-parse', '--git-common-dir'], env); }
  catch (error) {
    if (error.status !== 128
        || !/^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(error.stderr)) throw error;
    for (let dir = fs.realpathSync(root); ; dir = path.dirname(dir)) {
      try { fs.lstatSync(path.join(dir, '.git')); return false; }
      catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
      if (dir === path.dirname(dir)) return true;
    }
  }
  return false;
}

function targetMode(graphDir, ticket, row, board, executionWorktree, { allowGraphOnly = false, relatedBranches = [] } = {}) {
  const id = normalizeTicketId(ticket);
  const records = graphEpicRecords(graphDir);
  const phase = /^0*(\d+)/.exec(String(row.phase))?.[1];
  if (records.some(record => (record.requested_mode || record.mode !== 'legacy')
      && (String(record.identity.phase) === phase || record.membership.includes(id)))) return 'protected';
  const root = row.repo ? board?.repo_resolution?.repository_root : path.resolve(graphDir, '..', '..');
  if (!root || !row.branch) hold('REPO_UNRESOLVED', 'legacy launch has no verified execution target');
  const controller = createRunController();
  const repositories = allowGraphOnly && !row.repo && executionWorktree && isGraphOnlyProject(root)
    ? [executionWorktree] : [root, executionWorktree];
  for (const worktree of new Set(repositories.filter(Boolean))) {
    const target = bindEffectTarget({ worktree, ticket: id, branch: board?.pr_branch || row.branch,
      canonicalBranch: row.branch, relatedBranches, ...(board?.pr ? { pr: board.pr } : {}) });
    const mode = controller.lookupProtectedTarget(target, { includeOutstanding: true }).status;
    if (mode !== 'legacy') return mode;
  }
  return hasUpgradedLegacyPr(records, id, board) ? 'legacy-duty' : 'legacy';
}

function hasUpgradedLegacyPr(records, ticket, board) {
  return board?.status === 'pr-open' && Number.isSafeInteger(board.pr) && board.pr > 0
    && records.some(record => record.mode === 'legacy' && record.restart?.stage === 'complete'
      && record.membership.includes(ticket));
}

function legacyGuardCapacity({ graphDir, runtime, dispatchId }, env) {
  if (!env.SHIPYARD_CAPACITY_STORE) return null;
  const { config, valid } = loadConfig(path.resolve(graphDir, '..', '..'));
  if (!valid) hold('CAPACITY_UNKNOWN', 'legacy guard capacity policy is unavailable');
  const admission = capacity({ graphDir, env, options: {} }, config, runtime);
  const lease = admission.acquire({ agent_id: dispatchId, role: 'pr-sentinel' });
  if (!lease.admitted || lease.coverage !== 'shared') hold('CAPACITY_HELD', 'the legacy guard has no shared capacity');
  return () => admission.release(lease.lease_id);
}

function guardMembers(ctx, snapshot, input) {
  const id = normalizeTicketId(input.ticket);
  if (!snapshot.view.authorizedIds.includes(id)) hold('EPIC_MEMBERSHIP_MISMATCH', 'the guard ticket is outside the approved epic');
  const duties = new Map(GUARD_BUCKETS.flatMap(bucket => snapshot.view.front.actionable[bucket]
    .map(ticket => [ticket, bucket])));
  if (!duties.has(id)) hold('NOT_ACTIONABLE', 'the scoped ticket has no current open PR duty');
  return (input.runtime === 'claude' ? [...duties.keys()] : [id]).sort().map(ticket => {
    const facts = candidate(ctx, snapshot, ticket, { requirePlan: false });
    if (facts.board.status !== 'pr-open' || facts.board.unverified_pr) {
      hold('PR_UNVERIFIED', 'a guard member must have a committed open PR');
    }
    const checkoutInfo = checkout(ctx, facts);
    const slug = checkoutInfo.slug || facts.board.pr_binding?.repo;
    if (!verifiesPrBinding(facts.board, ticket, slug)) hold('PR_UNVERIFIED', 'a guard member has no positive PR identity');
    return { facts, checkoutInfo, slug, duty: duties.get(ticket) };
  });
}

function observeMember(ctx, { facts, checkoutInfo, slug, duty }) {
  const live = exactPr(ctx, slug, facts.board.pr, checkoutInfo.root);
  if (live.state !== 'OPEN' || live.headRefName !== facts.board.pr_binding.branch || live.headRefOid !== facts.board.head_sha
      || live.baseRefName !== facts.board.pr_base) hold('GUARD_CHANGED', 'the live PR moved outside its committed guard scope');
  return {
    ticket: facts.id, repository: checkoutInfo.repository, slug, checkout: checkoutInfo.root, common: checkoutInfo.common,
    pr: live.number, head: live.headRefName, head_oid: live.headRefOid, canonical_branch: facts.row.branch,
    base: live.baseRefName, base_oid: live.baseRefOid, duty, foreign: Boolean(facts.row.repo),
  };
}

function checkMemberSet(ctx, rows, members) {
  if (rows.length !== members.length || rows.some(({ facts, checkoutInfo, slug, duty }, index) => {
    const member = members[index];
    return facts.id !== member.ticket || facts.board.pr !== member.pr || facts.board.pr_binding.branch !== member.head
      || facts.board.head_sha !== member.head_oid || facts.board.pr_base !== member.base || duty !== member.duty
      || checkoutInfo.repository !== member.repository || checkoutInfo.root !== member.checkout
      || checkoutInfo.common !== member.common || facts.row.branch !== member.canonical_branch
      || slug !== member.slug || Boolean(facts.row.repo) !== member.foreign;
  })) hold('GUARD_CHANGED', 'the committed guard set or PR subject changed; reconcile the round');
}

function guardAttempt(input, options = {}) {
  const ctx = context(input, options, true);
  const rows = withView(ctx, snapshot => guardMembers(ctx, snapshot, input));
  const members = rows.map(row => observeMember(ctx, row));
  const selector = 'guard-' + crypto.randomUUID();
  const ticket = normalizeTicketId(input.ticket);
  withView(ctx, snapshot => {
    checkMemberSet(ctx, guardMembers(ctx, snapshot, input), members);
    const pending = Object.values(snapshot.attempts).find(entry => entry.kind === 'guard'
      && !['settled', 'invalid'].includes(entry.status)
      && entry.members.some(member => members.some(current =>
        current.repository === member.repository && current.pr === member.pr)));
    if (pending) hold('RECONCILE_REQUIRED', 'an existing guard attempt must be reconciled: ' + pending.attempt);
    snapshot.attempts[selector] = {
      kind: 'guard', attempt: selector, epoch: ctx.binding.epoch, ticket, runtime: input.runtime,
      dispatch_id: input.dispatchId || null, members, member_digest: digest(members), status: 'pending',
    };
  });
  const prepared = withView(ctx, snapshot => {
    const entry = attemptFor(snapshot, selector, 'guard');
    if (entry.status !== 'pending' || entry.epoch !== ctx.binding.epoch) {
      hold('RECONCILE_REQUIRED', 'the pending guard reservation changed');
    }
    checkMemberSet(ctx, guardMembers(ctx, snapshot, input), members);
    const keys = members.map(({ repository, pr }) => resource(repository, 'ref', 'refs/shipyard/guards/pr/' + pr));
    const fingerprint = reserve(ctx, snapshot, entry, keys, 'guard', {
      head: null, base: null, branch: null,
      details: { runtime: entry.runtime, dispatch_id: entry.dispatch_id, member_digest: entry.member_digest },
    }, true);
    if (fingerprint === null) {
      entry.status = 'invalid';
      return null;
    }
    entry.fingerprint = fingerprint;
    entry.status = 'registered';
    return { guard: selector, graph_dir: ctx.graphDir, members };
  });
  if (prepared === null) hold('CAPACITY_HELD', 'shared capacity is full');
  return prepared;
}

function consumeGuard(input, options = {}) {
  const nativeOptions = { ...options, native: true };
  const checked = verifyGuard(input, nativeOptions);
  const ctx = context(input, nativeOptions, true);
  return withView(ctx, snapshot => {
    const guard = attemptFor(snapshot, input.guard, 'guard');
    checkReservation(ctx, snapshot, guard);
    if (guard.status !== 'registered' || guard.detached_pid !== process.pid || guard.runtime !== input.runtime
        || guard.member_digest !== digest(checked.members)) hold('RECONCILE_REQUIRED', 'the durable guard is already used or changed');
    checkMemberSet(ctx, guardMembers(ctx, snapshot, guard), checked.members);
    guard.status = 'native';
    return { guard: guard.attempt, graph_dir: ctx.graphDir, members: checked.members };
  });
}

function baseProtectedByOther(shared, repository, branch, authorizedKey = null) {
  const refs = new Set(['refs/heads/' + branch, 'refs/remotes/origin/' + branch]);
  return Object.entries(shared.protections).some(([key, marker]) => {
    if (key === authorizedKey) return false;
    const targets = (marker.legacy_targets || marker.targets).filter(target => target.repository === repository);
    if (!targets.length) return false;
    if (targets.some(target => target.kind === 'ref' && refs.has(target.value))) return true;
    try {
      const graphDir = marker.identity.graph_dir;
      const facts = createGraphRunStore(graphDir).read();
      const record = facts.epics[key];
      const published = readPublishedUnlocked(graphDir);
      if (!published.ok || record?.mode !== (marker.legacy_targets ? 'legacy' : 'active') || record.owner.epoch !== marker.epoch
          || !matchesPublicationHead(graphDir, facts.publication_head)) return true;
      return targets.some(target => target.kind === 'ticket' && (
        !published.state[target.value] || published.state[target.value].base === branch
        || published.state[target.value].pr_base === branch));
    } catch { return true; }
  });
}

function verifyGuard(input, options = {}) {
  return verifyGuardScope(input, options);
}

function verifyGuardMember(input, options = {}) {
  return verifyGuardScope(input, options, normalizeTicketId(input.ticket)).members[0];
}

function verifyGuardScope(input, options, selected) {
  const ctx = context(input, options, true);
  const check = snapshot => {
    const guard = attemptFor(snapshot, input.guard, 'guard');
    if (!['registered', 'dispatching', 'detached', 'native'].includes(guard.status) || digest(guard.members) !== guard.member_digest
        || input.runtime && guard.runtime !== input.runtime) hold('GUARD_CHANGED', 'the guard attempt is stale');
    const members = selected === undefined ? guard.members : guard.members.filter(member => member.ticket === selected);
    if (!members.length) hold('EPIC_MEMBERSHIP_MISMATCH', 'the selected ticket does not belong to this guard');
    const reservation = checkReservation(ctx, snapshot, guard, members);
    if (reservation.operation?.details?.member_digest !== guard.member_digest)
      hold('GUARD_CHANGED', 'the guard membership differs from its durable reservation');
    checkMemberSet(ctx, guardMembers(ctx, snapshot, selected === undefined ? guard : { ticket: selected }), members);
    return { guard, members };
  };
  const { guard: original, members } = withView(ctx, snapshot => structuredClone(check(snapshot)));
  for (const member of members) {
    const live = exactPr(ctx, member.slug, member.pr, member.checkout);
    if (live.state !== 'OPEN' || live.headRefName !== member.head || live.headRefOid !== member.head_oid
        || live.baseRefName !== member.base || live.baseRefOid !== member.base_oid) {
      hold('GUARD_CHANGED', 'a guard member head or target moved; reconcile the round');
    }
  }
  return withView(ctx, snapshot => {
    const { guard } = check(snapshot);
    if (digest(guard) !== digest(original)) hold('GUARD_CHANGED', 'the guard changed during live verification');
    return { graphDir: ctx.graphDir, ticket: original.ticket, guard: original.attempt, runtime: original.runtime,
      members, dispatchId: original.dispatch_id, binding: ctx.binding, env: ctx.env };
  });
}

function authorizeGuardRef(input, options = {}) {
  const checked = verifyGuard(input, options);
  const target = repositoryAndRoot(input.worktree, checked.env);
  const member = checked.members.find(member => member.repository === target.repository
    && member.common === target.common && member.checkout === target.root && member.base === input.base
    && (!input.ticket || member.ticket === input.ticket));
  if (!member) hold('GUARD_CHANGED', 'the checkout and exact ref are outside the verified member scope');
  const key = epicKey(checked.binding);
  const resources = [resource(target.repository, 'ref', 'refs/heads/' + input.base),
    resource(target.repository, 'ref', 'refs/remotes/origin/' + input.base)].map(resourceKey);
  const touches = list => list.some(entry => resources.includes(resourceKey(entry)));
  const shared = createRepositoryEffectStore().read();
  const childKey = input.effect && intentKey(checked.binding, input.effect);
  if (baseProtectedByOther(shared, target.repository, input.base, key)
      || Object.entries(shared.intents).some(([id, entry]) => id !== childKey
        && entry.status !== 'settled' && touches(entry.resources))) {
    hold('EFFECT_HELD', 'the selected base belongs to a different or unresolved effect');
  }
  if (childKey) {
    const child = shared.intents[childKey];
    if (child?.status !== 'linked' || child.epoch !== checked.binding.epoch
        || child.operation.details.parent !== checked.guard || child.operation.action !== 'preflight'
        || child.operation.base !== member.base_oid || child.operation.details.checkout !== target.root
        || !resources.every(key => child.resources.some(entry => resourceKey(entry) === key))) {
      hold('EFFECT_HELD', 'the preflight Git effect does not match the durable ref claim');
    }
  }
  return { target, checked, member };
}

function reserveGuardRef(input, options = {}) {
  const { target, member } = authorizeGuardRef(input, options);
  const ctx = context(input, options, true);
  return withView(ctx, snapshot => {
    const parent = attemptFor(snapshot, input.guard, 'guard');
    checkReservation(ctx, snapshot, parent);
    checkMemberSet(ctx, guardMembers(ctx, snapshot, parent), parent.members);
    const entry = {
      attempt: 'duty-' + crypto.randomUUID(), kind: 'duty', status: 'registered', epoch: ctx.binding.epoch,
      parent: parent.attempt, member, ticket: member.ticket, action: 'preflight', process_id: process.pid,
    };
    const branch = 'refs/heads/' + member.base;
    const resources = [resource(member.repository, 'ref', branch),
      resource(member.repository, 'ref', 'refs/remotes/origin/' + member.base),
      ...(!member.foreign ? [resource(member.repository, 'worktree', target.root)] : [])];
    entry.fingerprint = reserve(ctx, snapshot, entry, resources, 'preflight', {
      head: member.head_oid, base: member.base_oid, branch,
      details: { parent: parent.attempt, checkout: target.root, common: target.common },
    }, false);
    snapshot.attempts[entry.attempt] = entry;
    return entry.attempt;
  });
}

function settleGuardRef(input, options = {}) {
  const ctx = context(input, options, true);
  withView(ctx, snapshot => {
    const child = attemptFor(snapshot, input.effect, 'duty');
    checkReservation(ctx, snapshot, child);
    if (child.parent !== input.guard || child.action !== 'preflight' || child.process_id !== process.pid
        || !['applied', 'not_applied'].includes(input.disposition)) {
      hold('RECONCILE_REQUIRED', 'preflight settlement requires the submitting process and a known outcome');
    }
    return ctx.effects.transact(shared => {
      assertProtection(ctx, snapshot, shared, child.kind);
      const key = intentKey(ctx.binding, child.attempt);
      const claim = shared.intents[key];
      const local = snapshot.record.checkpoint.intents[key];
      if (!claim || claim.status !== 'linked' || digest(claim) !== digest(local)) {
        hold('EFFECT_HELD', 'preflight effect linkage changed');
      }
      const settlement = { disposition: input.disposition, evidence: { pid: process.pid, base: child.member.base_oid } };
      for (const effect of [claim, local]) Object.assign(effect, { status: 'settled', settlement });
      child.status = 'settled';
    });
  });
}

function assertGuardDuty(action, member) {
  if (!Object.hasOwn(DUTIES, action) || !DUTIES[action].includes(member.duty)) {
    hold('GUARD_DUTY_REFUSED', 'the requested action is outside the current scoped duty');
  }
}

function trackedTreeClean(worktree, env) {
  try { return git(worktree, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'], env) === ''; }
  catch { return false; }
}

// @security: Only a dead run's duty over a clean tree is released; a returned or unrecorded one may await dispatch.
function releaseIdleDuties(ctx, ticket) {
  const idle = withView(ctx, ({ record, attempts }) => Object.values(attempts).filter(entry => {
    const runner = record.checkpoint.recovery.sentinel_actions?.[entry.attempt];
    return entry.kind === 'duty' && entry.ticket === ticket && entry.status === 'registered' && runner && !runner.returned
      && !effectProcessPresent(runner.pid) && !(runner.group && effectProcessPresent(-runner.group));
  }).map(entry => ({ id: entry.attempt, worktree: entry.worktree })))
    .filter(({ worktree }) => !worktree || trackedTreeClean(worktree, ctx.env));
  if (!idle.length) return;
  const { settleIdleRepair } = require('./base-merge.cjs');
  for (const { id } of idle) settleIdleRepair({ graphDir: ctx.graphDir, id, env: ctx.env });
}

function guardAdmit(input, options = {}) {
  const ctx = context(input, options, true);
  const parent = input.guard ? verifyGuardMember(input, options) : null;
  const rows = withView(ctx, snapshot => guardMembers(ctx, snapshot, { ticket: input.ticket }));
  const member = observeMember(ctx, rows[0]);
  assertGuardDuty(input.action, member);
  if (parent && digest(parent) !== digest(member)) {
    hold('GUARD_DUTY_REFUSED', 'the requested action is outside the current scoped duty');
  }
  const attempt = 'duty-' + crypto.randomUUID();
  const registered = git(member.checkout, ['worktree', 'list', '--porcelain'], ctx.env)
    .split('\n\n').map(block => block.split('\n')).filter(lines => lines.includes('branch refs/heads/' + member.head));
  if (registered.length > 1) hold('GUARD_DUTY_REFUSED', 'the PR branch has ambiguous worktree ownership');
  const worktree = registered[0]?.[0].slice('worktree '.length);
  if (worktree && (fs.realpathSync(worktree) !== worktree || repositoryIdentity(worktree) !== member.common)) {
    hold('GUARD_DUTY_REFUSED', 'the registered duty worktree moved');
  }
  const admissible = snapshot => {
    checkMemberSet(ctx, guardMembers(ctx, snapshot, { ticket: input.ticket }), [member]);
    if (parent) checkReservation(ctx, snapshot, attemptFor(snapshot, input.guard, 'guard'), [member]);
    if (input.action === 'retarget' && !Object.values(snapshot.record.checkpoint.handoff).some(handoff =>
      handoff.status !== 'verified' && handoff.children?.[member.ticket]?.number === member.pr
        && handoff.children[member.ticket].headOid === member.head_oid)) {
      hold('GUARD_DUTY_REFUSED', 'retarget requires a recorded merge handoff for the live child');
    }
  };
  withView(ctx, admissible);
  releaseIdleDuties(ctx, member.ticket);
  return withView(ctx, snapshot => {
    admissible(snapshot);
    const entry = {
      kind: 'duty', attempt, epoch: ctx.binding.epoch, ticket: member.ticket, parent: input.guard || null,
      member, action: input.action, status: 'registered', worktree: worktree ?? null,
      ...(!parent && { native_runtime: { openai: 'codex', anthropic: 'claude' }[ctx.env.SHIPYARD_CAPACITY_PROVIDER] ?? null }),
    };
    const resources = [
      resource(member.repository, 'pr', member.pr),
      ...[...new Set([member.head, member.canonical_branch])].map(ref => resource(member.repository, 'ref', 'refs/heads/' + ref)),
      ...(worktree ? [resource(member.repository, 'worktree', worktree)] : []),
    ];
    entry.fingerprint = reserve(ctx, snapshot, entry, resources, input.action, {
      head: member.head_oid, base: member.base, branch: 'refs/heads/' + member.canonical_branch,
      details: { parent: entry.parent, member_digest: digest(member) },
    }, false);
    snapshot.attempts[attempt] = Object.assign(entry, commentRetryFor(snapshot.attempts, entry));
    return { duty: attempt, graph_dir: ctx.graphDir, ticket: entry.ticket, action: entry.action };
  });
}

function verifyDuty(input, options = {}) {
  const ctx = context(input, options, true);
  const row = withView(ctx, snapshot => {
    const entry = attemptFor(snapshot, input.duty, 'duty');
    checkReservation(ctx, snapshot, entry);
    if (entry.ticket !== normalizeTicketId(input.ticket) || entry.action !== input.action || entry.status !== 'registered') {
      hold('GUARD_DUTY_REFUSED', 'the durable duty does not match the ticket and role');
    }
    if (entry.parent) checkReservation(ctx, snapshot, attemptFor(snapshot, entry.parent, 'guard'), [entry.member]);
    return structuredClone(entry);
  });
  const current = observeMember(ctx, withView(ctx, snapshot => guardMembers(ctx, snapshot, { ticket: row.ticket }))[0]);
  if (digest(row.member) !== digest(current)) hold('GUARD_CHANGED', 'the duty PR moved after reservation');
  if (input.worktree) {
    const worktree = repositoryAndRoot(input.worktree, ctx.env);
    if (worktree.root !== row.worktree || worktree.repository !== current.repository || worktree.common !== current.common
        || git(worktree.root, ['symbolic-ref', 'HEAD'], ctx.env) !== 'refs/heads/' + current.head
        || git(worktree.root, ['rev-parse', 'HEAD'], ctx.env) !== current.head_oid) {
      hold('GUARD_DUTY_REFUSED', 'the duty worktree has a different repository, branch or head');
    }
  }
  return row.member;
}

function consumeDuty(input, options = {}) {
  const member = verifyDuty(input, options);
  const ctx = context(input, options, true);
  return withView(ctx, snapshot => {
    const entry = attemptFor(snapshot, input.duty, 'duty');
    checkReservation(ctx, snapshot, entry);
    if (entry.status !== 'registered' || entry.action !== input.action || digest(member) !== digest(entry.member)) {
      hold('RECONCILE_REQUIRED', 'the duty changed or has already started');
    }
    entry.status = 'native';
    entry.process_id = process.pid;
    return { duty: entry.attempt, graph_dir: ctx.graphDir, member };
  });
}

function advanceDispatch(input, options = {}) {
  const ctx = context(input, options, Boolean(input.guard));
  const proof = input.claim && input.pid === undefined ? withView(ctx, snapshot => attemptFor(snapshot, input.claim)) : null;
  return withView(ctx, snapshot => {
    const kind = input.guard ? 'guard' : 'successor';
    const entry = attemptFor(snapshot, input.guard || input.claim, kind);
    checkReservation(ctx, snapshot, entry);
    if (input.pid === undefined) {
      if (kind === 'guard' ? entry.status !== 'registered' || entry.dispatch_id !== input.dispatchId
        : entry.status !== 'prepared' || entry.dispatch_id) hold('RECONCILE_REQUIRED', 'the attempt already has a dispatcher');
      if (kind === 'successor') {
        const facts = candidate(ctx, snapshot, entry.ticket);
        checkStage(entry, 'native', facts, snapshot);
        if (!snapshot.view.front.actionable.execute.includes(entry.ticket)) hold('NOT_ACTIONABLE', 'the successor is no longer actionable');
        if (!trackingMatches(ctx, entry.checkout, entry.base)) hold('BASE_MOVED', 'the claimed tracking base or dependencies moved');
        if (checkWorktree(ctx, entry) !== entry.head || !handoffMatches(entry.base, snapshot, facts)) {
          hold('WORKTREE_CHANGED', 'the pinned worktree or merge handoff changed');
        }
      } else {
        checkMemberSet(ctx, guardMembers(ctx, snapshot, entry), entry.members);
      }
      entry.dispatch_id = input.dispatchId;
      entry.dispatcher_pid = process.pid;
      entry.dispatched = 'starting';
    } else {
      if (entry.dispatch_id !== input.dispatchId || entry.dispatcher_pid !== process.pid || entry.dispatched !== 'starting'
          || !Number.isSafeInteger(input.pid) || input.pid <= 0) hold('RECONCILE_REQUIRED', 'the attempted host spawn has no trustworthy linkage');
      entry.detached_pid = input.pid;
      entry.dispatched = 'linked';
    }
    return { attempt: entry.attempt, dispatch_id: entry.dispatch_id };
  }, proof ? { proof } : undefined);
}

function reconcileAttempt(input, options = {}) {
  const ctx = context(input, options, Boolean(input.guard || input.duty));
  const selector = input.guard || input.claim || input.duty;
  const kind = input.guard ? 'guard' : input.duty ? 'duty' : 'successor';
  if (!SELECTOR.test(selector) || !selector.startsWith(kind + '-')) hold('ATTEMPT_UNKNOWN', 'invalid recovery selector');
  const key = intentKey(ctx.binding, selector);
  const before = withView(ctx, snapshot => ({
    entry: structuredClone(snapshot.attempts[selector] || null),
    local: structuredClone(snapshot.record.checkpoint.intents[key] || null),
    shared: ctx.effects.read().intents[key] || null,
  }));
  if (kind === 'guard' && before.entry?.native_dispatch && !options.observeReceipt) {
    return require('./dispatch-record.cjs').reconcileEpicLedger(ctx.root, selector, options);
  }
  const reservation = before.shared || before.local;
  if (!reservation && !before.entry) hold('ATTEMPT_UNKNOWN', 'the epic has no such attempt');
  const evidence = options.observeReceipt?.(structuredClone(before));
  const unlinked = !reservation && before.entry?.status === 'pending' && !before.entry.dispatched;
  const guardNeverSpawned = kind === 'guard' && before.entry?.status === 'registered' && !before.entry.dispatched
    && before.local && before.shared && digest(before.local) === digest(before.shared);
  const entry = before.entry;
  // @invariant: A recorded head proves preparation quiescence. Native dispatch journals before spawn.
  const successorAbandoned = kind === 'successor' && entry?.status === 'invalidated' && OID.test(entry.head || '')
    && ['setup', 'native'].includes(entry.tracker?.stage) && entry.tracker.state === 'denied'
    && !entry.reserving && ['dispatch_id', 'dispatcher_pid', 'dispatched', 'detached_pid', 'native_dispatch']
      .every(field => !Object.hasOwn(entry, field))
    && before.local?.status === 'linked' && before.shared?.status === 'linked'
    && before.shared.operation.action === 'create' && before.shared.operation.details.runtime === entry.runtime
    && before.shared.fingerprint === entry.fingerprint && before.shared.epoch === entry.epoch
    && entry.epoch === ctx.binding.epoch && before.shared.lease_id === ctx.binding.lease_id
    && digest(before.local) === digest(before.shared);
  const neverSpawned = unlinked || guardNeverSpawned || successorAbandoned;
  const settled = reservation?.status === 'settled' ? reservation.settlement : null;
  if (!settled && !neverSpawned && (!evidence || evidence.quiescent !== true || evidence.attempt !== selector
      || !['applied', 'not_applied'].includes(evidence.disposition) || typeof evidence.receipt_digest !== 'string'
      || !/^[a-f0-9]{64}$/.test(evidence.receipt_digest))) {
    hold('RECONCILE_REQUIRED', 'authenticated disposition and child quiescence are required for the existing attempt');
  }
  const release = withView(ctx, snapshot => ctx.effects.transact(shared => {
    assertProtection(ctx, snapshot, shared, kind);
    const entry = snapshot.attempts[selector];
    const local = snapshot.record.checkpoint.intents[key];
    const claim = shared.intents[key];
    if (digest([entry || null, local || null, claim || null]) !== digest([before.entry, before.local, before.shared])) {
      hold('RECONCILE_REQUIRED', 'the attempt changed during receipt reconciliation');
    }
    if (kind === 'guard' && Object.values(shared.intents).some(effect => effect.status !== 'settled'
        && effect.operation.details.parent === selector)) {
      hold('RECONCILE_REQUIRED', 'the guard still has an unresolved child effect');
    }
    if (reservation) {
      const settlement = settled || (neverSpawned
        ? { disposition: 'not_applied', evidence: { no_dispatch_journal: true,
          ...(successorAbandoned ? { preparation_quiescent: true } : {}) } }
        : { disposition: evidence.disposition, evidence: { receipt_digest: evidence.receipt_digest } });
      for (const effect of [local, claim]) if (effect) Object.assign(effect, { status: 'settled', settlement });
    }
    const runtime = entry?.runtime || reservation?.operation.details.runtime
      || (kind === 'successor' && unlinked && { anthropic: 'claude', openai: 'codex' }[ctx.env.SHIPYARD_CAPACITY_PROVIDER]);
    if (entry) {
      if (kind === 'guard' && evidence?.recovered_guard) entry.native_dispatch = evidence.recovered_guard;
      entry.status = 'settled';
    }
    return { runtime, config: snapshot.config };
  }));
  if (release.runtime) {
    const coordinator = capacity(ctx, release.config, release.runtime);
    const status = coordinator.snapshot();
    if (status.coverage !== 'shared') hold('CAPACITY_HELD', 'the attempt capacity store is unavailable');
    const slot = status.leases.find(lease => lease.lease_id === selector && lease.project_id === ctx.graphDir);
    const fingerprint = reservation?.fingerprint || slot?.attempt_fingerprint;
    if (fingerprint) {
      const released = coordinator.releaseAttempt(selector, fingerprint);
      if (released.coverage !== 'shared' || released.reason) hold('CAPACITY_HELD', 'the attempt capacity could not be reconciled');
    }
  }
  return { attempt: selector, status: 'settled' };
}

module.exports = Object.freeze({
  advanceDispatch, authorizeGuardRef, baseProtectedByOther, candidateDigests, confirmSetup, consumeDuty, consumeGuard, consumeNative,
  assertGuardDuty,
  checkGuardTargets, commentRetryFor, commentRetryUsed, commonDirectory, guardAdmit, guardAttempt, guardOwnerMode, hasUpgradedLegacyPr, inspectNative, legacyGuardCapacity, policyFingerprint, prepare, reconcileAttempt,
  recordTracker, repositoryAndRoot, reserveGuardRef, resolveClaimBase, scopedFront, settleGuardRef, shellQuote, targetMode,
  trackerChallenge, unpublishedCommit, verifyDuty, verifyGuard, verifyGuardMember, retiredAttemptVersion: 1,
});
