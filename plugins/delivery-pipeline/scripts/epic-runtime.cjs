'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { POLICY_ID, POLICY_VERSION, POLICY_HASH, POLICY } = require('./model-policy.cjs');
const { isGreen } = require('./check-state.cjs');
const { EVENTS_FILE } = require('./run-waker.cjs');

const SHA = /^[a-f0-9]{64}$/;
const OID = /^[a-f0-9]{40}$/;
const ATTEMPT = /^(?:successor|guard|duty)-[a-f0-9-]{36}$/;
const DISPATCH = /^dd-[a-f0-9-]{36}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ordered = value => Array.isArray(value) ? value.map(ordered) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
const digest = value => createHash('sha256').update(Buffer.isBuffer(value) || typeof value === 'string'
  ? value : JSON.stringify(ordered(value))).digest('hex');
const hold = (capability, reason, next_observation, fields = {}) =>
  ({ kind: 'hold', capability, reason, next_observation, ...fields });
function refusal(capability, reason, nextObservation, fields) {
  return Object.assign(new Error(reason), { epicHold: hold(capability, reason, nextObservation, fields) });
}

function readRegular(file, maxBytes, consume = bytes => bytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('not a bounded regular file');
    const buffer = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < buffer.length) {
      const size = fs.readSync(fd, buffer, read, buffer.length - read, null);
      if (size === 0) break;
      read += size;
    }
    const after = fs.fstatSync(fd);
    if (read !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('file changed');
    return consume(buffer.subarray(0, read), stat);
  } finally { fs.closeSync(fd); }
}

const policyIdentity = () => ({ policy_version: POLICY_VERSION, policy_hash: POLICY_HASH });
const exact = (mod, names) => names.every(name => typeof mod?.[name] === 'function');
const inside = (root, file) => file.startsWith(root + path.sep);

function optional(name, scriptDir = __dirname) {
  try {
    const file = path.join(scriptDir, name + '.cjs');
    if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) return null;
    return require(file);
  } catch { return null; }
}

function fileList(value, key) {
  if (!Array.isArray(value) || !value.length || value.length > 2000 || new Set(value).size !== value.length
      || value.some(entry => typeof entry !== 'string' || entry.length > 512 || path.isAbsolute(entry)
        || entry.split('/').some(part => !part || part === '..' || part === '.') || /[\\\x00-\x1f]/.test(entry))) {
    throw new Error('invalid manifest ' + key);
  }
  return value;
}

function checkScriptInventory(bundleRoot, bundle) {
  const expected = new Set(bundle.filter(file => file.startsWith('scripts/')));
  const pending = ['scripts'];
  let visited = 0;
  while (pending.length) {
    const relative = pending.pop();
    for (const entry of fs.readdirSync(path.join(bundleRoot, relative), { withFileTypes: true })) {
      if (++visited > 3000) throw new Error('installed inventory exceeds bound');
      const file = relative + '/' + entry.name;
      if (entry.isDirectory()) pending.push(file);
      else if (!entry.isFile() || !expected.delete(file)) throw new Error('untracked installed script');
    }
  }
  if (expected.size) throw new Error('missing installed script');
}

function digestInstalledBundle({ home, bundleRoot, agentsDir, manifestFile, manifest, skillRoot,
  scriptDir = path.join(bundleRoot, 'scripts') }) {
  const skill = 'shipyard-deliver/SKILL.md';
  const required = ['scripts/epic-coordinator.cjs', 'scripts/epic-runtime.cjs', 'scripts/epic-runner.cjs',
    'scripts/codex-delivery-host.cjs', 'scripts/codex-runtime-host.cjs', 'scripts/dispatch-boundary.cjs',
    'scripts/deliver-dispatch.cjs', 'scripts/run-controller.cjs', 'scripts/model-policy.cjs'];
  const bundle = fileList(manifest.bundle_files, 'bundle_files');
  const agents = fileList(manifest.agent_files, 'agent_files');
  const skills = fileList(manifest.skill_files, 'skill_files');
  if (fs.realpathSync(home) !== home || fs.realpathSync(bundleRoot) !== bundleRoot
      || scriptDir !== path.join(bundleRoot, 'scripts') || fs.realpathSync(scriptDir) !== scriptDir
      || !inside(home, bundleRoot) || !inside(home, agentsDir) || !inside(home, skillRoot)
      || manifest.scriptsRoot !== bundleRoot || manifest.codexHome !== home
      || manifest.policy_id !== (POLICY_ID || POLICY.id) || manifest.policy_hash !== POLICY_HASH
      || manifest.policy_version !== POLICY_VERSION || !skills.includes(skill)
      || required.some(file => !bundle.includes(file))) throw new Error('installed inventory mismatch');
  checkScriptInventory(bundleRoot, bundle);

  const files = [];
  let total = 0;
  function collect(root, relative, expected) {
    const file = path.resolve(root, relative);
    if (!inside(root, file) || !inside(home, file) || fs.realpathSync(file) !== file) throw new Error('file outside installed root');
    readRegular(file, 8 * 1024 * 1024, (bytes, stat) => {
      total += bytes.length;
      const hash = digest(bytes);
      if (total > 64 * 1024 * 1024 || (expected !== null && (!SHA.test(expected || '') || hash !== expected))) {
        throw new Error('installed file differs from manifest');
      }
      files.push([path.relative(home, file).split(path.sep).join('/'), stat.mode & 0o777, hash]);
    });
  }
  collect(path.dirname(manifestFile), path.basename(manifestFile), null);
  const loadedManifest = JSON.parse(readRegular(manifestFile, 2 * 1024 * 1024));
  if (digest(loadedManifest) !== digest(manifest)) throw new Error('installer manifest changed');
  collect(skillRoot, skill, manifest.skill_file_digests?.[skill]);
  for (const relative of bundle) collect(bundleRoot, relative, manifest.bundle_digests?.[relative]);
  for (const relative of agents) collect(agentsDir, relative, manifest.agent_digests?.[relative]);
  files.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (new Set(files.map(([relative]) => relative)).size !== files.length) throw new Error('duplicate installed file');
  return digest(files);
}

function optionalJson(file) {
  try { return JSON.parse(readRegular(file, 2 * 1024 * 1024)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function installedIdentity() {
  try {
    const resolved = require('./runtime-context.cjs').resolveHostEnvironment({ scriptDir: __dirname, runtime: 'codex' });
    if (resolved.mode !== 'installed') throw new Error('not installed');
    const marker = optionalJson(path.join(resolved.home, 'shipyard-plugin', 'installed.json'));
    const provenance = optionalJson(path.join(resolved.agentsDir, '.shipyard-provenance.json'));
    if ((marker && !SHA.test(marker.build || '')) || (provenance
        && (provenance.schema !== 'shipyard.host-provenance.v1' || provenance.dirty === true
          || (provenance.source_sha && !OID.test(provenance.source_sha))))) {
      throw new Error('invalid installer evidence');
    }
    const nativeSkills = path.join(resolved.home, 'shipyard-native-skills');
    const skillRoots = [nativeSkills, path.join(resolved.home, '.agents', 'skills')]
      .filter(root => fs.existsSync(path.join(root, 'shipyard-deliver', 'SKILL.md')));
    if (skillRoots.length !== 1 || (marker && skillRoots[0] !== nativeSkills)) throw new Error('ambiguous installed delivery skill');
    return {
      installed_bundle_sha256: digestInstalledBundle({ ...resolved, skillRoot: skillRoots[0], scriptDir: __dirname }),
      source_oid: provenance?.source_sha || null,
      package_sha256: marker?.build || null,
    };
  } catch {
    throw refusal('installed_bundle', 'installed_bundle_unverified', 'qualify_exact_installed_bundle');
  }
}

function workerEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:SHIPYARD_EPIC_|SHIPYARD_ADMISSION_|GIT_CONFIG(?:_|$))/.test(key)
        || ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
          'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'SHIPYARD_GRAPH_DIR',
          'SHIPYARD_SOURCE_SHA', 'SHIPYARD_SOURCE_ROOT', 'NODE_OPTIONS', 'NODE_PATH'].includes(key)) delete env[key];
  }
  return env;
}

function controllerFor(info, options) {
  const module = optional('run-controller');
  const unsupported = () => refusal('epic_controller', 'epic_controller_unavailable', 'install_and_qualify_scoped_epic_controller');
  if (!exact(module, ['bindEpic', 'createRunController'])) throw unsupported();
  const controller = module.createRunController(options);
  if (!exact(controller, ['readEpic', 'beginEpic', 'updateEpic', 'attachEpic', 'setEpicMode'])) throw unsupported();
  let scope;
  try { scope = module.bindEpic({ graphDir: info.scope.graph_dir, phase: info.scope.phase, membership: info.members }); }
  catch { throw refusal('epic_controller', 'epic_scope_binding_refused', 'verify_installed_controller_scope'); }
  return {
    api: controller, module,
    read: () => controller.readEpic(scope),
    begin: input => controller.beginEpic(scope, input),
    update: (binding, fn) => controller.updateEpic(binding, fn),
    setMode: (binding, mode) => controller.setEpicMode(binding, mode),
    attach: binding => controller.attachEpic(info.scope.graph_dir, binding),
    readEffect: intent => controller.readEffect(scope, intent),
  };
}

function capability(capability, state, reason, next_observation, blocks_start = false) {
  return { capability, state, reason, next_observation, ...(blocks_start && { blocks_start }) };
}

function probeCapabilities(seams) {
  const restart = exact(seams.restart, ['createRestart', 'rolloutProof']);
  const candidate = (key, present, next) => [key, capability(key, present ? 'unproven' : 'unavailable',
    present ? key + '_behavior_unproven' : key + '_unavailable', next)];
  return Object.fromEntries([
    ['epic_controller', capability('epic_controller', 'proven', 'controller_contract_available', 'read_scoped_owner')],
    ['cutover', capability('cutover', restart ? 'unproven' : 'unavailable',
      restart ? 'cutover_inventory_unproven' : 'cutover_inventory_unavailable', 'qualify_phase_55_inventory_drain_and_protection', true)],
    candidate('scoped_refresh', exact(seams.sync, ['runScopedStateSync']) && exact(seams.front, ['readEpicView']), 'verify_committed_current_epoch_publication'),
    candidate('native_executor_admission', seams.executor, 'qualify_protected_native_executor_consumer'),
    candidate('step4_guard_consumer', seams.guard, 'qualify_protected_step4_native_guard_consumer'),
    candidate('pre_dispatch_recovery', exact(seams.admission, ['reconcileAttempt']), 'verify_original_claim_and_capacity_release'),
    candidate('linked_receipt', exact(seams.boundary, ['reconcileEpicNative']), 'verify_exact_reservation_receipt_and_group'),
    candidate('scoped_publication', seams.publish, 'qualify_bound_publish_and_journal'),
    candidate('publication_reconciliation', seams.publish, 'qualify_bound_publish_reconcile'),
    candidate('open_pr_repair', seams.guard, 'qualify_current_open_pr_repair_and_rerun_fence'),
    candidate('ticket_merge', seams.guard, 'qualify_exact_head_merge_fence'),
    candidate('merge_recovery', false, 'qualify_protected_guard_merge_acknowledgement_recovery'),
    candidate('child_retarget', seams.guard, 'qualify_verified_child_base_readback'),
    candidate('aggregate_handoff', seams.aggregate, 'qualify_protected_aggregate_exact_head_and_base_review'),
    candidate('signer', seams.executor, 'verify_native_signer_on_installed_host'),
    candidate('provider', seams.executor, 'verify_native_codex_provider_on_installed_host'),
    candidate('tracker_eligibility', Boolean(seams.tracker), 'verify_authenticated_noninteractive_issue_read'),
    ['remote', capability('remote', 'unproven', 'approval_reads_verified', 'verify_target_bound_git_and_github_operations')],
  ]);
}

function requireInventory(proof, info, view, reason, deadline) {
  if (Date.now() >= deadline || proof?.complete !== true || proof.reason !== reason
      || proof.scope?.repository_id !== info.scope.repository_id || proof.scope?.graph_dir !== info.scope.graph_dir
      || proof.scope?.phase !== info.scope.phase || proof.owner_epoch !== (view.owner?.epoch ?? null)
      || proof.lease_id !== (view.owner?.lease_id ?? null) || proof.checkpoint_sha256 !== digest(view.checkpoint)
      || proof.owner_quiescent !== true || proof.local_effects_accounted !== true
      || proof.shared_effects_accounted !== true || proof.previous_writers_quiescent !== true
      || proof.targets_verified !== true || !Array.isArray(proof.targets)
      || !object(proof.evidence) || Object.keys(proof.evidence).length === 0
      || (reason.startsWith('rollback') && proof.effects_settled !== true)) {
    throw refusal('cutover', 'cutover_inventory_unverified', 'verify_local_and_shared_effects_and_target_protection');
  }
  return proof;
}

function optionsFor(info, binding, deadline) {
  return { cwd: info.root, env: { ...workerEnvironment(),
    SHIPYARD_EPIC_BINDING: JSON.stringify(binding), SHIPYARD_ADMISSION_DEADLINE_MS: String(deadline) } };
}

function refreshScoped(sync, graphDir, binding, deadline) {
  if (!exact(sync, ['runScopedStateSync'])) {
    throw refusal('scoped_refresh', 'scoped_refresh_unavailable', 'qualify_bounded_scoped_state_sync');
  }
  return sync.runScopedStateSync(graphDir, ['--graph', graphDir, '--epic-binding', JSON.stringify(binding)], deadline);
}

function waitForScopedWake(graphDir, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve();
  return new Promise(resolve => {
    let watch;
    const timer = setTimeout(finish, remaining);
    function finish() {
      clearTimeout(timer);
      watch?.close();
      resolve();
    }
    try {
      watch = fs.watch(path.join(graphDir, 'runs'), (_kind, name) => {
        if (name === EVENTS_FILE) finish();
      });
      watch.on('error', () => watch.close());
    } catch { }
  });
}

function sameReadback(target, result) {
  return result?.repository === target.repository && result.pr === target.pr && result.head === target.head
    && result.base === target.base && result.base_ref === target.base_ref;
}

async function reconcileMerge(original, ops) {
  const next = 'verify_original_merge_guard_and_child_retarget';
  const target = { repository: ops.repository, pr: original.pr, head: original.head, base: original.base, base_ref: original.base_ref };
  const landing = await ops.readLanding(target);
  if (!sameReadback(target, landing) || landing.reachable !== true || !OID.test(landing.landing_oid || '')) {
    throw refusal('merge_recovery', 'original_merge_landing_unverified', next, { action: original });
  }
  await ops.settleExisting?.(original.attempt.intent_id, landing);
  const settled = await ops.readSettlement(original);
  if (!sameReadback(target, settled) || settled.landing_oid !== landing.landing_oid
      || settled.intent_id !== original.attempt.intent_id || settled.merge_settled !== true
      || settled.guard_settled !== true || settled.children_settled !== true) {
    throw refusal('merge_recovery', 'protected_merge_recovery_unavailable', next, { action: original });
  }
  return { landing_oid: landing.landing_oid, evidence: 'landing:' + landing.landing_oid };
}

async function reconcileLinked(original, attempt, ops) {
  const fields = { action: original, attempt };
  const next = 'verify_canonical_linked_receipt_group_and_handback';
  if (!exact(ops.boundary, ['reconcileEpicNative'])) {
    throw refusal('linked_receipt', 'linked_receipt_unavailable', next, fields);
  }
  if (ops.settlementAllowed !== true) {
    throw refusal('linked_receipt', 'linked_settlement_policy_refused', next, fields);
  }
  if (!ATTEMPT.test(attempt || '')) throw refusal('linked_receipt', 'native_attempt_unverified', next, fields);
  try {
    await ops.boundary.reconcileEpicNative({ graphDir: ops.graphDir, attempt }, ops.options);
    const state = await ops.readSettlement(attempt);
    if (!state?.settled || !state.receipt_verified || !state.local_quiescent || !state.guard_duties_settled
        || !state.shared_settled || !state.remote_disposition || !state.lineage) {
      throw new Error('incomplete settlement');
    }
    return state;
  } catch {
    throw refusal('linked_receipt', 'linked_native_disposition_unverified', next, fields);
  }
}

const runnerCapability = {
  launch_successor: 'successor_admission', publish: 'scoped_publication', observe_ci: 'scoped_ci_observation',
  merge: 'ticket_merge', repair: 'open_pr_repair', retarget: 'child_retarget',
  aggregate_handoff: 'aggregate_handoff', integration_landing: 'integration_landing',
};
const readActions = new Set(['observe_ci', 'integration_landing']);

function driveRuntime(info, backend) {
  let inFlight;
  return {
    probe: backend.probe,
    inventory: backend.inventory,
    wait: backend.wait || (async ({ deadline }) => {
      await delay(Math.max(0, deadline - Date.now()));
    }),
    iteration(context) {
      const { binding, deadline, intake, authorizeNew } = context;
      let snapshot;
      let recoverHold;
      const remember = error => {
        recoverHold = error.epicHold || hold('effect_reconciliation', 'effect_disposition_unverified', 'inspect_retained_intent');
      };
      const runFenced = async operation => {
        if (inFlight) throw refusal('effect_reconciliation', 'existing_operation_in_flight', 'wait_for_protected_operation');
        const pending = Promise.resolve().then(operation);
        inFlight = pending;
        try { return await pending; }
        finally { if (inFlight === pending) inFlight = null; }
      };
      const makeCheck = (action, now, result) => ({ action, checked_at: now, valid_until: deadline, ...result });
      return {
        async prepare() {
          try {
            if (inFlight) return hold('effect_reconciliation', 'existing_operation_in_flight', 'wait_for_protected_operation');
            const startedAt = Date.now();
            const refresh = await runFenced(() => backend.refresh(context));
            if (!refresh?.ok || refresh.quiescent !== true || refresh.projectionLag || refresh.timedOut
                || refresh.publication !== 'committed' || Date.now() >= deadline) {
              return hold('scoped_refresh', 'scoped_refresh_unsettled', 'verify_quiescent_current_epoch_state_sync');
            }
            const view = await backend.view(context);
            if (!view?.ok || view.epoch !== binding.epoch || !view.anchor || !Number.isSafeInteger(view.observed_at)
                || view.observed_at < startedAt || view.observed_at > Date.now()) {
              return hold('scoped_refresh', 'current_epoch_publication_unverified', 'verify_current_epoch_publication_anchor');
            }
            if (view.hold && !view.unresolved?.length) return view.hold;
            snapshot = { scope: info.scope, epoch: binding.epoch, evidence: view.anchor, unresolved: view.unresolved || [],
              admitted: intake ? view.admitted || [] : [], eligible: intake ? view.eligible || [] : [],
              waits: view.waits || [], acknowledged_wakes: view.acknowledged_wakes || [],
              tracker: view.tracker, settled: view.settled, integration: view.integration || { kind: 'pending' } };
            return null;
          } catch (error) {
            return error.epicHold || hold('scoped_refresh', 'scoped_refresh_unavailable', 'verify_installed_scoped_state_sync_and_view');
          }
        },
        get wakes() { return backend.wakes?.(context) || []; },
        get cursor() { return backend.cursor?.(context); },
        ports: {
          observe: ({ now }) => ({ ...snapshot, checked_at: now, valid_until: deadline }),
          async reconcile({ action, outstanding, now }) {
            try {
              const evidence = await runFenced(() => backend.reconcile(outstanding, context));
              return makeCheck(action, now, {
                ...evidence, original: outstanding.action, stage: outstanding.stage,
              });
            } catch (error) { remember(error); return null; }
          },
          capabilities: Object.fromEntries(Object.entries(runnerCapability).map(([kind, cap]) => [cap, {
            async verify({ action, now, tracker }) {
              const checked = await backend.verify(action, { ...context, tracker });
              return makeCheck(action, now, checked);
            },
            async request({ action, now, proof }) {
              if (readActions.has(kind) || !intake || !await authorizeNew() || Date.now() >= deadline) {
                recoverHold = hold('protected_approval', 'fresh_intake_closed', 'read_current_protected_enrollment', { action });
                return null;
              }
              try {
                const reservation = await runFenced(() => backend.request(action, { ...context, proof }));
                return makeCheck(action, now, { kind: 'reserved', evidence: { durable_reservation: reservation } });
              } catch (error) { remember(error); return null; }
            },
          }])),
        },
        outcome: result => recoverHold || result,
        async drain(outcome) {
          if (recoverHold) return { hold: recoverHold };
          if (inFlight || !snapshot || snapshot.unresolved.length) return { hold: outcome };
          try {
            const inventory = await backend.inventory({ ...context, view: backend.owner(), reason: 'rollback' });
            return { ready: true, inventory };
          } catch (error) { return { hold: error.epicHold || outcome }; }
        },
      };
    },
  };
}

function admissionOptions(info, context, cwd = info.root) {
  return { ...optionsFor(info, context.binding, context.deadline), cwd };
}

async function trackerStage(admission, provider, stage, input, options, deadline) {
  const issued = admission.trackerChallenge({ ...input, stage }, options);
  if (!ATTEMPT.test(issued?.claim || '') || (input.claim && issued.claim !== input.claim)
      || issued.stage !== stage || !issued.challenge || !Number.isSafeInteger(issued.expires_at)
      || Date.now() >= issued.expires_at) {
    throw refusal('tracker_eligibility', 'tracker_challenge_unverified', 'verify_current_tracker_challenge');
  }
  if (issued.tracker_required) {
    if (!provider) throw refusal('tracker_eligibility', 'tracker_provider_unavailable', 'verify_authenticated_noninteractive_issue_read');
    const expires = Math.min(deadline, issued.expires_at);
    const read = await provider(issued.jira_key, expires);
    if (!read?.authenticated || read.issue !== issued.jira_key || read.assignee !== null || typeof read.status !== 'string'
        || !Number.isSafeInteger(read.checked_at) || read.checked_at > Date.now() || read.checked_at >= expires
        || Date.now() >= expires || Date.now() - read.checked_at > 1000) {
      throw refusal('tracker_eligibility', 'tracker_evidence_unverified', 'read_exact_issue_and_explicit_assignee');
    }
    const accepted = admission.recordTracker({ ...input, claim: issued.claim, challenge: issued.challenge,
      assignee: 'none', status: read.status }, options);
    if (accepted?.eligible !== true) throw refusal('tracker_eligibility', 'tracker_admission_refused', 'read_exact_issue_policy');
  }
  return issued.claim;
}

async function launchSuccessor(info, seams, subject, context) {
  const input = { graphDir: info.scope.graph_dir, ticket: subject.ticket, runtime: 'codex' };
  const options = admissionOptions(info, context);
  if (!seams.executor) throw refusal('native_executor_admission', 'native_executor_admission_unavailable', 'qualify_protected_native_executor_consumer');
  const claim = await trackerStage(seams.admission, seams.tracker, 'claim', input, options, context.deadline);
  const prepared = await seams.admission.prepare({ ...input, claim }, options);
  if (prepared?.claim !== claim || prepared.graph_dir !== input.graphDir || prepared.base?.oid !== subject.base
      || prepared.base?.base !== subject.base_ref || !path.isAbsolute(prepared.worktree || '')) {
    throw refusal('successor_admission', 'prepared_attempt_mismatch', 'verify_exact_prepared_worktree_and_base', { attempt: claim });
  }
  await trackerStage(seams.admission, seams.tracker, 'setup', { ...input, claim }, options, context.deadline);
  const confirmed = await seams.admission.confirmSetup({ ...input, claim }, options);
  if (confirmed?.claim !== claim || confirmed.worktree !== prepared.worktree || confirmed.graph_dir !== input.graphDir
      || confirmed.status !== 'prepared' || confirmed.base?.oid !== prepared.base.oid || confirmed.base?.base !== prepared.base.base) {
    throw refusal('successor_admission', 'setup_unconfirmed', 'verify_exact_prepared_worktree_and_base', { attempt: claim });
  }
  await trackerStage(seams.admission, seams.tracker, 'native', { ...input, claim }, options, context.deadline);
  if (!await context.authorizeNew() || Date.now() >= context.deadline) {
    throw refusal('protected_approval', 'fresh_intake_closed', 'reconcile_prepared_attempt', { attempt: claim });
  }
  const launched = await seams.dispatcher.launch(['--runtime', 'codex', '--ticket', input.ticket, '--role', 'executor',
    '--graph-dir', input.graphDir, '--claim', claim], { ...options, cwd: prepared.worktree });
  if (!DISPATCH.test(launched?.dispatch_id || '')) {
    throw refusal('native_executor_admission', 'native_dispatch_link_unverified', 'reconcile_original_native_attempt', { attempt: claim });
  }
  return claim;
}

function productionSeams() {
  const controller = optional('run-controller');
  const store = optional('run-store');
  const sync = optional('state-sync');
  const front = optional('front');
  const wait = optional('wait-events');
  const dispatcher = optional('deliver-dispatch');
  const boundary = optional('dispatch-boundary');
  const admission = optional('epic-admission');
  const host = optional('codex-delivery-host');
  const artifacts = optional('role-artifact');
  const restart = optional('epic-restart');
  const hasAdmission = exact(host, ['consumeEpicAdmission'])
    && exact(boundary, ['consumeEpicAdmission']) && host.consumeEpicAdmission === boundary.consumeEpicAdmission
    && exact(dispatcher, ['launch', 'bindingReference']) && exact(admission, ['scopedFront']);
  const hasEffects = exact(controller, ['bindEffectTarget']) && exact(dispatcher, ['main', 'bindingReference']);
  return {
    controller, store, sync, front, wait, dispatcher, boundary, admission, artifacts, restart,
    executor: hasAdmission && exact(admission, ['trackerChallenge', 'recordTracker', 'prepare', 'confirmSetup', 'consumeNative']),
    guard: hasAdmission && exact(admission, ['guardAttempt', 'verifyGuard', 'consumeGuard', 'guardAdmit']),
    publish: hasEffects && exact(dispatcher, ['publish', 'statusOnce']) && exact(artifacts, ['validate']),
    aggregate: hasEffects && exact(dispatcher, ['aggregatePr']) && exact(artifacts, ['currentArchitectureVerdict']),
  };
}

function inspectCapabilities() {
  const seams = productionSeams();
  const capabilities = probeCapabilities(seams);
  if (!exact(seams.controller, ['bindEpic', 'createRunController'])) {
    capabilities.epic_controller = capability('epic_controller', 'unavailable', 'epic_controller_unavailable',
      'install_and_qualify_scoped_epic_controller', true);
  }
  capabilities.remote = capability('remote', 'unproven', 'approval_reads_unproven', 'verify_authenticated_repository_branch_and_rules');
  return capabilities;
}

function liveRemote(info, args, deadline) {
  if (Date.now() >= deadline) throw new Error('remote deadline');
  const env = { ...workerEnvironment(), GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com' };
  delete env.GH_REPO;
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', 'repos/' + info.repository + '/' + args], {
    cwd: info.root, env, timeout: Math.min(8000, deadline - Date.now()), maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function readLivePr(info, action, deadline) {
  const pr = liveRemote(info, 'pulls/' + action.pr, deadline);
  if (pr?.number !== action.pr || pr.head?.repo?.full_name?.toLowerCase() !== info.repository
      || pr.base?.repo?.full_name?.toLowerCase() !== info.repository || pr.head?.sha !== action.head
      || pr.base?.ref !== action.base_ref || (pr.state === 'open' && pr.base?.sha !== action.base)) {
    throw refusal('remote', 'exact_pr_subject_unverified', 'verify_live_repository_pr_head_and_base', { action });
  }
  return pr;
}

function readLanding(info, original, deadline) {
  const pr = readLivePr(info, original, deadline);
  if (pr.state !== 'closed' || pr.merged !== true || !OID.test(pr.merge_commit_sha || '')) return null;
  const branch = liveRemote(info, 'branches/' + encodeURIComponent(original.base_ref), deadline);
  const target = branch.name === original.base_ref && branch.commit?.sha;
  if (!OID.test(target || '')) return null;
  const comparison = liveRemote(info, 'compare/' + pr.merge_commit_sha + '...' + target, deadline);
  if (comparison.merge_base_commit?.sha !== pr.merge_commit_sha || !['ahead', 'identical'].includes(comparison.status)) return null;
  return { repository: info.repository, pr: original.pr, head: original.head, base: original.base,
    base_ref: original.base_ref, landing_oid: pr.merge_commit_sha, reachable: true };
}

const emptyLineage = (id, dispatch_id = null) => ({
  intent_id: id, attempt_id: id, dispatch_id, run_id: null, native_dispatch_id: null, receipt_id: null, process_group: null,
});
const actionFor = (info, kind, epoch, subject) => ({
  scope: info.scope, kind, epoch, ticket: null, pr: null, head: null, base: null, base_ref: null, runtime: null,
  target: null, target_ref: null, issue: null, attempt: null, ...subject,
});
const proof = (fields, locator, facts) => ({ kind: 'ready',
  evidence: Object.fromEntries(fields.map(field => [field, locator])), facts });
const unavailable = reason => ({ kind: 'unavailable', reason, evidence: { observation: reason } });

function checkDisposition(checks) {
  if (!checks || checks.unavailable || !Number.isSafeInteger(checks.total)) return null;
  if (checks.failing > 0) return 'red';
  if (checks.pending > 0) return 'pending';
  return isGreen(checks) ? 'green' : null;
}

function productionRuntime(info, controller, grant, seams = productionSeams()) {
  const graphDir = info.scope.graph_dir;
  const capabilities = probeCapabilities(seams);
  const inventory = () => { throw refusal('cutover', capabilities.cutover.reason, capabilities.cutover.next_observation); };
  const owner = controller.read;
  const attempts = () => owner().checkpoint?.recovery?.admission?.attempts || {};
  let selectedView, selectedAnchor;
  const ttl = context => context.deadline > Date.now();

  function publicationView(context) {
    const { binding } = context;
    if (!exact(seams.front, ['readEpicView']) || !exact(seams.wait, ['readPublished', 'matchesPublicationHead'])
        || !exact(seams.store, ['createGraphRunStore'])) return null;
    const store = seams.store.createGraphRunStore(graphDir);
    const anchor = store.read().publication_head;
    const facts = seams.wait.readPublished({ graphDir });
    const view = seams.front.readEpicView({ graphDir, epicBinding: binding, published: facts });
    if (!facts.ok || !view.ok || !anchor || !seams.wait.matchesPublicationHead(graphDir, anchor)
        || digest(anchor) !== digest(store.read().publication_head) || view.authorizedIds.length !== info.members.length
        || info.members.some(id => !view.authorizedIds.includes(id) || view.state[id]?.dependency_epoch !== binding.epoch)) return null;
    selectedView = view;
    selectedAnchor = 'publication:' + digest(anchor);
    return { view, anchor: selectedAnchor, observed_at: Date.parse(view.generatedAt) };
  }

  function exactPrAction(kind, ticket, view, binding, attempt) {
    const row = view.state[ticket];
    const head = row?.head_sha, base = row?.pr_base_sha;
    if (!row?.pr || !OID.test(head || '') || !OID.test(base || '') || !row.pr_base
        || row.pr_binding?.repo?.toLowerCase() !== info.repository || !row.pr_binding.branch) return null;
    return actionFor(info, kind, binding.epoch, { ticket, pr: row.pr, head, base, base_ref: row.pr_base,
      runtime: kind === 'repair' ? 'codex' : null, attempt });
  }

  function pendingWork(view) {
    const checkpoint = owner().checkpoint;
    const current = checkpoint?.recovery?.admission?.attempts || {};
    const release = checkpoint?.recovery?.pre_dispatch_release;
    if (release) {
      const entry = releaseEntry(current[release.attempt], release);
      if (entry?.attempt === release.attempt && preDispatchClaim(entry) && digest(entry) === release.claim_sha256) {
        return { stage: 'pre_dispatch', claim_sha256: release.claim_sha256, action: preDispatchAction(entry) };
      }
      return { hold: hold('pre_dispatch_recovery', 'pre_dispatch_disposition_unverified',
        'verify_original_claim_and_capacity_release', { attempt: release.attempt }) };
    }
    const handoffs = checkpoint?.handoff || {};
    const intents = Object.values(checkpoint?.intents || {});
    const guards = Object.values(current).filter(entry => entry.kind === 'guard' && entry.status !== 'settled');
    const outstandingEffects = intents.filter(item => item.status !== 'settled'
      || (item.operation?.action === 'merge' && Object.values(handoffs).some(handoff => handoff.intentId === item.intent_id
        && guards.some(guard => guard.members?.some(member => member.pr === handoff.parent?.number
          && member.head_oid === handoff.parent?.headOid && member.base === handoff.target)))));
    for (const effect of outstandingEffects) {
      const details = effect.operation?.details || {};
      if (effect.operation?.action === 'merge') {
        const handoff = Object.values(handoffs).find(row => row.intentId === effect.intent_id);
        if (!handoff || handoff.repository?.toLowerCase() !== info.repository || !info.members.includes(handoff.parent?.ticket)) continue;
        const member = Object.values(current).flatMap(entry => entry.members || []).find(item =>
          item.ticket === handoff.parent.ticket && item.pr === handoff.parent.number && item.head_oid === handoff.parent.headOid
          && item.base === handoff.target && item.slug?.toLowerCase() === info.repository);
        if (!OID.test(member?.base_oid || '')) {
          return { hold: hold('merge_recovery', 'original_merge_subject_unverified', 'verify_original_guard_member_and_base',
            { attempt: effect.intent_id }) };
        }
        return { stage: 'remote_requested', action: actionFor(info, 'merge', effect.epoch, {
          ticket: handoff.parent.ticket, pr: handoff.parent.number, head: handoff.parent.headOid,
          base: member.base_oid, base_ref: handoff.target, attempt: emptyLineage(effect.intent_id),
        }) };
      }
      if (effect.operation?.action === 'ticket-publish' && info.members.includes(details.ticket)) {
        const entry = current[details.attempt];
        const attempt = publishLineage(entry, effect.intent_id);
        if (!attempt) continue;
        return { stage: 'remote_requested', action: actionFor(info, 'publish', effect.epoch, {
          ticket: details.ticket, runtime: 'codex', head: details.initial_head, base: details.base_oid,
          base_ref: details.base, attempt,
        }) };
      }
    }
    for (const [id, entry] of Object.entries(current)) {
      if (['settled', 'invalid'].includes(entry.status) || !info.members.includes(entry.ticket)) continue;
      if (id === entry.attempt && preDispatchClaim(entry)) {
        return { stage: 'pre_dispatch', claim_sha256: digest(entry),
          action: preDispatchAction(entry) };
      }
      const dispatch = entry.dispatch_id;
      const native = entry.native_dispatch;
      const lineage = { ...emptyLineage(entry.attempt, DISPATCH.test(dispatch || '') ? dispatch : null),
        run_id: native?.run_id || null, native_dispatch_id: native?.dispatch_id || null,
        receipt_id: null, process_group: entry.detached_pid ? String(entry.detached_pid) : null };
      const member = entry.member || entry.members?.find(item => item.ticket === entry.ticket);
      const action = entry.kind === 'successor' ? actionFor(info, 'launch_successor', entry.epoch, {
        ticket: entry.ticket, head: entry.head || entry.base?.oid, base: entry.base?.oid, base_ref: entry.base?.base,
        runtime: 'codex', attempt: lineage,
      }) : member && actionFor(info, 'repair', entry.epoch, { ticket: entry.ticket, pr: member.pr,
        head: member.head_oid, base: member.base_oid, base_ref: member.base, runtime: 'codex', attempt: lineage });
      if (action?.base_ref && OID.test(action.head || '') && OID.test(action.base || '') && lineage.dispatch_id) {
        return { stage: lineage.process_group ? 'spawned' : 'reserved', action };
      }
      return { hold: hold('linked_receipt', 'native_attempt_subject_unverified', 'reconcile_original_native_attempt', { attempt: entry.attempt }) };
    }
    if (view.outstandingEffects?.length) {
      return { hold: hold('effect_reconciliation', 'original_effect_subject_unverified', 'verify_retained_effect_intent', {
        attempt: view.outstandingEffects[0],
      }) };
    }
    return null;
  }

  function preDispatchAction(entry) {
    return actionFor(info, 'launch_successor', entry.epoch, {
      ticket: entry.ticket, head: entry.head ?? null, base: entry.base?.oid ?? null, base_ref: entry.base?.base ?? null,
      runtime: 'codex', attempt: emptyLineage(entry.attempt),
    });
  }

  function releaseEntry(entry, release) {
    return release && entry?.status === 'settled' ? { ...entry, status: 'prepared' } : entry;
  }

  function preDispatchClaim(entry) {
    const repository = 'github:' + info.repository;
    const row = info.tickets[entry?.ticket];
    if (entry?.kind !== 'successor' || !ATTEMPT.test(entry.attempt) || !entry.attempt.startsWith('successor-')
        || !row || !info.members.includes(entry.ticket) || entry.repository !== repository
        || !SHA.test(entry.digest || '') || !SHA.test(entry.plan || '') || !SHA.test(entry.policy || '')
        || entry.dispatch_id != null || entry.dispatched != null || entry.dispatcher_pid != null
        || entry.detached_pid != null || entry.native_dispatch != null || entry.reserving) return false;
    if (entry.status === 'pending') {
      return entry.runtime == null && entry.fingerprint == null && entry.base == null
        && entry.head == null && entry.worktree == null && entry.checkout == null;
    }
    return entry.status === 'prepared' && entry.runtime === 'codex' && SHA.test(entry.fingerprint || '')
      && entry.checkout?.common === info.common && entry.checkout.repository === repository
      && typeof row.branch === 'string' && row.branch.length > 0
      && entry.branch === (row.branch.startsWith('refs/heads/') ? row.branch : 'refs/heads/' + row.branch)
      && path.isAbsolute(entry.worktree || '') && OID.test(entry.head || '') && OID.test(entry.base?.oid || '')
      && typeof entry.base.base === 'string' && entry.base.base.length > 0
      && entry.base.ref === 'refs/remotes/origin/' + entry.base.base;
  }

  function matchesPreparedEffect(entry, effect, binding, lease) {
    const { claim, local } = effect;
    const op = claim?.operation;
    const details = op?.details;
    return claim?.status === 'linked' && digest(claim) === digest(local ?? null)
      && claim.intent_id === entry.attempt && claim.fingerprint === entry.fingerprint && claim.epoch === entry.epoch
      && claim.identity?.repository === binding.repository && claim.identity.graph_dir === graphDir
      && claim.identity.phase === binding.phase
      && (entry.epoch === binding.epoch ? claim.lease_id === binding.lease_id && claim.owner_id === lease.owner_id
        : entry.epoch !== lease.reconciliation?.epoch || claim.lease_id === lease.reconciliation.lease_id)
      && op?.action === 'create' && op.head === null && op.base === entry.base.oid && op.branch === entry.branch
      && op.canonical_branch === entry.branch && details?.ref === entry.base.ref && details.worktree === entry.worktree
      && details.plan === entry.plan && details.runtime === entry.runtime
      && claim.resources?.some(item => item.repository === entry.repository && item.kind === 'ticket' && item.value === entry.ticket)
      && claim.resources.some(item => item.repository === entry.repository && item.kind === 'ref' && item.value === entry.branch)
      && claim.resources.some(item => item.repository === entry.repository && item.kind === 'worktree' && item.value === entry.worktree);
  }

  function matchesSettledRelease(effect, release) {
    if (effect.local?.status !== 'settled' || digest(effect.local) !== digest(effect.claim ?? null)) return false;
    const { settlement, ...original } = effect.local;
    return settlement?.disposition === 'not_applied' && settlement.evidence?.receipt_digest === release.claim_sha256
      && digest({ ...original, status: 'linked' }) === release.reservation_sha256;
  }

  async function reconcilePreDispatch(outstanding, context) {
    const original = outstanding.action;
    const claim = original.attempt.attempt_id;
    const fields = { action: original, attempt: claim };
    const next = 'verify_original_claim_and_capacity_release';
    const uncertain = () => refusal('pre_dispatch_recovery', 'pre_dispatch_disposition_unverified', next, fields);
    if (!exact(seams.admission, ['reconcileAttempt'])) {
      throw refusal('pre_dispatch_recovery', 'pre_dispatch_recovery_unavailable', next, fields);
    }
    const { binding, deadline } = context;
    const held = owner();
    const lease = held.owner;
    const recovery = held.checkpoint?.recovery;
    const retained = recovery?.pre_dispatch_release;
    const persisted = recovery?.admission?.attempts?.[claim];
    const entry = releaseEntry(persisted, retained);
    const actualDigest = digest(entry ?? null);
    if (binding.repository !== info.common || binding.graph_dir !== graphDir || binding.phase !== info.scope.phase
        || held.mode !== 'active' || lease?.pid !== process.pid || lease.epoch !== binding.epoch
        || lease.lease_id !== binding.lease_id || lease.expires_at <= Date.now() || !ttl(context)
        || !preDispatchClaim(entry) || actualDigest !== outstanding.claim_sha256
        || digest(preDispatchAction(entry)) !== digest(original)
        || (entry.epoch < binding.epoch && lease.reconciliation?.epoch !== binding.epoch - 1)) throw uncertain();

    const before = controller.readEffect(claim);
    const options = admissionOptions(info, context);
    let release;
    if (entry.status === 'pending') {
      if (retained || before.local || before.claim) throw uncertain();
      // @invariant: A pristine pending claim has no capacity reservation identity.
      options.env.SHIPYARD_CAPACITY_PROVIDER = '';
    } else {
      const { SHIPYARD_CAPACITY_PROVIDER: provider, SHIPYARD_CAPACITY_STORE: store } = options.env;
      const account = options.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE || options.env.SHIPYARD_ACCOUNT_SCOPE;
      if (provider !== 'openai' || !account?.trim() || /[\x00-\x1f\x7f]/.test(account) || !store?.trim()) throw uncertain();
      const capacityDigest = digest([provider, account.trim(), path.resolve(store), graphDir]);
      if (persisted.status === 'settled') {
        if (!matchesSettledRelease(before, retained)) throw uncertain();
      } else if (!matchesPreparedEffect(entry, before, binding, lease)) throw uncertain();
      release = { attempt: claim, claim_sha256: actualDigest, capacity_sha256: capacityDigest,
        reservation_sha256: persisted.status === 'settled' ? retained.reservation_sha256 : digest(before.local) };
      if (retained) {
        if (digest(retained) !== digest(release)) throw uncertain();
      } else {
        // @invariant: Admission settles the ledger before releasing shared capacity.
        controller.update(binding, checkpoint => {
          if (checkpoint.recovery.pre_dispatch_release
              || digest(checkpoint.recovery.admission?.attempts?.[claim] ?? null) !== actualDigest) throw uncertain();
          checkpoint.recovery.pre_dispatch_release = release;
        });
      }
    }
    let observed = false;
    let released;
    try {
      released = await seams.admission.reconcileAttempt({ graphDir, claim }, {
        ...options,
        observeReceipt(current) {
          if (Date.now() >= deadline || digest(current.entry ?? null) !== digest(persisted)
              || digest(current.local ?? null) !== digest(before.local ?? null)
              || digest(current.shared ?? null) !== digest(before.claim ?? null)) throw uncertain();
          observed = true;
          return { attempt: claim, quiescent: true, disposition: 'not_applied', receipt_digest: actualDigest };
        },
      });
    } catch { throw uncertain(); }
    const after = controller.readEffect(claim);
    const settled = attempts()[claim];
    if (!observed || released?.attempt !== claim || released.status !== 'settled'
        || settled?.status !== 'settled' || digest({ ...settled, status: entry.status }) !== actualDigest
        || (release ? !matchesSettledRelease(after, release) : after.local || after.claim)) throw uncertain();
    if (release) {
      controller.update(binding, checkpoint => {
        if (digest(checkpoint.recovery.pre_dispatch_release ?? null) !== digest(release)
            || digest(checkpoint.recovery.admission?.attempts?.[claim] ?? null) !== digest(settled)) throw uncertain();
        delete checkpoint.recovery.pre_dispatch_release;
      });
    }
    const result = recoveryProof(outstanding, 'claim:' + actualDigest, undefined, {}, 'not_applied');
    result.claim_sha256 = actualDigest;
    result.evidence.claim_released = result.evidence.disposition;
    return result;
  }

  function publishLineage(entry, intentId) {
    if (!entry || !ATTEMPT.test(entry.attempt) || !DISPATCH.test(entry.dispatch_id)
        || entry.dispatched !== 'linked' || !entry.native_dispatch?.receipt_digest || !entry.detached_pid) return null;
    const native = entry.native_dispatch;
    if (!native.dispatch_id) return null;
    const outer = seams.dispatcher.statusOnce(entry.dispatch_id);
    if (outer.status !== 'exited-ok' || !outer.run_id || outer.boundary_store !== native.receipt_store) return null;
    return {
      ...emptyLineage(intentId, entry.dispatch_id), attempt_id: entry.attempt, run_id: outer.run_id,
      native_dispatch_id: native.dispatch_id, receipt_id: native.receipt_digest, process_group: String(entry.detached_pid),
    };
  }

  function recoveryProof(outstanding, evidence, lineage = outstanding.action.attempt, result = {}, kind = 'applied') {
    return { kind, lineage, result, prior_owner_quiescent: true, local_effects_quiescent: true,
      evidence: { owner_quiescence: evidence, local_quiescence: evidence, disposition: evidence } };
  }

  async function reconcile(outstanding, context) {
    const original = outstanding.action;
    if (outstanding.stage === 'pre_dispatch') return reconcilePreDispatch(outstanding, context);
    if (original.kind === 'merge') {
      const result = await reconcileMerge(original, {
        repository: info.repository,
        readLanding: action => readLanding(info, action, context.deadline),
        async readSettlement(action) {
          const handoff = controller.api.readMergeHandoff(controller.attach(context.binding), action.ticket);
          if (!handoff || handoff.parent?.number !== original.pr
              || handoff.parent?.headOid !== original.head || handoff.target !== original.base_ref) return null;
          const linked = Object.values(attempts()).filter(entry => entry.kind === 'guard'
            && entry.members?.some(member => member.pr === original.pr && member.head_oid === original.head
              && member.base_oid === original.base && member.base === original.base_ref));
          let childrenSettled = true;
          for (const [ticket, child] of Object.entries(handoff.children || {})) {
            if (!info.members.includes(ticket)) { childrenSettled = false; break; }
            if (child.status === 'absent' && !selectedView?.state[ticket]?.pr) continue;
            if (child.status !== 'verified' || !Number.isSafeInteger(child.number)) { childrenSettled = false; break; }
            const pr = liveRemote(info, 'pulls/' + child.number, context.deadline);
            if (pr?.state !== 'open' || pr.number !== child.number || pr.head?.ref !== child.branch
                || pr.head?.sha !== child.headOid || pr.base?.ref !== handoff.target
                || pr.head?.repo?.full_name?.toLowerCase() !== info.repository
                || pr.base?.repo?.full_name?.toLowerCase() !== info.repository) {
              childrenSettled = false;
              break;
            }
          }
          return { ...action, repository: handoff.repository, landing_oid: handoff.landingOid, intent_id: handoff.intentId,
            merge_settled: true, guard_settled: linked.length === 1 && linked[0].status === 'settled',
            children_settled: childrenSettled };
        },
      });
      const confirmed = recoveryProof(outstanding, result.evidence, undefined, { landing_oid: result.landing_oid });
      confirmed.evidence.landing_reachability = result.evidence;
      return confirmed;
    }
    if (original.kind === 'publish') {
      if (!seams.publish) throw refusal('publication_reconciliation', 'publication_reconciliation_unavailable', 'qualify_bound_publish_reconcile', { action: original });
      const claim = original.attempt.attempt_id;
      await dispatchCommand(seams, ['publish-reconcile', original.ticket, '--claim', claim, '--graph-dir', graphDir],
        admissionOptions(info, context));
      const effect = controller.readEffect(original.attempt.intent_id);
      const settled = effect.claim;
      if (settled?.status !== 'settled' || effect.local?.status !== 'settled' || settled.settlement?.disposition !== 'applied') return null;
      const number = settled.progress?.pr, head = settled.progress?.head || original.head;
      if (!Number.isSafeInteger(number) || head !== original.head) return null;
      const verified = recoveryProof(outstanding, 'publication:' + digest(settled), undefined, { pr: number, head });
      verified.evidence.publication_readback = verified.evidence.disposition;
      return verified;
    }
    const entryId = original.attempt.attempt_id;
    const initial = attempts()[entryId];
    if (initial?.dispatched !== 'linked' || initial.native_dispatch?.spawn_started !== true) {
      throw refusal('linked_receipt', 'linked_native_disposition_unverified',
        'verify_canonical_linked_receipt_group_and_handback', { action: original, attempt: entryId });
    }
    const settled = await reconcileLinked(original, entryId, {
      boundary: seams.boundary, graphDir, options: admissionOptions(info, context),
      settlementAllowed: context.intake || (initial?.native_dispatch?.quiescent === true
        && SHA.test(initial.native_dispatch.receipt_digest || '') && initial.ticket === original.ticket),
      readSettlement(id) {
        const entry = attempts()[id];
        const journal = entry?.native_dispatch;
        const effect = controller.readEffect(id);
        const recorder = journal?.receipt_store && seams.boundary.createDurableRecorder(journal.receipt_store);
        const record = recorder?.getVerifiedRecord(journal.dispatch_id);
        const reservation = recorder?.getReservation(journal.dispatch_id);
        const native = record?.epic;
        const equals = seams.store?.digest;
        if (!equals || !native || !reservation?.epic || equals(native) !== equals(reservation.epic)
            || native.attempt !== id || native.epoch !== initial?.epoch || native.graph_dir !== graphDir
            || native.fingerprint !== entry.fingerprint || native.dispatch_id !== journal.dispatch_id
            || native.ticket !== original.ticket || journal.receipt_digest !== equals(record)) return null;
        return { settled: entry.status === 'settled', receipt_verified: true, local_quiescent: journal.quiescent === true,
          guard_duties_settled: (journal.pending_duties || []).every(duty => attempts()[duty.duty]?.status === 'settled'),
          shared_settled: effect.local?.status === 'settled' && effect.claim?.status === 'settled',
          remote_disposition: effect.claim?.settlement?.disposition === 'applied'
            && Object.values(journal.mutations || {}).every(step => step.state === 'observed'),
          lineage: { ...original.attempt, native_dispatch_id: journal.dispatch_id,
            run_id: original.attempt.run_id || record.run_id || seams.dispatcher.statusOnce(entry.dispatch_id)?.run_id,
            receipt_id: journal.receipt_digest },
        };
      },
    });
    const verified = recoveryProof(outstanding, 'native:' + settled.lineage.receipt_id, settled.lineage);
    verified.evidence.authenticated_receipt = verified.evidence.disposition;
    return verified;
  }

  async function view(context) {
    const published = publicationView(context);
    if (!published) return null;
    const { view, anchor, observed_at } = published;
    const { binding } = context;
    const epoch = binding.epoch;
    const base = { ok: true, epoch, anchor, observed_at };
    const pending = pendingWork(view);
    if (pending) return pending.hold ? { ...base, hold: pending.hold } : { ...base, unresolved: [pending] };
    const trackerStatuses = grant.config.delivery_pipeline?.jira_todo_statuses ?? grant.config.pipeline?.jira_todo_statuses;
    const scoped = exact(seams.admission, ['scopedFront'])
      ? await seams.admission.scopedFront({ graphDir }, admissionOptions(info, context)) : null;
    const eligible = [], waits = [];
    const first = (bucket) => (view.front.actionable[bucket] || []).find(id => info.members.includes(id));
    const publishTicket = first('publish');
    if (publishTicket) {
      if (!seams.publish) return { ...base, hold: hold('scoped_publication', 'scoped_publication_unavailable', 'qualify_bound_publish_and_journal') };
      const entry = Object.values(attempts()).find(item => item.kind === 'successor' && item.ticket === publishTicket
        && item.epoch === epoch && ['native', 'settled'].includes(item.status));
      const lineage = publishLineage(entry, 'publish-' + entry?.attempt);
      const status = lineage && seams.dispatcher.statusOnce(lineage.dispatch_id);
      const artifact = status?.result?.artifact || status?.result;
      if (!lineage || !artifact?.artifact_ref || !SHA.test(artifact.artifact_digest || '')) {
        return { ...base, hold: hold('scoped_publication', 'publication_artifact_unverified', 'verify_bound_executor_artifact_and_receipt') };
      }
      const row = view.state[publishTicket];
      const action = actionFor(info, 'publish', epoch, { ticket: publishTicket, runtime: 'codex',
        head: row.head_sha, base: entry.base.oid, base_ref: entry.base.base, attempt: lineage });
      eligible.push({ kind: 'action', action });
      return { ...base, eligible };
    }
    for (const [bucket, kind] of [['fix', 'repair'], ['finalize', 'repair'], ['merge', 'merge']]) {
      const ticket = first(bucket);
      if (!ticket) continue;
      if (!seams.guard) return { ...base, hold: hold('step4_guard_consumer', 'step4_guard_consumer_unavailable', 'qualify_protected_step4_native_guard_consumer') };
      const action = exactPrAction(kind, ticket, view, binding, emptyLineage('guard-' + randomUUID(),
        kind === 'repair' ? 'dd-' + randomUUID() : null));
      if (!action) return { ...base, hold: hold('remote', 'exact_pr_subject_unverified', 'verify_live_repository_pr_head_and_base') };
      return { ...base, eligible: [{ kind: 'action', action }] };
    }
    if (scoped?.tracker_candidates?.length || (seams.front?.trackerPolicyEnabled?.(trackerStatuses) && !seams.tracker && first('execute'))) {
      return { ...base, hold: hold('tracker_eligibility', 'tracker_provider_unavailable', 'verify_authenticated_noninteractive_issue_read') };
    }
    const ticket = scoped?.candidates?.find(id => info.members.includes(id));
    if (ticket) {
      if (!seams.executor) return { ...base, hold: hold('native_executor_admission', 'native_executor_admission_unavailable', 'qualify_protected_native_executor_consumer') };
      const state = view.state[ticket], branch = state?.base;
      const baseOid = state?.base_oid || state?.pr_base_sha;
      if (!branch || !OID.test(baseOid || '')) {
        return { ...base, hold: hold('successor_admission', 'candidate_base_unverified', 'refresh_exact_candidate_base') };
      }
      eligible.push({ kind: 'action', action: actionFor(info, 'launch_successor', epoch, { ticket, runtime: 'codex',
        head: baseOid, base: baseOid, base_ref: branch, attempt: emptyLineage('successor-' + randomUUID(), 'dd-' + randomUUID()) }) });
    }
    for (const target of view.waitTargets || []) {
      const action = exactPrAction('observe_ci', target.id, view, binding, null);
      if (!action || action.pr !== target.pr || action.head !== target.head || target.repo?.toLowerCase() !== info.repository) continue;
      waits.push({ id: 'ci-' + action.pr, action, due_at: Date.now() });
    }
    const aggregateRef = [...new Set(Object.values(info.tickets).map(row => row.epic))];
    if (!eligible.length && !waits.length && info.members.every(id => view.state[id]?.status === 'merged')
        && aggregateRef.length === 1 && aggregateRef[0]) {
      const branch = aggregateRef[0];
      const rows = liveRemote(info, 'pulls?state=all&head=' + encodeURIComponent(info.repository.split('/')[0] + ':' + branch)
        + '&base=' + encodeURIComponent(grant.branch) + '&per_page=2', context.deadline);
      if (Array.isArray(rows) && rows.length === 1) {
        const [pr] = rows;
        if (pr.head?.ref === branch && pr.base?.ref === grant.branch && OID.test(pr.head?.sha || '')
            && OID.test(pr.base?.sha || '') && pr.base.repo?.full_name?.toLowerCase() === info.repository
            && pr.head.repo?.full_name?.toLowerCase() === info.repository && Number.isSafeInteger(pr.number)) {
          const kind = pr.merged_at ? 'integration_landing' : 'aggregate_handoff';
          const action = actionFor(info, kind, epoch, { pr: pr.number, head: pr.head.sha, base: pr.base.sha,
            base_ref: grant.branch, attempt: kind === 'aggregate_handoff' ? emptyLineage('aggregate-' + pr.number) : null });
          if (pr.state === 'open' && !pr.draft) {
            return { ...base, settled: anchor, integration: { kind: 'human_action', reason: 'merge_aggregate_via_existing_policy',
              action: { ...action, kind: 'integration_landing', attempt: null } } };
          }
          if (pr.state === 'open' && pr.draft) {
            return { ...base, settled: anchor, eligible: [{ kind: 'action', action }] };
          }
          if (pr.merged_at) return { ...base, settled: anchor, integration: { kind: 'check_landing', action } };
        }
      }
    }
    const observe = waits[0];
    if (observe && !eligible.length) eligible.push({ kind: 'action', action: observe.action });
    return { ...base, eligible, waits, tracker: { kind: 'disabled' },
      integration: { kind: 'pending' } };
  }

  return driveRuntime(info, {
    probe: () => capabilities, inventory, owner,
    wait: ({ deadline }) => waitForScopedWake(graphDir, deadline),
    refresh: context => refreshScoped(seams.sync, graphDir, context.binding, context.deadline),
    view,
    reconcile,
    async verify(action, context) {
      const anchor = selectedAnchor;
      if (!anchor || !ttl(context)) return unavailable('current_publication_unverified');
      if (action.kind === 'launch_successor') {
        return proof(['owner', 'current_target', 'prerequisites', 'capacity', 'admission_fence'], anchor);
      }
      if (action.kind === 'publish') {
        return proof(['owner', 'current_target', 'authenticated_receipt', 'artifact', 'publication_fence'], anchor);
      }
      if (action.kind === 'integration_landing') {
        const landing = readLanding(info, action, context.deadline);
        return landing ? proof(['integration_landing', 'target_reachability'], landing.landing_oid,
          { integration: 'landed', landing_oid: landing.landing_oid }) : unavailable('integration_landing_unverified');
      }
      const pr = readLivePr(info, action, context.deadline);
      if (pr.state !== 'open') return unavailable('exact_open_pr_unverified');
      const row = selectedView.state[action.ticket];
      if (action.kind === 'observe_ci') {
        const ci = checkDisposition(row?.checks);
        if (!['green', 'red', 'pending', 'cancelled'].includes(ci)) return unavailable('scoped_ci_disposition_unverified');
        return proof(['publication', 'current_target', 'ci_window', 'ci_observation'], anchor, { ci });
      }
      if (action.kind === 'aggregate_handoff') {
        if (!seams.aggregate) return unavailable('aggregate_review_boundary_unavailable');
        return proof(['owner', 'current_target', 'integration_review', 'architecture_review', 'handoff_fence'], anchor);
      }
      const checks = checkDisposition(row?.checks);
      const review = row?.review_decision === 'APPROVED' ? 'approved'
        : row?.review_decision === 'CHANGES_REQUESTED' ? 'changes_requested'
          : row?.review_decision === 'REVIEW_REQUIRED' ? 'pending' : 'not_required';
      if (action.kind === 'merge' && checks === 'green' && ['approved', 'not_required'].includes(review)) {
        return proof(['owner', 'current_target', 'ci_observation', 'current_review', 'merge_policy', 'branch_protection', 'merge_fence'],
          anchor, { ci: checks, review, destination: 'stack' });
      }
      if (action.kind === 'repair' && (checks === 'red' || review === 'changes_requested')) {
        return proof(['owner', 'current_target', 'ci_observation', 'current_review', 'repair_trigger', 'repair_fence'],
          anchor, { ci: checks, review });
      }
      return unavailable('current_guard_action_unverified');
    },
    async request(action, context) {
      const anchor = selectedAnchor;
      if (publicationView(context)?.anchor !== anchor || !ttl(context)) {
        throw refusal('scoped_refresh', 'current_epoch_publication_unverified', 'refresh_before_admission');
      }
      if (action.kind === 'launch_successor') return launchSuccessor(info, seams, action, context);
      if (action.pr && readLivePr(info, action, context.deadline).state !== 'open') {
        throw refusal('remote', 'exact_open_pr_unverified', 'verify_live_repository_pr_head_and_base', { action });
      }
      if (action.kind === 'merge' || action.kind === 'repair') {
        if (!seams.guard) throw refusal('step4_guard_consumer', 'step4_guard_consumer_unavailable', 'qualify_protected_step4_native_guard_consumer');
        const result = await seams.dispatcher.launch(['--runtime', 'codex', '--role', 'pr-sentinel', '--ticket', action.ticket,
          '--graph-dir', graphDir], admissionOptions(info, context));
        if (DISPATCH.test(result?.dispatch_id || '')) return result.dispatch_id;
      }
      if (action.kind === 'publish' && seams.publish) {
        const entry = attempts()[action.attempt.attempt_id];
        const status = seams.dispatcher.statusOnce(action.attempt.dispatch_id);
        const artifact = status?.result?.artifact || status?.result;
        if (entry?.worktree && status?.boundary_store && artifact?.artifact_ref && SHA.test(artifact.artifact_digest || '')) {
          await seams.dispatcher.publish([action.ticket, '--graph-dir', graphDir, '--claim', entry.attempt,
            '--boundary-store', status.boundary_store, '--dispatch-id', action.attempt.native_dispatch_id,
            '--artifact', artifact.artifact_ref, '--artifact-digest', artifact.artifact_digest],
          admissionOptions(info, context, entry.worktree));
          return action.attempt.intent_id;
        }
      }
      if (action.kind === 'aggregate_handoff' && seams.aggregate) {
        const branch = Object.values(info.tickets)[0].epic;
        const args = ['ready', branch, '--graph', graphDir, '--phase', String(info.scope.phase),
          '--binding', JSON.stringify(context.binding), '--pr', String(action.pr), '--head', action.head];
        const result = await seams.dispatcher.aggregatePr(args, admissionOptions(info, context));
        if (result?.pr === action.pr && result.head === action.head) return action.attempt.intent_id;
      }
      throw refusal(runnerCapability[action.kind], 'protected_request_disposition_unverified', 'inspect_retained_intent', { action });
    },
  });
}

async function dispatchCommand(seams, argv, options) {
  let bytes = 0;
  const output = { write(chunk) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 128 * 1024) throw new Error('bounded dispatcher response exceeded');
  } };
  const status = await seams.dispatcher.main(argv, output, options);
  if (status !== 0) throw new Error('protected dispatcher refused');
}

module.exports = Object.freeze({
  object, digest, readRegular, hold, refusal, policyIdentity, digestInstalledBundle, installedIdentity,
  workerEnvironment, controllerFor, probeCapabilities, requireInventory, refreshScoped, reconcileMerge, reconcileLinked,
  driveRuntime, productionRuntime, inspectCapabilities, launchSuccessor,
});
