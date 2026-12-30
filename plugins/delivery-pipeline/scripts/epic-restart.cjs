#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { aggregateReadinessReceipt, bindEpic, bindEffectTarget, bindRemotePrTarget, createRunController, digest, effectProcessPresent, guardedPrUnsubmitted } = require('./run-controller.cjs');
const { rerunSubmitterStopped, rerunWasUnsubmitted } = require('./ci-wait.cjs');
const { createGraphRunStore, createRepositoryEffectStore, epicKey, intentKey } = require('./run-store.cjs');
const { acquire, gitGuardStatus, lockDirFor, transitionGitGuard, runReservedGit, epicProcessLockDir } = require('./lock.cjs');
const { resolveIntegrationBranch, GIT_SCOPE_KEYS } = require('./architecture-target.cjs');
const { repositoryAndRoot } = require('./epic-admission.cjs');
const { runScoped, scopedChildActive } = require('./command-runner.cjs');
const { activeParks, fingerprint, parkFingerprint } = require('./escalation-record.cjs');
const { readPublished, matchesPublicationHead } = require('./wait-events.cjs');
const { computeFront, dependencyDigest, authenticateEpicObserver, readEpicView, boardHolds } = require('./front.cjs');
const { projectPhaseDependencies } = require('./phase-dependencies.cjs');
const { normalizeObservation } = require('./tracker-eligibility.cjs');
const { createCapacityCoordinator } = require('./capacity-lease.cjs');
const { validOid } = require('./ticket-pr-match.cjs');

const FIVE_MINUTES = 5 * 60_000;
const MAX_GRACE = 30_000;
const BOUNDS = ['idle_poll', 'gsd_rebuild', 'observer', 'quiescence'];
const DONE_ATTEMPTS = new Set(['settled', 'invalid']);
const PRE_PR = ['pre-pr-merge', 'pre-pr-reconcile'];
const independentRestart = direction => direction === 'activate' || direction === 'resume';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;

function hold(code, message, subjects = []) {
  throw Object.assign(new Error(message), { code, subjects });
}

function readJson(file, fallback, { hostRecord = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) hold('RESTART_EVIDENCE', 'an input file is ambiguous');
    if (hostRecord && (stat.uid !== process.getuid() || stat.mode & 0o022)) {
      hold('RESTART_EVIDENCE', 'the host evidence file is writable by another account');
    }
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readEnrolledEvidence(file) {
  const root = path.join(fs.realpathSync(os.userInfo().homedir), '.local', 'state', 'shipyard', 'epic-restart');
  if (typeof file !== 'string' || path.dirname(file) !== root
      || !/^[a-zA-Z0-9._-]+\.json$/.test(path.basename(file))) {
    hold('RESTART_EVIDENCE', 'the enrolled restart evidence must reside in the private host inventory directory');
  }
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.realpathSync(root) !== root) {
    hold('RESTART_EVIDENCE', 'the host inventory directory is unverified');
  }
  return readJson(file, undefined, { hostRecord: true });
}

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of GIT_SCOPE_KEYS) delete env[key];
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'] });
}

function fixtureArea(graphDir) {
  const tmp = fs.realpathSync('/tmp');
  const relative = path.relative(tmp, graphDir);
  const prefix = relative.split(path.sep)[0];
  if (!prefix.startsWith('shipyard-epic-restart-')) return null;
  const area = path.join(tmp, prefix);
  const stat = fs.statSync(area);
  return stat.uid === process.getuid() && !(stat.mode & 0o077) ? area : null;
}

function inArea(area, file) {
  return typeof file === 'string' && file.startsWith(area + path.sep);
}

function rolloutProof(input, identity, direction, now, enrollment) {
  const approval = input?.approval;
  if (!isObject(approval) || !['live', 'fixture'].includes(approval.kind)
      || digest(approval.identity ?? null) !== digest(identity) || !Number.isSafeInteger(approval.approved_at)
      || approval.approved_at > now || !text(approval.approved_by) || !text(approval.reference) || !text(approval.abort_by)
      || !Number.isSafeInteger(input.deadline_at) || !Number.isSafeInteger(input.grace_ms)
      || input.grace_ms < 1 || input.grace_ms > MAX_GRACE || input.deadline_at - input.grace_ms <= now) {
    hold('ROLLOUT_DISABLED', 'written scoped approval, named abort authority, a deadline and bounded grace are required');
  }
  if (approval.kind === 'fixture' && !fixtureArea(identity.graph_dir)) {
    hold('ROLLOUT_DISABLED', 'fixture approval is restricted to disposable worktrees');
  }
  if (enrollment && (!text(enrollment.id) || !/^[a-f0-9]{64}$/.test(enrollment.digest || '')
      || !validOid(enrollment.integration_oid) || digest(approval.enrollment ?? null) !== digest(enrollment))) {
    hold('ROLLOUT_DISABLED', 'native restart approval does not bind the enrolled epic');
  }
  if (independentRestart(direction) && (input.pilot?.tracked !== 'pass' || input.pilot?.ignored !== 'pass'
      || input.platforms?.macos !== 'quiescent' || input.platforms?.ci !== 'quiescent'
      || !BOUNDS.every(key => {
        const row = input.bounds?.[key];
        return Number.isFinite(row?.measured) && row.measured >= 0 && Number.isFinite(row.accepted)
          && row.accepted > 0 && row.measured <= row.accepted;
      }))) {
    hold('ROLLOUT_DISABLED', 'pilot passes, macOS and CI quiescence and accepted in-bound measurements are required');
  }
  return { approval, pilot: input.pilot ?? null, platforms: input.platforms ?? null, bounds: input.bounds ?? null,
    deadline_at: input.deadline_at, grace_ms: input.grace_ms };
}

function worktrees(checkout) {
  return git(checkout, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').filter(Boolean).map(block => {
    const [directory, ...fields] = block.split('\0');
    if (!directory.startsWith('worktree ') || fields.some(field => field.startsWith('prunable'))) {
      hold('RESTART_QUIESCENCE', 'the linked checkout inventory is ambiguous');
    }
    const dir = directory.slice('worktree '.length);
    if (fs.realpathSync(dir) !== dir) hold('RESTART_QUIESCENCE', 'a registered checkout moved');
    return { dir, fields };
  });
}

function inventoryProof(observation, earliest, now, subject) {
  if (observation?.intake_closed !== true || observation.complete !== true || !Array.isArray(observation.processes)
      || !Number.isSafeInteger(observation.observed_at) || observation.observed_at < earliest
      || observation.observed_at > now || now - observation.observed_at > FIVE_MINUTES) {
    hold('RESTART_QUIESCENCE', 'the host needs a fresh, complete inventory with ingress closed', [subject]);
  }
  for (const entry of observation.processes) {
    if (!Number.isSafeInteger(entry?.pid) || entry.pid <= 1 || !Number.isSafeInteger(entry.pgid) || entry.pgid <= 1
        || effectProcessPresent(entry.pid) || effectProcessPresent(-entry.pgid)) {
      hold('RESTART_QUIESCENCE', 'a writer, remover or process group can still act', [subject]);
    }
  }
}

function checkRepositories(graphDir, members, evidence, restart, now, { upgrade, fixtureTransport }) {
  const root = path.resolve(graphDir, '../..');
  const project = repositoryAndRoot(root);
  const common = project.common;
  const pending = new Set([project.repository, ...members.map(member => member.repository)]);
  if (!Array.isArray(evidence.repositories) || !evidence.repositories.length) {
    hold('RESTART_QUIESCENCE', 'every affected Git common directory requires an inventory');
  }
  const area = evidence.approval.kind === 'fixture' ? fixtureArea(graphDir) : null;
  const checked = [];
  for (const observation of evidence.repositories) {
    inventoryProof(observation, restart.requested_at, now, observation?.common || common);
    const checkout = observation.checkout || root;
    const repo = repositoryAndRoot(checkout);
    const linked = worktrees(repo.root).map(row => row.dir).sort();
    const guard = gitGuardStatus(repo.root);
    if (repo.common !== observation.common || repo.common !== guard.common || !pending.delete(repo.repository)
        || checked.some(item => item.common === repo.common) || !Array.isArray(observation.worktrees)
        || digest([...observation.worktrees].sort()) !== digest(linked)
        || guard.generation !== observation.generation || (guard.lock?.identity ?? null) !== observation.legacy_lock) {
      hold('RESTART_QUIESCENCE', 'the inventory omits a checkout or differs from the current Git guard', [repo.common]);
    }
    if (area) {
      let fixtureOrigin = !repo.slug && inArea(area, repo.repository.slice(4));
      if (repo.slug && fixtureTransport && !process.env.GIT_ALLOW_PROTOCOL) {
        const protocols = git(repo.root, ['config', '--null', '--list']).split('\0')
          .filter(value => /^protocol(?:\.\S+)?\.allow\n/.test(value));
        fixtureOrigin = protocols.includes('protocol.allow\nnever')
          && protocols.every(value => value.startsWith('protocol.file.allow\n') || value.endsWith('\nnever'));
      }
      if (!fixtureOrigin || !inArea(area, repo.common) || linked.some(dir => !inArea(area, dir))) {
        hold('ROLLOUT_DISABLED', 'fixture approval cannot address a live repository');
      }
    }
    if (guard.mode === 'active' && guard.lock && guard.lock.owner?.generation !== guard.generation) {
      hold('RESTART_QUIESCENCE', 'a writer has an incompatible Git guard generation', [repo.common]);
    }
    checked.push({ ...repo, guard, observation });
  }
  if (pending.size || checked.some(repo => repo.common === common && repo.root !== root)) {
    hold('RESTART_QUIESCENCE', 'the host has not identified every exact execution checkout', [...pending]);
  }
  for (const repo of checked) {
    const before = repo.guard;
    const verifyInventory = challenge => {
      if (challenge.common !== repo.common || challenge.legacyLock !== repo.observation.legacy_lock
          || before.generation && before.generation !== challenge.generation
          || digest(worktrees(repo.root).map(row => row.dir).sort()) !== digest([...repo.observation.worktrees].sort())) return null;
      return { ...challenge, intakeClosed: true, inventoryComplete: true, processes: repo.observation.processes };
    };
    if (before.mode !== 'active' && upgrade) {
      const verified = transitionGitGuard(repo.root, verifyInventory);
      repo.guard = { ...verified, lock: null };
    } else if (before.mode === 'active' && before.lock && upgrade) {
      repo.guard = gitGuardStatus(repo.root, { recoverAbandoned: true, expectedLock: before.lock.identity, verifyInventory });
      if (repo.guard.generation !== before.generation || repo.guard.verification !== before.verification) {
        hold('GIT_GUARD_HELD', 'the repository guard changed during recovery', [repo.common]);
      }
    }
    if (repo.guard.mode !== 'active') hold('GIT_GUARD_HELD', repo.guard.reason || 'repository guard migration is incomplete', [repo.common]);
    if (repo.guard.lock) hold('GIT_GUARD_HELD', 'the repository Git lock still has a live or unverified owner', [repo.common]);
  }
  return checked;
}

function selectParks({ root, members, checkpoint, published, legacyParks, evidence, identity }) {
  const parks = {};
  const ids = new Set(members.map(member => member.ticket));
  const durable = activeParks(root, published.state);
  const declared = Object.keys(evidence.parks || {});
  const candidates = new Set([...Object.keys(checkpoint.parks), ...legacyParks, ...declared, ...Object.keys(durable)]);
  const ambiguous = [];
  for (const ticket of candidates) {
    if (!ids.has(ticket)) continue;
    const row = published.state[ticket];
    if (row?.status === 'merged') continue;
    const checkpointPark = checkpoint.parks[ticket];
    const observed = evidence.parks?.[ticket];
    if (!row || (observed && (digest(observed.identity ?? null) !== digest(identity)
        || observed.fingerprint !== parkFingerprint(row) || !text(observed.reference)))) {
      ambiguous.push(ticket);
    } else if (durable[ticket]) {
      parks[ticket] = { ...durable[ticket], fingerprint: fingerprint(row) };
    } else if (checkpointPark && (!checkpointPark.head_sha || checkpointPark.head_sha === row.head_sha)
        && (!checkpointPark.fingerprint || checkpointPark.fingerprint === fingerprint(row))) {
      parks[ticket] = checkpointPark;
    } else if (observed) {
      parks[ticket] = { kind: 'restored', fingerprint: fingerprint(row), reference: observed.reference };
    } else if (legacyParks.includes(ticket)) ambiguous.push(ticket);
  }
  if (ambiguous.length) hold('RESTART_PARKS', 'temporary park ownership is ambiguous', ambiguous.sort());
  return parks;
}

async function liveTargets(members, published, repositories, step) {
  const targets = [];
  const seen = new Set();
  for (const member of members) {
    const row = published.state[member.ticket];
    const expected = member.branch.slice('refs/heads/'.length);
    if (!row || row.branch !== expected || !['pending', 'branched', 'pr-open', 'merged'].includes(row.status)) {
      hold('RESYNC_REQUIRED', 'a ticket lacks current branch and lifecycle evidence', [member.ticket]);
    }
    if (row.status !== 'pr-open') continue;
    const repo = repositories.find(entry => entry.repository === member.repository);
    const binding = row.pr_binding;
    if (!repo?.slug || !Number.isSafeInteger(row.pr) || row.pr < 1 || binding?.number !== row.pr
        || binding.repo?.toLowerCase() !== repo.slug.toLowerCase() || !validOid(row.head_sha)
        || binding.branch !== (row.pr_branch || row.branch) || !text(row.pr_base)
        || seen.has(member.repository + '#' + row.pr)) {
      hold('RESTART_PR', 'an open ticket has no unique verified live PR', [member.ticket]);
    }
    const observed = [];
    for (const branch of new Set([expected, binding.branch])) {
      const head = encodeURIComponent(repo.slug.split('/')[0] + ':' + branch);
      const pages = await step('gh', ['api', '--paginate', '--slurp',
        `repos/${repo.slug}/pulls?state=open&head=${head}&per_page=100`], { cwd: repo.root });
      if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) {
        hold('RESTART_PR', 'the open PR inventory is incomplete', [member.ticket]);
      }
      observed.push(...pages.flat());
    }
    const live = observed[0];
    if (observed.length !== 1 || live.number !== row.pr || live.state !== 'open'
        || live.head?.ref !== binding.branch || live.head?.sha !== row.head_sha || live.base?.ref !== row.pr_base
        || live.head.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase()
        || live.base.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase()) {
      hold('RESTART_PR', 'the open PR no longer has the bound repository, number, ref, head and base', [member.ticket]);
    }
    seen.add(member.repository + '#' + row.pr);
    targets.push(bindRemotePrTarget({ repo: repo.slug, number: row.pr, branch: binding.branch,
      ticket: member.ticket, canonicalBranch: expected }));
  }
  return targets;
}

function decodeTrackerIssue(response) {
  const { status, assignee } = normalizeObservation({
    status: response?.status ?? response?.fields?.status,
    assignee: Object.hasOwn(response || {}, 'assignee') ? response.assignee : response?.fields?.assignee,
  });
  if (!assignee.known || !status || status.startsWith('--') || assignee.value?.startsWith('--')) {
    return { unknown: 'Jira returned no readable status and assignee' };
  }
  return { status, assignee: assignee.assigned ? (assignee.value === 'none' ? 'assigned:none' : assignee.value) : 'none' };
}

async function checkBundle(step, evidence) {
  const dispatcher = require('./deliver-dispatch.cjs');
  if (typeof dispatcher.main !== 'function' || typeof dispatcher.publish !== 'function'
      || typeof dispatcher.aggregatePr !== 'function'
      || typeof require('./claude-delivery-host.cjs').consumeEpicAdmission !== 'function'
      || typeof require('./claude-role-host.cjs').consumeEpicAdmission !== 'function'
      || typeof require('./codex-delivery-host.cjs').consumeEpicAdmission !== 'function') {
    hold('RESTART_BUNDLE', 'the installed dispatcher and both native hosts need the fenced admission interfaces');
  }
  const capabilities = await step('base-merge.cjs', ['--publish-capabilities']);
  if (!Array.isArray(capabilities?.stages) || PRE_PR.some(stage => !capabilities.stages.includes(stage))) {
    hold('RESTART_BUNDLE', 'the installed base helper does not support both typed pre-PR stages');
  }
  for (const args of [['publish-reconcile'], ['aggregate-pr', 'reconcile']]) {
    try { await dispatcher.main(args); }
    catch (error) {
      if (error.code === 'USAGE' && /\brequires?\b/.test(error.message) && !error.message.includes('usage:')) continue;
      throw error;
    }
    hold('RESTART_BUNDLE', 'the installed dispatcher does not expose typed reconciliation');
  }
  if (evidence.approval.kind === 'live' && evidence.fallback_ingress !== 'guarded') {
    hold('RESTART_BUNDLE', 'the host must attest that all installed fallback ingress is routed through guarded actions');
  }
}

function createRestart({ graphDir, phase, ownerPid = process.ppid, ownerId, leaseTtlMs, enrollment, fixtureIO } = {}) {
  const scope = bindEpic({ graphDir, phase });
  const observedSettlements = new Map();
  const controller = createRunController({ ownerId, leaseTtlMs, observeEffect({ local, claim }) {
    return observedSettlements.get(digest({ local, claim }));
  } });
  const status = () => {
    const view = controller.readEpic(scope);
    if (view.restart?.stage === 'publishing' && independentRestart(view.restart.direction)) view.mode = 'draining';
    return view;
  };
  const identity = status().identity;
  graphDir = identity.graph_dir;
  const root = path.resolve(graphDir, '../..');
  const store = createGraphRunStore(graphDir);
  const subprocessLock = epicProcessLockDir(graphDir, identity.phase);
  const effectStore = createRepositoryEffectStore();
  if (fixtureIO && (!fixtureArea(graphDir) || typeof fixtureIO.step !== 'function')) {
    hold('ROLLOUT_DISABLED', 'fixture operations require a disposable graph and offline command transport');
  }
  const board = () => readJson(path.join(graphDir, 'tickets.json')).tickets;
  const membersFor = view => store.read().epics?.[epicKey(view.identity)]?.members;
  const ownerPresent = pid => effectProcessPresent(pid) || (enrollment && effectProcessPresent(-pid));
  function request(direction, evidence) {
    if (!['activate', 'resume', 'rollback', 'bind-legacy'].includes(direction)) hold('USAGE', 'select activate, resume, rollback or bind-legacy');
    const proof = rolloutProof(evidence, identity, direction, Date.now(), enrollment);
    if (fixtureIO && proof.approval.kind !== 'fixture') hold('ROLLOUT_DISABLED', 'offline transport requires fixture approval');
    const previous = readJson(path.join(graphDir, 'delivery-front.json'), {});
    const declared = board();
    const legacyParks = (previous.parked_by_run || []).filter(ticket => Number(declared[ticket]?.phase) === identity.phase);
    return controller.requestRestart(scope, direction, { ...proof, legacy_parks: legacyParks });
  }

  function checkEvidence(view, evidence, upgrade) {
    const now = Date.now();
    const restart = view.restart;
    const proof = rolloutProof(evidence, identity, restart.direction, now, enrollment);
    const recorded = restart.approval;
    if (evidence.transition !== restart.id || digest({ ...proof, legacy_parks: recorded.legacy_parks }) !== digest(recorded)) {
      hold('RESTART_EVIDENCE', 'reconciliation evidence does not bind the recorded approval and transition');
    }
    inventoryProof(evidence.epic, restart.requested_at, now, String(identity.phase));
    const prior = restart.prior_owner;
    if (prior && (evidence.epic.prior_lease !== prior.lease_id || evidence.epic.prior_epoch !== prior.epoch
        || ownerPresent(prior.pid))) {
      hold('RESTART_QUIESCENCE', 'the previous epic coordinator or its lease evidence is unresolved');
    }
    if (restart.prior_writer && [restart.prior_writer.pid, restart.prior_writer.coordinator_pid].some(effectProcessPresent)) {
      hold('RESTART_QUIESCENCE', 'the previous coordinator or its guarded Git subprocess is still live');
    }
    if (scopedChildActive(subprocessLock)) {
      hold('RESTART_QUIESCENCE', 'a scoped Git or GitHub subprocess is still unresolved');
    }
    return checkRepositories(graphDir, membersFor(view), evidence, restart, now, { upgrade, fixtureTransport: Boolean(fixtureIO) });
  }

  function published() {
    const facts = fixtureIO?.read ? fixtureIO.read() : readPublished({ graphDir });
    if (!facts.ok || !matchesPublicationHead(graphDir, store.readPublicationHead())) {
      hold('RESYNC_REQUIRED', facts.reason || 'the board does not match the durable publication anchor');
    }
    return facts;
  }

  function stepFor(evidence, reference) {
    const deadline = evidence.deadline_at - evidence.grace_ms;
    const env = { ...process.env, SHIPYARD_GRAPH_DIR: graphDir };
    for (const key of [...GIT_SCOPE_KEYS, 'SHIPYARD_EPIC_BINDING', 'SHIPYARD_EPIC_ATTEMPT', 'SHIPYARD_EPIC_DUTY',
      'SHIPYARD_RUN_ID', 'SHIPYARD_RUN_STORE_DIR']) delete env[key];
    if (reference) env.SHIPYARD_EPIC_BINDING = JSON.stringify(reference);
    return async (script, args, { cwd = root, json = true, absentRef = false } = {}) => {
      if (fixtureIO?.step) return fixtureIO.step(script, args, { cwd, env });
      const external = script === 'gh' || absentRef;
      const result = await runScoped(external ? script : process.execPath, external ? args : [path.join(__dirname, script), ...args], {
        cwd, env: { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, deadline, guardDir: subprocessLock,
      });
      if (absentRef && result.quiescent && !result.error && result.status === 2 && !result.stdout && !result.stderr) return true;
      if (result.status !== 0 || !result.quiescent || result.error) {
        hold('RESTART_COMMAND', (result.stderr.trim() || result.error?.message || script + ' could not complete').slice(-2000));
      }
      return absentRef ? false : json ? JSON.parse(result.stdout) : result.stdout;
    };
  }

  async function reconcile(evidence) {
    let view = status();
    if (!view.restart) hold('USAGE', 'request a transition before reconciling');
    const { id } = view.restart;
    if (view.restart.stage === 'complete') return view;
    const busy = () => ({ ...view, restart: { ...view.restart,
      holds: [{ code: 'RESTART_BUSY', message: 'another restart supervisor is active' }] } });
    const lock = acquire(lockDirFor(root), 'epic-restart-' + identity.phase, { waitMs: 0 });
    if (!lock) return busy();
    try {
      view = status();
      if (view.restart.stage === 'complete') return view;
      if (view.restart.stage === 'closing') view = controller.requestRestart(scope, view.restart.direction, view.restart.approval);
      const foreignRestartOwner = ['reconciling', 'publishing'].includes(view.restart.stage) && view.owner.pid !== ownerPid;
      if (foreignRestartOwner && ownerPresent(view.owner.pid)) return busy();
      const repositories = checkEvidence(view, evidence, true);
      const quiescence = { transition: id, evidence_digest: digest(evidence),
        guards: repositories.map(repo => ({ common: repo.common, generation: repo.guard.generation, verification: repo.guard.verification })) };
      if (foreignRestartOwner) {
        if (evidence.epic.restart_epoch !== view.owner.epoch || evidence.epic.restart_lease !== view.owner.lease_id
            || ownerPresent(view.owner.pid)) {
          hold('RESTART_QUIESCENCE', 'the interrupted restart owner or its lease evidence is unresolved');
        }
        quiescence.interrupted_epoch = view.owner.epoch;
        quiescence.interrupted_lease = view.owner.lease_id;
      }
      const unboundStep = stepFor(evidence);
      await checkBundle(unboundStep, evidence);
      const reference = controller.takeRestart(scope, id, { quiescence, ownerPid });
      view = status();
      if (view.restart.stage === 'reconciling') {
        await unboundStep('state-sync.cjs', ['--graph', graphDir], { json: false });
        const facts = published();
        const target = await liveTargets(membersFor(view), facts, repositories, unboundStep);
        controller.protectRestartTargets(scope, id, reference, target);
        const step = stepFor(evidence, reference);
        const continuations = await reconcileEffects({ controller, scope, id, reference, repositories, evidence, step,
          observedSettlements, effectStore, graphDir, facts, tickets: board(),
          resumeReserved: independentRestart(view.restart.direction) });
        const inventory = controller.restartInventory(scope, id);
        const parks = selectParks({ root, members: inventory.members, checkpoint: inventory.checkpoint, published: facts,
          legacyParks: view.restart.approval.legacy_parks || [], evidence, identity });
        controller.prepareRestartPublication(scope, id, reference, { parks, continuations, inventory,
          observation: { publication: facts.metadata.generation, evidence_digest: quiescence.evidence_digest } });
      }
      await unboundStep('state-sync.cjs', ['--graph', graphDir], { json: false });
      const facts = published();
      const legacyFront = validateRebuilt(view.restart.direction, reference, graphDir, board(), membersFor(view), facts, store.read());
      return controller.recordRestartPublication(scope, id, store.readPublicationHead(), { legacyFront });
    } catch (error) {
      return controller.restartHold(scope, id, [{ code: error.code || 'RESTART_HELD', message: error.message, subjects: error.subjects || [] }]);
    } finally { lock.release(); }
  }

  function complete(evidence) {
    const view = status();
    if (!view.restart) hold('USAGE', 'request and reconcile a restart before completion');
    if (view.owner.pid !== ownerPid || evidence.transition !== view.restart.id
        || digest(evidence.approval ?? null) !== digest(view.restart.approval.approval)) {
      hold('RESTART_EVIDENCE', 'completion requires the owning coordinator and recorded transition approval');
    }
    return controller.finishRestart(scope, view.restart.id, (restart, anchor) => {
      const repositories = checkEvidence(view, evidence, false);
      if (!restart.publication || !matchesPublicationHead(graphDir, anchor)
          || digest(repositories.map(repo => ({ common: repo.common, generation: repo.guard.generation, verification: repo.guard.verification })))
            !== digest(restart.quiescence.guards)) {
        hold('RESYNC_REQUIRED', 'the rebuilt publication or guard generation changed; reconcile again');
      }
    });
  }

  return { request, status, reconcile, complete };
}

function stoppedProcesses(inventory) {
  for (const rerun of Object.values(inventory.reruns)) {
    if (rerun.status === 'claimed' && !rerunSubmitterStopped(rerun)) {
      hold('RESTART_QUIESCENCE', 'an existing rerun submitter or native runner can still act', [rerun.ticket || rerun.run_id]);
    }
  }
  const processes = [];
  for (const effect of Object.values(inventory.claims)) {
    if (effect.status === 'settled') continue;
    processes.push(effect.submitter_pid, effect.operation.details.submitter_pid, effect.runner?.pid);
    if (effect.runner?.group) processes.push(-effect.runner.group);
    if (effect.review_helper_group !== undefined) {
      const group = effect.review_helper_group;
      processes.push(Number.isSafeInteger(group) && group > 1 ? -group : NaN);
    }
  }
  for (const attempt of Object.values(inventory.checkpoint.recovery.admission?.attempts || {})) {
    if (DONE_ATTEMPTS.has(attempt.status)) continue;
    if (attempt.detached_pid) processes.push(attempt.detached_pid, -attempt.detached_pid);
    if (attempt.ci_preflight_pid !== undefined) processes.push(attempt.ci_preflight_pid);
    const native = attempt.native_dispatch;
    if (native?.recovery) {
      processes.push(native.recovery.pid);
      if (Object.values(native.mutations || {}).some(step => step.state === 'starting')) processes.push(-native.recovery.group);
    }
  }
  const pending = new Set(Object.values(inventory.claims).filter(effect => effect.status !== 'settled').map(effect => effect.intent_id));
  for (const [effect, runner] of Object.entries(inventory.checkpoint.recovery.sentinel_actions || {})) {
    if (!pending.has(effect)) continue;
    processes.push(runner.pid);
    if (runner.group) processes.push(-runner.group);
  }
  if (processes.some(pid => pid != null && (!Number.isSafeInteger(pid) || Math.abs(pid) <= 1 || effectProcessPresent(pid)))) {
    hold('RESTART_QUIESCENCE', 'an existing effect submitter or descendant can still act');
  }
}

function observedReceipt(records, id, value) {
  const observation = Object.hasOwn(records || {}, id) ? records[id] : undefined;
  if (observation?.digest !== digest(value) || !text(observation.reference)
      || !['applied', 'not_applied'].includes(observation.disposition)) return null;
  return { owner_quiescent: true, disposition: observation.disposition,
    evidence: { digest: observation.digest, reference: observation.reference } };
}

function capacityForAttempt(graphDir, attempt, reservation, evidence) {
  const runtime = attempt.runtime || reservation?.operation.details.runtime || attempt.native_dispatch?.runtime;
  if (!runtime) return;
  const provider = { claude: 'anthropic', codex: 'openai' }[runtime];
  const settings = evidence.capacity?.[provider];
  if (!provider || !text(settings?.account) || !path.isAbsolute(settings?.store || '')) {
    hold('RESTART_CAPACITY', 'the attempt capacity account and store are unresolved', [attempt.ticket]);
  }
  return createCapacityCoordinator({ provider, accountScope: settings.account,
    storeDir: settings.store, projectId: graphDir, max: 1 });
}

function releaseCapacity(graphDir, attempt, reservation, evidence) {
  const admission = capacityForAttempt(graphDir, attempt, reservation, evidence);
  if (!admission) return;
  const status = admission.snapshot();
  if (status.coverage !== 'shared') hold('RESTART_CAPACITY', 'the shared capacity store is unavailable', [attempt.ticket]);
  const slot = status.leases.find(lease => lease.lease_id === attempt.attempt && lease.project_id === graphDir);
  const fingerprint = reservation?.fingerprint || attempt.fingerprint || slot?.attempt_fingerprint;
  if (!fingerprint) {
    if (attempt.status === 'pending' && !attempt.dispatched) return;
    hold('RESTART_CAPACITY', 'the existing reservation has no capacity fingerprint', [attempt.ticket]);
  }
  const released = admission.releaseAttempt(attempt.attempt, fingerprint);
  if (released.coverage !== 'shared' || released.reason) hold('RESTART_CAPACITY', 'the attempt capacity receipt could not be reconciled', [attempt.ticket]);
}

function recoverSettledCapacity(graphDir, attempt, current, reference, effectStore, evidence) {
  const selector = attempt.attempt;
  const epic = epicKey(reference);
  const key = intentKey(reference, selector);
  const local = current.checkpoint.intents[key];
  const claim = current.claims[key];
  const admission = capacityForAttempt(graphDir, attempt, claim || local, evidence);
  if (!admission) return;
  const refuse = () => hold('RESTART_CAPACITY', 'the settled attempt has no exact capacity release proof', [attempt.ticket]);
  const fingerprint = attempt.fingerprint;
  if (!/^[a-f0-9]{64}$/.test(fingerprint || '')) {
    const status = admission.snapshot();
    if (status.coverage !== 'shared' || status.leases.some(slot => slot.lease_id === selector)) refuse();
    return;
  }
  const slot = admission.hasAttempt(selector, fingerprint);
  if (slot.coverage !== 'shared' || slot.reason) refuse();
  if (!slot.reserved) return;
  if (claim?.status !== 'settled' || !['applied', 'not_applied'].includes(claim.settlement?.disposition)
      || !isObject(claim.settlement.evidence) || !Object.keys(claim.settlement.evidence).length
      || claim.intent_id !== selector || claim.epoch !== attempt.epoch || claim.fingerprint !== fingerprint
      || digest({ operation: claim.operation, resources: claim.resources }) !== fingerprint
      || epicKey(claim.identity) !== epic || digest(local ?? null) !== digest(claim)) refuse();
  // @invariant: compare the shared receipt under lock before atomically releasing the exact slot.
  effectStore.transact(shared => {
    const marker = shared.protections[epic];
    if (marker?.epoch !== reference.epoch || marker.lease_id !== reference.lease_id
        || digest(shared.intents[key] ?? null) !== digest(claim)) refuse();
    const released = admission.releaseAttempt(selector, fingerprint);
    if (released.coverage !== 'shared' || released.reason) refuse();
  });
}

async function observeHandoffs(inventory, facts, tickets, repositories, step, reference, resumeReserved) {
  const updates = [];
  const effects = new Map();
  const continuations = {};
  function untouched(intentId, subject) {
    if (!intentId) return true;
    const key = intentKey(reference, intentId);
    const local = inventory.checkpoint.intents[key];
    const claim = inventory.claims[key];
    if (!claim && !local) return true;
    const effect = claim || local;
    const guarded = guardedPrUnsubmitted(inventory.checkpoint, claim);
    if (!(local?.status === 'prepared' || guarded && local?.status === 'linked')
        || claim && (!resumeReserved || claim.fingerprint !== local.fingerprint
          || !guarded && (claim.status !== 'reserved' || claim.submitter_pid || claim.runner))
        || effect.operation.action !== subject.action || effect.operation.head !== subject.head
        || effect.operation.base !== subject.base || effect.operation.details.ticket !== subject.ticket
        || !effect.resources.some(item => item.kind === 'pr' && item.value === subject.pr && item.repository === subject.repository)) return false;
    continuations[intentId] = { stage: guarded ? 'guarded-pr-unsubmitted' : claim ? 'untouched' : 'unlinked', receipt: digest(effect) };
    return true;
  }
  for (const [ticket, handoff] of Object.entries(inventory.checkpoint.handoff)) {
    if (handoff.status === 'verified') continue;
    const member = inventory.members.find(row => row.ticket === ticket);
    const repo = repositories.find(entry => entry.repository === member?.repository);
    const parent = handoff.parent;
    const target = handoff.target;
    const targetRef = 'refs/heads/' + target;
    if (!repo?.slug || handoff.repository !== repo.slug || member.epic !== 'refs/heads/' + handoff.epic
        || parent?.ticket !== ticket || !Number.isSafeInteger(parent.number) || !validOid(parent.headOid)
        || !/^[\w./-]+$/.test(target || '') || target.startsWith('-') || target.includes('..')
        || !inventory.members.some(row => row.repository === member.repository && (row.branch === targetRef || row.epic === targetRef))) {
      hold('RESTART_HANDOFF', 'the pending handoff has an ambiguous parent or destination', [ticket]);
    }
    const read = args => step('gh', ['api', ...args], { cwd: repo.root });
    const slugMatches = value => value?.full_name?.toLowerCase() === repo.slug.toLowerCase();
    const observed = await read([`repos/${repo.slug}/pulls/${parent.number}`]);
    const landing = observed.merge_commit_sha;
    const currentTarget = await read([`repos/${repo.slug}/git/ref/heads/${target.split('/').map(encodeURIComponent).join('/')}`]);
    const targetOid = currentTarget.object?.sha;
    const exactParent = observed.number === parent.number && observed.head?.sha === parent.headOid
      && observed.head?.ref === parent.branch && observed.base?.ref === target
      && slugMatches(observed.head?.repo) && slugMatches(observed.base?.repo);
    if (exactParent && observed.state === 'open' && observed.merged === false && handoff.status === 'pending'
        && !handoff.submission && !handoff.landingOid && !facts.state[ticket]?.merge_sha
        && (!handoff.sourceBaseOid || observed.base?.sha === handoff.sourceBaseOid)
        && currentTarget.ref === targetRef && validOid(targetOid)
        && untouched(handoff.intentId, { action: 'merge', ticket, head: parent.headOid, base: target,
          pr: parent.number, repository: member.repository })) continue;
    if (!exactParent || observed.merged !== true || observed.state !== 'closed' || !validOid(landing)
        || handoff.landingOid && handoff.landingOid !== landing || facts.state[ticket]?.merge_sha && facts.state[ticket].merge_sha !== landing
        || currentTarget.ref !== targetRef || !validOid(targetOid)) {
      hold('RESTART_HANDOFF', 'the exact parent PR has no confirmed landing in the scoped target', [ticket]);
    }
    const comparison = await read([`repos/${repo.slug}/compare/${landing}...${targetOid}`]);
    if (!['ahead', 'identical'].includes(comparison.status) || comparison.merge_base_commit?.sha !== landing) {
      hold('RESTART_HANDOFF', 'the current destination does not contain the observed landing', [ticket]);
    }
    const children = {};
    let pendingChild = false;
    const childIds = new Set([...Object.keys(handoff.children || {}), ...inventory.members
      .filter(row => row.repository === member.repository && row.epic === member.epic && tickets[row.ticket].primary_parent === ticket)
      .map(row => row.ticket)]);
    for (const child of childIds) {
      const declared = inventory.members.find(row => row.ticket === child);
      if (!declared || declared.repository !== member.repository || declared.epic !== member.epic) {
        hold('RESTART_HANDOFF', 'a child is outside the approved repository and phase', [child]);
      }
      const row = facts.state[child];
      const prior = handoff.children?.[child];
      const branches = new Set([tickets[child].branch, row?.pr_branch, prior?.branch].filter(Boolean));
      const prs = [];
      for (const branch of branches) {
        const head = encodeURIComponent(repo.slug.split('/')[0] + ':' + branch);
        const pages = await read(['--paginate', '--slurp', `repos/${repo.slug}/pulls?state=open&head=${head}&per_page=100`]);
        if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) {
          hold('RESTART_HANDOFF', 'the live child inventory is incomplete', [child]);
        }
        prs.push(...pages.flat());
      }
      if (!prs.length && !prior?.number && row?.status !== 'pr-open') {
        children[child] = { status: 'absent' };
        continue;
      }
      const pr = prs[0];
      if (prs.length !== 1 || pr.state !== 'open' || !validOid(pr.head?.sha)
          || !branches.has(pr.head?.ref) || !slugMatches(pr.head?.repo) || !slugMatches(pr.base?.repo)
          || prior?.number && (pr.number !== prior.number || pr.head.ref !== prior.branch || pr.head.sha !== prior.headOid)
          || row?.status === 'pr-open' && (row.pr !== pr.number || row.head_sha !== pr.head.sha)) {
        hold('RESTART_HANDOFF', 'the child retarget has no exact live confirmation', [child]);
      }
      if (!prior?.intentId || pr.base?.ref !== target) {
        const formerBase = prior?.formerBase || parent.branch;
        if (!['absent', 'pending', undefined].includes(prior?.status)
            || ![formerBase, target].includes(pr.base?.ref)
            || pr.base.ref === formerBase && prior?.formerBaseOid && pr.base?.sha !== prior.formerBaseOid
            || !untouched(prior?.intentId, { action: 'retarget', ticket: child, head: pr.head.sha, base: formerBase,
              pr: pr.number, repository: member.repository })) {
          hold('RESTART_HANDOFF', 'the child retarget has no exact live confirmation', [child]);
        }
        pendingChild = true;
        continue;
      }
      children[child] = { ...prior, status: 'verified', observedBase: target };
      effects.set(prior.intentId, { action: 'retarget', pr: pr.number, head: prior.headOid, base: prior.formerBase,
        evidence: { ticket: child, pr: pr.number, head: prior.headOid, base: target } });
    }
    const proof = { ...handoff, status: 'verified', landingOid: landing, targetOid, targetRef: 'refs/remotes/origin/' + target,
      outcome: Object.values(inventory.claims).some(claim => claim.intent_id === handoff.intentId
        && (claim.status === 'linked' || claim.settlement?.disposition === 'applied')) ? 'reconciled' : 'external',
      children, childBases: Object.fromEntries([...childIds].map(child => [child, target])) };
    effects.set(handoff.intentId, { action: 'merge', pr: parent.number, head: parent.headOid, base: target,
      evidence: { ticket, pr: parent.number, head: parent.headOid, base: target, landing, targetOid } });
    if (!pendingChild) updates.push({ ticket, before: digest(handoff), proof });
  }
  return { updates, effects, continuations };
}

async function observeLegacyStatus({ subject, submitted, targetUrl, baseline, description }, read) {
  const { checkPullRequest } = require('./deliver-dispatch.cjs');
  const { repo, number, head } = subject;
  const exact = async () => {
    const row = await read(['api', `repos/${repo}/pulls/${number}`]);
    if (row?.number !== number || row.base?.repo?.full_name?.toLowerCase() !== repo) {
      hold('RESTART_EFFECT', 'the architecture status readback returned another PR identity');
    }
    checkPullRequest(row, subject);
  };
  await exact();
  const pages = await read(['api', `repos/${repo}/commits/${head}/statuses?per_page=100`, '--paginate', '--slurp']);
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) {
    hold('RESTART_EFFECT', 'the architecture status history is unreadable');
  }
  const rows = pages.flat();
  if (rows.some(row => !Number.isSafeInteger(row?.id) || row.id < 1 || typeof row.context !== 'string')
      || new Set(rows.map(row => row.id)).size !== rows.length) {
    hold('RESTART_EFFECT', 'the architecture status history has incomplete or conflicting IDs');
  }
  const markers = rows.filter(row => row.target_url === targetUrl);
  const latest = rows.find(row => row.context === 'merge-gate');
  if (submitted ? markers.length !== 1 || markers[0] !== latest || latest.id === baseline
        || latest.state !== 'success' || latest.description !== description
      : markers.length !== 0) {
    hold('RESTART_EFFECT', 'the live status history does not confirm the reserved architecture verdict');
  }
  await exact();
  return submitted ? latest : null;
}

async function reconcileEffects({ controller, scope, id, reference, repositories, evidence, step, observedSettlements,
  effectStore, graphDir, facts, tickets, resumeReserved }) {
  const snapshot = () => controller.restartInventory(scope, id);
  const before = snapshot();
  stoppedProcesses(before);
  const ids = new Set(before.members.map(member => member.ticket));
  const dispatch = readJson(path.join(graphDir, 'dispatches.json'), { tickets: {} });
  if (!isObject(dispatch.tickets)) hold('RESTART_DISPATCH', 'the dispatch store is unreadable');
  const marks = [...Object.entries(dispatch.tickets).filter(([ticket]) => ids.has(ticket)).map(([, record]) => record),
    ...Object.values({ ...dispatch.rounds, ...dispatch.reservations }).filter(round => round.members?.some(member => ids.has(member.ticket)))];
  for (const mark of marks) {
    if (!observedReceipt(evidence.dispatches, mark.dispatch_id, mark) && !mark.epic?.attempt) {
      hold('RESTART_DISPATCH', 'a dispatch or round lacks an authenticated terminal receipt', [mark.dispatch_id]);
    }
  }
  const handoffs = await observeHandoffs(before, facts, tickets, repositories, step, reference, resumeReserved);

  const bindingArgs = ['--graph-dir', graphDir, '--binding', JSON.stringify(reference)];
  const { continuations } = handoffs;
  const recordedEffects = Object.values({ ...before.checkpoint.intents, ...before.claims });
  for (const effect of recordedEffects) {
    if (effect.status === 'prepared' && !before.claims[intentKey(reference, effect.intent_id)]
        && ['ticket-publish', 'aggregate-create', 'aggregate-ready'].includes(effect.operation.action)) {
      continuations[effect.intent_id] = { stage: 'unlinked', receipt: digest(effect) };
    }
  }
  for (const effect of Object.values(before.claims)) {
    if (effect.status === 'settled' || effect.operation.action !== 'ticket-publish') continue;
    if (epicKey(effect.identity) !== epicKey(reference) || effect.epoch === null) {
      hold('RESTART_PUBLISH', 'a publish reservation has no authenticated epic owner', [effect.intent_id]);
    }
    const { ticket, attempt, worktree } = effect.operation.details;
    const result = await step('deliver-dispatch.cjs', ['publish-reconcile', ticket, '--graph-dir', graphDir, '--claim', attempt],
      { cwd: worktree });
    const claim = controller.readEffect(reference, effect.intent_id).claim;
    if (claim?.status === 'settled') continue;
    if (result.intent !== effect.intent_id || result.status !== 'pending' || !['repair', 'push', 'create'].includes(result.stage)
        || claim.status !== 'linked' || result.stage === 'repair' && claim.progress?.repair && !claim.progress.repair.result
        || result.stage === 'create' && claim.progress?.create) {
      hold('RESTART_PUBLISH', 'the previous publish stage has an unresolved outcome', [ticket]);
    }
    continuations[effect.intent_id] = { stage: result.stage, receipt: digest(claim) };
  }
  for (const repo of repositories) {
    const branches = new Set(before.members.filter(member => member.repository === repo.repository && member.epic).map(member => member.epic));
    if (!branches.size || !repo.slug) continue;
    if (branches.size !== 1) hold('RESTART_AGGREGATE', 'the phase does not identify a unique aggregate ref', [repo.slug]);
    const aggregate = recordedEffects.filter(effect =>
      ['aggregate-create', 'aggregate-ready'].includes(effect.operation.action)
      && effect.resources.some(resource => resource.repository === repo.repository));
    if (!aggregate.length && await step('git', ['ls-remote', '--exit-code', '--refs', 'origin', [...branches][0]],
      { cwd: repo.root, absentRef: true })) continue;
    const result = await step('deliver-dispatch.cjs', ['aggregate-pr', 'reconcile', ...bindingArgs,
      '--phase', String(reference.phase), '--repo', repo.slug], { cwd: repo.root });
    for (const effect of aggregate) {
      if (effect.status === 'settled' || continuations[effect.intent_id]) continue;
      const { claim } = controller.readEffect(reference, effect.intent_id);
      if (claim?.status === 'settled') continue;
      if (claim?.status !== 'linked' || result.state !== 'pending') continue;
      if (effect.operation.action === 'aggregate-create' && !result.pr && !claim.progress?.create) {
        continuations[effect.intent_id] = { stage: 'untouched', receipt: digest(claim) };
      } else if (effect.operation.action === 'aggregate-ready' && result.draft === true
          && [undefined, 'running'].includes(claim.progress?.ready) && !claim.runner) {
        const { pr, head, baseOid } = claim.operation.details;
        const expected = { intent_id: effect.intent_id, pr, head, base_oid: baseOid };
        if (result.pr === pr && result.head === head && digest(result.unapplied_ready ?? null) === digest(expected)) {
          stoppedProcesses(snapshot());
          continuations[effect.intent_id] = { stage: 'verified-unapplied-readiness', receipt: aggregateReadinessReceipt(claim), observation: expected };
        }
      }
    }
    if (aggregate.some(effect => effect.status !== 'settled' && !continuations[effect.intent_id]
        && controller.readEffect(reference, effect.intent_id).claim?.status !== 'settled')
        || result.state === 'pending' && !aggregate.length) {
      hold('RESTART_AGGREGATE', 'aggregate create or ready has an unresolved result', [repo.slug]);
    }
  }

  const admitted = before.checkpoint.recovery.admission?.attempts || {};
  const outstanding = Object.entries({ ...before.checkpoint.intents, ...before.claims });
  const retainedGuard = effect => {
    const attempt = admitted[effect.intent_id];
    return attempt?.kind === 'guard' && Object.values(attempt.native_dispatch?.mutations || {})
      .some(step => step.state === 'starting');
  };
  // @invariant: A duty is settled before its guard is judged unsubmitted.
  const rank = effect => retainedGuard(effect) ? 2 : Number(admitted[effect.intent_id]?.kind === 'guard');
  outstanding.sort(([, left], [, right]) => rank(left) - rank(right));
  const settled = new Set();
  const declined = new Map();
  const why = intent => declined.has(intent) ? `: ${declined.get(intent)}` : '';
  for (const [key, effect] of outstanding) {
    const localStatus = before.checkpoint.intents[key]?.status;
    const splitCleanup = effect.operation.action === 'cleanup' && (localStatus === 'linked'
      || localStatus === 'prepared' && effect.settlement?.evidence.worktree_unchanged === true);
    const attempt = admitted[effect.intent_id];
    const ciPreflight = attempt?.kind === 'duty' && attempt.action === 'ci-fix'
      && attempt.ci_preflight_pid !== undefined && effect.operation.action === 'ci-fix'
      && effect.operation.details.parent === attempt.parent;
    const guardRecovery = retainedGuard(effect);
    const splitSettlement = ['prepared', 'linked'].includes(before.checkpoint.intents[key]?.status)
      && (ciPreflight || guardRecovery || ['review-rerequest', 'aggregate-create', 'aggregate-ready'].includes(effect.operation.action));
    if (continuations[effect.intent_id] || effect.status === 'settled'
        && !splitCleanup && !splitSettlement) continue;
    if (epicKey(effect.identity) !== epicKey(reference)) {
      hold('RESTART_EFFECT', 'a different graph has an unresolved effect on a protected target', [effect.intent_id]);
    }
    const pair = controller.readEffect(reference, effect.intent_id);
    if (pair.claim?.status === 'settled') {
      if (pair.local && pair.local.status !== 'settled') {
        if ((ciPreflight || guardRecovery) && (pair.claim.fingerprint !== attempt.fingerprint || pair.claim.epoch !== attempt.epoch)) {
          hold('RESTART_DISPATCH', 'the split native settlement differs from its original attempt', [attempt.ticket]);
        }
        if (effect.operation.action === 'cleanup') {
          controller.reconcileRestartCleanupSettlement(reference, id, effect.intent_id, digest(pair));
        } else controller.settleEffect(reference, effect.intent_id);
      }
      continue;
    }
    const neverDispatched = pair.claim && (effect.operation.action === 'base-repair'
      ? !before.checkpoint.recovery.base_repairs?.[effect.intent_id]?.result
      : attempt?.kind === 'duty' && attempt.status === 'registered' && !attempt.native_dispatch && !ciPreflight);
    const receipted = neverDispatched && Object.hasOwn(evidence.effects || {}, effect.intent_id);
    const supplied = receipted && observedReceipt(evidence.effects, effect.intent_id, pair);
    if (receipted && !supplied) hold('RESTART_EFFECT', 'the supplied receipt does not match the claim', [effect.intent_id]);
    const settlement = neverDispatched && !supplied
      ? await require('./base-merge.cjs').settleUnpublishedRepair({ graphDir, id: effect.intent_id, unable: true, observe: true,
        env: { ...process.env, SHIPYARD_EPIC_BINDING: JSON.stringify(reference) } })
      : null;
    if (settlement?.reason) declined.set(effect.intent_id, settlement.reason);
    if (!supplied && !settlement?.observation && pair.claim?.status === 'linked' && pair.claim.epoch !== null
        && effect.operation.action === 'base-repair' && effect.operation.details.parent) continue;
    const claim = pair.claim || pair.local;
    const unsubmitted = !pair.claim && pair.local?.status === 'prepared'
      || attempt?.kind === 'guard' && attempt.status === 'registered' && !attempt.dispatched
        && pair.claim?.status === 'linked' && digest(pair.local) === digest(pair.claim)
        && !Object.values(before.claims).some(child => child.status !== 'settled' && !settled.has(child.intent_id)
          && child.operation.details.parent === effect.intent_id);
    const handoff = handoffs.effects.get(effect.intent_id);
    const verifiedHandoff = handoff && pair.claim?.status === 'linked' && effect.operation.action === handoff.action
      && effect.operation.head === handoff.head && effect.operation.base === handoff.base
      && effect.resources.some(entry => entry.kind === 'pr' && entry.value === handoff.pr);
    let receipt = settlement?.observation;
    if (claim?.operation.action === 'review-rerequest' && !Object.hasOwn(claim.operation.details, 'duty')) {
      if (!pair.claim && pair.local?.status === 'prepared') {
        continuations[effect.intent_id] = { stage: 'unlinked', receipt: digest(pair.local) };
        continue;
      }
      const expected = digest(pair);
      controller.restartReviewObservation(reference, id, effect.intent_id, expected);
      stoppedProcesses(snapshot());
      controller.restartReviewObservation(reference, id, effect.intent_id, expected);
      receipt = observedReceipt({ [effect.intent_id]: {
        digest: expected, reference: 'review-rerequest-retired', disposition: 'not_applied',
      } }, effect.intent_id, pair);
      Object.assign(receipt.evidence, { retired: true, observed: false });
    } else if (pair.claim?.status === 'linked' && claim.operation.action === 'architecture-status' && claim.epoch === null
        && claim.operation.details.status_protocol === 1) {
      const expected = digest(pair);
      const retained = controller.restartLegacyStatusObservation(reference, id, effect.intent_id, expected);
      const repository = repositories.find(entry => entry.repository === 'github:' + retained.subject.repo);
      if (!repository?.slug) hold('RESTART_EFFECT', 'the architecture status PR has no verified repository', [effect.intent_id]);
      const result = await observeLegacyStatus(retained, args => step('gh', args, { cwd: repository.root }));
      stoppedProcesses(snapshot());
      controller.settleRestartLegacyStatus(reference, id, effect.intent_id, expected, result);
      continue;
    } else if (pair.claim?.status === 'linked' && claim.operation.action === 'cleanup' && claim.epoch !== null) {
      const { checkout, cleanup } = claim.operation.details;
      const repo = repositories.find(entry => entry.root === checkout);
      const branchRef = claim.operation.branch;
      const branch = branchRef?.startsWith('refs/heads/') ? branchRef.slice('refs/heads/'.length) : branchRef;
      const head = claim.operation.head;
      if (!repo?.slug || !text(branch) || !validOid(head) || !path.isAbsolute(cleanup?.worktree || '')
          || cleanup.worktree === checkout || path.basename(cleanup.worktree) !== cleanup.ticket
          || !claim.resources.some(target => target.kind === 'worktree' && target.repository === repo.repository
            && target.value === cleanup.worktree)
          || !before.members.some(member => member.ticket === cleanup.ticket
            && member.repository === repo.repository && member.branch === branchRef)) {
        hold('RESTART_EFFECT', 'the original cleanup has no exact worktree and branch', [effect.intent_id]);
      }
      if (fs.lstatSync(cleanup.worktree, { throwIfNoEntry: false })) {
        await controller.withRestartCleanupWriter(reference, id, effect.intent_id, () => {
          const guard = gitGuardStatus(checkout);
          const rows = worktrees(checkout).filter(row => row.dir === cleanup.worktree || row.fields.includes('branch ' + branchRef));
          if (guard.lock || guard.mode !== 'active' || guard.generation !== repo.guard.generation
              || guard.verification !== repo.guard.verification || rows.length !== 1
              || rows[0].dir !== cleanup.worktree || !rows[0].fields.includes('branch ' + branchRef)
              || !rows[0].fields.includes('HEAD ' + head)
              || git(cleanup.worktree, ['rev-parse', '--show-toplevel']).trim() !== cleanup.worktree
              || fs.realpathSync(git(cleanup.worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()) !== repo.common
              || git(cleanup.worktree, ['symbolic-ref', 'HEAD']).trim() !== branchRef
              || git(checkout, ['rev-parse', '--verify', branchRef]).trim() !== head
              || git(cleanup.worktree, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal']).trim()
              || digest(gitGuardStatus(checkout)) !== digest(guard)) {
            hold('RESTART_EFFECT', 'the original registered cleanup target is no longer untouched', [effect.intent_id]);
          }
        }, { observeUntouched: true });
        receipt = { owner_quiescent: true, disposition: 'not_applied', evidence: { action: 'cleanup', branch, before: head,
          worktree: cleanup.worktree, worktree_unchanged: true, restart: id } };
      } else {
        const result = await controller.withRestartCleanupWriter(reference, id, effect.intent_id, restartCleanup =>
          runReservedGit(repo.root, 'ticket-worktree', ['cleanup', cleanup.ticket, branch, head, '--resume-ref'],
            { controller, owner: reference, intentId: effect.intent_id, restartCleanup, stdout: process.stderr,
              env: { ...process.env, SHIPYARD_GRAPH_DIR: graphDir, SHIPYARD_WORKTREE_ROOT: path.dirname(cleanup.worktree) } }));
        if (result !== 0) hold('RESTART_EFFECT', 'the guarded cleanup has no confirmed ref deletion', [effect.intent_id]);
        receipt = { owner_quiescent: true, disposition: 'applied', evidence: { action: 'cleanup', branch, before: head,
          worktree: cleanup.worktree, worktree_absent: true, branch_absent: true, restart: id } };
      }
    } else if (attempt?.native_dispatch || ciPreflight) {
      stoppedProcesses(snapshot());
      const boundary = require('./dispatch-boundary.cjs');
      const observed = boundary.observeNativeDisposition(attempt, graphDir)
        || (guardRecovery && boundary.observeStoppedGuardCi(attempt, graphDir, reference));
      if (!observed || pair.claim?.status !== 'linked' || pair.claim.fingerprint !== attempt.fingerprint
          || digest(pair.local) !== digest(pair.claim) || observed.attempt !== effect.intent_id) {
        hold('RESTART_DISPATCH', 'the original native dispatch still lacks an authenticated terminal receipt', [attempt.ticket]);
      }
      const evidence = { receipt_digest: observed.receipt_digest };
      if (observed.recovered_guard) evidence.recovery_digest = observed.recovered_guard.result_digest;
      receipt = { owner_quiescent: observed.quiescent, disposition: observed.disposition, evidence };
    }
    receipt ||= (verifiedHandoff ? { owner_quiescent: true, disposition: 'applied', evidence: handoff.evidence }
      : observedReceipt(evidence.effects, effect.intent_id, pair)) || (unsubmitted ? {
      owner_quiescent: true, disposition: 'not_applied', evidence: { no_dispatch_journal: true },
    } : null);
    if (!receipt || !claim || key !== intentKey(reference, effect.intent_id)
        || ['ticket-publish', 'aggregate-create', 'aggregate-ready'].includes(effect.operation.action) && !unsubmitted) {
      hold('RESTART_EFFECT', 'the existing claim has no proven disposition' + why(effect.intent_id), [effect.intent_id]);
    }
    observedSettlements.set(digest(pair), receipt);
    try { controller.settleEffect(claim.epoch === null ? scope : reference, effect.intent_id); }
    finally { observedSettlements.delete(digest(pair)); }
    settled.add(effect.intent_id);
  }
  for (const attempt of Object.values(before.checkpoint.recovery.admission?.attempts || {})) {
    if (attempt.status === 'invalid') continue;
    if (attempt.status === 'settled') {
      recoverSettledCapacity(graphDir, attempt, before, reference, effectStore, evidence);
      continue;
    }
    const journal = controller.readEffect(reference, attempt.attempt);
    const reservation = journal.claim || journal.local;
    if (reservation?.status !== 'settled' && (reservation || attempt.status !== 'pending' || attempt.dispatched)
        || attempt.reserving && !reservation && !observedReceipt(evidence.attempts, attempt.attempt, attempt)) {
      hold('RESTART_DISPATCH', 'an admitted launch lacks a reconciled receipt', [attempt.ticket]);
    }
    releaseCapacity(graphDir, attempt, reservation, evidence);
    controller.recordRestartAttempt(scope, id, reference, attempt.attempt, digest(attempt));
  }

  for (const [key, rerun] of Object.entries(before.reruns)) {
    if (rerun.status === 'applied' || rerun.status === 'released') continue;
    const receipt = observedReceipt(evidence.reruns, key, rerun);
    const applied = receipt?.disposition === 'applied';
    const unsubmitted = rerunWasUnsubmitted(rerun) || rerun.submission === undefined && receipt?.disposition === 'not_applied';
    if (rerun.status !== 'claimed' || !applied && !unsubmitted) {
      hold('RESTART_RERUN', 'the outstanding rerun lacks positive outcome evidence', [rerun.ticket || key]);
    }
    effectStore.transact((shared, now) => {
      const current = shared.reruns?.[key];
      if (digest(current ?? null) !== digest(rerun)) hold('RESTART_RERUN', 'the rerun claim changed during recovery', [key]);
      if (!rerunSubmitterStopped(current)) hold('RESTART_QUIESCENCE', 'the rerun submitter or native runner can still act', [key]);
      const at = new Date(now).toISOString();
      Object.assign(current, applied ? { status: 'applied', applied_at: at, receipt: receipt.evidence }
        : { status: 'released', released_at: at, receipt: receipt?.evidence || { submission: 'unstarted' } });
    });
  }
  for (const update of handoffs.updates) {
    controller.recordRestartHandoff(scope, id, reference, update.ticket, update.before, update.proof);
  }
  for (const effect of Object.values(before.claims)) {
    const { ticket, parent, worktree, base } = effect.operation.details;
    if (effect.status !== 'linked' || effect.epoch === null || effect.operation.action !== 'base-repair' || !parent
        || settled.has(effect.intent_id)) continue;
    const verified = controller.readMergeHandoff(reference, parent, ticket, { publication: true });
    if (!verified || verified.children[ticket]?.status !== 'verified' || verified.target !== base) {
      hold('RESTART_REPAIR', 'the interrupted cascade has no confirmed parent and child' + why(effect.intent_id), [ticket]);
    }
    const result = await step('base-merge.cjs', [ticket, '--graph', graphDir, '--worktree', worktree, '--parent', parent,
      '--base', base, '--stage', 'reconcile', '--json'], { cwd: worktree });
    const { claim } = controller.readEffect(reference, effect.intent_id);
    if (result.effect !== effect.intent_id || result.ticket !== ticket || !validOid(result.head)) {
      hold('RESTART_REPAIR', 'the base helper did not reconcile the exact cascade reservation' + why(effect.intent_id), [ticket]);
    }
    if (claim?.status === 'settled') continue;
    const repair = snapshot().checkpoint.recovery.base_repairs?.[effect.intent_id];
    if (claim?.status !== 'linked' || repair?.adopted_epoch !== null
        || !(result.disposition === 'not_applied' && repair.merge_started === false && !repair.result
          || repair.result === result.head && repair.pushed !== true)) {
      hold('RESTART_REPAIR', 'the interrupted cascade has an unresolved worktree or push' + why(effect.intent_id), [ticket]);
    }
    continuations[effect.intent_id] = { stage: repair.result ? 'push' : 'merge', receipt: digest(repair) };
  }
  return continuations;
}

function validateRebuilt(direction, reference, graphDir, tickets, members, facts, store) {
  const independent = independentRestart(direction);
  const records = new Set(Object.values(store.epics).filter(record => record.mode === 'active'));
  const projection = records.size ? projectPhaseDependencies(tickets, records) : { tickets, errors: [] };
  if (projection.errors.length) hold('RESYNC_REQUIRED', projection.errors.join('; '));
  for (const { ticket } of members) {
    const row = facts.state[ticket];
    if (row?.dependency_mode !== (independent ? 'independent' : 'legacy')
        || row.dependency_epoch !== (independent ? reference.epoch : null)
        || row.dependency_digest !== dependencyDigest(projection.tickets[ticket])) {
      hold('RESYNC_REQUIRED', 'the committed publication differs from the intended owner and scheduling mode', [ticket]);
    }
  }
  if (independent) return null;
  const checkpoint = store.epics[epicKey(reference)].checkpoint;
  return legacyFront(tickets, facts, members.map(member => member.ticket), checkpoint.parks, graphDir);
}

function legacyFront(tickets, facts, ids, parks, graphDir) {
  const eligible = new Set(ids);
  const front = computeFront(tickets, facts.state, { ...facts.observation.scheduling,
    ownedTickets: ids, parked: Object.keys(parks), ...boardHolds(graphDir, tickets, facts.state, Object.keys(parks)) });
  for (const section of ['actionable', 'waiting', 'parked']) {
    for (const [key, rows] of Object.entries(front[section])) {
      if (Array.isArray(rows)) front[section][key] = rows.filter(ticket => eligible.has(ticket));
    }
  }
  return front;
}

function flags(argv, allowed) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!allowed.includes(flag) || !value || value.startsWith('--') || Object.hasOwn(result, flag)) {
      hold('USAGE', 'expected unique named options with values');
    }
    result[flag] = value;
  }
  return result;
}

function coordinatorView({ graphDir, phase, reference }) {
  const binding = bindEpic({ graphDir, phase });
  const controller = createRunController();
  const view = controller.readEpic(binding);
  graphDir = view.identity.graph_dir;
  if (view.restart && view.restart.stage !== 'complete') hold('EFFECT_HELD', 'the active restart has closed coordinator intake');
  const inherited = reference || process.env.SHIPYARD_EPIC_BINDING;
  if (view.mode === 'active' || view.mode === 'legacy' && view.restart?.stage === 'complete') {
    const bound = authenticateEpicObserver(graphDir, inherited);
    if (bound.phase !== view.identity.phase) hold('EPIC_OWNER_REQUIRED', 'the coordinator selected a different phase');
    const front = readEpicView({ graphDir, epicBinding: bound });
    if (!front.ok) hold(front.code, front.reason);
    return { mode: view.mode, binding: bound, authorizedIds: front.authorizedIds, front: front.front, outstanding: front.outstandingEffects };
  }
  if (view.mode !== 'legacy') hold('EFFECT_HELD', 'the coordinator is draining');
  const facts = readPublished({ graphDir });
  if (!facts.ok) hold('RESYNC_REQUIRED', facts.reason);
  const tickets = readJson(path.join(graphDir, 'tickets.json')).tickets;
  const authorizedIds = Object.keys(tickets).filter(ticket => {
    const row = tickets[ticket];
    if (Number(row.phase) !== view.identity.phase) return false;
    const observed = facts.state[ticket];
    if (!observed) return false;
    const worktree = row.repo ? observed.repo_resolution?.repository_root : path.resolve(graphDir, '../..');
    if (!worktree) return false;
    return controller.lookupProtectedTarget(bindEffectTarget({ worktree, ticket, branch: observed.pr_branch || row.branch,
      canonicalBranch: row.branch, ...(observed.pr ? { pr: observed.pr } : {}),
      relatedBranches: [observed.pr_base, row.epic].filter(Boolean) })).status === 'legacy';
  });
  const parked = Object.fromEntries((facts.front.parked_by_run || []).filter(ticket => authorizedIds.includes(ticket)).map(ticket => [ticket, {}]));
  const front = legacyFront(tickets, facts, authorizedIds, { ...parked, ...view.checkpoint?.parks }, graphDir);
  return { mode: 'legacy', authorizedIds, front, outstanding: [] };
}

function checkDowngrade(graphDir, phase, worktree, evidence) {
  const identity = createRunController().readEpic(bindEpic({ graphDir, phase })).identity;
  const now = Date.now();
  rolloutProof(evidence, identity, 'rollback', now);
  const repo = repositoryAndRoot(worktree);
  const guard = gitGuardStatus(repo.root);
  const observation = evidence.repositories?.find(entry => entry.common === repo.common);
  inventoryProof(observation, evidence.approval.approved_at, now, repo.common);
  const linked = worktrees(repo.root).map(entry => entry.dir).sort();
  const area = evidence.approval.kind === 'fixture' ? fixtureArea(graphDir) : null;
  if (area && (repo.slug || !inArea(area, repo.common) || !inArea(area, repo.repository.slice(4))
      || linked.some(dir => !inArea(area, dir)))) hold('ROLLOUT_DISABLED', 'fixture approval cannot address a live repository');
  if (observation.new_ingress_closed !== true || observation.generation !== guard.generation || guard.mode !== 'active'
      || guard.lock || observation.legacy_lock !== null || !Array.isArray(observation.worktrees)
      || digest([...observation.worktrees].sort()) !== digest(linked)) {
    hold('GIT_GUARD_HELD', 'the upgraded generation still has ingress or an unverified linked checkout', [repo.common]);
  }
  const shared = createRepositoryEffectStore().read();
  const affects = targets => targets.some(target => target.repository === repo.repository);
  const graphs = new Set([graphDir, ...linked.map(dir => path.join(dir, '.planning', 'graph'))]);
  for (const protection of Object.values(shared.protections)) {
    if (protection.identity.repository !== repo.common && !affects(protection.legacy_targets || protection.targets)) continue;
    if (!protection.legacy_targets) hold('GIT_GUARD_HELD', 'a repository epic still has protected admissions', [protection.identity.phase]);
    graphs.add(protection.identity.graph_dir);
  }
  for (const dir of graphs) {
    if (!fs.existsSync(path.join(dir, 'tickets.json'))) continue;
    const records = createGraphRunStore(dir).read().epics || {};
    for (const epic of Object.values(records)) {
      if (epic.identity.repository !== repo.common && !affects(epic.targets)) continue;
      if (epic.mode !== 'legacy' || epic.restart && epic.restart.stage !== 'complete' || effectProcessPresent(epic.owner.pid)
          || Object.values(epic.checkpoint.intents).some(entry => entry.status !== 'settled')) {
        hold('GIT_GUARD_HELD', 'a linked epic still has a coordinator or unresolved effect', [epic.identity.phase]);
      }
    }
  }
  if (Object.values(shared.intents).some(entry => entry.status !== 'settled'
      && (entry.identity.repository === repo.common || affects(entry.resources)))
      || Object.values(shared.reruns || {}).some(entry => entry.status === 'claimed'
        && (entry.scope?.repository === repo.common || entry.repo === repo.slug?.toLowerCase()))) {
    hold('GIT_GUARD_HELD', 'the repository still has unresolved effect reservations', [repo.common]);
  }
  if (digest(gitGuardStatus(repo.root)) !== digest(guard)) hold('GIT_GUARD_HELD', 'the guard changed during the downgrade check');
  return { status: 'quiescent', common: repo.common, generation: guard.generation,
    checked_at: now, evidence_digest: digest(evidence) };
}

async function prepareTicket({ graphDir, phase, reference, ticket, claim, runtime }) {
  const controller = createRunController();
  const owner = controller.attachEpic(graphDir, reference || process.env.SHIPYARD_EPIC_BINDING);
  if (owner.phase !== phase) hold('EPIC_OWNER_REQUIRED', 'the preparation owner is bound to another phase');
  if (!ticket || !claim || !['claude', 'codex'].includes(runtime)) hold('USAGE', 'prepare needs a ticket, runtime and successor claim');
  return controller.withEpicWriter(owner, () => require('./epic-admission.cjs').prepare({ graphDir, ticket, claim, runtime },
    { env: { ...process.env, SHIPYARD_EPIC_BINDING: JSON.stringify(owner) } }));
}

async function postLegacyGuard({ graphDir, phase, reference, ticket, runtime }) {
  const project = path.resolve(graphDir, '../..');
  if (fs.realpathSync(process.cwd()) !== project || git(project, ['status', '--porcelain', '--untracked-files=no']).trim()) {
    hold('WORKTREE_SCOPE', 'start Step 4 from the clean canonical project checkout');
  }
  const current = () => {
    const view = coordinatorView({ graphDir, phase, reference });
    if (view.mode !== 'legacy' || !view.authorizedIds.includes(ticket)) {
      hold('EPIC_MEMBERSHIP_MISMATCH', 'the guard ticket is outside the verified legacy scope');
    }
    return view;
  };
  const scoped = current();
  const env = scoped.binding ? { ...process.env, SHIPYARD_EPIC_BINDING: JSON.stringify(scoped.binding) } : process.env;
  return require('./deliver-dispatch.cjs').launch(['--ticket', ticket, '--role', 'pr-sentinel', '--runtime', runtime,
    '--graph-dir', graphDir], { cwd: project, env, computeFront: () => current().front });
}

async function ghJson(repo, args, deadline, guardDir) {
  const result = await runScoped('gh', args, { cwd: repo.root, deadline, guardDir,
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' } });
  if (result.status !== 0 || !result.quiescent || result.error) hold('TARGET_UNVERIFIED', 'GitHub could not confirm the exact target');
  return JSON.parse(result.stdout);
}

async function gitEffect({ graphDir, phase, reference, worktree, action, ticket, branch }) {
  const coordinator = coordinatorView({ graphDir, phase, reference });
  if (!['ensure', 'refresh', 'cleanup'].includes(action) || !worktree) {
    hold('USAGE', 'git-effect needs ensure, refresh or cleanup and the exact checkout');
  }
  const root = path.resolve(graphDir, '../..');
  const repo = repositoryAndRoot(worktree);
  if (!repo.slug) hold('TARGET_UNVERIFIED', 'lifecycle effects require a verified GitHub repository');
  const facts = readPublished({ graphDir });
  if (!facts.ok) hold(facts.code, facts.reason);
  const tickets = readJson(path.join(graphDir, 'tickets.json')).tickets;
  const ids = coordinator.authorizedIds.filter(id => {
    const row = tickets[id];
    return row.repo ? row.repo.toLowerCase() === repo.slug.toLowerCase()
      && facts.state[id]?.repo_resolution?.repository_root === repo.root : repo.root === root;
  });
  const deadline = Date.now() + 60_000;
  const guardDir = epicProcessLockDir(graphDir, phase);
  const checkout = targetBranch => {
    const registrations = worktrees(repo.root).filter(({ fields }) => fields.includes('branch refs/heads/' + targetBranch));
    if (registrations.length > 1 || registrations[0]?.dir === repo.root && action === 'cleanup') {
      hold('TARGET_UNVERIFIED', 'the selected branch does not have a unique managed worktree');
    }
    return registrations[0]?.dir;
  };
  let command, args, subject, related, expected, cleanup;
  if (action === 'ensure' || action === 'refresh') {
    const branches = new Set(ids.map(id => tickets[id].epic));
    if (!branch || branches.size !== 1 || !branches.has(branch)) hold('TARGET_UNVERIFIED', 'the checkout has no matching aggregate branch');
    if (action === 'refresh') {
      const head = encodeURIComponent(repo.slug.split('/')[0] + ':' + branch);
      const prs = await ghJson(repo, ['api', '--paginate', '--slurp', `repos/${repo.slug}/pulls?state=all&head=${head}&per_page=100`],
        deadline, guardDir);
      if (!Array.isArray(prs) || !prs.length || prs.some(page => !Array.isArray(page)
          || page.some(pr => pr.head?.ref !== branch || pr.head.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase()
            || !['open', 'closed'].includes(pr.state)))) hold('TARGET_UNVERIFIED', 'the aggregate PR listing is ambiguous');
      if (prs.flat().some(pr => pr.state === 'closed') || prs.flat().length > 1) {
        hold('TARGET_UNVERIFIED', 'the aggregate has a closed or ambiguous PR history');
      }
    }
    const base = resolveIntegrationBranch({ projectRoot: root, repo: repo.root === root ? null : repo.slug });
    args = [action, branch, base];
    command = 'epic-branch';
    const target = { worktree: repo.root, branch, managedWorktree: checkout(branch) };
    subject = bindEffectTarget(target);
    related = bindEffectTarget({ ...target, relatedBranches: [base] });
  } else {
    const state = facts.state[ticket];
    if (!ids.includes(ticket) || state?.status !== 'merged' || state.reapable !== true || !Number.isSafeInteger(state.pr)
        || state.pr_binding?.repo?.toLowerCase() !== repo.slug.toLowerCase()) {
      hold('TARGET_UNVERIFIED', 'the scoped ticket is missing current reapability evidence', [ticket]);
    }
    branch = tickets[ticket].branch;
    const managedWorktree = checkout(branch);
    if (!managedWorktree && !coordinator.binding) hold('TARGET_UNVERIFIED', 'cleanup requires the exact registered worktree', [ticket]);
    if (managedWorktree && git(managedWorktree, ['status', '--porcelain', '--untracked-files=normal']).trim()) {
      hold('TARGET_UNVERIFIED', 'the managed worktree contains uncommitted changes', [ticket]);
    }
    expected = managedWorktree ? git(repo.root, ['rev-parse', '--verify', 'refs/heads/' + branch]).trim() : state.head_sha;
    command = 'ticket-worktree';
    args = coordinator.binding ? ['cleanup', ticket, branch, expected] : ['remove', ticket];
    cleanup = { ticket, pr: state.pr, branch: state.pr_binding.branch, worktree: managedWorktree };
    if (!text(cleanup.branch) || state.pr_binding.number !== state.pr || !validOid(expected) || state.head_sha !== expected) {
      hold('TARGET_UNVERIFIED', 'cleanup needs the published PR branch and its exact local head', [ticket]);
    }
    if (!coordinator.binding) {
      const live = await ghJson(repo, ['api', `repos/${repo.slug}/pulls/${state.pr}`], deadline, guardDir);
      const open = await ghJson(repo, ['api', '--paginate', '--slurp',
        `repos/${repo.slug}/pulls?state=open&per_page=100`], deadline, guardDir);
      const heads = new Set([branch, cleanup.branch]);
      if (live.merged !== true || live.number !== state.pr || live.head?.sha !== expected
          || live.head?.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase() || live.head.ref !== cleanup.branch
          || !Array.isArray(open) || !open.length || open.some(page => !Array.isArray(page)
            || page.some(pr => !text(pr.head?.ref) || !text(pr.base?.ref) || heads.has(pr.head.ref) || heads.has(pr.base.ref)))) {
        hold('TARGET_UNVERIFIED', 'the live PR and worktree need an exact merged head and no open child', [ticket]);
      }
    }
    subject = bindEffectTarget({ worktree: repo.root, ticket, branch, pr: state.pr, managedWorktree,
      relatedBranches: [cleanup.branch] });
  }
  const env = { ...process.env, SHIPYARD_GRAPH_DIR: graphDir };
  if (!coordinator.binding) {
    const controller = createRunController();
    const scope = bindEpic({ graphDir, phase });
    const view = controller.readEpic(scope);
    if (view.mode !== 'legacy' || view.restart || controller.lookupProtectedTarget(related || subject, { includeOutstanding: true }).status !== 'legacy') {
      hold('EFFECT_HELD', 'the actual lifecycle target belongs to a protected epic');
    }
    const result = await runScoped('bash', [path.join(__dirname, command + '.sh'), ...args], { deadline, cwd: repo.root, env,
      guardDir });
    if (result.status !== 0 || !result.quiescent || result.error) hold('EFFECT_HELD', 'the guarded legacy helper did not complete');
    return { action, branch, ticket, result: result.stdout.trim() };
  }
  let settlement;
  const controller = createRunController({ observeEffect: () => settlement });
  const owner = controller.attachEpic(graphDir, coordinator.binding, { publication: coordinator.mode === 'legacy' });
  const intentId = action + '-' + digest([repo.repository, branch, expected ?? null, facts.metadata.generation,
    ...(['ensure', 'cleanup'].includes(action) ? [owner.epoch] : [])]);
  return controller.withEpicWriter(owner, async () => {
    controller.assertTargetOwner(owner, related || subject);
    const retained = cleanup ? controller.pendingStagedEffects(owner, subject, ['cleanup']) : [];
    if (cleanup && (retained.length || !cleanup.worktree)) {
      const claim = retained[0];
      const prior = claim?.operation.details.cleanup;
      if (retained.length !== 1 || claim.status !== 'linked' || claim.operation.details.checkout !== repo.root
          || claim.operation.branch !== 'refs/heads/' + branch || claim.operation.head !== expected
          || prior?.ticket !== ticket || prior.pr !== cleanup.pr || prior.branch !== cleanup.branch
          || !text(prior.worktree) || !path.isAbsolute(prior.worktree)
          || cleanup.worktree && cleanup.worktree !== prior.worktree) {
        hold('TARGET_UNVERIFIED', 'cleanup needs one exact linked reservation for the original worktree', [ticket]);
      }
      const resumeArgs = cleanup.worktree ? args : [...args, '--resume-ref'];
      const result = await runReservedGit(repo.root, command, resumeArgs,
        { controller, owner, intentId: claim.intent_id, resumeCleanup: Boolean(cleanup.worktree), env, stdout: process.stderr });
      if (result !== 0) hold('EFFECT_HELD', 'the guarded Git action requires reconciliation', [claim.intent_id]);
      settlement = { owner_quiescent: true, disposition: 'applied', evidence: { action, branch, before: expected,
        worktree: prior.worktree, worktree_absent: true, branch_absent: true } };
      controller.settleEffect(owner, claim.intent_id);
      return { action, branch, ticket, intent: claim.intent_id };
    }
    const reserved = controller.reserveEffect(owner, { intentId, action, target: subject, head: expected,
      details: { checkout: repo.root, ...(cleanup ? { cleanup } : {}) } });
    if (action === 'ensure' && reserved.claim.settlement?.disposition === 'applied') {
      return { action, branch, intent: intentId };
    }
    if (!reserved.created) hold('EFFECT_HELD', 'the Git action already has a reservation; reconcile it before replay');
    const status = await runReservedGit(repo.root, command, args, { controller, owner, intentId, env, stdout: process.stderr });
    if (status !== 0) hold('EFFECT_HELD', 'the guarded Git action requires reconciliation', [intentId]);
    settlement = { owner_quiescent: true, disposition: 'applied', evidence: { action, branch, before: expected ?? null } };
    controller.settleEffect(owner, intentId);
    return { action, branch, ticket, intent: intentId };
  }, { action });
}

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (command === 'tracker-decode' && !args.length) {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 1024 * 1024) return { unknown: 'Jira response exceeded the decoder bound' };
    }
    try { return decodeTrackerIssue(JSON.parse(input)); }
    catch { return { unknown: 'Jira returned an unreadable issue response' }; }
  }
  const selectors = flags(args, ['--graph', '--phase', '--evidence', '--direction', '--owner-pid', '--binding',
    '--ticket', '--runtime', '--claim', '--action', '--branch', '--worktree']);
  if (!selectors['--graph'] || !/^\d+$/.test(selectors['--phase'] || '')
      || !['request', 'status', 'reconcile', 'complete', 'view', 'prepare', 'legacy-guard', 'git-effect', 'downgrade-check'].includes(command)) {
    hold('USAGE', 'epic-restart.cjs request|status|reconcile|complete|view|prepare|legacy-guard|git-effect|downgrade-check --graph <canonical graph> --phase <phase>');
  }
  const graphDir = fs.realpathSync(selectors['--graph']);
  const phase = Number(selectors['--phase']);
  const reference = selectors['--binding'];
  if (command === 'view') return coordinatorView({ graphDir, phase, reference });
  if (command === 'prepare') return prepareTicket({ graphDir, phase, reference, ticket: selectors['--ticket'],
    claim: selectors['--claim'], runtime: selectors['--runtime'] });
  if (command === 'legacy-guard') return postLegacyGuard({ graphDir, phase, reference, ticket: selectors['--ticket'],
    runtime: selectors['--runtime'] });
  if (command === 'git-effect') return gitEffect({ graphDir, phase, reference, ticket: selectors['--ticket'],
    action: selectors['--action'], branch: selectors['--branch'], worktree: selectors['--worktree'] });
  const restart = createRestart({ graphDir, phase, ownerPid: selectors['--owner-pid'] ? Number(selectors['--owner-pid']) : process.ppid });
  if (command === 'status') return restart.status();
  if (!selectors['--evidence']) hold('USAGE', '--evidence must name the host approval and observation record');
  const evidence = readJson(path.resolve(selectors['--evidence']), undefined, { hostRecord: true });
  if (command === 'downgrade-check') return checkDowngrade(graphDir, phase, selectors['--worktree'] || path.resolve(graphDir, '../..'), evidence);
  if (command === 'request') return restart.request(selectors['--direction'], evidence);
  return restart[command](evidence);
}

module.exports = Object.freeze({ createRestart, rolloutProof, readEnrolledEvidence, decodeTrackerIssue, coordinatorView, main });

if (require.main === module) main().then(result => {
  const output = { ...result };
  if (output.owner) {
    output.owner = { ...output.owner };
    delete output.owner.lease_id;
  }
  process.stdout.write(JSON.stringify(output) + '\n');
  if (result.restart?.holds?.length) process.exitCode = 75;
}).catch(error => {
  process.stderr.write(JSON.stringify({ code: error.code || 'RESTART_HELD', message: error.message, subjects: error.subjects || [] }) + '\n');
  process.exitCode = 75;
});
