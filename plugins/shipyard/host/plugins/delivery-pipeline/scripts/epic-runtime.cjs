'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { POLICY_ID, POLICY_VERSION, POLICY_HASH, POLICY } = require('./model-policy.cjs');
const { isGreen } = require('./check-state.cjs');
const { baseMoved } = require('./front.cjs');
const { parseSubject, phaseBinding } = require('./architecture-target.cjs');
const { EVENTS_FILE } = require('./run-waker.cjs');
const { isScratch } = require('./conveyor-scratch.cjs');

const SHA = /^[a-f0-9]{64}$/;
const OID = /^[a-f0-9]{40}$/;
const ATTEMPT = /^(?:successor|guard|duty)-[a-f0-9-]{36}$/;
const DISPATCH = /^dd-[a-f0-9-]{36}$/;
const AGGREGATE_EFFECTS = ['aggregate-create', 'aggregate-ready'];
const CUTOVER_SCHEMA = 'shipyard.protected-epic-cutover.v1';
const CUTOVER_EVIDENCE = ['local_effects_sha256', 'shared_effects_sha256', 'writers_sha256', 'targets_sha256'];
const CUTOVER_OPERATION = {
  start: 'observe', takeover: 'observe', activate: 'drain', rollback: 'drain', 'rollback-complete': 'drain',
};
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
    update: (binding, fn, options) => controller.updateEpic(binding, fn, options),
    setMode: (binding, mode) => controller.setEpicMode(binding, mode),
    attach: binding => controller.attachEpic(info.scope.graph_dir, binding),
    ...(typeof controller.attachRestartOwner === 'function' && {
      attachRestart: (binding, authority) => controller.attachRestartOwner(info.scope.graph_dir, binding, authority),
    }),
    readEffect: intent => controller.readEffect(scope, intent),
  };
}

function capability(capability, state, reason, next_observation, blocks_start = false) {
  return { capability, state, reason, next_observation, ...(blocks_start && { blocks_start }) };
}

function probeCapabilities(seams) {
  const cutover = seams.restart?.protectedCutover;
  const compatible = cutover?.schema === CUTOVER_SCHEMA && exact(cutover, ['observe', 'drain']);
  const candidate = (key, present, next) => [key, capability(key, present ? 'unproven' : 'unavailable',
    present ? key + '_behavior_unproven' : key + '_unavailable', next)];
  return Object.fromEntries([
    ['epic_controller', capability('epic_controller', 'proven', 'controller_contract_available', 'read_scoped_owner')],
    ['cutover', compatible
      ? capability('cutover', 'unproven', 'cutover_requires_worker_inventory', 'verify_scoped_protected_inventory_in_worker')
      : capability('cutover', 'unavailable', seams.restart ? 'cutover_inventory_incompatible' : 'cutover_inventory_unavailable',
        'install_and_qualify_protected_epic_cutover', true)],
    candidate('scoped_refresh', exact(seams.sync, ['runScopedStateSync']) && exact(seams.front, ['readEpicView']), 'verify_committed_current_epoch_publication'),
    candidate('native_executor_admission', seams.executor, 'qualify_protected_native_executor_consumer'),
    candidate('step4_guard_consumer', seams.guard, 'qualify_protected_step4_native_guard_consumer'),
    candidate('pre_dispatch_recovery', exact(seams.admission, ['reconcileAttempt']), 'verify_original_claim_and_capacity_release'),
    candidate('linked_receipt', exact(seams.boundary, ['reconcileEpicNative']), 'verify_exact_reservation_receipt_and_group'),
    candidate('scoped_publication', seams.publish, 'qualify_bound_publish_and_journal'),
    candidate('publication_reconciliation', seams.publish, 'qualify_bound_publish_reconcile'),
    candidate('recovered_publication', seams.publish && seams.dispatcher?.priorEpochPublicationVersion === 1,
      'qualify_prior_epoch_publication_adoption'),
    candidate('open_pr_repair', seams.guard, 'qualify_current_open_pr_repair_and_rerun_fence'),
    candidate('open_pr_finalization', seams.guard, 'qualify_protected_step4_finalization'),
    candidate('ticket_merge', seams.guard, 'qualify_exact_head_merge_fence'),
    candidate('merge_recovery', false, 'qualify_protected_guard_merge_acknowledgement_recovery'),
    candidate('child_retarget', seams.guard, 'qualify_verified_child_base_readback'),
    candidate('aggregate_create', seams.aggregate, 'qualify_protected_aggregate_draft_creation'),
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

// @contract: The provider observes before acquisition and drains under the current binding.
async function protectedInventory(provider, info, controller, capability, { view, binding, grant, reason, deadline }) {
  if (capability.blocks_start) throw refusal('cutover', capability.reason, capability.next_observation);
  const unverified = () => refusal('cutover', 'cutover_inventory_unverified', 'verify_local_and_shared_effects_and_target_protection');
  const operation = Object.hasOwn(CUTOVER_OPERATION, reason) && CUTOVER_OPERATION[reason];
  const started = Date.now();
  if (!operation || !Number.isSafeInteger(deadline) || deadline <= started || !SHA.test(grant?.digest || '')
      || !OID.test(grant.integrationOid || '') || !SHA.test(info.members_sha256 || '')
      || (operation === 'observe' ? binding || Boolean(view.owner) !== (reason === 'takeover')
        : !view.owner || binding?.epoch !== view.owner.epoch || binding?.lease_id !== view.owner.lease_id
          || binding?.phase !== info.scope.phase || binding?.graph_dir !== info.scope.graph_dir
          || binding?.repository !== info.common)) throw unverified();
  const subject = {
    schema: CUTOVER_SCHEMA, nonce: randomUUID(), reason, started_at: started, deadline,
    scope: info.scope, members_sha256: info.members_sha256,
    enrollment_id: grant.enrollmentId, grant_digest: grant.digest, integration_oid: grant.integrationOid,
    mode: view.mode, owner_epoch: view.owner?.epoch ?? null, lease_id: view.owner?.lease_id ?? null,
    checkpoint_sha256: digest(view.checkpoint),
  };
  const requestDigest = digest(subject);
  let observed;
  try {
    observed = await provider[operation]({ subject: structuredClone(subject), binding,
      members: structuredClone(info.tickets), approval: structuredClone(grant.approval) });
  } catch {
    throw refusal('cutover', 'cutover_observation_unavailable', 'inspect_protected_inventory_and_drain');
  }
  if (observed?.request_sha256 !== requestDigest || observed.ingress_closed !== true
      || !Number.isSafeInteger(observed.observed_at) || observed.observed_at < started
      || observed.observed_at > Date.now() || observed.observed_at >= deadline
      || !CUTOVER_EVIDENCE.every(key => SHA.test(observed.evidence?.[key] || ''))) throw unverified();
  const proof = requireInventory(observed, info, view, reason, deadline);
  const current = controller.read();
  if (current.mode !== subject.mode || (current.owner?.epoch ?? null) !== subject.owner_epoch
      || (current.owner?.lease_id ?? null) !== subject.lease_id
      || digest(current.checkpoint) !== subject.checkpoint_sha256) {
    throw refusal('cutover', 'cutover_inventory_changed', 'reinventory_local_and_shared_effects');
  }
  return { ...proof, evidence: { ...Object.fromEntries(CUTOVER_EVIDENCE.map(key => [key, proof.evidence[key]])),
    request_sha256: requestDigest, observed_at: observed.observed_at, subject } };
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
  merge: 'ticket_merge', repair: 'open_pr_repair', finalize: 'open_pr_finalization', retarget: 'child_retarget',
  aggregate_create: 'aggregate_create', aggregate_handoff: 'aggregate_handoff',
  aggregate_merge_handoff: 'aggregate_merge_handoff', integration_landing: 'integration_landing',
};
const readActions = new Set(['observe_ci', 'integration_landing', 'aggregate_merge_handoff']);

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
        async drain(outcome, grant) {
          if (recoverHold) return { hold: recoverHold };
          if (inFlight || !snapshot || snapshot.unresolved.length) return { hold: outcome };
          try {
            const inventory = await backend.inventory({ ...context, grant, view: backend.owner(), reason: 'rollback' });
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
    phaseReview: optional('phase-code-review'),
    executor: hasAdmission && exact(admission, ['trackerChallenge', 'recordTracker', 'prepare', 'confirmSetup', 'consumeNative']),
    guard: hasAdmission && exact(admission, ['guardAttempt', 'verifyGuard', 'consumeGuard', 'guardAdmit']),
    publish: hasEffects && exact(dispatcher, ['publish', 'statusOnce', 'livePullRequest', 'checkPullRequest'])
      && exact(boundary, ['createDurableRecorder']) && exact(artifacts, ['validate']) && exact(store, ['digest']),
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

function liveRemote(info, args, deadline, { selectHead } = {}) {
  if (Date.now() >= deadline) throw new Error('remote deadline');
  const env = { ...workerEnvironment(), GH_PROMPT_DISABLED: '1', GH_HOST: 'github.com' };
  delete env.GH_REPO;
  const pages = selectHead ? ['--paginate', '--slurp', '--jq',
    `map(map(select((.head.ref | type) != "string" or .head.ref == ${JSON.stringify(selectHead)}) | {number}))`] : [];
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', 'repos/' + info.repository + '/' + args, ...pages], {
    cwd: info.root, env, timeout: Math.min(8000, deadline - Date.now()), maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function readLivePr(info, action, deadline, read = liveRemote) {
  const pr = read(info, 'pulls/' + action.pr, deadline);
  if (pr?.number !== action.pr || pr.head?.repo?.full_name?.toLowerCase() !== info.repository
      || pr.base?.repo?.full_name?.toLowerCase() !== info.repository || pr.head?.sha !== action.head
      || pr.base?.ref !== action.base_ref || (pr.state === 'open' && pr.base?.sha !== action.base)) {
    throw refusal('remote', 'exact_pr_subject_unverified', 'verify_live_repository_pr_head_and_base', { action });
  }
  return pr;
}

function readLanding(info, original, deadline, read = liveRemote, branchName) {
  const pr = readLivePr(info, original, deadline, read);
  if ((branchName && pr.head.ref !== branchName) || pr.state !== 'closed' || pr.merged !== true
      || !OID.test(pr.merge_commit_sha || '')) return null;
  const branch = read(info, 'branches/' + encodeURIComponent(original.base_ref), deadline);
  const target = branch.name === original.base_ref && branch.commit?.sha;
  if (!OID.test(target || '')) return null;
  const comparison = read(info, 'compare/' + pr.merge_commit_sha + '...' + target, deadline);
  if (comparison.merge_base_commit?.sha !== pr.merge_commit_sha || !['ahead', 'identical'].includes(comparison.status)) return null;
  return { repository: info.repository, pr: original.pr, head: original.head, base: original.base,
    base_ref: original.base_ref, landing_oid: pr.merge_commit_sha, reachable: true };
}

const committedSuccessor = (entry, ticket) => entry?.kind === 'successor' && entry.ticket === ticket
  && entry.status === 'settled' && entry.dispatched === 'linked' && entry.native_dispatch?.spawn_started === true
  && entry.native_dispatch.quiescent === true && SHA.test(entry.native_dispatch.result_digest || '');
const retiredRecords = checkpoint => Object.fromEntries(Object.entries(checkpoint?.recovery?.retired_attempts || {})
  .filter(([, record]) => ['ticket', 'branch', 'worktree', 'archive'].every(key => typeof record?.[key] === 'string')
    && OID.test(record.head || '')));
const unpublishedSuccessor = (attempts, ticket, board, record) => ['pending', 'branched'].includes(board?.status)
  && !board.pr && !board.pr_binding && Object.values(attempts).some(entry => committedSuccessor(entry, ticket)
    && !Object.hasOwn(retiredRecords(record?.checkpoint), entry.attempt));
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

function guardDuty(view, ticket) {
  const { actionable } = view.front;
  const row = view.state[ticket];
  const fix = (actionable.fix || []).includes(ticket);
  if (fix || (actionable.finalize || []).includes(ticket)) {
    if (checkDisposition(row?.checks) !== 'red' && baseMoved(row)) return 'base-merge';
    return fix ? 'repair' : 'finalize';
  }
  if ((actionable.merge || []).includes(ticket)) return 'merge';
  return null;
}

function guardFacts(view, action) {
  const row = view.state[action.ticket];
  const ci = checkDisposition(row?.checks);
  const review = row?.review_decision === 'APPROVED' ? 'approved'
    : row?.review_decision === 'CHANGES_REQUESTED' ? 'changes_requested'
      : row?.review_decision === 'REVIEW_REQUIRED' ? 'pending' : 'not_required';
  const duty = guardDuty(view, action.ticket);
  if (action.kind === 'merge' && duty === 'merge' && !baseMoved(row)
      && ci === 'green' && ['approved', 'not_required'].includes(review)) return { ci, review, destination: 'stack' };
  if (action.kind === 'repair' && duty === 'repair' && (ci === 'red' || review === 'changes_requested')) return { ci, review };
  if (action.kind === 'finalize' && (duty === 'base-merge' || (duty === 'finalize' && ci === 'green'))) return { ci, duty };
  return null;
}

function productionRuntime(info, controller, grant, seams = productionSeams()) {
  const graphDir = info.scope.graph_dir;
  const capabilities = probeCapabilities(seams);
  const nativeCutover = path.isAbsolute(grant.approval?.cutover_evidence_path || '')
    && exact(seams.restart, ['createRestart', 'readEnrolledEvidence']) && exact(controller, ['attachRestart']);
  if (nativeCutover) capabilities.cutover = capability('cutover', 'unproven',
    'cutover_requires_native_restart_evidence', 'verify_host_restart_inventory');
  const nativeRestart = nativeCutover ? (approval, ownerId, leaseTtlMs) => {
    const enrollment = { id: approval.enrollmentId, digest: approval.digest, integration_oid: approval.integrationOid };
    const restart = seams.restart.createRestart({ graphDir, phase: info.scope.phase, ownerPid: process.pid,
      ownerId, leaseTtlMs, enrollment });
    const readEvidence = direction => {
      const file = direction === 'rollback' && approval.approval.rollback_evidence_path
        ? approval.approval.rollback_evidence_path : approval.approval.cutover_evidence_path;
      const evidence = seams.restart.readEnrolledEvidence(file);
      if (evidence?.direction !== direction || digest(evidence.approval?.enrollment ?? null) !== digest(enrollment)) {
        throw refusal('cutover', 'cutover_inventory_unverified', 'verify_host_restart_inventory');
      }
      return evidence;
    };
    return { restart, enrollment, readEvidence };
  } : null;
  const inventory = context => protectedInventory(seams.restart?.protectedCutover, info, controller, capabilities.cutover,
    { ...context, grant: context.grant?.digest === grant.digest ? context.grant : null });
  const owner = controller.read;
  const attempts = () => owner().checkpoint?.recovery?.admission?.attempts || {};
  const retired = () => retiredRecords(owner().checkpoint);
  const remote = seams.readRemote || liveRemote;
  const readPr = (action, context) => readLivePr(info, action, context.deadline, remote);
  let selectedView, selectedAnchor;
  const ttl = context => context.deadline > Date.now();
  const aggregateBranch = info.members.length && info.tickets[info.members[0]]?.epic;
  const aggregateBase = grant.branch;
  const repository = 'github:' + info.repository;
  const ref = 'refs/heads/' + aggregateBranch;
  const baseRef = 'refs/heads/' + aggregateBase;
  const aggregateScoped = [aggregateBranch, aggregateBase].every(branch => typeof branch === 'string'
    && /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.startsWith('-') && !branch.includes('..'))
    && aggregateBranch !== aggregateBase && info.members.every(id => info.tickets[id]?.epic === aggregateBranch);
  function aggregateIntent(kind, pr, head, baseOid) {
    if (kind === 'aggregate-create') return kind + '-' + digest([repository, ref, baseRef]);
    return seams.dispatcher.aggregateReadyIntent({ repository, ref, baseRef, pr, head, baseOid }, controller.readEffect);
  }
  const aggregateCapability = () => seams.aggregate && exact(seams.dispatcher, ['aggregatePr', 'aggregateReadyIntent'])
    && exact(seams.controller, ['bindEffectTarget']) && exact(controller.api, ['attachEpic', 'pendingStagedEffects'])
    && exact(controller, ['readEffect']);
  const aggregateRefusal = (reason, action) => refusal('aggregate_handoff', reason,
    'verify_current_scoped_aggregate_and_protected_effects', action && { action });
  const readAggregate = (endpoint, context, options) => remote(info, endpoint, context.deadline, options);

  function aggregateSubject(context) {
    if (!aggregateScoped) throw aggregateRefusal('aggregate_scope_unverified');
    const tip = name => {
      const branch = readAggregate('branches/' + encodeURIComponent(name), context);
      if (branch?.name !== name || !OID.test(branch.commit?.sha || '')) throw aggregateRefusal('aggregate_refs_unverified');
      return branch.commit.sha;
    };
    return { head: tip(aggregateBranch), base: tip(aggregateBase), base_ref: aggregateBase };
  }

  function aggregateObservation(context) {
    try {
      const pages = readAggregate('pulls?state=all&per_page=100', context, { selectHead: aggregateBranch });
      if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) {
        return { kind: 'aggregate_observation_unavailable' };
      }
      const rows = pages.flat();
      if (!rows.length) return { kind: 'absent', ...aggregateSubject(context) };
      if (rows.length !== 1) return { kind: 'aggregate_history_conflicting' };
      const number = rows[0]?.number;
      if (!Number.isSafeInteger(number) || number < 1) return { kind: 'aggregate_observation_unavailable' };
      const pr = readAggregate('pulls/' + number, context);
      if (pr?.number !== number || pr.head?.ref !== aggregateBranch || pr.base?.ref !== aggregateBase
          || pr.head.repo?.full_name?.toLowerCase() !== info.repository || pr.base.repo?.full_name?.toLowerCase() !== info.repository
          || !OID.test(pr.head.sha || '') || !OID.test(pr.base.sha || '') || typeof pr.draft !== 'boolean'
          || pr.html_url?.toLowerCase() !== `https://github.com/${info.repository}/pull/${number}`) {
        return { kind: 'aggregate_history_conflicting' };
      }
      if (pr.state === 'closed' && pr.merged === true) {
        return { kind: 'merged', pr: number, head: pr.head.sha, base: pr.base.sha, base_ref: aggregateBase };
      }
      if (pr.state !== 'open' || pr.merged !== false) return { kind: 'aggregate_history_conflicting' };
      const subject = aggregateSubject(context);
      if (pr.head.sha !== subject.head || pr.base.sha !== subject.base) return { kind: 'aggregate_subject_changed' };
      return { kind: 'open', pr: number, draft: pr.draft, merge: pr.merge_commit_sha, ...subject };
    } catch (error) {
      return { kind: error.epicHold?.reason || 'aggregate_observation_unavailable' };
    }
  }

  function pendingAggregate(checkpoint, context) {
    const local = Object.values(checkpoint?.intents || {}).filter(effect => AGGREGATE_EFFECTS.includes(effect.operation?.action));
    if (!aggregateCapability() || !aggregateScoped) {
      if (local.some(effect => effect.status !== 'settled')) throw aggregateRefusal('aggregate_protected_dispatch_unavailable');
      return null;
    }
    const binding = controller.api.attachEpic(graphDir, context.binding, { publication: true });
    const target = seams.controller.bindEffectTarget({ worktree: info.root, branch: aggregateBranch });
    const shared = controller.api.pendingStagedEffects(binding, target, AGGREGATE_EFFECTS);
    const ids = new Set([...local.filter(effect => effect.status !== 'settled'), ...shared].map(effect => effect.intent_id));
    if (ids.size === 0) return null;
    if (ids.size !== 1) throw aggregateRefusal('aggregate_effect_history_conflicting');
    const [id] = ids;
    const { local: effect, claim } = controller.readEffect(id);
    const { action: operation, details } = effect?.operation || {};
    const create = operation === 'aggregate-create';
    const pr = create ? null : details?.pr;
    if (!AGGREGATE_EFFECTS.includes(operation) || !details || details.repo?.toLowerCase() !== info.repository
        || details.repository !== repository || details.common !== info.common || details.branch !== aggregateBranch
        || details.ref !== ref || details.base !== aggregateBase || details.baseRef !== baseRef
        || !OID.test(details.head || '') || !OID.test(details.baseOid || '')
        || (!create && (!Number.isSafeInteger(pr) || pr < 1))
        || effect.intent_id !== id || !Number.isSafeInteger(effect.epoch) || effect.epoch < 0 || effect.epoch > context.binding.epoch
        || effect.operation.head !== details.head || effect.operation.base !== aggregateBase
        || effect.operation.branch !== ref || effect.operation.canonical_branch !== ref
        || id !== aggregateIntent(operation, pr, details.head, details.baseOid)
        || (claim && (claim.intent_id !== id || claim.epoch !== effect.epoch || claim.lease_id !== effect.lease_id
          || claim.owner_id !== effect.owner_id || (claim.original_fingerprint || claim.fingerprint) !== effect.fingerprint
          || digest(claim.operation) !== digest(effect.operation)))
        || (!claim && effect.status !== 'prepared')) {
      throw aggregateRefusal('aggregate_effect_identity_unverified');
    }
    return { stage: 'remote_requested', action: actionFor(info, create ? 'aggregate_create' : 'aggregate_handoff', effect.epoch, {
      pr, head: details.head, base: details.baseOid, base_ref: aggregateBase, attempt: emptyLineage(id),
    }) };
  }

  async function dispatchAggregate(operation, action, context, worktree, aggregateReview) {
    if (!aggregateCapability() || operation === 'create' && seams.dispatcher.aggregateCreatePinsVersion !== 1) {
      throw aggregateRefusal('aggregate_protected_dispatch_unavailable', action);
    }
    const args = operation === 'create' ? ['create', aggregateBranch, aggregateBase, '--expected-head', action.head, '--expected-base', action.base]
      : operation === 'ready' ? ['ready', aggregateBranch, '--pr', String(action.pr), '--head', action.head] : ['reconcile'];
    args.push('--graph', graphDir, '--phase', String(info.scope.phase), '--binding', JSON.stringify(context.binding), '--repo', info.repository);
    try {
      return await seams.dispatcher.aggregatePr(args, { ...admissionOptions(info, context, worktree),
        ...(aggregateReview && { aggregateReview }) });
    } catch {
      throw aggregateRefusal(operation === 'reconcile' ? 'aggregate_reconciliation_unverified' : 'aggregate_request_disposition_unknown', action);
    }
  }

  const sameAggregateRefs = (observed, action) => observed.head === action.head && observed.base === action.base
    && observed.base_ref === action.base_ref;
  const sameAggregateSubject = (observed, action) => sameAggregateRefs(observed, action)
    && (action.pr === null || action.pr === observed.pr);

  function aggregateReadback(result, action, context) {
    const create = action.kind === 'aggregate_create';
    if (result?.state === 'pending') throw aggregateRefusal('aggregate_effect_pending', action);
    if (create && result?.state === 'no-diff' && result.pr === null && result.draft === null
        && result.head === action.head && result.base === action.base_ref) {
      const current = aggregateObservation(context);
      if (current.kind === 'absent' && sameAggregateSubject(current, action)) throw aggregateRefusal('aggregate_no_diff', action);
    }
    const live = aggregateObservation(context);
    if (result?.state !== (create ? 'open' : 'ready') || result.pr !== live.pr
        || result.head !== action.head || result.base !== action.base_ref || result.draft !== live.draft
        || (!create && result.draft !== false) || live.kind !== 'open' || !sameAggregateSubject(live, action)) {
      throw aggregateRefusal('aggregate_readback_unverified', action);
    }
    const { local, claim } = controller.readEffect(action.attempt.intent_id);
    const settlement = claim?.settlement?.evidence;
    const details = local?.operation?.details;
    if (local?.status !== 'settled' || claim?.status !== 'settled' || claim.settlement?.disposition !== 'applied'
        || !local.settlement || digest(local.settlement) !== digest(claim.settlement)
        || settlement?.pr !== live.pr || settlement.head !== action.head
        || (!create && settlement.draft !== false) || details?.head !== action.head || details.baseOid !== action.base
        || details.base !== action.base_ref || details.branch !== aggregateBranch || details.repository !== repository) {
      throw aggregateRefusal('aggregate_settlement_unverified', action);
    }
    return { pr: live.pr, draft: live.draft, head: live.head, base: live.base, base_ref: live.base_ref };
  }

  function aggregateWorktree(action, context) {
    const git = (cwd, args) => execFileSync('git', args, { cwd, env: workerEnvironment(), encoding: 'utf8',
      timeout: Math.max(1, context.deadline - Date.now()), maxBuffer: 1024 * 1024 }).trimEnd();
    const checkouts = git(info.root, ['worktree', 'list', '--porcelain', '-z']).split('\0\0')
      .map(row => row.split('\0')).filter(fields => fields.includes('branch ' + ref) && fields.includes('HEAD ' + action.head)
        && !fields.some(field => field.startsWith('prunable')));
    if (checkouts.length !== 1 || !checkouts[0][0].startsWith('worktree ')) throw aggregateRefusal('aggregate_worktree_unverified', action);
    const worktree = checkouts[0][0].slice('worktree '.length);
    if (worktree !== fs.realpathSync(worktree)
        || git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !== info.common
        || git(worktree, ['symbolic-ref', 'HEAD']) !== ref || git(worktree, ['rev-parse', 'HEAD']) !== action.head) {
      throw aggregateRefusal('aggregate_worktree_unverified', action);
    }
    return worktree;
  }

  function aggregateCi(action, live, context) {
    if (!OID.test(live.merge || '')) return null;
    const commit = readAggregate('git/commits/' + live.merge, context);
    if (commit?.sha !== live.merge || commit.parents?.length !== 2
        || commit.parents[0]?.sha !== action.base || commit.parents[1]?.sha !== action.head) return null;
    const checks = readAggregate(`commits/${live.merge}/check-runs?per_page=100`, context);
    const status = readAggregate(`commits/${live.merge}/status?per_page=100`, context);
    if (!Array.isArray(checks?.check_runs) || checks.total_count !== checks.check_runs.length
        || checks.check_runs.some(row => row?.head_sha !== live.merge || row.status !== 'completed'
          || !['success', 'neutral', 'skipped'].includes(row.conclusion))
        || status?.sha !== live.merge || !Array.isArray(status.statuses) || status.total_count !== status.statuses.length
        || (status.statuses.length && (status.state !== 'success' || status.statuses.some(row => row?.state !== 'success')))
        || (!status.statuses.length && !checks.check_runs.some(row => row.conclusion === 'success'))) return null;
    return 'ci:' + live.merge;
  }

  function integrationReview(worktree, binding, action) {
    const { artifacts } = seams;
    const pins = artifacts.authenticatedArchivePins(worktree, { role: 'integrator' });
    const pinnedJson = pin => readRegular(path.join(worktree, pin.path), 4 * 1024 * 1024, bytes => {
      if (bytes.length !== pin.bytes || digest(bytes) !== pin.sha256) throw aggregateRefusal('aggregate_integration_review_unverified', action);
      return JSON.parse(bytes);
    });
    const current = [];
    for (const pin of pins.filter(item => path.basename(item.path) === artifacts.MANIFEST_NAME)) {
      const manifest = pinnedJson(pin);
      if (!pin.dispatch_id || pin.dispatch_id !== manifest.dispatch_id || manifest.role !== 'integrator'
          || manifest.artifact_kind !== 'judgment' || manifest.worktree !== worktree
          || manifest.repository_identity !== info.common || manifest.phase !== binding.phase
          || manifest.head !== action.head || manifest.base_commit !== action.base
          || manifest.base?.replace(/^(?:refs\/remotes\/origin\/|origin\/)/, '') !== action.base_ref) continue;
      const subject = parseSubject('integrator', manifest.boundary_subject);
      const findingsPin = pins.find(item => item.path === manifest.files?.findings?.path
        && item.sha256 === manifest.files.findings.sha256 && item.bytes === manifest.files.findings.bytes
        && path.dirname(item.path) === path.dirname(pin.path));
      if (!findingsPin || subject?.phase !== binding.phase || subject.repository !== info.common
          || subject.tickets !== manifest.ticket_set_digest || manifest.envelope?.subject !== manifest.boundary_subject) return null;
      const { ticket_set: tickets } = pinnedJson(findingsPin);
      if (!Array.isArray(tickets) || digest(JSON.stringify(tickets)) !== subject.tickets) return null;
      if (tickets.length !== info.members.length || new Set(tickets.map(item => item.id)).size !== info.members.length
          || tickets.some(item => {
            const member = selectedView.state[item.id];
            return !info.members.includes(item.id) || member.status !== 'merged' || member.pr !== item.pr
              || (member.pr_branch || info.tickets[item.id].branch) !== item.branch || member.merged_into !== item.base;
          })) continue;
      const sealedAt = Date.parse(pin.sealed_at);
      current.push({ pin, envelope: manifest.envelope,
        sealedAt: Number.isFinite(sealedAt) && new Date(sealedAt).toISOString() === pin.sealed_at ? sealedAt : NaN });
    }
    if (current.length > 1 && (current.some(({ sealedAt }) => !Number.isFinite(sealedAt))
        || new Set(current.map(({ sealedAt }) => sealedAt)).size !== current.length)) return null;
    const latest = current.sort((a, b) => b.sealedAt - a.sealedAt)[0];
    if (latest?.envelope?.outcome !== 'passed' || latest.envelope.blocking_count !== 0) return null;
    return 'integration:' + latest.pin.sha256;
  }

  function reviewAggregate(action, live, context) {
    const { artifacts, phaseReview } = seams;
    if (!exact(artifacts, ['currentArchitectureVerdict', 'authenticatedArchivePins']) || !exact(phaseReview, ['status', 'evaluateGate', 'pdfReviewOwed'])) {
      throw aggregateRefusal('aggregate_review_boundary_unavailable', action);
    }
    const worktree = aggregateWorktree(action, context);
    const graph = readRegular(path.join(graphDir, 'tickets.json'), 8 * 1024 * 1024, JSON.parse);
    const repo = info.tickets[info.members[0]].repo || null;
    const binding = phaseBinding({ graph, state: selectedView.state, phase: info.scope.phase, repository: info.common,
      repo, branch: aggregateBranch, pr: action.pr, head: action.head, base: action.base });
    if (binding.rows.length !== info.members.length || binding.rows.some(({ id, row }) => digest(row) !== digest(info.tickets[id]))) {
      throw aggregateRefusal('aggregate_membership_changed', action);
    }
    const ci = aggregateCi(action, live, context);
    if (!ci) throw aggregateRefusal('aggregate_ci_unverified', action);
    const reviewed = phaseReview.status({ worktree, graphDir, phase: info.scope.phase, repo, pr: action.pr,
      live: { number: action.pr, state: 'OPEN', headRefName: aggregateBranch, headRefOid: action.head,
        baseRefName: action.base_ref, baseRefOid: action.base } }, { defaultBranch: aggregateBase });
    if (reviewed?.state !== 'current' || reviewed.subject !== binding.subject || !reviewed.artifact_ref
        || reviewed.verdict !== 'pass' || reviewed.blocking_count !== 0 || reviewed.review_completeness !== 'complete'
        || !phaseReview.evaluateGate(reviewed).ok) throw aggregateRefusal('aggregate_code_review_unverified', action);
    const integration = integrationReview(worktree, binding, action);
    if (!integration) throw aggregateRefusal('aggregate_integration_review_unverified', action);
    const architecture = artifacts.currentArchitectureVerdict({ worktreePath: worktree, graphDir, repo, pr: action.pr,
      headBranch: aggregateBranch, head: action.head, baseName: action.base_ref, baseCommit: action.base });
    if (architecture?.authenticated !== true || architecture.verdict !== 'conform' || architecture.subject !== binding.subject
        || architecture.pr !== action.pr || architecture.head !== action.head || architecture.base_commit !== action.base
        || !architecture.dispatch_id) throw aggregateRefusal('aggregate_architecture_review_unverified', action);
    const pdf = phaseReview.pdfReviewOwed({ worktree, repo: info.repository || null, pr: action.pr });
    if (!['not_applicable', 'done'].includes(pdf?.state)) throw aggregateRefusal('aggregate_pdf_review_owed', action);
    const confirmed = readPr(action, context);
    if (confirmed.state !== 'open' || confirmed.head.ref !== aggregateBranch || confirmed.draft !== live.draft
        || confirmed.merge_commit_sha !== live.merge || !sameAggregateRefs(aggregateSubject(context), action) || !ttl(context)) {
      throw aggregateRefusal('aggregate_subject_changed', action);
    }
    return { worktree, merge: live.merge, evidence: { ci_observation: ci, code_review: 'code-review:' + digest(reviewed.artifact_ref),
      integration_review: integration, architecture_review: 'architecture:' + digest(architecture.dispatch_id) } };
  }

  async function verifyAggregate(action, context, anchor) {
    if (!aggregateCapability()) throw aggregateRefusal('aggregate_protected_dispatch_unavailable', action);
    const mergeHandoff = action.kind === 'aggregate_merge_handoff';
    if (!context.intake || (mergeHandoff && !await context.authorizeNew()) || !ttl(context)) {
      throw aggregateRefusal('aggregate_intake_unavailable', action);
    }
    if (pendingAggregate(owner().checkpoint, context)) throw aggregateRefusal('aggregate_effect_pending', action);
    if (!info.members.every(id => selectedView.state[id]?.status === 'merged')) throw aggregateRefusal('aggregate_membership_unsettled', action);
    const observed = aggregateObservation(context);
    const create = action.kind === 'aggregate_create';
    if (!sameAggregateSubject(observed, action) || observed.kind !== (create ? 'absent' : 'open')
        || (!create && observed.draft === mergeHandoff)
        || (!mergeHandoff && action.attempt?.intent_id !== aggregateIntent(create ? 'aggregate-create' : 'aggregate-ready',
          action.pr, action.head, action.base))) {
      const disposition = ['open', 'absent', 'merged'].includes(observed.kind) ? 'aggregate_subject_changed' : observed.kind;
      throw aggregateRefusal(disposition, action);
    }
    const evidence = { owner: anchor, current_target: 'aggregate:' + digest({ repository, ref, action }) };
    const reviewed = create ? { evidence: { aggregate_absence: evidence.current_target, creation_fence: evidence.current_target } }
      : reviewAggregate(action, observed, context);
    if (publicationView(context)?.anchor !== anchor || !ttl(context)) throw aggregateRefusal('aggregate_publication_changed', action);
    return { worktree: reviewed.worktree, merge: reviewed.merge, check: { kind: 'ready', evidence: {
      ...evidence, ...reviewed.evidence, ...(!create && { handoff_fence: evidence.current_target }),
    } } };
  }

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
    if (!info.members.includes(ticket) || !row?.pr || !OID.test(head || '') || !OID.test(base || '') || !row.pr_base
        || row.pr_binding?.repo?.toLowerCase() !== info.repository || !row.pr_binding.branch) return null;
    return actionFor(info, kind, binding.epoch, { ticket, pr: row.pr, head, base, base_ref: row.pr_base,
      runtime: ['repair', 'finalize'].includes(kind) ? 'codex' : null, attempt });
  }

  function pendingWork(view, context) {
    const checkpoint = owner().checkpoint;
    const current = checkpoint?.recovery?.admission?.attempts || {};
    const release = checkpoint?.recovery?.pre_dispatch_release;
    if (release) {
      const entry = releaseEntry(current[release.attempt], release);
      const original = claimRelease(entry);
      if (original?.action.attempt.attempt_id === release.attempt && original.claim_sha256 === release.claim_sha256) {
        return original;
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
        if (!seams.publish) return { hold: hold('publication_reconciliation', 'publication_reconciliation_unavailable',
          'qualify_bound_publish_reconcile', { attempt: effect.intent_id }) };
        let source;
        try {
          if (entry?.ticket === details.ticket) source = publishDispatch(entry, effect.intent_id, context);
        } catch {
          source = null;
        }
        const action = source && actionFor(info, 'publish', effect.epoch, {
          ticket: details.ticket, runtime: 'codex', head: details.initial_head, base: details.base_oid,
          base_ref: details.base, attempt: source.lineage,
        });
        if (!action || !matchesPublicationIntent(effect, action, entry, source.artifact)) {
          return { hold: hold('publication_reconciliation', 'original_publication_subject_unverified',
            'verify_retained_publication_intent', { attempt: effect.intent_id }) };
        }
        return { stage: 'remote_requested', action };
      }
    }
    for (const [id, entry] of Object.entries(current)) {
      if (['settled', 'invalid'].includes(entry.status) || !info.members.includes(entry.ticket)) continue;
      const releasable = id === entry.attempt && claimRelease(entry);
      if (releasable) return releasable;
      const dispatch = entry.dispatch_id;
      const native = entry.native_dispatch;
      const unspawned = entry.dispatched === 'linked' && native?.spawn_started !== true;
      const lineage = { ...emptyLineage(entry.attempt, DISPATCH.test(dispatch || '') ? dispatch : null),
        run_id: unspawned ? null : native?.run_id || null, native_dispatch_id: unspawned ? null : native?.dispatch_id || null,
        receipt_id: null, process_group: entry.detached_pid ? String(entry.detached_pid) : null };
      const member = entry.member || entry.members?.find(item => item.ticket === entry.ticket);
      const currentPr = member && view.state[entry.ticket];
      const finalization = member?.duty === 'finalize' || (member?.duty === 'fix' && currentPr && currentPr.pr === member.pr
        && currentPr.head_sha === member.head_oid && currentPr.pr_base_sha === member.base_oid
        && currentPr.pr_base === member.base && guardDuty(view, entry.ticket) === 'base-merge');
      const action = entry.kind === 'successor' ? actionFor(info, 'launch_successor', entry.epoch, {
        ticket: entry.ticket, head: entry.head || entry.base?.oid, base: entry.base?.oid, base_ref: entry.base?.base,
        runtime: 'codex', attempt: lineage,
      }) : member && actionFor(info, finalization ? 'finalize' : 'repair', entry.epoch, { ticket: entry.ticket, pr: member.pr,
        head: member.head_oid, base: member.base_oid, base_ref: member.base, runtime: 'codex', attempt: lineage });
      if (action?.base_ref && OID.test(action.head || '') && OID.test(action.base || '') && lineage.dispatch_id) {
        if (unspawned && lineage.process_group) return { stage: 'native_no_spawn', claim_sha256: digest(entry), action };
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

  function releaseEntry(entry, release) {
    return release && entry?.status === 'settled' ? { ...entry, status: release.status ?? 'prepared' } : entry;
  }

  function claimRelease(entry) {
    const outer = entry?.status === 'prepared' && entry.dispatched === 'linked'
      && DISPATCH.test(entry.dispatch_id || '') && Number.isSafeInteger(entry.detached_pid) && entry.detached_pid > 1;
    if (!releaseCandidate(entry, outer)) return null;
    const attempt = emptyLineage(entry.attempt, outer ? entry.dispatch_id : null);
    if (outer) attempt.process_group = String(entry.detached_pid);
    return { stage: outer ? 'outer_no_spawn' : 'pre_dispatch', claim_sha256: digest(entry),
      action: actionFor(info, 'launch_successor', entry.epoch, { ticket: entry.ticket, head: entry.head ?? (entry.status === 'claimed' ? entry.base?.oid : null) ?? null,
        base: entry.base?.oid ?? null, base_ref: entry.base?.base ?? null, runtime: 'codex', attempt }) };
  }

  function releaseCandidate(entry, outer) {
    const repository = 'github:' + info.repository;
    const row = info.tickets[entry?.ticket];
    if (entry?.kind !== 'successor' || !ATTEMPT.test(entry.attempt) || !entry.attempt.startsWith('successor-')
        || !row || !info.members.includes(entry.ticket) || entry.repository !== repository
        || !SHA.test(entry.digest || '') || !SHA.test(entry.plan || '') || !SHA.test(entry.policy || '')
        || (!outer && [entry.dispatch_id, entry.dispatched, entry.dispatcher_pid, entry.detached_pid].some(value => value != null))
        || entry.native_dispatch != null || entry.reserving) return false;
    if (entry.status === 'pending') {
      return (entry.runtime == null || entry.runtime === 'codex') && entry.fingerprint == null && entry.base == null
        && entry.head == null && entry.worktree == null && entry.checkout == null;
    }
    return ['claimed', 'setup', 'prepared'].includes(entry.status) && entry.runtime === 'codex' && SHA.test(entry.fingerprint || '')
      && entry.checkout?.common === info.common && entry.checkout.repository === repository
      && typeof row.branch === 'string' && row.branch.length > 0
      && entry.branch === (row.branch.startsWith('refs/heads/') ? row.branch : 'refs/heads/' + row.branch)
      && path.isAbsolute(entry.worktree || '') && (entry.status === 'claimed' ? entry.head == null : OID.test(entry.head || ''))
      && OID.test(entry.base?.oid || '')
      && typeof entry.base.base === 'string' && entry.base.base.length > 0
      && entry.base.ref === 'refs/remotes/origin/' + entry.base.base;
  }

  function matchesPreparedEffect(entry, effect, binding, lease, retained) {
    const { claim, local } = effect;
    const op = claim?.operation;
    const details = op?.details;
    return claim?.status === 'linked' && digest(claim) === digest(local ?? null)
      && claim.intent_id === entry.attempt && claim.fingerprint === entry.fingerprint && claim.epoch === entry.epoch
      && claim.identity?.repository === binding.repository && claim.identity.graph_dir === graphDir
      && claim.identity.phase === binding.phase
      && (entry.epoch === binding.epoch ? claim.lease_id === binding.lease_id && claim.owner_id === lease.owner_id
        : (entry.epoch === lease.reconciliation?.epoch && claim.lease_id === lease.reconciliation.lease_id)
          || retained?.reservation_sha256 === digest(claim))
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

  function outerExit(entry, options) {
    const quiescent = pid => Number.isSafeInteger(pid) && pid > 1 && [pid, -pid].every(target => {
      try { process.kill(target, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; }
    });
    let observedPid, outer;
    try {
      outer = seams.dispatcher?.statusOnce?.(entry.dispatch_id, { ...options, pidLive(pid) {
        observedPid = pid;
        return pid !== entry.detached_pid || !quiescent(pid);
      } });
    } catch { return false; }
    return observedPid === entry.detached_pid && outer?.status === 'exited-failed' && outer.dispatch_id === entry.dispatch_id
      && outer.ticket === entry.ticket && outer.role === 'executor' && outer.runtime === entry.runtime
      && outer.run_id == null && outer.boundary_dispatch_id == null && outer.result == null
      && (entry.dispatcher_pid == null || quiescent(entry.dispatcher_pid));
  }

  async function reconcileClaimRelease(outstanding, context) {
    const original = outstanding.action;
    const claim = original.attempt.attempt_id;
    const fields = { action: original, attempt: claim };
    const next = 'verify_original_claim_and_capacity_release';
    const outer = outstanding.stage === 'outer_no_spawn';
    const uncertain = () => refusal('pre_dispatch_recovery',
      outer ? 'outer_dispatch_disposition_unverified' : 'pre_dispatch_disposition_unverified', next, fields);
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
    const originalClaim = claimRelease(entry);
    const actualDigest = originalClaim?.claim_sha256;
    if (binding.repository !== info.common || binding.graph_dir !== graphDir || binding.phase !== info.scope.phase
        || held.mode !== 'active' || lease?.pid !== process.pid || lease.epoch !== binding.epoch
        || lease.lease_id !== binding.lease_id || lease.expires_at <= Date.now() || !ttl(context)
        || digest(originalClaim ?? null) !== digest(outstanding)
        || (entry.epoch !== binding.epoch && entry.epoch !== lease.reconciliation?.epoch
          && !(retained && lease.reconciliation?.epoch === binding.epoch - 1))) throw uncertain();

    const before = controller.readEffect(claim);
    const options = admissionOptions(info, context);
    if (outer && !outerExit(entry, options)) throw uncertain();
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
      } else if (!matchesPreparedEffect(entry, before, binding, lease, retained)) throw uncertain();
      release = { attempt: claim, claim_sha256: actualDigest, capacity_sha256: capacityDigest,
        reservation_sha256: persisted.status === 'settled' ? retained.reservation_sha256 : digest(before.local),
        ...(entry.status !== 'prepared' && { status: entry.status }) };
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
              || digest(current.shared ?? null) !== digest(before.claim ?? null)
              || (outer && !outerExit(entry, options))) throw uncertain();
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

  async function reconcileUnspawned(outstanding, context) {
    const original = outstanding.action;
    const claim = original.attempt.attempt_id;
    const fields = { action: original, attempt: claim };
    const next = 'verify_canonical_linked_receipt_group_and_handback';
    const uncertain = () => refusal('linked_receipt', 'linked_native_disposition_unverified', next, fields);
    if (!exact(seams.boundary, ['reconcileEpicNative'])) throw refusal('linked_receipt', 'linked_receipt_unavailable', next, fields);
    const entry = attempts()[claim];
    if (digest(entry ?? null) !== outstanding.claim_sha256 || entry.ticket !== original.ticket || entry.dispatched !== 'linked'
        || entry.native_dispatch?.spawn_started === true || entry.dispatch_id !== original.attempt.dispatch_id
        || String(entry.detached_pid) !== original.attempt.process_group) throw uncertain();
    const before = controller.readEffect(claim);
    try { await seams.boundary.reconcileEpicNative({ graphDir, attempt: claim }, admissionOptions(info, context)); }
    catch { throw uncertain(); }
    const settled = attempts()[claim];
    const after = controller.readEffect(claim);
    if (settled?.status !== 'settled' || digest({ ...settled, status: entry.status }) !== outstanding.claim_sha256
        || (before.local || before.claim ? after.local?.status !== 'settled' || after.claim?.status !== 'settled'
          || after.claim.settlement?.disposition !== 'not_applied' || digest(after.local) !== digest(after.claim)
          : after.local || after.claim)) throw uncertain();
    const result = recoveryProof(outstanding, 'native:' + outstanding.claim_sha256, undefined, {}, 'not_applied');
    result.claim_sha256 = outstanding.claim_sha256;
    result.evidence.claim_released = result.evidence.disposition;
    return result;
  }

  function publishDispatch(entry, intentId, context) {
    if (entry?.kind !== 'successor' || !info.members.includes(entry.ticket) || entry.status !== 'settled'
        || !ATTEMPT.test(entry.attempt) || !DISPATCH.test(entry.dispatch_id) || entry.dispatched !== 'linked'
        || !SHA.test(entry.fingerprint || '')
        || !Number.isSafeInteger(entry.detached_pid) || entry.detached_pid <= 0) return null;
    const native = entry.native_dispatch;
    if (!native?.dispatch_id || native.spawn_started !== true || native.quiescent !== true
        || !path.isAbsolute(native.receipt_store || '') || !SHA.test(native.receipt_digest || '')
        || Object.values(native.mutations || {}).some(step => step.state !== 'observed')) return null;
    const effect = controller.readEffect(entry.attempt);
    const settled = effect?.claim;
    const { digest: durableDigest } = seams.store;
    if (settled?.status !== 'settled' || settled.intent_id !== entry.attempt || settled.epoch !== entry.epoch
        || settled.identity?.repository !== context.binding.repository || settled.identity.graph_dir !== graphDir
        || settled.identity.phase !== info.scope.phase || settled.fingerprint !== entry.fingerprint
        || settled.settlement?.disposition !== 'applied' || settled.settlement.evidence?.receipt_digest !== native.receipt_digest
        || durableDigest(settled) !== durableDigest(effect.local ?? null)) return null;
    const recorder = seams.boundary.createDurableRecorder(native.receipt_store);
    const record = recorder.getVerifiedRecord(native.dispatch_id);
    const link = record?.epic;
    if (record?.dispatch_id !== native.dispatch_id || record.receipt?.dispatch_id !== native.dispatch_id
        || record.receipt.role !== 'executor' || record.receipt.runtime !== 'codex' || record.receipt.compliance !== 'verified'
        || !link || durableDigest(link) !== durableDigest(recorder.getReservation(native.dispatch_id)?.epic ?? null)
        || durableDigest(record) !== native.receipt_digest || link.attempt !== entry.attempt || link.epoch !== entry.epoch
        || link.graph_dir !== graphDir || link.ticket !== entry.ticket || link.runtime !== 'codex' || link.role !== 'executor'
        || link.dispatch_id !== native.dispatch_id || link.controller_dispatch_id !== entry.dispatch_id
        || link.capacity_id !== entry.attempt || link.fingerprint !== entry.fingerprint) return null;
    const outer = seams.dispatcher.statusOnce(entry.dispatch_id, admissionOptions(info, context));
    const results = Array.isArray(outer?.result) ? outer.result.filter(row => (row?.id || row?.ticket) === entry.ticket) : [outer?.result];
    const [result] = results;
    const artifact = result?.artifact;
    if (outer?.status !== 'exited-ok' || outer.dispatch_id !== entry.dispatch_id || outer.ticket !== entry.ticket
        || outer.runtime !== 'codex' || outer.role !== 'executor' || !outer.run_id || outer.boundary_store !== native.receipt_store
        || results.length !== 1 || result?.status !== 'committed' || !artifact?.artifact_ref || !SHA.test(artifact.artifact_digest || '')
        || durableDigest(artifact) !== native.result_digest
        || (result?.boundary_dispatch_id || result?.dispatch_id || result?.receipt?.dispatch_id || outer.boundary_dispatch_id) !== native.dispatch_id) return null;
    return { recorder, artifact, lineage: {
      ...emptyLineage(intentId, entry.dispatch_id), attempt_id: entry.attempt, run_id: outer.run_id,
      native_dispatch_id: native.dispatch_id, receipt_id: native.receipt_digest, process_group: String(entry.detached_pid),
    } };
  }

  function publicationCandidate(ticket, context) {
    const sources = [];
    const retiredIds = retired();
    for (const candidate of Object.values(attempts())) {
      if (candidate.kind !== 'successor' || candidate.ticket !== ticket || candidate.dispatched !== 'linked'
          || Object.hasOwn(retiredIds, candidate.attempt)) continue;
      let committed;
      try { committed = publishDispatch(candidate, 'publish-' + candidate.attempt, context); }
      catch { committed = null; }
      if (committed) sources.push({ entry: candidate, source: committed });
    }
    const epoch = sources.reduce((max, { entry: committed }) => Math.max(max, committed.epoch), -1);
    const latest = sources.filter(({ entry: committed }) => committed.epoch === epoch);
    const [{ entry, source } = {}] = latest;
    const row = selectedView.state[ticket];
    const declared = info.tickets[ticket];
    const fail = () => refusal('scoped_publication', 'publication_artifact_unverified',
      'verify_bound_executor_artifact_and_receipt', { ticket, attempt: entry?.attempt });
    const repository = 'github:' + info.repository;
    const branch = row?.branch;
    if (latest.length !== 1 || !Number.isSafeInteger(epoch) || epoch < 0 || epoch > context.binding.epoch
        || !['pending', 'branched'].includes(row?.status) || row.pr || row.pr_binding || !branch || branch !== declared.branch
        || entry.branch !== 'refs/heads/' + branch || entry.repository !== repository
        || entry.checkout?.common !== info.common || entry.checkout.repository !== repository
        || !path.isAbsolute(entry.worktree || '') || !OID.test(entry.base?.oid || '')
        || entry.base.base !== row.base || entry.base.oid !== row.base_oid
        || entry.base.ref !== 'refs/remotes/origin/' + row.base || !row.base) throw fail();
    const plan = declared.plan || declared.file;
    const planPath = plan && path.resolve(info.root, plan);
    let lineage, validated;
    try {
      if (!planPath || !inside(info.root, planPath) || fs.realpathSync(planPath) !== planPath
          || digest(readRegular(planPath, 8 * 1024 * 1024)) !== entry.plan) throw fail();
      const { artifact } = source;
      const cwd = fs.realpathSync(entry.worktree);
      const git = args => publisherStep('git', args, cwd, context).trimEnd();
      const [top, common, head] = git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', 'HEAD^{commit}']).split('\n');
      if (cwd !== entry.worktree || top !== cwd || fs.realpathSync(common) !== info.common
          || git(['symbolic-ref', 'HEAD']) !== entry.branch || !OID.test(head || '')) throw fail();
      const inputs = { role: 'executor', ticket, worktreePath: cwd, planPath,
        recorder: source.recorder, dispatchId: source.lineage.native_dispatch_id,
        artifactPath: artifact.artifact_ref, artifactDigest: artifact.artifact_digest, expectedBaseCommit: entry.base.oid };
      validated = seams.artifacts.validate({ ...inputs, base: entry.base.base });
      if (validated?.head !== head || validated.manifest?.base_commit !== entry.base.oid
          || ![entry.base.ref, 'origin/' + entry.base.base].includes(validated.base)
          || validated.envelope?.blocking_count !== 0 || validated.artifact_digest !== artifact.artifact_digest
          || validated.artifact_ref !== path.resolve(cwd, artifact.artifact_ref)) throw fail();
      lineage = source.lineage;
    } catch { throw fail(); }
    let target;
    try { target = remote(info, 'branches/' + encodeURIComponent(entry.base.base), context.deadline); }
    catch {
      throw refusal('scoped_publication', 'publication_base_unverified', 'verify_live_publication_base', { ticket, attempt: entry.attempt });
    }
    if (target?.name !== entry.base.base || target.commit?.sha !== entry.base.oid) {
      throw refusal('scoped_publication', 'publication_base_moved', 'refresh_exact_publication_base', { ticket, attempt: entry.attempt });
    }
    const action = actionFor(info, 'publish', context.binding.epoch, { ticket, runtime: 'codex',
      head: validated.head, base: entry.base.oid, base_ref: entry.base.base, attempt: lineage });
    if (entry.epoch !== context.binding.epoch && seams.dispatcher.priorEpochPublicationVersion !== 1) {
      throw refusal('recovered_publication', 'prior_epoch_publication_adoption_unavailable',
        'qualify_prior_epoch_publication_adoption', { action, original_epoch: entry.epoch });
    }
    if (declared.primary_parent && entry.base.base === declared.epic) requireUnchangedHandoff(entry, action, context);
    return { entry, action, artifact: validated };
  }

  function remoteTip(name, context) {
    try {
      const branch = remote(info, 'branches/' + encodeURIComponent(name), context.deadline);
      return branch?.name === name && OID.test(branch.commit?.sha || '') ? branch.commit.sha : undefined;
    } catch (error) {
      return /\bHTTP 404\b/.test(String(error.stderr || '') + ' ' + error.message) ? null : undefined;
    }
  }

  function cleanHead(worktree, branch, context) {
    const git = args => publisherStep('git', args, worktree, context).trimEnd();
    try {
      if (fs.realpathSync(worktree) !== worktree) return null;
      const [top, common, head] = git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', 'HEAD^{commit}']).split('\n');
      if (top !== worktree || fs.realpathSync(common) !== info.common || git(['symbolic-ref', 'HEAD']) !== branch
          || !OID.test(head || '')) return null;
      const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0').filter(Boolean);
      return status.every(row => row.startsWith('?? ') && isScratch(row.slice(3))) ? head : null;
    } catch { return null; }
  }

  function retireStale(ticket, context) {
    const row = selectedView.state[ticket];
    const declared = info.tickets[ticket];
    const committed = Object.values(attempts()).filter(item => committedSuccessor(item, ticket) && !Object.hasOwn(retired(), item.attempt));
    const epoch = Math.max(-1, ...committed.map(item => item.epoch));
    const latest = committed.filter(item => item.epoch === epoch);
    const [entry] = latest;
    if (latest.length !== 1 || !Number.isSafeInteger(epoch) || epoch < 0 || epoch > context.binding.epoch
        || row?.status !== 'pending' || row.pr || row.pr_binding || row.branch !== declared.branch
        || !row.base || !OID.test(row.base_oid || '') || entry.branch !== 'refs/heads/' + declared.branch
        || entry.repository !== 'github:' + info.repository || entry.checkout?.common !== info.common
        || !path.isAbsolute(entry.worktree || '') || !OID.test(entry.base?.oid || '') || !entry.base.base) return null;
    const publication = controller.readEffect('publish-' + entry.attempt);
    if (publication?.local || publication?.claim || row.base === entry.base.base && row.base_oid === entry.base.oid) return null;
    const live = remoteTip(row.base, context);
    const moved = row.base !== entry.base.base || (row.base_oid !== entry.base.oid && live !== entry.base.oid);
    // @invariant: Only a branch absent from origin is re-cut; a pushed stale branch would need a force-push.
    if (!live || !moved || remoteTip(declared.branch, context) !== null) return null;
    const refused = hold('scoped_publication', 'stale_attempt_retirement_refused', 'inspect_stale_member_checkout',
      { ticket, attempt: entry.attempt });
    const head = cleanHead(entry.worktree, entry.branch, context);
    if (!head || !movable(entry.worktree, context)) return refused;
    const archive = 'archive/' + ticket + '-stale-' + head.slice(0, 12);
    let archived;
    try { archived = publisherStep('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/' + archive + '^{commit}'], entry.worktree, context).trimEnd(); }
    catch (error) { archived = error.status === 1 ? null : undefined; }
    if (archived !== null || fs.existsSync(path.join(path.dirname(entry.worktree), ticket + '.stale-' + head.slice(0, 12)))) {
      return refused;
    }
    const record = { ticket, branch: entry.branch, worktree: entry.worktree, head, archive, epoch: context.binding.epoch,
      sealed_base: { base: entry.base.base, oid: entry.base.oid }, live_base: { base: row.base, oid: row.base_oid } };
    controller.update(context.binding, checkpoint => {
      if (digest(checkpoint.recovery?.admission?.attempts?.[entry.attempt] ?? null) !== digest(entry)) {
        throw refusal('scoped_publication', 'stale_attempt_changed', 'refresh_stale_member', { ticket, attempt: entry.attempt });
      }
      checkpoint.recovery.retired_attempts ??= {};
      checkpoint.recovery.retired_attempts[entry.attempt] ??= record;
    });
    return null;
  }

  function movable(worktree, context) {
    const git = args => publisherStep('git', args, worktree, context);
    try {
      if (git(['submodule', 'status', '--recursive']).split('\n').some(row => row && !row.startsWith('-'))) return false;
      const listed = publisherStep('git', ['worktree', 'list', '--porcelain'], info.root, context).split('\n\n');
      return !listed.some(block => block.split('\n')[0] === 'worktree ' + worktree && /^locked/m.test(block));
    } catch { return false; }
  }

  function retiredCheckoutHeld(ticket, context) {
    const held = () => hold('scoped_publication', 'stale_attempt_retirement_refused', 'inspect_stale_member_checkout', { ticket });
    const git = args => publisherStep('git', args, info.root, context).trimEnd();
    const ref = name => { try { return git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + name + '^{commit}']); } catch (error) { if (error.status === 1) return null; throw error; } };
    const followed = record => Object.values(attempts()).some(entry => entry.ticket === ticket && entry.status !== 'pending'
      && entry.base?.oid === record.live_base?.oid && entry.epoch >= record.epoch && !Object.hasOwn(retired(), entry.attempt));
    for (const [key, record] of Object.entries(retired())) {
      if (record.ticket !== ticket || followed(record) || (attempts()[key]?.ticket ?? ticket) !== ticket) continue;
      // @invariant: Hold what the guarded create would refuse; a refusal after the reservation wedges the epic.
      const branch = record.branch.replace(/^refs\/heads\//, '');
      const tip = ref(branch), archived = ref(record.archive);
      const present = fs.existsSync(record.worktree);
      if (archived !== null) {
        if (tip === record.head || (tip === null && present)) return held();
        continue;
      }
      const archiveDir = path.join(path.dirname(record.worktree), ticket + '.stale-' + record.head.slice(0, 12));
      if (present) {
        if (fs.existsSync(archiveDir) || cleanHead(record.worktree, record.branch, context) !== record.head
            || !movable(record.worktree, context)) return held();
      } else if ((tip !== null && tip !== record.head)
          || git(['worktree', 'list', '--porcelain']).split('\n').includes('worktree ' + record.worktree)) return held();
    }
    return null;
  }

  function publisherStep(file, args, cwd, context) {
    if (!ttl(context)) throw refusal('scoped_publication', 'publication_deadline_expired', 'verify_retained_publication_intent');
    return execFileSync(file, args, { cwd, env: { ...admissionOptions(info, context, cwd).env,
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024, timeout: Math.max(1, Math.min(15_000, context.deadline - Date.now())) });
  }

  function requireUnchangedHandoff(entry, action, context) {
    try { publisherStep('git', ['merge-base', '--is-ancestor', entry.base.oid, action.head], entry.worktree, context); }
    catch {
      throw refusal('scoped_publication', 'publication_parent_transition_fence_unavailable',
        'qualify_exact_head_publication_with_parent_handoff', { action });
    }
  }

  function matchesPublicationIntent(effect, action, entry, artifact) {
    const { ticket, attempt, head, base, base_ref } = action;
    const op = effect?.operation;
    const details = op?.details;
    return effect?.intent_id === attempt.intent_id && effect.identity?.repository === info.common
      && effect.identity.graph_dir === graphDir && effect.identity.phase === info.scope.phase && effect.epoch === action.epoch
      && op?.action === 'ticket-publish' && op.head === head && op.base === base && op.branch === entry.branch
      && details?.ticket === ticket && details.attempt === attempt.attempt_id && details.initial_head === head
      && details.base_oid === base && details.base === base_ref && details.graph_dir === graphDir
      && details.common === info.common && details.repo?.toLowerCase() === info.repository
      && details.initial_ref === entry.branch && details.owner_epoch === effect.epoch
      && details.worktree === entry.worktree && details.dispatch_id === attempt.native_dispatch_id
      && details.boundary_store === entry.native_dispatch.receipt_store
      && details.artifact === path.resolve(entry.worktree, artifact.artifact_ref) && details.artifact_digest === artifact.artifact_digest;
  }

  function publicationReadback(action, entry, artifact, context) {
    const { claim, local } = controller.readEffect(action.attempt.intent_id);
    if (claim?.status !== 'settled' || local?.status !== 'settled'
        || claim.epoch !== local.epoch || claim.lease_id !== local.lease_id || claim.owner_id !== local.owner_id
        || !SHA.test(local.fingerprint || '') || ![claim.fingerprint, claim.original_fingerprint].includes(local.fingerprint)
        || digest(claim.settlement ?? null) !== digest(local.settlement ?? null) || claim.settlement?.disposition !== 'applied'
        || [claim, local].some(effect => !matchesPublicationIntent(effect, action, entry, artifact))) return null;
    const { pr, head, ledger } = claim.progress || {};
    const evidence = claim.settlement.evidence;
    if (!Number.isSafeInteger(pr) || pr <= 0 || head !== action.head || ledger !== true
        || evidence?.pr !== pr || evidence.head !== head || evidence.ledger !== true) return null;
    const live = readPr({ ...action, pr }, context);
    if (live.state !== 'open' || live.head.ref !== info.tickets[action.ticket].branch) return null;
    return { claim, result: { pr, head, base: action.base, base_ref: action.base_ref } };
  }

  function recoveryProof(outstanding, evidence, lineage = outstanding.action.attempt, result = {}, kind = 'applied') {
    return { kind, lineage, result, prior_owner_quiescent: true, local_effects_quiescent: true,
      evidence: { owner_quiescence: evidence, local_quiescence: evidence, disposition: evidence } };
  }

  async function reconcile(outstanding, context) {
    const original = outstanding.action;
    if (['pre_dispatch', 'outer_no_spawn'].includes(outstanding.stage)) return reconcileClaimRelease(outstanding, context);
    if (outstanding.stage === 'native_no_spawn') return reconcileUnspawned(outstanding, context);
    if (['aggregate_create', 'aggregate_handoff'].includes(original.kind)) {
      const current = pendingAggregate(owner().checkpoint, context);
      if (digest(current) !== digest(outstanding) || !sameAggregateRefs(aggregateSubject(context), original)) {
        throw aggregateRefusal('aggregate_effect_subject_changed', original);
      }
      const result = await dispatchAggregate('reconcile', original, context);
      const observed = aggregateReadback(result, original, context);
      const evidence = 'aggregate:' + digest({ intent: original.attempt.intent_id, observed });
      const verified = recoveryProof(outstanding, evidence, undefined, observed);
      verified.evidence[original.kind === 'aggregate_create' ? 'draft_readback' : 'handoff_readback'] = evidence;
      return verified;
    }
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
      const entry = attempts()[claim];
      const source = publishDispatch(entry, original.attempt.intent_id, context);
      if (!source || digest(source.lineage) !== digest(original.attempt)) throw refusal('publication_reconciliation',
        'original_publication_subject_unverified', 'verify_retained_publication_intent', { action: original });
      await dispatchCommand(seams, ['publish-reconcile', original.ticket, '--claim', claim, '--graph-dir', graphDir],
        admissionOptions(info, context));
      const observed = publicationReadback(original, entry, source.artifact, context);
      if (!observed) throw refusal('publication_reconciliation', 'publication_readback_unverified',
        'verify_exact_published_pr_and_review_handback', { action: original });
      const verified = recoveryProof(outstanding, 'publication:' + digest(observed.claim), undefined, observed.result);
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
    try {
      const pending = pendingAggregate(owner().checkpoint, context);
      if (pending) return { ...base, unresolved: [pending] };
    } catch (error) {
      return { ...base, hold: error.epicHold || aggregateRefusal('aggregate_effect_inventory_unavailable').epicHold };
    }
    const pending = pendingWork(view, context);
    if (pending) return pending.hold ? { ...base, hold: pending.hold } : { ...base, unresolved: [pending] };
    if (context.intake === false) return base;
    const unpublished = id => unpublishedSuccessor(attempts(), id, view.state[id], owner());
    let skippedPublication;
    if (seams.publish && seams.admission?.retiredAttemptVersion === 1) {
      for (const id of info.members.filter(unpublished)) {
        let outcome;
        try { outcome = retireStale(id, context); }
        catch (error) {
          if (!error.epicHold) throw error;
          outcome = error.epicHold;
        }
        skippedPublication ??= outcome;
      }
    }
    const trackerStatuses = grant.config.delivery_pipeline?.jira_todo_statuses ?? grant.config.pipeline?.jira_todo_statuses;
    const scoped = exact(seams.admission, ['scopedFront'])
      ? await seams.admission.scopedFront({ graphDir }, admissionOptions(info, context)) : null;
    const eligible = [], waits = [];
    const first = (bucket) => (view.front.actionable[bucket] || []).find(id => info.members.includes(id));
    const publishable = [...new Set([...(view.front.actionable.publish || []).filter(id => info.members.includes(id)),
      ...info.members.filter(unpublished)])];
    if (publishable.length && !seams.publish) {
      return { ...base, hold: hold('scoped_publication', 'scoped_publication_unavailable', 'qualify_bound_publish_and_journal') };
    }
    for (const ticket of publishable) {
      // @invariant: One member's unverifiable publication (e.g. a moved claim base) must not stall the other members.
      try {
        const { action } = publicationCandidate(ticket, context);
        return { ...base, eligible: [{ kind: 'action', action }] };
      } catch (error) {
        if (!error.epicHold) throw error;
        skippedPublication ??= error.epicHold;
      }
    }
    for (const bucket of ['fix', 'finalize', 'merge']) {
      const ticket = first(bucket);
      if (!ticket) continue;
      if (!seams.guard) return { ...base, hold: hold('step4_guard_consumer', 'step4_guard_consumer_unavailable', 'qualify_protected_step4_native_guard_consumer') };
      const duty = guardDuty(view, ticket);
      const kind = duty === 'base-merge' ? 'finalize' : duty;
      const action = exactPrAction(kind, ticket, view, binding, emptyLineage('guard-' + randomUUID(),
        kind === 'repair' ? 'dd-' + randomUUID() : null));
      if (!action) return { ...base, hold: hold('remote', 'exact_pr_subject_unverified', 'verify_live_repository_pr_head_and_base') };
      return { ...base, eligible: [{ kind: 'action', action }] };
    }
    if (scoped?.tracker_candidates?.length || (seams.front?.trackerPolicyEnabled?.(trackerStatuses) && !seams.tracker && first('execute'))) {
      return { ...base, hold: hold('tracker_eligibility', 'tracker_provider_unavailable', 'verify_authenticated_noninteractive_issue_read') };
    }
    const ticket = scoped?.candidates?.find(id => {
      if (!info.members.includes(id)) return false;
      const held = retiredCheckoutHeld(id, context);
      skippedPublication ??= held;
      return !held;
    });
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
    if (!eligible.length && !waits.length && grant.branch && info.members.every(id => view.state[id]?.status === 'merged')) {
      if (!aggregateScoped) return { ...base, hold: aggregateRefusal('aggregate_scope_unverified').epicHold };
      if (!aggregateCapability()) return { ...base, hold: aggregateRefusal('aggregate_protected_dispatch_unavailable').epicHold };
      const observed = aggregateObservation(context);
      const { head, base: oid, base_ref, pr = null } = observed;
      const subject = { head, base: oid, base_ref, pr };
      if (observed.kind === 'merged') return { ...base, settled: anchor, integration: {
        kind: 'check_landing', action: actionFor(info, 'integration_landing', epoch, subject),
      } };
      if (!['absent', 'open'].includes(observed.kind)) return { ...base, hold: aggregateRefusal(observed.kind).epicHold };
      if (observed.kind === 'open' && !observed.draft) return { ...base, settled: anchor, integration: {
        kind: 'verify_handoff', action: actionFor(info, 'aggregate_merge_handoff', epoch, subject),
      } };
      const create = observed.kind === 'absent';
      const id = aggregateIntent(create ? 'aggregate-create' : 'aggregate-ready', pr, head, oid);
      if (create && controller.readEffect(id).claim?.status === 'settled') {
        return { ...base, hold: aggregateRefusal('aggregate_history_conflicting').epicHold };
      }
      const action = actionFor(info, create ? 'aggregate_create' : 'aggregate_handoff', epoch,
        { ...subject, attempt: emptyLineage(id) });
      return { ...base, settled: anchor, eligible: [{ kind: 'action', action }] };
    }
    if (skippedPublication && !eligible.length && !waits.length) return { ...base, hold: skippedPublication };
    const observe = waits[0];
    if (observe && !eligible.length) eligible.push({ kind: 'action', action: observe.action });
    return { ...base, eligible, waits, tracker: { kind: 'disabled' },
      integration: { kind: 'pending' } };
  }

  const driver = driveRuntime(info, {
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
        try {
          const current = publicationCandidate(action.ticket, context);
          if (digest(current.action) !== digest(action)) return unavailable('publication_subject_changed');
          return { kind: 'ready', evidence: { owner: anchor, current_target: anchor, publication_fence: anchor,
            authenticated_receipt: 'receipt:' + action.attempt.receipt_id, artifact: 'artifact:' + current.artifact.artifact_digest } };
        } catch (error) {
          return unavailable(error.epicHold?.reason || 'publication_subject_unverified');
        }
      }
      if (action.kind === 'integration_landing') {
        const landing = readLanding(info, action, context.deadline, remote, aggregateBranch);
        return landing ? proof(['integration_landing', 'target_reachability'], landing.landing_oid,
          { integration: 'landed', landing_oid: landing.landing_oid }) : unavailable('integration_landing_unverified');
      }
      if (['aggregate_create', 'aggregate_handoff', 'aggregate_merge_handoff'].includes(action.kind)) {
        try { return (await verifyAggregate(action, context, anchor)).check; }
        catch (error) { return unavailable(error.epicHold?.reason || 'aggregate_evidence_unavailable'); }
      }
      const pr = readPr(action, context);
      if (pr.state !== 'open') return unavailable('exact_open_pr_unverified');
      const row = selectedView.state[action.ticket];
      if (action.kind === 'observe_ci') {
        const ci = checkDisposition(row?.checks);
        if (!['green', 'red', 'pending', 'cancelled'].includes(ci)) return unavailable('scoped_ci_disposition_unverified');
        return proof(['publication', 'current_target', 'ci_window', 'ci_observation'], anchor, { ci });
      }
      if (pr.head.ref !== row?.pr_binding?.branch) return unavailable('exact_open_pr_unverified');
      const facts = guardFacts(selectedView, action);
      if (action.kind === 'merge' && facts) {
        return proof(['owner', 'current_target', 'ci_observation', 'current_review', 'merge_policy', 'branch_protection', 'merge_fence'],
          anchor, facts);
      }
      if (action.kind === 'repair' && facts) {
        return proof(['owner', 'current_target', 'ci_observation', 'current_review', 'repair_trigger', 'repair_fence'],
          anchor, facts);
      }
      if (action.kind === 'finalize' && facts) {
        return proof(['owner', 'current_target', 'guard_duty', 'finalization_fence'], anchor, facts);
      }
      return unavailable('current_guard_action_unverified');
    },
    async request(action, context) {
      const anchor = selectedAnchor;
      if (publicationView(context)?.anchor !== anchor || !ttl(context)) {
        throw refusal('scoped_refresh', 'current_epoch_publication_unverified', 'refresh_before_admission');
      }
      if (['aggregate_create', 'aggregate_handoff'].includes(action.kind)) {
        const current = await verifyAggregate(action, context, anchor);
        if (digest(current.check.evidence) !== digest(context.proof.evidence)) throw aggregateRefusal('aggregate_evidence_changed', action);
        const create = action.kind === 'aggregate_create';
        const aggregateReview = create ? undefined : ({ worktree, graphDir: graph, phase, pr, live }) => {
          if (worktree !== current.worktree || graph !== graphDir || phase !== info.scope.phase || pr !== action.pr
              || live?.state !== 'OPEN' || live.number !== action.pr || live.headRefName !== aggregateBranch || live.headRefOid !== action.head
              || live.baseRefName !== action.base_ref || live.baseRefOid !== action.base || !ttl(context)) return false;
          const observed = readPr(action, context);
          return observed.state === 'open' && observed.draft === true && observed.head.ref === aggregateBranch
            && observed.merge_commit_sha === current.merge && publicationView(context)?.anchor === anchor
            && sameAggregateRefs(aggregateSubject(context), action)
            && aggregateCi(action, { merge: observed.merge_commit_sha }, context) === current.check.evidence.ci_observation
            && ttl(context);
        };
        if (!await context.authorizeNew() || !ttl(context)) throw aggregateRefusal('aggregate_intake_unavailable', action);
        const result = await dispatchAggregate(create ? 'create' : 'ready', action, context, current.worktree, aggregateReview);
        aggregateReadback(result, action, context);
        return action.attempt.intent_id;
      }
      if (pendingAggregate(owner().checkpoint, context)) throw aggregateRefusal('aggregate_effect_pending', action);
      if (action.kind === 'launch_successor') return launchSuccessor(info, seams, action, context);
      if (action.pr && readPr(action, context).state !== 'open') {
        throw refusal('remote', 'exact_open_pr_unverified', 'verify_live_repository_pr_head_and_base', { action });
      }
      if (['merge', 'repair', 'finalize'].includes(action.kind)) {
        if (!seams.guard) throw refusal('step4_guard_consumer', 'step4_guard_consumer_unavailable', 'qualify_protected_step4_native_guard_consumer');
        const branch = selectedView.state[action.ticket].pr_binding.branch;
        const observePr = (repo, number) => {
          const current = publicationView(context)?.view;
          const subject = current && exactPrAction(action.kind, action.ticket, current, context.binding, action.attempt);
          if (repo?.toLowerCase() !== info.repository || number !== action.pr || !ttl(context) || !subject
              || digest(subject) !== digest(action) || current.state[action.ticket].pr_binding.branch !== branch
              || digest(guardFacts(current, action)) !== digest(context.proof.facts)) {
            throw refusal(runnerCapability[action.kind], 'guard_subject_changed', 'refresh_exact_guard_member', { action });
          }
          const live = readPr(action, context);
          if (live.state !== 'open' || live.head.ref !== branch) {
            throw refusal('remote', 'exact_open_pr_unverified', 'verify_live_repository_pr_head_and_base', { action });
          }
          return { number, state: 'OPEN', headRefName: live.head.ref, headRefOid: live.head.sha,
            baseRefName: live.base.ref, baseRefOid: live.base.sha, isCrossRepository: false };
        };
        const result = await seams.dispatcher.launch(['--runtime', 'codex', '--role', 'pr-sentinel', '--ticket', action.ticket,
          '--graph-dir', graphDir], { ...admissionOptions(info, context), observePr });
        if (DISPATCH.test(result?.dispatch_id || '')) return result.dispatch_id;
      }
      if (action.kind === 'publish' && seams.publish) {
        const { entry, action: current, artifact } = publicationCandidate(action.ticket, context);
        if (digest(current) !== digest(action) || context.proof.evidence.artifact !== 'artifact:' + artifact.artifact_digest) {
          throw refusal('scoped_publication', 'publication_subject_changed', 'verify_bound_executor_artifact_and_receipt', { action });
        }
        await seams.dispatcher.publish([action.ticket, '--graph-dir', graphDir, '--claim', entry.attempt,
          '--boundary-store', entry.native_dispatch.receipt_store, '--dispatch-id', action.attempt.native_dispatch_id,
          '--artifact', artifact.artifact_ref, '--artifact-digest', artifact.artifact_digest],
        { ...admissionOptions(info, context, entry.worktree), beforeEffect(file, args, cwd) {
          const script = file === process.execPath && path.dirname(args[0]) === __dirname && path.basename(args[0]);
          const handoff = script === 'base-merge.cjs';
          const push = file === 'git' && args[0] === 'push';
          const open = file === 'gh' && args[0] === 'pr' && args[1] === 'create';
          if (handoff || push || open) {
            const latest = publicationCandidate(action.ticket, context);
            const branch = info.tickets[action.ticket].branch;
            if (cwd !== entry.worktree || digest(latest.action) !== digest(action)
                || latest.artifact.artifact_digest !== artifact.artifact_digest || publicationView(context)?.anchor !== anchor
                || (open && (args[args.indexOf('--base') + 1] !== action.base_ref || args[args.indexOf('--head') + 1] !== branch))) {
              throw refusal('scoped_publication', 'publication_subject_changed', 'verify_bound_executor_artifact_and_receipt', { action });
            }
            if (handoff) requireUnchangedHandoff(entry, action, context);
          }
        }, read(file, args, cwd) {
          return publisherStep(file, args, cwd, context);
        } });
        if (publicationReadback(action, entry, artifact, context)) return action.attempt.intent_id;
        throw refusal('publication_reconciliation', 'publication_readback_unverified',
          'verify_exact_published_pr_and_review_handback', { action });
      }
      throw refusal(runnerCapability[action.kind], 'protected_request_disposition_unverified', 'inspect_retained_intent', { action });
    },
  });
  return { ...driver, nativeRestart };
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
  driveRuntime, productionRuntime, inspectCapabilities, launchSuccessor, unpublishedSuccessor,
});
